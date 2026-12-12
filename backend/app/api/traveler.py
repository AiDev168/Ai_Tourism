"""Owner-scoped authenticated conversation, trip, recommendation and itinerary API."""

import asyncio
import hashlib
import logging
import json
from datetime import datetime, timezone
from collections.abc import Callable, Sequence
from typing import Annotated, Any
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Query, Response
from fastapi.responses import JSONResponse

from app.core.config import Settings, get_settings
from app.api.auth import require_authenticated_csrf
from app.modules.catalog.repository import (
    CatalogueUnavailableError,
)
from app.modules.catalog.schemas import ProductionDestinationItem
from app.modules.catalog.alias_manifest import normalize_alias
from app.modules.identity.authorization import Principal, get_principal
from app.modules.itinerary.service import generate_itinerary
from app.modules.recommendation.contracts import EvidenceSource
from app.modules.recommendation.contracts import RecommendationOutcome
from app.modules.recommendation.retrieval import StructuredDestinationMetadata
from app.modules.recommendation.catalogue_decision import (
    CataloguePlanner,
    production_catalogue_bundle as _read_production_catalogue_bundle,
)
from app.modules.provider_admin.effective_route import effective_chat_mode
from app.modules.retrieval.contracts import RetrievalPort
from app.modules.retrieval.owner_http import OwnerRagHttpAdapter
from app.modules.retrieval.identity_mapping import PublishedClaimProjection
from app.modules.retrieval.published_claims import (
    PublishedClaimReadUnavailable,
    load_published_claim_projections,
)
from app.modules.retrieval.traveler_evidence import retrieve_mapped_destination_evidence
from app.modules.trip.repository import (
    TravelerConflict,
    TravelerInvalidState,
    TravelerNotFound,
    TravelerRepository,
    localized_recommendation_explanation,
)
from app.modules.trip.provisional_itinerary import (
    ProvisionalItineraryConflict,
    ProvisionalItineraryInvalid,
    ProvisionalItineraryNotFound,
    ProvisionalItineraryProfileNotConfirmed,
    ProvisionalItineraryRepository,
)
from app.modules.trip.requirements_interpretation import (
    TripInterpretationRequest,
    TripInterpretationResponse,
    interpret_trip_requirements,
    trip_requirements_storage_view,
)
from app.modules.trip.schemas import (
    AppendMessageRequest,
    ConversationDeleteResponse,
    ConversationDetail,
    ConversationListResponse,
    ConfirmTripProfileRequest,
    CreateItineraryRequest,
    CreateRecommendationRequest,
    ItineraryResponse,
    MessageAppendResponse,
    CreateProvisionalItineraryRequest,
    ProvisionalItineraryResponse,
    RecommendationResponse,
    StartConversationRequest,
    StartConversationResponse,
    TripDeleteResponse,
    TripResponse,
    UpdateItineraryRequest,
    UpdateProvisionalItineraryRequest,
    AcceptGapFillProposalRequest,
    GapFillProposalResponse,
)

logger = logging.getLogger("ai_tourism.traveler")
router = APIRouter(prefix="/api/v1", tags=["traveler"])


def get_gap_fill_managed_route(settings: Annotated[Settings, Depends(get_settings)]) -> bool:
    """Use the same explicit managed-route switch as normal assistant traffic."""
    return effective_chat_mode(settings) == "managed"


def _make_gap_fill_runtime(settings: Settings):
    from app.modules.provider_admin.runtime import make_admin_chat_runtime

    return make_admin_chat_runtime(settings)


def get_gap_fill_runtime_factory() -> Callable[[Settings], Any]:
    """Defer runtime construction until after catalogue/profile eligibility checks."""
    return _make_gap_fill_runtime


@router.post("/requirements/interpret", response_model=TripInterpretationResponse)
def interpret_requirements(
    body: TripInterpretationRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
):
    """Return an authenticated, deterministic interpretation of current text.

    This is an advisory extraction only. It does not alter a trip or confirm a
    profile; the caller must persist it and receive explicit traveler review.
    """
    del principal
    _mark_no_store(response)
    try:
        requirements = interpret_trip_requirements(
            body.request_text,
            body.locale,
            traveler_timezone=body.traveler_timezone,
            traveler_reference_date=body.traveler_reference_date,
        )
        return {"requirements": requirements}
    except (ValueError, OverflowError):
        return _error(422, "invalid_requirements")


def get_traveler_repository(settings: Annotated[Settings, Depends(get_settings)]) -> TravelerRepository:
    return TravelerRepository(settings)


def get_provisional_itinerary_repository(
    settings: Annotated[Settings, Depends(get_settings)],
) -> ProvisionalItineraryRepository:
    return ProvisionalItineraryRepository(settings)


def get_owner_retrieval_port(
    settings: Annotated[Settings, Depends(get_settings)],
) -> RetrievalPort:
    """Return the optional owner-managed RAG transport; disabled by default."""
    return OwnerRagHttpAdapter(settings)


def get_published_claim_projection_loader(
    settings: Annotated[Settings, Depends(get_settings)],
) -> Callable[[Sequence[str], str], dict[str, list[PublishedClaimProjection]]]:
    """Provide a read-only loader bound to the current approved claim view."""

    def load(destination_keys: Sequence[str], locale: str):
        return load_published_claim_projections(settings, destination_keys, locale)

    return load


def production_catalogue_bundle(
    settings: Annotated[Settings, Depends(get_settings)],
) -> tuple[
    list[ProductionDestinationItem],
    dict[str, list[EvidenceSource]],
    dict[str, StructuredDestinationMetadata],
]:
    """Backward-compatible API dependency for the shared approved projection."""
    return _read_production_catalogue_bundle(settings)


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code}})


def _mark_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


def _owner_missing() -> JSONResponse:
    # A foreign identifier and a nonexistent identifier have the same response.
    return _error(404, "resource_not_found")


def _database_unavailable() -> JSONResponse:
    logger.warning("traveler.persistence_unavailable")
    return _error(503, "service_unavailable")


def _trip_id_from_payload(trip: dict) -> UUID:
    return trip["trip_id"] if isinstance(trip["trip_id"], UUID) else UUID(str(trip["trip_id"]))


