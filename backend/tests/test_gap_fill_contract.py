"""Focused G2-B route gates that must run before any provider invocation."""

import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import Response
from fastapi.responses import JSONResponse

from app.api import traveler
from app.modules.catalog.repository import CatalogueUnavailableError
from app.modules.identity.authorization import Principal
from app.modules.trip.repository import TravelerInvalidState
from app.modules.trip.repository import TravelerConflict, TravelerNotFound


@pytest.mark.parametrize(
    ("gate_error", "expected_status", "expected_code"),
    [
        (TravelerInvalidState(), 409, "gap_fill_not_eligible"),
        (CatalogueUnavailableError(), 503, "catalogue_unavailable"),
    ],
)
def test_gap_fill_rejects_unavailable_or_ineligible_before_runtime_construction(
    monkeypatch, gate_error, expected_status, expected_code,
):
    runtime_factory_calls = 0

    def eligibility_gate(*_args, **_kwargs):
        raise gate_error

    def runtime_factory(_settings):
        nonlocal runtime_factory_calls
        runtime_factory_calls += 1
        raise AssertionError("the provider runtime must not be constructed before eligibility passes")

    monkeypatch.setattr(traveler, "_gap_fill_current_state", eligibility_gate)
    result = asyncio.run(traveler.create_gap_fill_proposal(
        itinerary_id=uuid4(),
        response=Response(),
        principal=Principal(uuid4(), uuid4()),
        _csrf=None,
        repository=object(),
        settings=object(),
        managed_route=True,
        runtime_factory=runtime_factory,
    ))

    assert isinstance(result, JSONResponse)
    assert result.status_code == expected_status
    assert expected_code.encode() in result.body
    assert runtime_factory_calls == 0


def test_unmanaged_chat_is_rejected_without_provider_runtime(monkeypatch):
    runtime_factory_calls = 0

    def runtime_factory(_settings):
        nonlocal runtime_factory_calls
        runtime_factory_calls += 1
        raise AssertionError("unmanaged Chat must not construct the provider runtime")

    def eligible_state(*_args, **_kwargs):
        return ({"stops": [], "supplemental_stops": []}, {"duration_days": 2},
                object(), {}, {}, {}, [2])

    monkeypatch.setattr(traveler, "_gap_fill_current_state", eligible_state)
    result = asyncio.run(traveler.create_gap_fill_proposal(
        itinerary_id=uuid4(),
        response=Response(),
        principal=Principal(uuid4(), uuid4()),
        _csrf=None,
        repository=object(),
        settings=object(),
        managed_route=False,
        runtime_factory=runtime_factory,
    ))
    assert isinstance(result, JSONResponse)
    assert result.status_code == 503
    assert b"managed_chat_unavailable" in result.body
    assert runtime_factory_calls == 0


def _eligibility_fixtures(*, day_count=3, occupied=(1,), context_version=7,
                          outcome_status="available", outcome_items=("dest-1",),
                          canonical_stops=()):
    user_id, trip_id, itinerary_id, recommendation_id = (uuid4() for _ in range(4))
    existing = {
        "trip_id": trip_id, "recommendation_request_id": recommendation_id,
        "day_count": day_count, "revision": 4,
        "stops": list(canonical_stops),
        "supplemental_stops": [{"day_number": day} for day in occupied],
    }
    trip = {"duration_days": day_count, "version": 7,
            "latest_recommendation_request_id": recommendation_id}
    context = {"input_snapshot": {"trip_version": context_version}}
    outcome = SimpleNamespace(status=outcome_status,
                              items=[SimpleNamespace(destination_id=item) for item in outcome_items])
    by_id = {item: SimpleNamespace(canonical_name=f"Published {item}", city_name="Shiraz")
             for item in outcome_items}
    current_ids = {item: f"recommendation-{item}" for item in outcome_items}

    class Repo:
        def itinerary(self, *_): return existing
        def trip(self, *_): return trip
        def recommendation_context(self, *_): return context

    return user_id, itinerary_id, Repo(), outcome, by_id, current_ids


@pytest.mark.parametrize(
    ("case", "expected_error"),
    [
        ("fully_covered", TravelerInvalidState),
        ("unrelated_only_catalogue", TravelerInvalidState),
        ("unresolved_requirements", TravelerInvalidState),
        ("stale_profile", TravelerConflict),
        ("withdrawn_canonical_stop", TravelerConflict),
    ],
)
def test_catalogue_and_trip_state_gates_reject_before_generation(
    monkeypatch, case, expected_error,
):
    canonical = ()
    options = {}
    if case == "fully_covered":
        options = {"day_count": 2, "occupied": (1, 2)}
    elif case == "unrelated_only_catalogue":
        options = {"outcome_status": "empty", "outcome_items": ()}
    elif case == "unresolved_requirements":
        options = {"outcome_status": "needs_confirmation", "outcome_items": ()}
    elif case == "stale_profile":
        options = {"context_version": 6}
    elif case == "withdrawn_canonical_stop":
        canonical = ({"destination_id": "withdrawn", "recommendation_id": uuid4(), "day_number": 1},)
    user_id, itinerary_id, repository, outcome, by_id, current_ids = _eligibility_fixtures(
        canonical_stops=canonical, **options,
    )
    recommendation_calls = 0

    def recommendations(*_args, **_kwargs):
        nonlocal recommendation_calls
        recommendation_calls += 1
        if case == "withdrawn_canonical_stop":
            return outcome, {}, {}, {}, {}
        return outcome, by_id, current_ids, {}, {}

    monkeypatch.setattr(traveler, "_current_recommendations", recommendations)
    if case == "catalogue_unavailable":
        def unavailable(*_args, **_kwargs):
            raise CatalogueUnavailableError
        monkeypatch.setattr(traveler, "_current_recommendations", unavailable)
    try:
        traveler._gap_fill_current_state(object(), repository, user_id, itinerary_id)
    except expected_error:
        pass
    else:
        raise AssertionError(f"{case} must fail closed")
    assert recommendation_calls <= 1


def test_catalogue_outage_and_missing_owner_are_distinct(monkeypatch):
    user_id, itinerary_id, repository, *_ = _eligibility_fixtures()
    monkeypatch.setattr(traveler, "_current_recommendations",
                        lambda *_args, **_kwargs: (_ for _ in ()).throw(CatalogueUnavailableError()))
    with pytest.raises(CatalogueUnavailableError):
        traveler._gap_fill_current_state(object(), repository, user_id, itinerary_id)

    class MissingRepo:
        def itinerary(self, *_): return None

    with pytest.raises(TravelerNotFound):
        traveler._gap_fill_current_state(object(), MissingRepo(), user_id, itinerary_id)
