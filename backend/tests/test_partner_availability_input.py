from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.api.partners import AvailabilityInput


def availability(**overrides):
    start = datetime(2026, 12, 1, 8, tzinfo=UTC)
    values = {
        "offer_id": uuid4(),
        "schedule_id": uuid4(),
        "occurrence_starts_at": start,
        "occurrence_ends_at": start + timedelta(hours=2),
        "availability_state": "limited",
        "available_count": 4,
        "observed_at": start,
        "valid_from": start,
        "valid_until": start + timedelta(days=1),
    }
    return AvailabilityInput(**(values | overrides))


def test_availability_accepts_observed_count_and_occurrence_end():
    item = availability()
    assert item.available_count == 4
    assert item.occurrence_ends_at > item.occurrence_starts_at


def test_availability_unknown_state_does_not_accept_a_count():
    with pytest.raises(ValidationError, match="unknown_availability_count_must_be_null"):
        availability(availability_state="unknown", available_count=1)


def test_availability_rejects_negative_count_and_end_before_start():
    with pytest.raises(ValidationError):
        availability(available_count=-1)
    start = datetime(2026, 12, 1, 8, tzinfo=UTC)
    with pytest.raises(ValidationError, match="availability_occurrence_end_precedes_start"):
        availability(occurrence_starts_at=start, occurrence_ends_at=start - timedelta(minutes=1))


def test_availability_state_matches_database_enum():
    assert availability(availability_state="conflicting", available_count=None).availability_state == "conflicting"
    with pytest.raises(ValidationError):
        availability(availability_state="not_applicable", available_count=None)