@router.post("/conversations", response_model=StartConversationResponse, status_code=201)
def create_conversation(
    body: StartConversationRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        stored_requirements = trip_requirements_storage_view(interpret_trip_requirements(
            body.request_text, body.locale,
            traveler_timezone=body.traveler_timezone,
            traveler_reference_date=body.traveler_reference_date,
        ))
        stored_requirements["_traveler_context"] = {
            "timezone": body.traveler_timezone,
            "reference_date": body.traveler_reference_date.isoformat()
            if body.traveler_reference_date else None,
        }
        conversation_id, trip_id, message_id, _created = repository.create_conversation(
            user_id=principal.user_id,
            locale=body.locale,
            request_text=body.request_text,
            extracted_requirements=stored_requirements,
            # Extraction and resolver output are untrusted until the traveler
            # reviews and submits the explicit profile-confirmation request.
            confirmed_requirements={},
            destination_ids=[],
            idempotency_key=body.idempotency_key,
        )
        conversation = repository.conversation(principal.user_id, conversation_id)
        trip = repository.trip(principal.user_id, trip_id)
        if conversation is None or trip is None:
            return _database_unavailable()
        message = next((item for item in conversation["messages"] if item["message_id"] == message_id), None)
        if message is None:
            return _database_unavailable()
        return {"conversation": conversation, "trip": trip, "initial_message": message}
    except TravelerConflict:
        return _error(409, "idempotency_conflict")
    except Exception:
        return _database_unavailable()


@router.post(
    "/conversations/{conversation_id}/trips",
    response_model=StartConversationResponse,
    status_code=201,
)
def create_trip_in_conversation(
    conversation_id: UUID,
    body: StartConversationRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        resolved_conversation_id, trip_id, message_id, _created = repository.create_trip_in_conversation(
            user_id=principal.user_id,
            conversation_id=conversation_id,
            locale=body.locale,
            request_text=body.request_text,
            extracted_requirements=trip_requirements_storage_view(interpret_trip_requirements(
                body.request_text, body.locale,
                traveler_timezone=body.traveler_timezone,
                traveler_reference_date=body.traveler_reference_date,
            )),
            # A new trip draft starts unconfirmed; only PATCH /trips/{id}
            # records user-reviewed requirements and canonical destination IDs.
            confirmed_requirements={},
            destination_ids=[],
            idempotency_key=body.idempotency_key,
        )
        conversation = repository.conversation(principal.user_id, resolved_conversation_id)
        trip = repository.trip(principal.user_id, trip_id)
        if conversation is None or trip is None:
            return _database_unavailable()
        message = next((item for item in conversation["messages"] if item["message_id"] == message_id), None)
        if message is None:
            return _database_unavailable()
        return {"conversation": conversation, "trip": trip, "initial_message": message}
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "idempotency_conflict")
    except Exception:
        return _database_unavailable()


@router.get("/conversations", response_model=ConversationListResponse)
def list_conversations(
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    limit: int = Query(default=20, ge=1, le=50),
    cursor: UUID | None = None,
):
    _mark_no_store(response)
    try:
        items, next_cursor = repository.list_conversations(principal.user_id, limit, cursor)
        return {"items": items, "next_cursor": next_cursor}
    except TravelerNotFound:
        return _error(400, "invalid_cursor")
    except Exception:
        return _database_unavailable()


@router.get("/conversations/{conversation_id}", response_model=ConversationDetail)
def get_conversation(
    conversation_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        result = repository.conversation(principal.user_id, conversation_id)
    except Exception:
        return _database_unavailable()
    return result if result is not None else _owner_missing()


@router.post(
    "/conversations/{conversation_id}/messages",
    response_model=MessageAppendResponse,
    status_code=201,
)
def append_message(
    conversation_id: UUID,
    body: AppendMessageRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        message_id, _created = repository.append_message(
            user_id=principal.user_id,
            conversation_id=conversation_id,
            trip_id=body.trip_id,
            content=body.content,
            extracted_requirements=body.extracted_requirements,
            idempotency_key=body.idempotency_key,
            expected_version=body.expected_version,
            replace_previous_request=body.replace_previous_request,
        )
        conversation = repository.conversation(principal.user_id, conversation_id)
        trip = repository.trip(principal.user_id, body.trip_id)
        if conversation is None or trip is None:
            return _owner_missing()
        message = next((item for item in conversation["messages"] if item["message_id"] == message_id), None)
        if message is None:
            return _database_unavailable()
        return {"conversation": conversation, "trip": trip, "message": message}
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "version_or_idempotency_conflict")
    except TravelerInvalidState:
        return _error(413, "conversation_limit_reached")
    except Exception:
        return _database_unavailable()


@router.get("/trips/{trip_id}", response_model=TripResponse)
def get_trip(
    trip_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        result = repository.trip(principal.user_id, trip_id)
    except Exception:
        return _database_unavailable()
    return result if result is not None else _owner_missing()


@router.patch("/trips/{trip_id}", response_model=TripResponse)
def confirm_trip_profile(
    trip_id: UUID,
    body: ConfirmTripProfileRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        repository.confirm_trip_profile(
            user_id=principal.user_id,
            trip_id=trip_id,
            expected_version=body.expected_version,
            confirmed_requirements=body.confirmed_requirements,
            destination_ids=body.destination_ids,
            requirement_consent=(
                body.requirement_consent.model_dump(mode="json")
                if body.requirement_consent is not None else None
            ),
        )
        result = repository.trip(principal.user_id, trip_id)
        return result if result is not None else _owner_missing()
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "version_conflict")
    except Exception:
        return _database_unavailable()


@router.delete("/trips/{trip_id}", response_model=TripDeleteResponse)
def delete_trip(
    trip_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        result = repository.delete_trip(principal.user_id, trip_id)
    except Exception:
        return _database_unavailable()
    return {"deleted": True} if result is not None else _owner_missing()


@router.delete("/conversations/{conversation_id}", response_model=ConversationDeleteResponse)
def delete_conversation(
    conversation_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        deleted = repository.delete_conversation(principal.user_id, conversation_id)
    except Exception:
        return _database_unavailable()
    return {"deleted": True} if deleted else _owner_missing()


def _recommendation_outcome(
    settings: Settings,
    trip: dict,
    selected_destination_ids: list[str],
) -> tuple[Any, dict[str, ProductionDestinationItem]]:
    decision = CataloguePlanner(
        settings, bundle_loader=production_catalogue_bundle,
    ).decide(trip, selected_destination_ids)
    return decision.outcome, decision.destinations_by_id


def _recommendation_response(
    outcome: Any,
    by_id: dict[str, ProductionDestinationItem],
    request_id: UUID,
    trip_version: int,
    recommendation_ids: dict[str, UUID],
    persisted_scores: dict[str, list[dict[str, Any]]] | None = None,
    retrieval_evidence_by_destination: dict[str, list[dict[str, Any]]] | None = None,
    retrieval_status_by_destination: dict[str, str] | None = None,
) -> dict[str, Any]:
    items = []
    for item in outcome.items:
        destination = by_id.get(item.destination_id)
        if destination is None:
            continue
        item_data = item.model_dump(mode="python")
        item_data["evidence"] = [
            source.model_dump(exclude={"destination_id"})
            for source in item.evidence
        ]
        if persisted_scores is not None:
            item_data["score_components"] = persisted_scores.get(item.destination_id, [])
        item_data["retrieval_evidence"] = (retrieval_evidence_by_destination or {}).get(
            item.destination_id, []
        )
        item_data["retrieval_evidence_status"] = (retrieval_status_by_destination or {}).get(
            item.destination_id, "disabled"
        )
        items.append({
            **item_data,
            "recommendation_id": recommendation_ids[item.destination_id],
            "canonical_name": destination.canonical_name,
            "localized_names": destination.localized_names,
            "explanation_by_locale": localized_recommendation_explanation(item.explanation_key),
            "city_name": destination.city_name,
            "province_name": destination.province_name,
            "destination_type": destination.destination_type,
        })
    return {
        "recommendation_request_id": request_id,
        "status": outcome.status,
        "reason_code": outcome.reason_code,
        "algorithm_version": outcome.algorithm_version,
        "retrieval_version": outcome.retrieval_version,
        "trip_version": trip_version,
        "unresolved_fields": list(outcome.unresolved_fields),
        "requirement_assessments": [item.model_dump(mode="json") for item in outcome.requirement_assessments],
        "waived_fields": list(outcome.waived_fields),
        "not_evaluated_fields": list(outcome.not_evaluated_fields),
        "items": items,
    }


@router.post("/trips/{trip_id}/recommendations", response_model=RecommendationResponse, status_code=201)
def create_recommendations(
    trip_id: UUID,
    body: CreateRecommendationRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
    retrieval_port: Annotated[RetrievalPort, Depends(get_owner_retrieval_port)],
    claim_projection_loader: Annotated[
        Callable[[Sequence[str], str], dict[str, list[PublishedClaimProjection]]],
        Depends(get_published_claim_projection_loader),
    ],
):
    _mark_no_store(response)
    try:
        trip = repository.trip(principal.user_id, trip_id)
        if trip is None:
            return _owner_missing()
        selected_ids = body.selected_destination_ids or trip["destination_ids"]
        if selected_ids != trip["destination_ids"]:
            return _error(409, "trip_profile_not_confirmed")
        outcome, by_id = _recommendation_outcome(settings, trip, selected_ids)
        retrieval_evidence_by_destination: dict[str, list[dict[str, Any]]] = {}
        retrieval_status_by_destination: dict[str, str] = {
            item.destination_id: ("not_requested" if settings.tourism_rag_enabled else "disabled")
            for item in outcome.items
        }
        if settings.tourism_rag_enabled and outcome.items:
            # Bound owner service calls independently of catalogue size. Only
            # already-eligible top-ranked destination identities are queried.
            rag_items = outcome.items[:3]
            selected_destinations = [by_id[item.destination_id] for item in rag_items
                                     if item.destination_id in by_id]
            keys = [destination.destination_key for destination in selected_destinations]
            try:
                projections_by_key = claim_projection_loader(keys, trip["locale"])
            except PublishedClaimReadUnavailable:
                projections_by_key = {}
                for item in rag_items:
                    retrieval_status_by_destination[item.destination_id] = "unavailable"
            for item in rag_items:
                if retrieval_status_by_destination[item.destination_id] == "unavailable":
                    continue
                destination = by_id.get(item.destination_id)
                if destination is None:
                    retrieval_status_by_destination[item.destination_id] = "unmapped"
                    continue
                display_name = (
                    destination.localized_names.get(trip["locale"])
                    or destination.canonical_name
                )
                rag_status, mapping = asyncio.run(
                    retrieve_mapped_destination_evidence(
                        retrieval_port,
                        destination_key=destination.destination_key,
                        canonical_display_name=display_name,
                        locale=trip["locale"],
                        published_claims=projections_by_key.get(destination.destination_key, []),
                    )
                )
                retrieval_status_by_destination[item.destination_id] = rag_status
                if mapping.status == "mapped":
                    citations = []
                    for mapped in mapping.mapped:
                        payload = mapped.model_dump(mode="json")
                        for source in payload["sources"]:
                            source.pop("is_verified", None)
                            source.pop("is_synthetic", None)
                            source.pop("is_revoked", None)
                        citations.append(payload)
                    retrieval_evidence_by_destination[item.destination_id] = citations
                logger.info(
                    "traveler.owner_rag_mapping_completed",
                    extra={"result": rag_status, "mapped_count": len(mapping.mapped),
                           "withheld_count": mapping.withheld_count},
                )
        request_id, version = repository.create_recommendation_run(
            user_id=principal.user_id,
            trip_id=trip_id,
            expected_trip_version=trip["version"],
            outcome=outcome,
            selected_destination_ids=selected_ids,
            retrieval_evidence_by_destination=retrieval_evidence_by_destination,
            retrieval_status_by_destination=retrieval_status_by_destination,
        )
        # Attach the database-assigned recommendation IDs to the response in rank order.
        context = repository.recommendation_context(principal.user_id, trip_id, request_id)
        rec_ids = {str(row["destination_id"]): row["recommendation_id"] for row in context["items"]} if context else {}
        stored_scores = {
            str(row["destination_id"]): row.get("score_components", [])
            for row in context["items"]
        } if context else {}
        return _recommendation_response(
            outcome, by_id, request_id, version, rec_ids, stored_scores,
            retrieval_evidence_by_destination, retrieval_status_by_destination,
        )
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except Exception:
        return _database_unavailable()


@router.get("/trips/{trip_id}/recommendations", response_model=RecommendationResponse)
def get_latest_recommendations(
    trip_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
):
    _mark_no_store(response)
    try:
        trip = repository.trip(principal.user_id, trip_id)
        if trip is None:
            return _owner_missing()
        request_id = trip["latest_recommendation_request_id"]
        if request_id is None:
            return _error(404, "recommendation_not_found")
        context = repository.recommendation_context(principal.user_id, trip_id, request_id)
        if context is None:
            return _error(409, "recommendation_outdated")
        snapshot = context["input_snapshot"] or {}
        saved_status = snapshot.get("outcome_status")
        if saved_status in {"empty", "needs_confirmation"}:
            outcome = RecommendationOutcome(
                status=saved_status,
                reason_code=snapshot.get("reason_code"),
                unresolved_fields=snapshot.get("unresolved_fields", []),
                requirement_assessments=snapshot.get("requirement_assessments", []),
                waived_fields=snapshot.get("waived_fields", []),
                not_evaluated_fields=snapshot.get("not_evaluated_fields", []),
                items=[],
            )
            return _recommendation_response(outcome, {}, request_id, trip["version"], {})
        outcome, by_id, recommendation_ids, persisted_scores, _evidence = _current_recommendations(
            settings, repository, principal.user_id, trip_id, request_id
        )
        return _recommendation_response(
            outcome, by_id, request_id, trip["version"], recommendation_ids, persisted_scores,
            snapshot.get("retrieval_evidence_by_destination", {}),
            snapshot.get("retrieval_status_by_destination", {}),
        )
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "recommendation_outdated")
    except TravelerInvalidState:
        return _error(409, "no_eligible_recommendations")
    except Exception:
        return _database_unavailable()


def _current_recommendations(
    settings: Settings,
    repository: TravelerRepository,
    user_id: UUID,
    trip_id: UUID,
    request_id: UUID,
) -> tuple[Any, dict[str, ProductionDestinationItem], dict[str, UUID], dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]]]:
    context = repository.recommendation_context(user_id, trip_id, request_id)
    if context is None:
        raise TravelerConflict
    trip = repository.trip(user_id, trip_id)
    if trip is None:
        raise TravelerNotFound
    selected = (context["input_snapshot"] or {}).get("selected_destination_ids", [])
    outcome, by_id = _recommendation_outcome(settings, trip, selected)
    rec_ids = {str(row["destination_id"]): row["recommendation_id"] for row in context["items"]}
    persisted_scores = {
        str(row["destination_id"]): row.get("score_components", []) for row in context["items"]
    }
    evidence = {
        str(row["destination_id"]): row.get("evidence", [])
        for row in context["items"]
        if isinstance(row.get("evidence"), list)
    }
    if outcome.status != "available" or not outcome.items:
        raise TravelerInvalidState
    if any(item.destination_id not in rec_ids for item in outcome.items):
        raise TravelerConflict
    return outcome, by_id, rec_ids, persisted_scores, evidence


_ITINERARY_TITLES = {
    "fa-IR": "پیشنهاد برنامه سفر",
    "en-US": "Suggested itinerary",
    "ar": "خطة سفر مقترحة",
}


def _draft_stops(draft: Any, recommendation_ids: dict[str, UUID]) -> list[dict[str, Any]]:
    return [
        {
            "destination_id": stop.destination_id,
            "recommendation_id": recommendation_ids[stop.destination_id],
            "day_number": stop.day_number,
            "stop_order": stop.stop_order,
            "notes_by_locale": stop.user_notes_by_locale,
        }
        for stop in draft.stops
    ]


@router.post("/trips/{trip_id}/itineraries", response_model=ItineraryResponse, status_code=201)
def create_itinerary(
    trip_id: UUID,
    body: CreateItineraryRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
):
    _mark_no_store(response)
    try:
        trip = repository.trip(principal.user_id, trip_id)
        if trip is None:
            return _owner_missing()
        confirmed_duration = trip.get("duration_days")
        if confirmed_duration is None:
            return _error(409, "trip_duration_not_confirmed")
        if body.day_count > confirmed_duration:
            return _error(409, "itinerary_exceeds_confirmed_duration")
        outcome, by_id, rec_ids, _persisted_scores, evidence = _current_recommendations(
            settings, repository, principal.user_id, trip_id, body.recommendation_request_id
        )
        geography = {
            destination_id: {
                "latitude": item.latitude,
                "longitude": item.longitude,
                "coordinate_role": item.coordinate_role,
            }
            for destination_id, item in by_id.items()
            if item.latitude is not None and item.longitude is not None and item.coordinate_role is not None
        }
        draft = generate_itinerary(
            recommendation=outcome,
            day_count=body.day_count,
            locale=body.locale,
            geography_by_destination=geography,
        )
        if draft is None or not draft.stops:
            return _error(409, "no_eligible_recommendations")
        itinerary_id = repository.create_itinerary(
            user_id=principal.user_id,
            trip_id=trip_id,
            recommendation_request_id=body.recommendation_request_id,
            day_count=draft.day_count,
            title_by_locale=_ITINERARY_TITLES,
            stops=_draft_stops(draft, rec_ids),
            source_snapshots={
                str(rec_ids[destination_id]): {
                    "canonical_name": item.canonical_name,
                    "localized_names": item.localized_names,
                    "source_references": evidence.get(destination_id, []),
                    "source_kind": "catalogue_published",
                    "current_publication_status": "published",
                    "captured_at": datetime.now(timezone.utc).isoformat(),
                }
                for destination_id, item in by_id.items() if destination_id in rec_ids
            },
        )
        result = repository.itinerary(principal.user_id, itinerary_id)
        if result is None:
            return _database_unavailable()
        return _enrich_itinerary(result, by_id, draft.warning_codes)
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "recommendation_outdated")
    except TravelerInvalidState:
        return _error(409, "no_eligible_recommendations")
    except Exception:
        return _database_unavailable()


def _enrich_itinerary(
    row: dict[str, Any],
    by_id: dict[str, ProductionDestinationItem] | None,
    warning_codes: list[str] | None = None,
) -> dict[str, Any]:
    enriched_stops = []
    for stop in row["stops"]:
        destination = (by_id or {}).get(str(stop["destination_id"]))
        snapshot = stop.get("source_snapshot") if isinstance(stop.get("source_snapshot"), dict) else {}
        status = "published" if destination is not None else ("withdrawn" if by_id is not None else "unavailable")
        if not snapshot:
            status = "legacy_snapshot_missing"
        canonical_name = snapshot.get("canonical_name") or (destination.canonical_name if destination else "")
        localized_names = snapshot.get("localized_names") or (destination.localized_names if destination else {})
        source_references = snapshot.get("source_references", [])
        enriched_stops.append({
            **{key: value for key, value in stop.items() if key != "source_snapshot"},
            "destination_id": str(stop["destination_id"]),
            "localized_names": localized_names,
            "canonical_name": canonical_name or "Published destination (legacy record)",
            "source_kind": "catalogue_published",
            "source_references": source_references if isinstance(source_references, list) else [],
            "source_checked_at": snapshot.get("captured_at"),
            "current_publication_status": status,
        })
    supplemental = []
    for stop in row.get("supplemental_stops", []):
        if not isinstance(stop, dict):
            continue
        source_kind = stop.get("source_kind") if stop.get("source_kind") in {
            "traveler_entered", "ai_model_unverified"
        } else "traveler_entered"
        supplemental.append({**stop, "source_kind": source_kind, "verification_status": "unverified"})
    combined = [
        {"stop_key": f"catalogue:{stop['itinerary_stop_id']}", "stop_type": "catalogue",
         "day_number": stop["day_number"], "stop_order": stop["stop_order"],
         "source_kind": "catalogue_published", "name": stop["canonical_name"],
         "verification_status": {
             "published": "published_identity_not_operationally_verified",
             "withdrawn": "withdrawn", "unavailable": "unavailable",
             "legacy_snapshot_missing": "legacy_snapshot_missing",
         }[stop["current_publication_status"]],
         "destination_id": stop["destination_id"], "recommendation_id": stop["recommendation_id"],
         "source_references": stop["source_references"], "notes_by_locale": stop["notes_by_locale"]}
        for stop in enriched_stops
    ] + [
        {"stop_key": f"supplemental:{stop['supplemental_stop_id']}", "stop_type": "supplemental",
         "day_number": stop["day_number"], "stop_order": stop["stop_order"],
         "source_kind": stop["source_kind"], "name": stop["name"],
         "verification_status": "unverified", "notes_by_locale": stop["notes_by_locale"]}
        for stop in supplemental
    ]
    combined.sort(key=lambda stop: (stop["day_number"], stop["stop_order"]))
    planned_days = {stop["day_number"] for stop in combined}
    unplanned_days = [day for day in range(1, row["day_count"] + 1) if day not in planned_days]
    warnings = set(warning_codes or [])
    warnings.update({"approximate_order_only", "no_hours_or_routes_inferred"})
    if any((by_id or {}).get(str(stop["destination_id"])) is not None and (by_id or {})[str(stop["destination_id"])].latitude is None for stop in enriched_stops):
        warnings.add("stop_location_unknown")
    located = [(by_id or {})[str(stop["destination_id"])] for stop in enriched_stops if str(stop["destination_id"]) in (by_id or {}) and (by_id or {})[str(stop["destination_id"])].latitude is not None]
    if len(located) > 1:
        warnings.add("geodesic_grouping_heuristic_only")
    if any(item.coordinate_role in {"property_reference", "representative_point"} for item in located):
        warnings.add("position_not_entrance")
    if unplanned_days:
        warnings.add("some_days_unplanned_insufficient_candidates")
    if supplemental:
        information_status = "mixed_unverified"
    elif any(stop["current_publication_status"] == "withdrawn" for stop in enriched_stops):
        information_status = "catalogue_changed"
    elif by_id is None:
        information_status = "catalogue_unavailable"
    elif any(stop["current_publication_status"] == "legacy_snapshot_missing" for stop in enriched_stops):
        information_status = "legacy_snapshot_unavailable"
    else:
        information_status = "published_identity_not_operationally_verified"
    return {
        **{key: value for key, value in row.items() if key != "user_id"},
        "stops": enriched_stops,
        "supplemental_stops": supplemental,
        "combined_stops": combined,
        "information_status": information_status,
        "status": "partial" if unplanned_days else "complete",
        "unplanned_days": unplanned_days,
        "warning_codes": sorted(warnings),
    }


@router.get("/itineraries/{itinerary_id}", response_model=ItineraryResponse)
def get_itinerary(
    itinerary_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
):
    _mark_no_store(response)
    try:
        result = repository.itinerary(principal.user_id, itinerary_id)
        if result is None:
            return _owner_missing()
        context = repository.recommendation_context(
            principal.user_id, result["trip_id"], result["recommendation_request_id"]
        )
        if context is None:
            return _error(409, "itinerary_evidence_stale")
        candidates, _, _ = production_catalogue_bundle(settings)
        by_id = {item.destination_id: item for item in candidates}
        return _enrich_itinerary(result, by_id)
    except CatalogueUnavailableError:
        try:
            result = repository.itinerary(principal.user_id, itinerary_id)
            if result is None:
                return _owner_missing()
            return _enrich_itinerary(result, None)
        except Exception:
            return _error(503, "catalogue_unavailable")
    except TravelerConflict:
        return _error(409, "itinerary_evidence_stale")
    except Exception:
        return _database_unavailable()


@router.put("/itineraries/{itinerary_id}", response_model=ItineraryResponse)
def update_itinerary(
    itinerary_id: UUID,
    body: UpdateItineraryRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
):
    _mark_no_store(response)
    try:
        existing = repository.itinerary(principal.user_id, itinerary_id)
        if existing is None:
            return _owner_missing()
        trip = repository.trip(principal.user_id, existing["trip_id"])
        if trip is None:
            return _owner_missing()
        confirmed_duration = trip.get("duration_days")
        if confirmed_duration is None:
            return _error(409, "trip_duration_not_confirmed")
        if existing["day_count"] > confirmed_duration:
            return _error(409, "itinerary_exceeds_confirmed_duration")
        # Revalidate every referenced destination against the current publication view.
        outcome, by_id, current_rec_ids, _persisted_scores, evidence = _current_recommendations(
            settings, repository, principal.user_id, existing["trip_id"],
            existing["recommendation_request_id"],
        )
        valid_by_rec = {str(rec_id): destination_id for destination_id, rec_id in current_rec_ids.items()}
        stops = []
        for stop in body.stops:
            destination_id = valid_by_rec.get(str(stop.recommendation_id))
            if destination_id is None or destination_id not in by_id:
                return _error(409, "itinerary_item_not_eligible")
            stops.append({
                "recommendation_id": stop.recommendation_id,
                "destination_id": destination_id,
                "day_number": stop.day_number,
                "stop_order": stop.stop_order,
                "notes_by_locale": stop.notes_by_locale,
            })
        supplemental = None if body.supplemental_stops is None else [
            {
                "supplemental_stop_id": stop.supplemental_stop_id,
                "name": stop.name,
                "day_number": stop.day_number,
                "stop_order": stop.stop_order,
                "notes_by_locale": stop.notes_by_locale,
            }
            for stop in body.supplemental_stops
        ]
        if supplemental is not None:
            canonical_names = {
                normalize_alias(by_id[item["destination_id"]].canonical_name)
                for item in stops if item["destination_id"] in by_id
            }
            seen_names: set[str] = set()
            for item in supplemental:
                normalized = normalize_alias(item["name"])
                if not normalized or normalized in canonical_names or normalized in seen_names:
                    return _error(409, "duplicate_itinerary_place")
                seen_names.add(normalized)
        repository.update_itinerary(
            user_id=principal.user_id,
            itinerary_id=itinerary_id,
            expected_revision=body.expected_revision,
            title_by_locale=body.title_by_locale,
            stops=stops,
            supplemental_stops=supplemental,
            actor_id=principal.user_id,
            new_source_snapshots={
                str(current_rec_ids[destination_id]): {
                    "canonical_name": item.canonical_name,
                    "localized_names": item.localized_names,
                    "source_references": evidence.get(destination_id, []),
                    "source_kind": "catalogue_published",
                    "current_publication_status": "published",
                    "captured_at": datetime.now(timezone.utc).isoformat(),
                }
                for destination_id, item in by_id.items() if destination_id in current_rec_ids
            },
        )
        result = repository.itinerary(principal.user_id, itinerary_id)
        if result is None:
            return _owner_missing()
        return _enrich_itinerary(result, by_id)
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "version_conflict")
    except TravelerInvalidState:
        return _error(409, "itinerary_item_not_eligible")
    except Exception:
        return _database_unavailable()


