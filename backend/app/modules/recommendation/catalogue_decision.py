"""Shared, publication-gated catalogue decision for traveler and assistant APIs.

This module deliberately reuses the structured recommendation service and the
approved production views. It is not a second retrieval or ranking engine.
"""

from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Callable
from typing import Any, Literal, Sequence

from fastapi import Depends

from app.core.config import Settings, get_settings
from app.modules.catalog.repository import (
    list_production_destination_sources,
    list_production_destination_tags,
    list_production_destinations,
)
from app.modules.catalog.schemas import ProductionDestinationItem
from app.modules.catalog.alias_manifest import normalize_alias
from app.modules.recommendation.contracts import EvidenceSource, RecommendationOutcome
from app.modules.recommendation.retrieval import StructuredDestinationMetadata
from app.modules.recommendation.service import recommend_trip


PlanningKind = Literal["available", "empty", "needs_confirmation"]


@dataclass(frozen=True)
class CataloguePlanningDecision:
    """Result of one current, successful read of the approved catalogue."""

    kind: PlanningKind
    outcome: RecommendationOutcome
    destinations_by_id: dict[str, ProductionDestinationItem]
    catalogue_count: int


def production_catalogue_bundle(
    settings: Settings,
) -> tuple[
    list[ProductionDestinationItem],
    dict[str, list[EvidenceSource]],
    dict[str, StructuredDestinationMetadata],
]:
    """Read only the approved spatial publication and its supporting views."""
    candidates = list_production_destinations(settings)
    if not candidates:
        return [], {}, {}
    destination_ids = [item.destination_id for item in candidates]
    source_rows = list_production_destination_sources(settings, destination_ids)
    sources = {
        str(destination_id): [EvidenceSource.model_validate(source.model_dump()) for source in rows]
        for destination_id, rows in source_rows.items()
    }
    tag_rows = list_production_destination_tags(settings, destination_ids)
    metadata = {
        destination_id: StructuredDestinationMetadata(tags=tags)
        for destination_id, tags in tag_rows.items()
    }
    return candidates, sources, metadata


def get_catalogue_planner(
    settings: Settings = Depends(get_settings),
) -> "CataloguePlanner":
    return CataloguePlanner(settings)


class CataloguePlanner:
    """Compute the current destination eligibility decision for a trip."""

    def __init__(
        self,
        settings: Settings,
        bundle_loader: Callable[[Settings], tuple[
            list[ProductionDestinationItem],
            dict[str, list[EvidenceSource]],
            dict[str, StructuredDestinationMetadata],
        ]] = production_catalogue_bundle,
    ) -> None:
        self.settings = settings
        self.bundle_loader = bundle_loader

    def decide(
        self,
        trip: dict[str, Any],
        selected_destination_ids: Sequence[str] | None = None,
    ) -> CataloguePlanningDecision:
        candidates, evidence, metadata = self.bundle_loader(self.settings)
        selected = list(selected_destination_ids if selected_destination_ids is not None
                        else trip.get("destination_ids") or [])
        requirements = dict(trip.get("confirmed_requirements") or {})
        requirements["destination_ids"] = selected
        outcome = recommend_trip(
            requirements=requirements,
            selected_destination_ids=selected,
            catalogue=candidates,
            evidence_by_destination=evidence,
            locale=trip.get("locale", "fa-IR"),
            metadata_by_destination=metadata,
            profile_version=trip.get("version"),
        )

        # A nonempty national catalogue is not proof of coverage. If a reviewed
        # destination has no selected canonical identity and its exact name is
        # absent from all published names/aliases/areas, treat that successful
        # lookup as a checked no-match. Exact potential matches still require
        # the established traveler identity-selection flow.
        if (
            outcome.status == "needs_confirmation"
            and outcome.reason_code == "destination_identity_unresolved"
            and outcome.unresolved_fields == ["destination_resolution"]
            and not self._has_exact_published_match(requirements, candidates)
        ):
            outcome = outcome.model_copy(update={
                "status": "empty",
                "reason_code": "no_relevant_published_destination",
                "unresolved_fields": [],
            })

        return CataloguePlanningDecision(
            kind=outcome.status,
            outcome=outcome,
            destinations_by_id={item.destination_id: item for item in candidates},
            catalogue_count=len(candidates),
        )

    @staticmethod
    def _has_exact_published_match(
        requirements: dict[str, Any], candidates: Sequence[ProductionDestinationItem],
    ) -> bool:
        raw = requirements.get("destinations")
        if isinstance(raw, dict):
            raw = raw.get("value")
        if isinstance(raw, str):
            requested = [raw]
        elif isinstance(raw, (list, tuple)):
            requested = [value for value in raw if isinstance(value, str)]
        else:
            requested = []
        requested_keys = {normalize_alias(value) for value in requested if normalize_alias(value)}
        if not requested_keys:
            return False
        for item in candidates:
            values = [item.canonical_name, item.city_name, item.province_name]
            values.extend(value for value in item.localized_names.values() if value)
            values.extend(alias.value for alias in item.aliases)
            if requested_keys.intersection(
                normalize_alias(value) for value in values if isinstance(value, str) and value.strip()
            ):
                return True
        return False