def _gap_fill_fingerprint(outcome: Any, recommendation_ids: dict[str, UUID],
                          profile_version: int, by_id: dict[str, ProductionDestinationItem],
                          evidence: dict[str, list[dict[str, Any]]]) -> str:
    payload = {
        "profile_version": profile_version,
        "eligible": [{"destination_id": item.destination_id,
                      "recommendation_id": str(recommendation_ids.get(item.destination_id)),
                      "catalogue_record": by_id[item.destination_id].model_dump(mode="json"),
                      "evidence": evidence.get(item.destination_id, [])}
                     for item in sorted(outcome.items, key=lambda row: row.destination_id)
                     if item.destination_id in by_id],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":"),
                                      default=str).encode()).hexdigest()


def _gap_fill_proposal_response(proposal: dict[str, Any], itinerary_id: UUID) -> dict[str, Any]:
    return {
        "proposal_id": proposal["proposal_id"], "itinerary_id": itinerary_id,
        "itinerary_revision": proposal["itinerary_revision"],
        "trip_profile_version": proposal["trip_profile_version"],
        "recommendation_request_id": proposal["recommendation_request_id"],
        "generated_at": proposal["generated_at"], "expires_at": proposal["expires_at"],
        "status": proposal["status"], "days": proposal.get("candidates") or [],
    }


def _gap_fill_current_state(settings: Settings, repository: TravelerRepository,
                            user_id: UUID, itinerary_id: UUID):
    existing = repository.itinerary(user_id, itinerary_id)
    if existing is None:
        raise TravelerNotFound
    trip = repository.trip(user_id, existing["trip_id"])
    if trip is None:
        raise TravelerNotFound
    recommendation_id = existing["recommendation_request_id"]
    if (trip.get("duration_days") is None or existing["day_count"] != trip["duration_days"]
            or trip.get("latest_recommendation_request_id") != recommendation_id):
        raise TravelerConflict
    context = repository.recommendation_context(user_id, existing["trip_id"], recommendation_id)
    if (context is None or (context.get("input_snapshot") or {}).get("trip_version") != trip["version"]):
        raise TravelerConflict
    outcome, by_id, current_ids, _scores, evidence = _current_recommendations(
        settings, repository, user_id, existing["trip_id"], recommendation_id,
    )
    if outcome.status != "available" or not outcome.items:
        raise TravelerInvalidState
    # Every saved canonical stop must still resolve to the same current,
    # published recommendation identity before AI completion is offered.
    for stop in existing["stops"]:
        destination_id = str(stop["destination_id"])
        if destination_id not in by_id or current_ids.get(destination_id) != stop["recommendation_id"]:
            raise TravelerConflict
    occupied = {stop["day_number"] for stop in existing["stops"]}
    occupied.update(stop["day_number"] for stop in existing.get("supplemental_stops", []))
    empty_days = [day for day in range(1, existing["day_count"] + 1) if day not in occupied]
    if not empty_days:
        raise TravelerInvalidState
    return existing, trip, outcome, by_id, current_ids, evidence, empty_days


@router.get("/itineraries/{itinerary_id}/gap-fill-proposals", response_model=GapFillProposalResponse | None)
def get_pending_gap_fill_proposal(
    itinerary_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        existing = repository.itinerary(principal.user_id, itinerary_id)
        if existing is None:
            return _owner_missing()
        proposal = repository.pending_gap_fill_proposal(user_id=principal.user_id, itinerary_id=itinerary_id)
        return _gap_fill_proposal_response(proposal, itinerary_id) if proposal else None
    except Exception:
        return _database_unavailable()


@router.post("/itineraries/{itinerary_id}/gap-fill-proposals", response_model=GapFillProposalResponse, status_code=201)
async def create_gap_fill_proposal(
    itinerary_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
    managed_route: Annotated[bool, Depends(get_gap_fill_managed_route)],
    runtime_factory: Annotated[Callable[[Settings], Any], Depends(get_gap_fill_runtime_factory)],
):
    _mark_no_store(response)
    attempt_id = None
    failure_phase = "eligibility"
    try:
        existing, trip, outcome, by_id, current_ids, evidence, empty_days = _gap_fill_current_state(
            settings, repository, principal.user_id, itinerary_id,
        )
        if not managed_route:
            return _error(503, "managed_chat_unavailable")
        # One bounded batch; longer trips retain their remaining empty days.
        empty_days = empty_days[:15]
        failure_phase = "context_validation"
        profile = trip.get("confirmed_requirements") or {}
        profile_fields = {key: profile.get(key) for key in (
            "origin", "destination", "destinations", "duration_days", "travel_dates",
            "traveler_count", "budget", "interests", "interest", "hard_constraints",
            "hard_constraint", "constraints", "accessibility", "travel_difficulty",
            "weather_preference", "weather_preferences", "soft_preference", "soft_preferences",
            "budget_text", "travel_start", "travel_end", "local_cuisine", "requirement_consent",
        ) if profile.get(key) is not None}
        canonical_context = [
            {"day_number": stop["day_number"], "name": stop.get("source_snapshot", {}).get("canonical_name", "")}
            for stop in existing["stops"]
        ]
        context_payload = {
            "confirmed_trip_requirements": profile_fields,
            "existing_published_stops": canonical_context,
            "existing_supplemental_stops": [
                {"day_number": stop["day_number"], "name": stop["name"]}
                for stop in existing.get("supplemental_stops", [])
            ],
            "empty_day_numbers": empty_days,
            "catalogue_destinations": [
                {"published_name": by_id[item.destination_id].canonical_name,
                 "city": by_id[item.destination_id].city_name}
                for item in outcome.items if item.destination_id in by_id
            ][:30],
        }
        from app.modules.integrations.chat_adapter import ChatRequest
        encoded_context = json.dumps(context_payload, ensure_ascii=False, separators=(",", ":"))
        if len(encoded_context) > 6000:
            # Never silently truncate confirmed constraints. This is a local
            # contract rejection, not an unavailable provider or a billed attempt.
            return _error(422, "gap_fill_context_too_large")
        request = ChatRequest(
            locale=trip["locale"], text="Traveler explicitly requested AI completion of empty itinerary days.",
            gap_fill_days=empty_days, gap_fill_context=encoded_context,
        )
        attempt_id = repository.reserve_gap_fill_attempt(user_id=principal.user_id, itinerary_id=itinerary_id)
        if attempt_id is None:
            return _error(429, "gap_fill_rate_limited")
        failure_phase = "runtime_construction"
        runtime = runtime_factory(settings)
        failure_phase = "provider_invoke"
        reply, route = await runtime.invoke_active_attributed(request)
        suggestions = reply.gap_fill_suggestions
        if suggestions is None or [day.day_number for day in suggestions] != empty_days:
            raise ValueError("gap-fill response contract missing or mismatched")
        if not any(day.alternatives for day in suggestions):
            repository.finish_gap_fill_attempt(user_id=principal.user_id, attempt_id=attempt_id, outcome="failed")
            return _error(422, "no_useful_gap_fill_suggestions")
        # Keep published and already saved names on their existing route.
        # Exact normalized-name collision is not proof of identity, so do not
        # promote or merge a model proposal into a catalogue record.
        known_names = {normalize_alias(stop.get("name", ""))
                       for stop in existing.get("supplemental_stops", [])}
        known_names.update(normalize_alias(stop["name"]) for stop in canonical_context)
        for destination in by_id.values():
            known_names.add(normalize_alias(destination.canonical_name))
            known_names.update(normalize_alias(name) for name in destination.localized_names.values() if name)
            known_names.update(normalize_alias(alias.value) for alias in destination.aliases)
        candidates = []
        for day in suggestions:
            alternatives = []
            for item in day.alternatives:
                name_key = normalize_alias(item.name)
                if not name_key or name_key in known_names:
                    continue
                known_names.add(name_key)
                candidate = item.model_dump(mode="json")
                candidate.update({"candidate_id": str(uuid4()),
                                  "day_number": day.day_number})
                alternatives.append(candidate)
            candidates.append({"day_number": day.day_number, "alternatives": alternatives})
        if not any(day["alternatives"] for day in candidates):
            repository.finish_gap_fill_attempt(user_id=principal.user_id, attempt_id=attempt_id, outcome="failed")
            return _error(422, "no_useful_gap_fill_suggestions")
        fingerprint = _gap_fill_fingerprint(outcome, current_ids, trip["version"], by_id, evidence)
        failure_phase = "proposal_persistence"
        proposal = repository.create_gap_fill_proposal(
            user_id=principal.user_id, trip_id=trip["trip_id"], itinerary_id=itinerary_id,
            itinerary_revision=existing["revision"], trip_profile_version=trip["version"],
            recommendation_request_id=existing["recommendation_request_id"],
            catalogue_fingerprint=fingerprint, provider_profile_id=route["profile_id"],
            provider_revision_id=route["revision_id"], activation_generation=route["generation"],
            candidates=candidates, attempt_id=attempt_id,
        )
        return _gap_fill_proposal_response({**proposal, "itinerary_revision": existing["revision"],
                                           "trip_profile_version": trip["version"],
                                           "recommendation_request_id": existing["recommendation_request_id"],
                                           "candidates": candidates}, itinerary_id)
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "itinerary_or_profile_version_stale")
    except TravelerInvalidState:
        return _error(409, "gap_fill_not_eligible")
    except Exception as error:
        if attempt_id is not None:
            try:
                repository.finish_gap_fill_attempt(user_id=principal.user_id, attempt_id=attempt_id, outcome="failed")
            except Exception:
                pass
        logger.warning("traveler.gap_fill_generation_failed phase=%s error_type=%s sqlstate=%s",
                       failure_phase, type(error).__name__, getattr(error, "sqlstate", None))
        return _error(503, "gap_fill_unavailable")


@router.post("/itineraries/{itinerary_id}/gap-fill-proposals/{proposal_id}/accept", response_model=ItineraryResponse)
def accept_gap_fill_proposal(
    itinerary_id: UUID,
    proposal_id: UUID,
    body: AcceptGapFillProposalRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
    settings: Annotated[Settings, Depends(get_settings)],
):
    _mark_no_store(response)
    try:
        proposal = repository.gap_fill_proposal(user_id=principal.user_id, proposal_id=proposal_id)
        if proposal is None or proposal["itinerary_id"] != itinerary_id:
            return _owner_missing()
        existing, trip, outcome, by_id, current_ids, evidence, empty_days = _gap_fill_current_state(
            settings, repository, principal.user_id, itinerary_id,
        )
        if any(day not in empty_days for day in [
            item["day_number"] for group in proposal.get("candidates", [])
            for item in group.get("alternatives", []) if UUID(str(item["candidate_id"])) in body.candidate_ids
        ]):
            return _error(409, "gap_fill_target_day_changed")
        fingerprint = _gap_fill_fingerprint(outcome, current_ids, trip["version"], by_id, evidence)
        repository.accept_gap_fill_proposal(
            user_id=principal.user_id, proposal_id=proposal_id, candidate_ids=body.candidate_ids,
            rejected_candidate_ids=body.rejected_candidate_ids,
            expected_itinerary_revision=body.expected_itinerary_revision,
            expected_trip_profile_version=body.expected_trip_profile_version,
            current_recommendation_request_id=existing["recommendation_request_id"],
            current_catalogue_fingerprint=fingerprint,
        )
        result = repository.itinerary(principal.user_id, itinerary_id)
        return _enrich_itinerary(result, by_id)
    except CatalogueUnavailableError:
        return _error(503, "catalogue_unavailable")
    except TravelerNotFound:
        return _owner_missing()
    except TravelerConflict:
        return _error(409, "gap_fill_proposal_stale_or_expired")
    except TravelerInvalidState:
        return _error(422, "invalid_gap_fill_selection")
    except Exception:
        return _database_unavailable()


@router.delete("/itineraries/{itinerary_id}/gap-fill-proposals/{proposal_id}")
def discard_gap_fill_proposal(
    itinerary_id: UUID,
    proposal_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[TravelerRepository, Depends(get_traveler_repository)],
):
    _mark_no_store(response)
    try:
        proposal = repository.gap_fill_proposal(user_id=principal.user_id, proposal_id=proposal_id)
        if proposal is None or proposal["itinerary_id"] != itinerary_id:
            return _owner_missing()
        if not repository.discard_gap_fill_proposal(user_id=principal.user_id, proposal_id=proposal_id):
            return _error(409, "gap_fill_proposal_stale_or_expired")
        return {"discarded": True}
    except Exception:
        return _database_unavailable()


@router.post(
    "/trips/{trip_id}/provisional-itineraries",
    response_model=ProvisionalItineraryResponse,
    status_code=201,
)
def create_provisional_itinerary(
    trip_id: UUID,
    body: CreateProvisionalItineraryRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[
        ProvisionalItineraryRepository, Depends(get_provisional_itinerary_repository)
    ],
):
    """Persist a clearly unverified traveler draft, separate from catalogue itineraries."""
    _mark_no_store(response)
    try:
        result, created = repository.create(
            user_id=principal.user_id,
            trip_id=trip_id,
            expected_trip_version=body.expected_trip_version,
            day_count=body.day_count,
            locale=body.locale,
            title_by_locale=body.title_by_locale,
            days=[day.model_dump(mode="json") for day in body.days],
        )
        response.status_code = 201 if created else 200
        return result
    except ProvisionalItineraryNotFound:
        return _owner_missing()
    except ProvisionalItineraryConflict:
        return _error(409, "version_conflict")
    except ProvisionalItineraryProfileNotConfirmed:
        return _error(409, "trip_profile_not_confirmed")
    except ProvisionalItineraryInvalid:
        return _error(409, "provisional_itinerary_exceeds_confirmed_duration")
    except Exception:
        return _database_unavailable()


@router.get(
    "/trips/{trip_id}/provisional-itineraries",
    response_model=ProvisionalItineraryResponse,
)
def get_provisional_itinerary(
    trip_id: UUID,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    repository: Annotated[
        ProvisionalItineraryRepository, Depends(get_provisional_itinerary_repository)
    ],
):
    _mark_no_store(response)
    try:
        result = repository.get_latest(user_id=principal.user_id, trip_id=trip_id)
    except Exception:
        return _database_unavailable()
    return result if result is not None else _owner_missing()


@router.put(
    "/provisional-itineraries/{itinerary_id}",
    response_model=ProvisionalItineraryResponse,
)
def update_provisional_itinerary(
    itinerary_id: UUID,
    body: UpdateProvisionalItineraryRequest,
    response: Response,
    principal: Annotated[Principal, Depends(get_principal)],
    _csrf: Annotated[None, Depends(require_authenticated_csrf)],
    repository: Annotated[
        ProvisionalItineraryRepository, Depends(get_provisional_itinerary_repository)
    ],
):
    _mark_no_store(response)
    try:
        return repository.update(
            user_id=principal.user_id,
            itinerary_id=itinerary_id,
            expected_revision=body.expected_revision,
            day_count=body.day_count,
            title_by_locale=body.title_by_locale,
            days=[day.model_dump(mode="json") for day in body.days],
        )
    except ProvisionalItineraryNotFound:
        return _owner_missing()
    except ProvisionalItineraryConflict:
        return _error(409, "version_conflict")
    except ProvisionalItineraryInvalid:
        return _error(409, "provisional_itinerary_exceeds_confirmed_duration")
    except Exception:
        return _database_unavailable()

