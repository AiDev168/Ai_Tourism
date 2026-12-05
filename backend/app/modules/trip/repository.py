"""PostgreSQL persistence for authenticated traveler conversations and trips."""

import json
import re
from datetime import UTC, date, datetime
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from app.core.config import Settings
MAX_CONVERSATION_MESSAGES = 500


class TravelerNotFound(Exception):
    pass


class TravelerConflict(Exception):
    pass


class TravelerInvalidState(Exception):
    pass


_PROFILE_ALIASES = {
    "durationDays": ("durationDays", "duration_days"),
    "travelerCount": ("travelerCount", "traveler_count"),
    "travelDates": ("travelDates", "travel_dates"),
    "origin": ("origin",),
    "budget": ("budget",),
}


def _field_value(requirements: Mapping[str, Any], key: str) -> Any:
    """Read both extraction envelopes and the API's normalized snake-case profile."""
    for alias in _PROFILE_ALIASES.get(key, (key,)):
        if alias not in requirements:
            continue
        field = requirements[alias]
        return field.get("value") if isinstance(field, Mapping) and "value" in field else field
    return None


def _profile_columns(requirements: Mapping[str, Any]) -> dict[str, Any]:
    origin = _field_value(requirements, "origin")
    duration = _field_value(requirements, "durationDays")
    travelers = _field_value(requirements, "travelerCount")
    dates = _field_value(requirements, "travelDates")
    start_date = dates.get("start") if isinstance(dates, Mapping) else None
    end_date = dates.get("end") if isinstance(dates, Mapping) else None
    budget = _field_value(requirements, "budget")
    amount: Decimal | None = None
    currency: str | None = None
    unit: str | None = None
    raw: str | None = None
    if isinstance(budget, Mapping):
        try:
            amount = Decimal(str(budget.get("amount")))
        except (InvalidOperation, TypeError):
            amount = None
        raw_currency = budget.get("currency")
        raw_unit = str(budget.get("unit") or "").strip().casefold()
        if (
            raw_currency == "IRR"
            and amount is not None
            and amount.is_finite()
            and amount >= 0
            and raw_unit in {"rial", "toman"}
            and isinstance(budget.get("raw"), str)
            and budget["raw"].strip()
        ):
            # These legacy columns can represent only an exact amount and one
            # of two explicit denominations. Keep the entered amount unchanged;
            # richer parser forms remain losslessly available in the JSON profile.
            currency, unit = "IRR", raw_unit
            raw = budget["raw"][:240]
        else:
            amount = None
    return {
        "origin": origin if isinstance(origin, str) and origin.strip() else None,
        "duration": duration if isinstance(duration, int) and not isinstance(duration, bool) and 1 <= duration <= 365 else None,
        "travelers": travelers if isinstance(travelers, int) and not isinstance(travelers, bool) and 1 <= travelers <= 50 else None,
        "start_date": start_date,
        "end_date": end_date,
        "budget_amount": amount,
        "budget_currency": currency,
        "budget_unit": unit,
        "budget_raw": raw,
    }


def _destination_ids(requirements: Mapping[str, Any]) -> list[str]:
    values = requirements.get("destination_ids", [])
    if not isinstance(values, list):
        return []
    return [value for value in values if isinstance(value, str) and value.isdigit()][:50]


def _merge_extraction(previous: Any, latest: dict[str, Any]) -> dict[str, Any]:
    """Keep previously captured known values when a clarification parse omits them."""
    if not isinstance(previous, Mapping):
        return latest
    merged = dict(previous)
    # The initial request snapshot carries spans relative to its own text.
    # After a later client-parsed follow-up, retaining that nested v1 snapshot
    # makes restore prefer stale values over the newly merged fields. The
    # original request and each correction remain in their immutable message
    # metadata; let the current merged profile be read from the top-level
    # values until the next server-issued v1 snapshot exists.
    if "requirements_v1" in merged and "requirements_v1" not in latest:
        merged.pop("requirements_v1", None)
    for key, new_value in latest.items():
        old_value = merged.get(key)
        if isinstance(old_value, Mapping) and isinstance(new_value, Mapping) and "value" in new_value:
            # An explicitly ambiguous correction must not silently restore
            # an earlier value (e.g. "five or six days" after "three days").
            # Only genuinely unknown/omitted fields retain prior evidence.
            if (
                new_value.get("value") is None
                and old_value.get("value") is not None
                and new_value.get("status") != "ambiguous"
            ):
                merged[key] = dict(old_value)
            else:
                merged[key] = dict(new_value)
        else:
            merged[key] = new_value
    return merged


def _public_conversation_message(row: Mapping[str, Any]) -> dict[str, Any]:
    """Expose only bounded, non-authoritative AI suggestions to the owner.

    Raw message metadata may include internal flags. Never return it via the
    conversation API, and never interpret a candidate as confirmed trip data.
    """
    message = dict(row)
    metadata = message.pop("metadata", None)
    candidate: dict[str, str | int] = {}
    if message.get("role") == "assistant" and isinstance(metadata, Mapping):
        raw = metadata.get("requirements_candidate")
        if isinstance(raw, Mapping):
            # Current assistant turns store the shared typed interpretation
            # contract. Validate the whole bounded payload before returning it
            # in history; malformed or oversized legacy metadata is dropped.
            if raw.get("contract_version") == "trip-requirements-v1":
                try:
                    from app.modules.trip.requirements_interpretation import TripRequirementsV1

                    validated = TripRequirementsV1.model_validate(raw)
                    public_candidate = validated.model_dump(mode="json")
                    if len(json.dumps(public_candidate, ensure_ascii=False)) <= 16_000:
                        message["candidate_requirements"] = public_candidate
                        return message
                except (ValueError, TypeError):
                    pass
            name = raw.get("destination")
            if (isinstance(name, str) and 0 < len(name.strip()) <= 100
                    and "\\" not in name
                    and not any(ord(char) < 32 or ord(char) == 127 for char in name)):
                candidate["destination"] = name.strip()
            days = raw.get("duration_days")
            if type(days) is int and 1 <= days <= 365:
                candidate["duration_days"] = days
            origin = raw.get("origin")
            if (isinstance(origin, str) and 0 < len(origin.strip()) <= 100
                    and "\\" not in origin
                    and not any(ord(char) < 32 or ord(char) == 127 for char in origin)):
                candidate["origin"] = origin.strip()
            travelers = raw.get("traveler_count")
            if type(travelers) is int and 1 <= travelers <= 50:
                candidate["traveler_count"] = travelers
            for key, limit in (("budget_text", 100), ("interest", 100)):
                item = raw.get(key)
                if (isinstance(item, str) and 0 < len(item.strip()) <= limit
                        and "\\" not in item
                        and not any(ord(char) < 32 or ord(char) == 127 for char in item)):
                    if key != "budget_text" or (
                        re.search(r"\d", item)
                        and re.search(r"تومان|ریال|ريال|toman|rial|IRR|USD|دلار|دولار|AED|درهم", item, re.I)
                    ):
                        candidate[key] = item.strip()
            start, end = raw.get("travel_start"), raw.get("travel_end")
            if (isinstance(start, str) and isinstance(end, str)
                    and re.fullmatch(r"\d{4}-\d{2}-\d{2}", start)
                    and re.fullmatch(r"\d{4}-\d{2}-\d{2}", end)):
                try:
                    if date.fromisoformat(start) <= date.fromisoformat(end):
                        candidate["travel_start"] = start
                        candidate["travel_end"] = end
                except ValueError:
                    pass
    message["candidate_requirements"] = candidate
    return message


class TravelerRepository:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    @contextmanager
    def connection(self) -> Iterator[psycopg.Connection[Any]]:
        with psycopg.connect(
            host=self.settings.database_host,
            port=self.settings.database_port,
            dbname=self.settings.database_name,
            user=self.settings.database_user,
            password=self.settings.database_password.get_secret_value(),
            connect_timeout=self.settings.database_connect_timeout_seconds,
            application_name="ai-tourism-traveler-api",
            row_factory=dict_row,
        ) as connection:
            yield connection

    def create_conversation(
        self,
        *,
        user_id: UUID,
        locale: str,
        request_text: str,
        extracted_requirements: dict[str, Any],
        confirmed_requirements: dict[str, Any],
        destination_ids: list[str],
        idempotency_key: str,
    ) -> tuple[UUID, UUID, UUID, bool]:
        # Parser/resolver results are not traveler-confirmed until the explicit
        # profile-confirmation operation. Ignore client-supplied initial values.
        initial_confirmed: dict[str, Any] = {}
        profile = _profile_columns(extracted_requirements)
        with self.connection() as conn, conn.transaction():
            prior = conn.execute(
                """SELECT conversation_id,language_code FROM conversation.conversations
                   WHERE user_id=%s AND create_idempotency_key=%s""",
                (user_id, idempotency_key),
            ).fetchone()
            if prior:
                trip = conn.execute(
                    """SELECT trip_id FROM travel.trips
                       WHERE conversation_id=%s AND user_id=%s ORDER BY created_at, trip_id LIMIT 1""",
                    (prior["conversation_id"], user_id),
                ).fetchone()
                if not trip:
                    raise TravelerConflict
                msg = conn.execute(
                    """SELECT message_id,content,metadata FROM conversation.messages
                       WHERE conversation_id=%s AND trip_id=%s AND role='user'
                       ORDER BY created_at, message_id LIMIT 1""",
                    (prior["conversation_id"], trip["trip_id"]),
                ).fetchone()
                if not msg:
                    raise TravelerConflict
                stored_payload = msg["metadata"] or {}
                if (
                    prior["language_code"] != locale
                    or msg["content"] != request_text
                    or stored_payload.get("extracted_requirements") != extracted_requirements
                    or stored_payload.get("confirmed_requirements") != initial_confirmed
                ):
                    raise TravelerConflict
                return prior["conversation_id"], trip["trip_id"], msg["message_id"], False

            conversation_id, trip_id, message_id = uuid4(), uuid4(), uuid4()
            conn.execute(
                """INSERT INTO conversation.conversations
                   (conversation_id,user_id,channel,language_code,conversation_status,
                    structured_context,is_synthetic,create_idempotency_key)
                   VALUES (%s,%s,'pwa',%s,'active',%s,FALSE,%s)""",
                (conversation_id, user_id, locale, Jsonb({}), idempotency_key),
            )
            conn.execute(
                """INSERT INTO travel.trips
                   (trip_id,user_id,conversation_id,create_idempotency_key,origin_text,start_date,end_date,duration_days,
                    budget_amount_original,budget_currency_iso,budget_unit,budget_raw_text,
                    traveler_count,extracted_requirements,confirmed_requirements,is_synthetic)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,FALSE)""",
                (
                    trip_id, user_id, conversation_id, idempotency_key, profile["origin"], profile["start_date"],
                    profile["end_date"], profile["duration"], profile["budget_amount"],
                    profile["budget_currency"], profile["budget_unit"], profile["budget_raw"],
                    profile["travelers"], Jsonb(extracted_requirements), Jsonb(initial_confirmed),
                ),
            )
            conn.execute(
                """INSERT INTO conversation.messages
                   (message_id,conversation_id,trip_id,role,content,message_type,metadata,is_synthetic)
                   VALUES (%s,%s,%s,'user',%s,'text',%s,FALSE)""",
                (
                    message_id, conversation_id, trip_id, request_text,
                    Jsonb({
                        "locale": locale,
                        "extracted_requirements": extracted_requirements,
                        "confirmed_requirements": initial_confirmed,
                    }),
                ),
            )
            conn.execute(
                """UPDATE conversation.conversations SET last_message_at=NOW(), updated_at=NOW()
                   WHERE conversation_id=%s""",
                (conversation_id,),
            )
            return conversation_id, trip_id, message_id, True

    def create_trip_in_conversation(
        self,
        *,
        user_id: UUID,
        conversation_id: UUID,
        locale: str,
        request_text: str,
        extracted_requirements: dict[str, Any],
        confirmed_requirements: dict[str, Any],
        destination_ids: list[str],
        idempotency_key: str,
    ) -> tuple[UUID, UUID, UUID, bool]:
        # A new draft remains unconfirmed even if a client submits parsed IDs
        # or fields here. Confirmation is recorded only by confirm_trip_profile.
        initial_confirmed: dict[str, Any] = {}
        profile = _profile_columns(extracted_requirements)
        with self.connection() as conn, conn.transaction():
            conversation = conn.execute(
                """SELECT conversation_id,language_code FROM conversation.conversations
                   WHERE conversation_id=%s AND user_id=%s AND conversation_status='active' FOR UPDATE""",
                (conversation_id, user_id),
            ).fetchone()
            if not conversation:
                raise TravelerNotFound
            existing = conn.execute(
                """SELECT trip_id FROM travel.trips
                   WHERE user_id=%s AND create_idempotency_key=%s""",
                (user_id, idempotency_key),
            ).fetchone()
            if existing:
                message = conn.execute(
                    """SELECT m.message_id,m.content,m.metadata,t.conversation_id
                       FROM conversation.messages m JOIN travel.trips t USING(trip_id)
                       WHERE m.trip_id=%s AND m.role='user' ORDER BY m.created_at,m.message_id LIMIT 1""",
                    (existing["trip_id"],),
                ).fetchone()
                metadata = (message["metadata"] or {}) if message else {}
                if (
                    message is None
                    or message["conversation_id"] != conversation_id
                    or conversation["language_code"] != locale
                    or message["content"] != request_text
                    or metadata.get("extracted_requirements") != extracted_requirements
                    or metadata.get("confirmed_requirements") != initial_confirmed
                ):
                    raise TravelerConflict
                return conversation_id, existing["trip_id"], message["message_id"], False
            trip_id, message_id = uuid4(), uuid4()
            conn.execute(
                """INSERT INTO travel.trips
                   (trip_id,user_id,conversation_id,create_idempotency_key,origin_text,start_date,
                    end_date,duration_days,budget_amount_original,budget_currency_iso,budget_unit,
                    budget_raw_text,traveler_count,extracted_requirements,confirmed_requirements,is_synthetic)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,FALSE)""",
                (
                    trip_id, user_id, conversation_id, idempotency_key, profile["origin"],
                    profile["start_date"], profile["end_date"], profile["duration"],
                    profile["budget_amount"], profile["budget_currency"], profile["budget_unit"],
                    profile["budget_raw"], profile["travelers"], Jsonb(extracted_requirements),
                    Jsonb(initial_confirmed),
                ),
            )
            conn.execute(
                """INSERT INTO conversation.messages
                   (message_id,conversation_id,trip_id,role,content,message_type,metadata,is_synthetic)
                   VALUES (%s,%s,%s,'user',%s,'text',%s,FALSE)""",
                (
                    message_id, conversation_id, trip_id, request_text,
                    Jsonb({"locale": locale, "extracted_requirements": extracted_requirements,
                           "confirmed_requirements": initial_confirmed}),
                ),
            )
            conn.execute(
                "UPDATE conversation.conversations SET version=version+1,updated_at=NOW(),last_message_at=NOW() WHERE conversation_id=%s",
                (conversation_id,),
            )
            return conversation_id, trip_id, message_id, True

    def append_message(
        self,
        *,
        user_id: UUID,
        conversation_id: UUID,
        trip_id: UUID,
        content: str,
        extracted_requirements: dict[str, Any] | None,
        idempotency_key: str,
        expected_version: int,
        replace_previous_request: bool,
    ) -> tuple[UUID, bool]:
        with self.connection() as conn, conn.transaction():
            conversation = conn.execute(
                """SELECT conversation_id,version FROM conversation.conversations
                   WHERE conversation_id=%s AND user_id=%s FOR UPDATE""",
                (conversation_id, user_id),
            ).fetchone()
            if not conversation:
                raise TravelerNotFound
            existing = conn.execute(
                """SELECT message_id,trip_id,content,metadata FROM conversation.messages
                   WHERE conversation_id=%s AND idempotency_key=%s""",
                (conversation_id, idempotency_key),
            ).fetchone()
            if existing:
                stored_payload = existing["metadata"] or {}
                if (
                    existing["trip_id"] != trip_id
                    or existing["content"] != content
                    or stored_payload.get("extracted_requirements") != extracted_requirements
                    or stored_payload.get("replace_previous_request", False) != replace_previous_request
                ):
                    raise TravelerConflict
                return existing["message_id"], False
            if conversation["version"] != expected_version:
                raise TravelerConflict
            trip = conn.execute(
                """SELECT trip_id FROM travel.trips WHERE trip_id=%s AND conversation_id=%s
                   AND user_id=%s FOR UPDATE""",
                (trip_id, conversation_id, user_id),
            ).fetchone()
            if not trip:
                raise TravelerNotFound
            count = conn.execute(
                "SELECT COUNT(*) AS n FROM conversation.messages WHERE conversation_id=%s",
                (conversation_id,),
            ).fetchone()["n"]
            if count >= MAX_CONVERSATION_MESSAGES:
                raise TravelerInvalidState
            message_id = uuid4()
            conn.execute(
                """INSERT INTO conversation.messages
                   (message_id,conversation_id,trip_id,role,content,message_type,metadata,
                    idempotency_key,is_synthetic)
                   VALUES (%s,%s,%s,'user',%s,'text',%s,%s,FALSE)""",
                (
                    message_id, conversation_id, trip_id, content,
                    Jsonb({"extracted_requirements": extracted_requirements,
                           "replace_previous_request": replace_previous_request}), idempotency_key,
                ),
            )
            profile = None
            if extracted_requirements is not None:
                previous_requirements = conn.execute(
                    "SELECT extracted_requirements FROM travel.trips WHERE trip_id=%s",
                    (trip_id,),
                ).fetchone()["extracted_requirements"] or {}
                merged = (
                    extracted_requirements
                    if replace_previous_request
                    else _merge_extraction(previous_requirements, extracted_requirements)
                )
                conn.execute(
                    """UPDATE travel.trips SET extracted_requirements=%s,
                       confirmed_requirements='{}'::jsonb
                       WHERE trip_id=%s AND user_id=%s""",
                    (Jsonb(merged), trip_id, user_id),
                )
                profile = _profile_columns(merged)
            # Any new turn invalidates the reviewed profile and prior version-bound runs.
            if profile is not None:
                conn.execute(
                    """UPDATE travel.trips SET confirmed_requirements='{}'::jsonb,
                       origin_text=%s,start_date=%s,end_date=%s,duration_days=%s,
                       traveler_count=%s,budget_amount_original=%s,budget_currency_iso=%s,
                       budget_unit=%s,budget_raw_text=%s,version=version+1,updated_at=NOW()
                       WHERE trip_id=%s AND user_id=%s""",
                    (
                        profile["origin"], profile["start_date"], profile["end_date"],
                        profile["duration"], profile["travelers"], profile["budget_amount"],
                        profile["budget_currency"], profile["budget_unit"], profile["budget_raw"],
                        trip_id, user_id,
                    ),
                )
            else:
                conn.execute(
                    """UPDATE travel.trips SET confirmed_requirements='{}'::jsonb,
                       version=version+1,updated_at=NOW() WHERE trip_id=%s AND user_id=%s""",
                    (trip_id, user_id),
                )
            conn.execute(
                """UPDATE conversation.conversations SET last_message_at=NOW(),
                   updated_at=NOW(),version=version+1 WHERE conversation_id=%s""",
                (conversation_id,),
            )
            return message_id, True

    def confirm_trip_profile(
        self,
        *,
        user_id: UUID,
        trip_id: UUID,
        expected_version: int,
        confirmed_requirements: dict[str, Any],
        destination_ids: list[str],
        requirement_consent: dict[str, Any] | None = None,
    ) -> None:
        requirements = dict(confirmed_requirements)
        requirements["destination_ids"] = destination_ids
        profile = _profile_columns(requirements)
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            row = conn.execute(
                "SELECT version,conversation_id,trip_title,is_synthetic FROM travel.trips WHERE trip_id=%s AND user_id=%s FOR UPDATE",
                (trip_id, user_id),
            ).fetchone()
            if not row:
                raise TravelerNotFound
            if row["version"] != expected_version:
                raise TravelerConflict
            if requirement_consent is not None:
                # Consent is submitted only alongside the authenticated,
                # version-checked profile confirmation. Bind it server-side
                # to the version produced by this update; clients cannot
                # choose or forge the version identifier.
                requirements["requirement_consent"] = {
                    **requirement_consent,
                    "profile_version": expected_version + 1,
                }
            if row["is_synthetic"]:
                # Synthetic travelers may plan in isolated acceptance, but no
                # synthetic trip can produce a shareable/revision snapshot.
                requirements["is_synthetic"] = True
            requirements["requirements_revision"] = expected_version + 1
            provenance = requirements.get("field_provenance")
            if not isinstance(provenance, dict):
                provenance = {}
            for key in (
                "destinations", "duration_days", "origin", "travel_dates", "traveler_count",
                "budget", "interests", "soft_preferences", "constraints", "accessibility",
                "travel_difficulty", "weather_preferences", "local_cuisine",
            ):
                provenance.setdefault(key, "correction" if key in {"destinations", "duration_days", "origin"} else "traveler")
            requirements["field_provenance"] = provenance
            destination_names = requirements.get("destinations")
            trip_title = " → ".join(
                item.strip() for item in destination_names
                if isinstance(item, str) and item.strip()
            ) if isinstance(destination_names, list) else ""
            revision = conn.execute(
                "SELECT COALESCE(MAX(revision_number),0)+1 AS value FROM travel.trip_requirement_revisions WHERE trip_id=%s",
                (trip_id,),
            ).fetchone()["value"]
            conn.execute(
                """UPDATE travel.trips SET confirmed_requirements=%s,
                   trip_title=COALESCE(NULLIF(%s,''),trip_title),
                   origin_text=%s,start_date=%s,end_date=%s,duration_days=%s,
                   traveler_count=%s,budget_amount_original=%s,budget_currency_iso=%s,
                   budget_unit=%s,budget_raw_text=%s,version=version+1,updated_at=NOW()
                   WHERE trip_id=%s AND user_id=%s""",
                (
                    Jsonb(requirements), trip_title, profile["origin"], profile["start_date"],
                    profile["end_date"], profile["duration"], profile["travelers"],
                    profile["budget_amount"], profile["budget_currency"], profile["budget_unit"],
                    profile["budget_raw"], trip_id, user_id,
                ),
            )
            conn.execute(
                """UPDATE conversation.conversations
                   SET structured_context=jsonb_set(COALESCE(structured_context,'{}'::jsonb),%s,%s::jsonb,true),
                       updated_at=NOW()
                   WHERE conversation_id=%s AND user_id=%s""",
                (["confirmed_trip_profiles", str(trip_id)], Jsonb(requirements), row["conversation_id"], user_id),
            )
            conn.execute(
                """UPDATE conversation.messages
                   SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                       'confirmed_requirements',%s::jsonb,'requirements_revision',%s)
                   WHERE message_id=(SELECT message_id FROM conversation.messages
                       WHERE trip_id=%s AND role='user' ORDER BY created_at,message_id LIMIT 1)""",
                (Jsonb(requirements), expected_version + 1, trip_id),
            )
            conn.execute(
                """INSERT INTO travel.trip_requirement_revisions
                   (trip_id,user_id,revision_number,trip_version,requirement_snapshot,is_synthetic)
                   VALUES (%s,%s,%s,%s,%s,%s)""",
                (trip_id,user_id,revision,expected_version+1,Jsonb(requirements),bool(row["is_synthetic"])),
            )

    def conversation(self, user_id: UUID, conversation_id: UUID) -> dict[str, Any] | None:
        with self.connection() as conn:
            return self._conversation(conn, user_id, conversation_id)

    def _conversation(
        self, conn: psycopg.Connection[Any], user_id: UUID, conversation_id: UUID
    ) -> dict[str, Any] | None:
        row = conn.execute(
            """SELECT conversation_id,language_code,version,started_at,updated_at,last_message_at
               FROM conversation.conversations WHERE conversation_id=%s AND user_id=%s""",
            (conversation_id, user_id),
        ).fetchone()
        if not row:
            return None
        trips = conn.execute(
            """SELECT t.*, c.language_code FROM travel.trips t
               JOIN conversation.conversations c USING (conversation_id)
               WHERE t.conversation_id=%s AND t.user_id=%s ORDER BY t.created_at,t.trip_id""",
            (conversation_id, user_id),
        ).fetchall()
        trip_values = [self._trip_response(conn, trip) for trip in trips]
        messages = conn.execute(
            """SELECT message_id,conversation_id,trip_id,role,content,created_at,metadata
               FROM conversation.messages WHERE conversation_id=%s
               ORDER BY created_at,message_id LIMIT %s""",
            (conversation_id, MAX_CONVERSATION_MESSAGES),
        ).fetchall()
        return {
            "conversation_id": row["conversation_id"],
            "locale": self._locale(row["language_code"]),
            "version": row["version"],
            "started_at": row["started_at"],
            "updated_at": row["updated_at"],
            "last_message_at": row["last_message_at"],
            "trips": trip_values,
            "messages": [_public_conversation_message(message) for message in messages],
        }

    def list_conversations(
        self, user_id: UUID, limit: int, cursor: UUID | None
    ) -> tuple[list[dict[str, Any]], UUID | None]:
        with self.connection() as conn:
            if cursor:
                cursor_row = conn.execute(
                    """SELECT started_at FROM conversation.conversations
                       WHERE conversation_id=%s AND user_id=%s""",
                    (cursor, user_id),
                ).fetchone()
                if not cursor_row:
                    raise TravelerNotFound
                rows = conn.execute(
                    """SELECT conversation_id,language_code,version,started_at,updated_at,last_message_at
                       FROM conversation.conversations WHERE user_id=%s
                         AND (started_at,conversation_id)<(%s,%s)
                       ORDER BY started_at DESC,conversation_id DESC LIMIT %s""",
                    (user_id, cursor_row["started_at"], cursor, limit + 1),
                ).fetchall()
            else:
                rows = conn.execute(
                    """SELECT conversation_id,language_code,version,started_at,updated_at,last_message_at
                       FROM conversation.conversations WHERE user_id=%s
                       ORDER BY started_at DESC,conversation_id DESC LIMIT %s""",
                    (user_id, limit + 1),
                ).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            items = []
            for row in rows:
                trips = conn.execute(
                    """SELECT t.*,c.language_code FROM travel.trips t
                       JOIN conversation.conversations c USING(conversation_id)
                       WHERE t.conversation_id=%s AND t.user_id=%s
                       ORDER BY t.created_at,t.trip_id""",
                    (row["conversation_id"], user_id),
                ).fetchall()
                items.append({
                    "conversation_id": row["conversation_id"],
                    "locale": self._locale(row["language_code"]),
                    "version": row["version"],
                    "started_at": row["started_at"],
                    "updated_at": row["updated_at"],
                    "last_message_at": row["last_message_at"],
                    "trips": [self._trip_response(conn, trip) for trip in trips],
                })
            next_cursor = rows[-1]["conversation_id"] if has_more and rows else None
            return items, next_cursor

    def trip(self, user_id: UUID, trip_id: UUID) -> dict[str, Any] | None:
        with self.connection() as conn:
            row = conn.execute(
                """SELECT t.*,c.language_code FROM travel.trips t
                   LEFT JOIN conversation.conversations c USING(conversation_id)
                   WHERE t.trip_id=%s AND t.user_id=%s""",
                (trip_id, user_id),
            ).fetchone()
            return self._trip_response(conn, row) if row else None

    def _trip_response(self, conn: psycopg.Connection[Any], row: Mapping[str, Any]) -> dict[str, Any]:
        original = conn.execute(
            """SELECT content FROM conversation.messages WHERE trip_id=%s AND role='user'
               ORDER BY created_at,message_id LIMIT 1""",
            (row["trip_id"],),
        ).fetchone()
        extracted = row.get("extracted_requirements") or {}
        confirmed = row.get("confirmed_requirements") or {}
        latest_request = conn.execute(
            """SELECT recommendation_request_id,input_snapshot FROM recommendation.recommendation_requests
               WHERE trip_id=%s AND request_status='completed'
               ORDER BY created_at DESC,recommendation_request_id DESC LIMIT 1""",
            (row["trip_id"],),
        ).fetchone()
        latest_request_id = None
        if latest_request and (latest_request["input_snapshot"] or {}).get("trip_version") == row["version"]:
            latest_request_id = latest_request["recommendation_request_id"]
        latest_itinerary = None
        if latest_request_id:
            latest_itinerary_row = conn.execute(
                """SELECT itinerary_id FROM travel.itineraries WHERE trip_id=%s
                   AND recommendation_request_id=%s ORDER BY created_at DESC,version DESC LIMIT 1""",
                (row["trip_id"], latest_request_id),
            ).fetchone()
            latest_itinerary = latest_itinerary_row["itinerary_id"] if latest_itinerary_row else None
        return {
            "trip_id": row["trip_id"],
            "conversation_id": row["conversation_id"],
            "version": row["version"],
            "locale": self._locale(row.get("language_code")),
            "original_request": original["content"] if original else "",
            "extracted_requirements": extracted,
            "confirmed_requirements": confirmed,
            "destination_ids": _destination_ids(confirmed),
            "duration_days": row["duration_days"],
            "traveler_count": row["traveler_count"],
            "budget_amount_original": str(row["budget_amount_original"]) if row["budget_amount_original"] is not None else None,
            "budget_currency_iso": row["budget_currency_iso"].strip() if row["budget_currency_iso"] else None,
            "budget_unit": row["budget_unit"],
            "latest_recommendation_request_id": latest_request_id,
            "latest_itinerary_id": latest_itinerary,
            "trip_status": row["trip_status"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _locale(value: Any) -> str:
        return value if value in {"fa-IR", "en-US", "ar"} else "fa-IR"

    def delete_trip(self, user_id: UUID, trip_id: UUID) -> UUID | None:
        with self.connection() as conn, conn.transaction():
            row = conn.execute(
                "DELETE FROM travel.trips WHERE trip_id=%s AND user_id=%s RETURNING conversation_id",
                (trip_id, user_id),
            ).fetchone()
            if not row:
                return None
            conversation_id = row["conversation_id"]
            if conversation_id:
                remaining = conn.execute(
                    "SELECT 1 FROM travel.trips WHERE conversation_id=%s AND user_id=%s LIMIT 1",
                    (conversation_id, user_id),
                ).fetchone()
                if not remaining:
                    conn.execute(
                        "DELETE FROM conversation.conversations WHERE conversation_id=%s AND user_id=%s",
                        (conversation_id, user_id),
                    )
            return conversation_id

    def delete_conversation(self, user_id: UUID, conversation_id: UUID) -> bool:
        with self.connection() as conn, conn.transaction():
            row = conn.execute(
                "DELETE FROM conversation.conversations WHERE conversation_id=%s AND user_id=%s RETURNING conversation_id",
                (conversation_id, user_id),
            ).fetchone()
            return row is not None

    def delete_account_data(self, user_id: UUID) -> bool:
        """Delete text-bearing feedback then cascade all owner-linked product data."""
        with self.connection() as conn, conn.transaction():
            exists = conn.execute(
                "SELECT 1 FROM identity.users WHERE user_id=%s AND account_status='active' AND is_synthetic=FALSE FOR UPDATE",
                (user_id,),
            ).fetchone()
            if not exists:
                return False
            owned_phones = conn.execute(
                """SELECT phone_e164 FROM identity.users WHERE user_id=%s
                   UNION SELECT phone_e164 FROM identity.verified_phones WHERE user_id=%s""",
                (user_id, user_id),
            ).fetchall()
            phone_numbers = sorted({row["phone_e164"] for row in owned_phones})
            conn.execute(
                """DELETE FROM operations.feedback WHERE user_id=%s
                   OR conversation_id IN (SELECT conversation_id FROM conversation.conversations WHERE user_id=%s)
                   OR trip_id IN (SELECT trip_id FROM travel.trips WHERE user_id=%s)
                   OR recommendation_id IN (
                       SELECT r.recommendation_id
                       FROM recommendation.recommendations r
                       JOIN recommendation.recommendation_requests q USING(recommendation_request_id)
                       JOIN travel.trips t USING(trip_id)
                       WHERE t.user_id=%s
                   )""",
                (user_id, user_id, user_id, user_id),
            )
            conn.execute(
                """DELETE FROM integration.outbound_clicks WHERE user_id=%s
                   OR trip_id IN (SELECT trip_id FROM travel.trips WHERE user_id=%s)
                   OR recommendation_id IN (
                       SELECT r.recommendation_id
                       FROM recommendation.recommendations r
                       JOIN recommendation.recommendation_requests q USING(recommendation_request_id)
                       JOIN travel.trips t USING(trip_id)
                       WHERE t.user_id=%s
                   )""",
                (user_id, user_id, user_id),
            )
            conn.execute("DELETE FROM identity.users WHERE user_id=%s", (user_id,))
            if phone_numbers:
                # OTP challenges contain the canonical phone and deliberately
                # have no account FK; erase them in the same account-deletion
                # transaction without logging or returning the phone values.
                conn.execute(
                    "DELETE FROM identity.otp_challenges WHERE phone_e164 = ANY(%s::text[])",
                    (phone_numbers,),
                )
            return True

    def create_recommendation_run(
        self,
        *,
        user_id: UUID,
        trip_id: UUID,
        expected_trip_version: int,
        outcome: Any,
        selected_destination_ids: list[str],
        retrieval_evidence_by_destination: dict[str, list[dict[str, Any]]] | None = None,
        retrieval_status_by_destination: dict[str, str] | None = None,
    ) -> tuple[UUID, int]:
        with self.connection() as conn, conn.transaction():
            trip = conn.execute(
                """SELECT trip_id,conversation_id,version,confirmed_requirements FROM travel.trips
                   WHERE trip_id=%s AND user_id=%s FOR UPDATE""",
                (trip_id, user_id),
            ).fetchone()
            if not trip:
                raise TravelerNotFound
            if trip["version"] != expected_trip_version:
                raise TravelerConflict
            snapshot = {
                "trip_version": trip["version"],
                "confirmed_requirements": trip["confirmed_requirements"] or {},
                "requirement_consent": (trip["confirmed_requirements"] or {}).get("requirement_consent"),
                "selected_destination_ids": selected_destination_ids,
                "outcome_status": outcome.status,
                "reason_code": outcome.reason_code,
                "unresolved_fields": list(outcome.unresolved_fields),
                "requirement_assessments": [
                    assessment.model_dump(mode="json")
                    for assessment in outcome.requirement_assessments
                ],
                "waived_fields": list(outcome.waived_fields),
                "not_evaluated_fields": list(outcome.not_evaluated_fields),
                "algorithm_version": outcome.algorithm_version,
                "retrieval_version": outcome.retrieval_version,
                # Mapped owner evidence is an immutable display snapshot. It
                # never participates in eligibility, ranking or itinerary stops.
                "retrieval_evidence_by_destination": retrieval_evidence_by_destination or {},
                "retrieval_status_by_destination": retrieval_status_by_destination or {},
            }
            request_id = uuid4()
            conn.execute(
                """INSERT INTO recommendation.recommendation_requests
                   (recommendation_request_id,trip_id,conversation_id,algorithm_version,
                    retrieval_version,input_snapshot,request_status,is_synthetic,completed_at)
                   VALUES (%s,%s,%s,%s,%s,%s,'completed',FALSE,NOW())""",
                (
                    request_id,
                    trip_id,
                    trip["conversation_id"],
                    outcome.algorithm_version,
                    outcome.retrieval_version,
                    Jsonb(snapshot),
                ),
            )
            for item in outcome.items:
                rec_id = uuid4()
                evidence = [source.model_dump(mode="json") for source in item.evidence]
                explanation = _EXPLANATIONS.get(item.explanation_key, _EXPLANATIONS["explicit_destination_match"])
                conn.execute(
                    """INSERT INTO recommendation.recommendations
                       (recommendation_id,recommendation_request_id,destination_id,rank,final_score,
                        confidence,explanation_fa,warnings,is_synthetic,evidence,explanation_by_locale)
                       VALUES (%s,%s,%s,%s,%s,NULL,%s,%s,FALSE,%s,%s)""",
                    (
                        rec_id, request_id, int(item.destination_id), item.rank, item.final_score,
                        explanation["fa-IR"], Jsonb(item.warnings), Jsonb(evidence), Jsonb(explanation),
                    ),
                )
                for component in item.score_components:
                    conn.execute(
                        """INSERT INTO recommendation.recommendation_score_components
                           (recommendation_id,component_key,raw_score,normalized_score,weight,
                            weighted_score,component_reason,is_synthetic)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,FALSE)""",
                        (
                            rec_id,
                            component.component_key,
                            component.raw_score,
                            component.raw_score,
                            component.weight,
                            component.weighted_score,
                            json.dumps(component.matched_terms, ensure_ascii=False, separators=(",", ":")),
                        ),
                    )
            return request_id, trip["version"]

    def recommendation_context(
        self, user_id: UUID, trip_id: UUID, request_id: UUID
    ) -> dict[str, Any] | None:
        with self.connection() as conn:
            request = conn.execute(
                """SELECT r.recommendation_request_id,r.trip_id,r.algorithm_version,r.input_snapshot,
                          r.request_status,t.conversation_id,t.version AS current_trip_version,
                          t.confirmed_requirements,t.user_id
                   FROM recommendation.recommendation_requests r
                   JOIN travel.trips t USING(trip_id)
                   WHERE r.recommendation_request_id=%s AND r.trip_id=%s AND t.user_id=%s""",
                (request_id, trip_id, user_id),
            ).fetchone()
            if not request or request["request_status"] != "completed":
                return None
            if (request["input_snapshot"] or {}).get("trip_version") != request["current_trip_version"]:
                return None
            rows = conn.execute(
                """SELECT recommendation_id,destination_id,rank,final_score,explanation_fa,
                          explanation_by_locale,warnings,evidence FROM recommendation.recommendations
                   WHERE recommendation_request_id=%s ORDER BY rank""",
                (request_id,),
            ).fetchall()
            score_rows = conn.execute(
                """SELECT c.recommendation_id,c.component_key,c.raw_score,c.weight,c.weighted_score,
                          c.component_reason
                   FROM recommendation.recommendation_score_components c
                   JOIN recommendation.recommendations r USING(recommendation_id)
                   WHERE r.recommendation_request_id=%s AND c.is_synthetic=FALSE
                   ORDER BY r.rank,c.component_key""",
                (request_id,),
            ).fetchall()
            scores_by_recommendation: dict[UUID, list[dict[str, Any]]] = {}
            for score in score_rows:
                try:
                    matched_terms = json.loads(score["component_reason"] or "[]")
                except (TypeError, ValueError):
                    matched_terms = []
                if not isinstance(matched_terms, list) or any(not isinstance(term, str) for term in matched_terms):
                    matched_terms = []
                scores_by_recommendation.setdefault(score["recommendation_id"], []).append({
                    "component_key": score["component_key"],
                    "raw_score": float(score["raw_score"] or 0),
                    "weight": float(score["weight"] or 0),
                    "weighted_score": float(score["weighted_score"] or 0),
                    "matched_terms": matched_terms,
                })
            rows = [
                {**row, "score_components": scores_by_recommendation.get(row["recommendation_id"], [])}
                for row in rows
            ]
            return {**request, "items": rows}

    def create_itinerary(
        self,
        *,
        user_id: UUID,
        trip_id: UUID,
        recommendation_request_id: UUID,
        day_count: int,
        title_by_locale: dict[str, str],
        stops: list[dict[str, Any]],
        source_snapshots: dict[str, dict[str, Any]] | None = None,
    ) -> UUID:
        with self.connection() as conn, conn.transaction():
            trip = conn.execute(
                "SELECT trip_id,version FROM travel.trips WHERE trip_id=%s AND user_id=%s FOR UPDATE",
                (trip_id, user_id),
            ).fetchone()
            request = conn.execute(
                """SELECT recommendation_request_id,input_snapshot FROM recommendation.recommendation_requests
                   WHERE recommendation_request_id=%s AND trip_id=%s AND request_status='completed'""",
                (recommendation_request_id, trip_id),
            ).fetchone()
            if not trip or not request:
                raise TravelerNotFound
            if (request["input_snapshot"] or {}).get("trip_version") != trip["version"]:
                raise TravelerConflict
            if not stops:
                raise TravelerInvalidState
            recommendation_ids = [stop["recommendation_id"] for stop in stops]
            valid_ids = conn.execute(
                """SELECT recommendation_id FROM recommendation.recommendations
                   WHERE recommendation_request_id=%s AND recommendation_id=ANY(%s)""",
                (recommendation_request_id, recommendation_ids),
            ).fetchall()
            if len(valid_ids) != len(recommendation_ids):
                raise TravelerInvalidState
            itinerary_id = uuid4()
            version = conn.execute(
                "SELECT COALESCE(MAX(version),0)+1 AS v FROM travel.itineraries WHERE trip_id=%s",
                (trip_id,),
            ).fetchone()["v"]
            conn.execute(
                """INSERT INTO travel.itineraries
                   (itinerary_id,trip_id,recommendation_request_id,version,revision,title,day_count,
                    title_by_locale,itinerary_status,is_synthetic)
                   VALUES (%s,%s,%s,%s,1,%s,%s,%s,'draft',FALSE)""",
                (
                    itinerary_id, trip_id, recommendation_request_id, version,
                    next(iter(title_by_locale.values()), "Trip plan"), day_count, Jsonb(title_by_locale),
                ),
            )
            self._insert_stops(conn, itinerary_id, stops, source_snapshots or {})
            # Sharing revisions are captured after the stop rows exist so the
            # company snapshot is complete and represents one coherent plan.
            conn.execute(
                "UPDATE travel.itineraries SET updated_at=NOW() WHERE itinerary_id=%s",
                (itinerary_id,),
            )
            return itinerary_id

    @staticmethod
    def _insert_stops(
        conn: psycopg.Connection[Any], itinerary_id: UUID, stops: list[dict[str, Any]],
        source_snapshots: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        for stop in stops:
            snapshot = (source_snapshots or {}).get(str(stop["recommendation_id"]), {})
            conn.execute(
                """INSERT INTO travel.itinerary_stops
                   (itinerary_stop_id,itinerary_id,destination_id,recommendation_id,day_number,
                    stop_order,planned_start_time,duration_minutes,travel_to_next_estimate_minutes,
                    notes_fa,notes_by_locale,is_synthetic,source_snapshot)
                   VALUES (%s,%s,%s,%s,%s,%s,NULL,NULL,NULL,NULL,%s,FALSE,%s)""",
                (
                    uuid4(), itinerary_id, int(stop["destination_id"]), stop["recommendation_id"],
                    stop["day_number"], stop["stop_order"], Jsonb(stop.get("notes_by_locale", {})),
                    Jsonb(snapshot),
                ),
            )

    def itinerary(self, user_id: UUID, itinerary_id: UUID) -> dict[str, Any] | None:
        with self.connection() as conn:
            row = conn.execute(
                """SELECT i.itinerary_id,i.trip_id,i.recommendation_request_id,i.version,i.revision,
                          i.day_count,i.title_by_locale,i.updated_at,i.supplemental_stops,t.user_id
                   FROM travel.itineraries i JOIN travel.trips t USING(trip_id)
                   WHERE i.itinerary_id=%s AND t.user_id=%s""",
                (itinerary_id, user_id),
            ).fetchone()
            if not row:
                return None
            stops = conn.execute(
                """SELECT s.itinerary_stop_id,s.recommendation_id,s.destination_id,s.day_number,
                          s.stop_order,s.notes_by_locale,s.source_snapshot
                   FROM travel.itinerary_stops s WHERE s.itinerary_id=%s
                   ORDER BY s.day_number,s.stop_order""",
                (itinerary_id,),
            ).fetchall()
            return {**row, "stops": stops, "supplemental_stops": row.get("supplemental_stops") or []}

    def update_itinerary(
        self,
        *,
        user_id: UUID,
        itinerary_id: UUID,
        expected_revision: int,
        title_by_locale: dict[str, str],
        stops: list[dict[str, Any]],
        supplemental_stops: list[dict[str, Any]] | None = None,
        new_source_snapshots: dict[str, dict[str, Any]] | None = None,
        actor_id: UUID | None = None,
    ) -> None:
        with self.connection() as conn, conn.transaction():
            if actor_id is not None:
                conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(actor_id),))
            row = conn.execute(
                """SELECT i.trip_id,i.revision,i.day_count,i.supplemental_stops,t.user_id
                   FROM travel.itineraries i JOIN travel.trips t USING(trip_id)
                   WHERE i.itinerary_id=%s AND t.user_id=%s FOR UPDATE OF i,t""",
                (itinerary_id, user_id),
            ).fetchone()
            if not row:
                raise TravelerNotFound
            if row["revision"] != expected_revision:
                raise TravelerConflict
            if any(stop["day_number"] > row["day_count"] for stop in stops):
                raise TravelerInvalidState
            existing_supplemental = row.get("supplemental_stops") or []
            desired_supplemental = existing_supplemental if supplemental_stops is None else supplemental_stops
            canonical_positions = {(stop["day_number"], stop["stop_order"]) for stop in stops}
            combined_positions = set(canonical_positions)
            for stop in desired_supplemental:
                position = (stop["day_number"], stop["stop_order"])
                if position in combined_positions or stop["day_number"] > row["day_count"]:
                    raise TravelerInvalidState
                combined_positions.add(position)
            if len(stops) + len(desired_supplemental) > 1000 or any(
                sum(1 for day, _ in combined_positions if day == day_number) > 50
                for day_number in range(1, row["day_count"] + 1)
            ):
                raise TravelerInvalidState
            if desired_supplemental and not stops:
                raise TravelerInvalidState
            if not stops:
                raise TravelerInvalidState
            ids = [stop["recommendation_id"] for stop in stops]
            if len(set(ids)) != len(ids):
                raise TravelerInvalidState
            valid = conn.execute(
                """SELECT r.recommendation_id,r.destination_id FROM recommendation.recommendations r
                   JOIN recommendation.recommendation_requests q USING(recommendation_request_id)
                   WHERE q.trip_id=%s AND r.recommendation_id=ANY(%s)""",
                (row["trip_id"], ids),
            ).fetchall() if ids else []
            by_id = {str(item["recommendation_id"]): item for item in valid}
            if len(by_id) != len(ids):
                raise TravelerInvalidState
            for stop in stops:
                stop["destination_id"] = str(by_id[str(stop["recommendation_id"])]["destination_id"])
            old_snapshots = conn.execute(
                "SELECT itinerary_stop_id,recommendation_id,source_snapshot FROM travel.itinerary_stops WHERE itinerary_id=%s",
                (itinerary_id,),
            ).fetchall()
            existing_by_recommendation = {str(item["recommendation_id"]): item for item in old_snapshots}
            desired_recommendations = {str(stop["recommendation_id"]) for stop in stops}
            for stop in stops:
                rec_id = str(stop["recommendation_id"])
                if rec_id in existing_by_recommendation:
                    conn.execute(
                        """UPDATE travel.itinerary_stops SET day_number=%s,stop_order=%s,notes_by_locale=%s
                           WHERE itinerary_stop_id=%s AND itinerary_id=%s""",
                        (stop["day_number"], stop["stop_order"], Jsonb(stop.get("notes_by_locale", {})),
                         existing_by_recommendation[rec_id]["itinerary_stop_id"], itinerary_id),
                    )
                else:
                    self._insert_stops(conn, itinerary_id, [stop], new_source_snapshots or {})
            removed = [item["itinerary_stop_id"] for item in old_snapshots
                       if str(item["recommendation_id"]) not in desired_recommendations]
            if removed:
                conn.execute(
                    "DELETE FROM travel.itinerary_stops WHERE itinerary_id=%s AND itinerary_stop_id=ANY(%s)",
                    (itinerary_id, removed),
                )
            normalized_supplemental = []
            existing_ids = {str(item.get("supplemental_stop_id")): item for item in existing_supplemental}
            for item in desired_supplemental:
                stop_id = str(item.get("supplemental_stop_id") or uuid4())
                previous = existing_ids.get(stop_id)
                if item.get("supplemental_stop_id") and previous is None:
                    raise TravelerInvalidState
                same_identity = previous is not None and previous.get("name") == item["name"]
                normalized_item = {
                    "supplemental_stop_id": stop_id,
                    "name": item["name"],
                    "day_number": item["day_number"],
                    "stop_order": item["stop_order"],
                    "source_kind": (previous.get("source_kind", "traveler_entered")
                                     if same_identity else "traveler_entered"),
                    "verification_status": "unverified",
                    "notes_by_locale": item.get("notes_by_locale", {}),
                }
                if same_identity and previous:
                    for metadata_key in ("created_at", "city_or_area", "fit_explanation",
                                         "suggested_activity", "approximate_visit_minutes",
                                         "generation_proposal_id"):
                        if metadata_key in previous:
                            normalized_item[metadata_key] = previous[metadata_key]
                normalized_supplemental.append(normalized_item)
            conn.execute(
                """UPDATE travel.itineraries SET title_by_locale=%s,title=%s,supplemental_stops=%s,revision=revision+1,
                   itinerary_status='edited',updated_at=NOW() WHERE itinerary_id=%s AND revision=%s""",
                (Jsonb(title_by_locale), next(iter(title_by_locale.values()), "Trip plan"),
                 Jsonb(normalized_supplemental), itinerary_id, expected_revision),
            )
            if actor_id is not None:
                conn.execute(
                    """UPDATE travel.itinerary_gap_fill_proposals SET status='discarded'
                       WHERE user_id=%s AND itinerary_id=%s AND status='pending'""",
                    (actor_id,itinerary_id),
                )

    def create_gap_fill_proposal(
        self, *, user_id: UUID, trip_id: UUID, itinerary_id: UUID,
        itinerary_revision: int, trip_profile_version: int,
        recommendation_request_id: UUID, catalogue_fingerprint: str,
        provider_profile_id: UUID, provider_revision_id: UUID,
        activation_generation: int, candidates: list[dict[str, Any]],
        attempt_id: UUID,
    ) -> dict[str, Any]:
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            row = conn.execute(
                """SELECT i.revision,i.trip_id,t.version FROM travel.itineraries i
                   JOIN travel.trips t USING(trip_id) WHERE i.itinerary_id=%s AND t.trip_id=%s
                     AND t.user_id=%s FOR UPDATE OF i,t""",
                (itinerary_id, trip_id, user_id),
            ).fetchone()
            if not row:
                raise TravelerNotFound
            if row["revision"] != itinerary_revision or row["version"] != trip_profile_version:
                raise TravelerConflict
            conn.execute(
                """UPDATE travel.itinerary_gap_fill_proposals SET status='discarded'
                   WHERE user_id=%s AND itinerary_id=%s AND status='pending'""",
                (user_id, itinerary_id),
            )
            proposal = conn.execute(
                """INSERT INTO travel.itinerary_gap_fill_proposals(
                     user_id,trip_id,itinerary_id,itinerary_revision,trip_profile_version,
                     recommendation_request_id,catalogue_fingerprint,provider_profile_id,
                     provider_revision_id,activation_generation,candidates,expires_at)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,clock_timestamp()+interval '30 minutes')
                   RETURNING proposal_id,generated_at,expires_at,status""",
                (user_id,trip_id,itinerary_id,itinerary_revision,trip_profile_version,
                 recommendation_request_id,catalogue_fingerprint,provider_profile_id,
                 provider_revision_id,activation_generation,Jsonb(candidates)),
            ).fetchone()
            conn.execute(
                """UPDATE travel.itinerary_gap_fill_attempts SET outcome='completed'
                   WHERE attempt_id=%s AND user_id=%s AND itinerary_id=%s AND outcome='pending'""",
                (attempt_id,user_id,itinerary_id),
            )
            return proposal

    def reserve_gap_fill_attempt(self, *, user_id: UUID, itinerary_id: UUID) -> UUID | None:
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            # Serialize quota reservations per traveler. Without this lock,
            # concurrent requests could all observe the same under-limit count.
            conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", (str(user_id),))
            counts = conn.execute(
                """SELECT count(*) FILTER(WHERE attempted_at>=clock_timestamp()-interval '1 hour') AS hourly,
                          count(*) FILTER(WHERE attempted_at>=clock_timestamp()-interval '24 hours') AS daily
                   FROM travel.itinerary_gap_fill_attempts WHERE user_id=%s""", (user_id,),
            ).fetchone()
            if counts["hourly"] >= 4 or counts["daily"] >= 8:
                return None
            conn.execute("""DELETE FROM travel.itinerary_gap_fill_attempts WHERE user_id=%s
                          AND attempted_at<clock_timestamp()-interval '90 days'""", (user_id,))
            row = conn.execute(
                """INSERT INTO travel.itinerary_gap_fill_attempts(user_id,itinerary_id)
                   VALUES(%s,%s) RETURNING attempt_id""", (user_id,itinerary_id),
            ).fetchone()
            return row["attempt_id"]

    def finish_gap_fill_attempt(self, *, user_id: UUID, attempt_id: UUID, outcome: str) -> None:
        if outcome not in {"completed","failed"}:
            raise ValueError("unsupported gap-fill attempt outcome")
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            conn.execute("""UPDATE travel.itinerary_gap_fill_attempts SET outcome=%s
                         WHERE attempt_id=%s AND user_id=%s AND outcome='pending'""",
                         (outcome,attempt_id,user_id))

    def gap_fill_proposal(self, *, user_id: UUID, proposal_id: UUID) -> dict[str, Any] | None:
        with self.connection() as conn:
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            return conn.execute(
                """SELECT * FROM travel.itinerary_gap_fill_proposals
                   WHERE proposal_id=%s AND user_id=%s""", (proposal_id,user_id),
            ).fetchone()

    def pending_gap_fill_proposal(self, *, user_id: UUID, itinerary_id: UUID) -> dict[str, Any] | None:
        with self.connection() as conn:
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            return conn.execute(
                """SELECT * FROM travel.itinerary_gap_fill_proposals
                   WHERE user_id=%s AND itinerary_id=%s AND status='pending'
                     AND expires_at>clock_timestamp()
                   ORDER BY generated_at DESC LIMIT 1""", (user_id,itinerary_id),
            ).fetchone()

    def discard_gap_fill_proposal(self, *, user_id: UUID, proposal_id: UUID) -> bool:
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            row = conn.execute(
                """UPDATE travel.itinerary_gap_fill_proposals SET status='discarded'
                   WHERE proposal_id=%s AND user_id=%s AND status='pending'
                     AND expires_at>clock_timestamp() RETURNING proposal_id""",
                (proposal_id,user_id),
            ).fetchone()
            return row is not None

    def accept_gap_fill_proposal(
        self, *, user_id: UUID, proposal_id: UUID, candidate_ids: list[UUID],
        rejected_candidate_ids: list[UUID],
        expected_itinerary_revision: int, expected_trip_profile_version: int,
        current_recommendation_request_id: UUID, current_catalogue_fingerprint: str,
    ) -> UUID:
        if (not candidate_ids or len(candidate_ids) > 15 or len(set(candidate_ids)) != len(candidate_ids)
                or len(set(rejected_candidate_ids)) != len(rejected_candidate_ids)
                or set(candidate_ids).intersection(rejected_candidate_ids)):
            raise TravelerInvalidState
        with self.connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.actor_id',%s,true)", (str(user_id),))
            proposal = conn.execute(
                """SELECT * FROM travel.itinerary_gap_fill_proposals
                   WHERE proposal_id=%s AND user_id=%s FOR UPDATE""", (proposal_id,user_id),
            ).fetchone()
            if not proposal:
                raise TravelerNotFound
            if proposal["status"] != "pending" or proposal["expires_at"] <= datetime.now(UTC):
                if proposal["status"] == "pending":
                    conn.execute("UPDATE travel.itinerary_gap_fill_proposals SET status='expired' WHERE proposal_id=%s",
                                 (proposal_id,))
                raise TravelerConflict
            if (proposal["recommendation_request_id"] != current_recommendation_request_id
                    or proposal["catalogue_fingerprint"] != current_catalogue_fingerprint
                    or proposal["itinerary_revision"] != expected_itinerary_revision
                    or proposal["trip_profile_version"] != expected_trip_profile_version):
                raise TravelerConflict
            row = conn.execute(
                """SELECT i.trip_id,i.revision,i.day_count,i.supplemental_stops,
                          t.version,t.user_id
                   FROM travel.itineraries i JOIN travel.trips t USING(trip_id)
                   WHERE i.itinerary_id=%s AND t.user_id=%s FOR UPDATE OF i,t""",
                (proposal["itinerary_id"],user_id),
            ).fetchone()
            if not row or row["revision"] != expected_itinerary_revision or row["version"] != expected_trip_profile_version:
                raise TravelerConflict
            latest = conn.execute(
                """SELECT recommendation_request_id FROM recommendation.recommendation_requests
                   WHERE trip_id=%s AND request_status='completed'
                   ORDER BY created_at DESC,recommendation_request_id DESC LIMIT 1""",
                (row["trip_id"],),
            ).fetchone()
            if not latest or latest["recommendation_request_id"] != current_recommendation_request_id:
                raise TravelerConflict
            if conn.execute(
                """SELECT EXISTS(SELECT 1 FROM travel.itinerary_stops s
                     WHERE s.itinerary_id=%s AND NOT s.is_synthetic
                       AND NOT EXISTS(SELECT 1 FROM knowledge.production_destinations d WHERE d.destination_id=s.destination_id))""",
                (proposal["itinerary_id"],),
            ).fetchone()["exists"]:
                raise TravelerConflict
            all_candidates = [item for day in (proposal["candidates"] or [])
                              for item in day.get("alternatives", [])]
            by_id = {UUID(str(item["candidate_id"])): item for item in all_candidates}
            selected = [by_id.get(candidate_id) for candidate_id in candidate_ids]
            rejected = set(rejected_candidate_ids)
            if any(item is None for item in selected) or not rejected.issubset(by_id):
                raise TravelerInvalidState
            selected_days = [item["day_number"] for item in selected]
            if len(set(selected_days)) != len(selected_days):
                raise TravelerInvalidState
            supplemental = list(row["supplemental_stops"] or [])
            occupied_days = {item["day_number"] for item in supplemental}
            occupied_days.update(item["day_number"] for item in conn.execute(
                "SELECT day_number FROM travel.itinerary_stops WHERE itinerary_id=%s AND NOT is_synthetic",
                (proposal["itinerary_id"],),
            ).fetchall())
            if any(item["day_number"] in occupied_days for item in selected):
                raise TravelerConflict
            if any(item["day_number"] not in [day.get("day_number") for day in proposal["candidates"]]
                   for item in selected):
                raise TravelerInvalidState
            existing_names = {" ".join(str(item.get("name","")).casefold().split()) for item in supplemental}
            for item in selected:
                name = str(item["name"]).strip()
                normalized = " ".join(name.casefold().split())
                if normalized in existing_names:
                    raise TravelerInvalidState
                existing_names.add(normalized)
                supplemental.append({
                    "supplemental_stop_id": str(uuid4()), "name": name,
                    "day_number": item["day_number"], "stop_order": 1,
                    "source_kind": "ai_model_unverified", "verification_status": "unverified",
                    "notes_by_locale": {}, "city_or_area": item.get("city_or_area"),
                    "fit_explanation": item["fit_explanation"],
                    "suggested_activity": item["suggested_activity"],
                    "approximate_visit_minutes": item.get("approximate_visit_minutes"),
                    "generation_proposal_id": str(proposal_id),
                })
            conn.execute(
                """UPDATE travel.itineraries SET supplemental_stops=%s,revision=revision+1,
                       itinerary_status='edited',updated_at=clock_timestamp()
                   WHERE itinerary_id=%s AND revision=%s""",
                (Jsonb(supplemental),proposal["itinerary_id"],expected_itinerary_revision),
            )
            conn.execute(
                """UPDATE travel.itinerary_gap_fill_proposals
                   SET status='accepted',accepted_at=clock_timestamp(),rejected_candidate_ids=%s
                   WHERE proposal_id=%s AND status='pending'""", (rejected_candidate_ids,proposal_id),
            )
            return proposal["itinerary_id"]


_EXPLANATIONS: dict[str, dict[str, str]] = {
    "explicit_destination_match": {
        "fa-IR": "مقصدی که انتخاب کرده‌اید با نام و منبع تأییدشده در فهرست منتشرشده تطبیق دارد؛ این مورد رتبه‌بندی کیفی یا تأیید ساعات، قیمت، دسترسی و شرایط بازدید نیست.",
        "en-US": "The destination you selected matches a published name with approved source evidence. This is an identity match, not a quality ranking or confirmation of hours, price, access, or visit conditions.",
        "ar": "يطابق الوجهة التي اخترتها اسماً منشوراً وله مصدر معتمد. هذا تطابق للهوية وليس ترتيباً للجودة أو تأكيداً للمواعيد أو الأسعار أو الوصول أو ظروف الزيارة.",
    },
    "published_area_candidate": {
        "fa-IR": "این مکانِ منتشرشده در همان شهرِ مقصد انتخاب‌شده قرار دارد و منبع تأییدشده دارد. این تطبیق ساختاری است و تأیید کیفیت، ساعت بازدید، قیمت، دسترسی یا شرایط بازدید نیست.",
        "en-US": "This published place is in the same city as your selected destination and has approved source evidence. This is a structured match, not confirmation of quality, hours, price, access, or visit conditions.",
        "ar": "يقع هذا المكان المنشور في المدينة نفسها للوجهة التي اخترتها، وله مصدر معتمد. هذا تطابق مبني على بيانات منظمة، وليس تأكيداً للجودة أو ساعات الزيارة أو الأسعار أو سهولة الوصول أو ظروف الزيارة.",
    },
}


def localized_recommendation_explanation(explanation_key: str) -> dict[str, str]:
    """Return the reviewed localized explanation for a stable domain key."""
    return dict(_EXPLANATIONS.get(explanation_key, _EXPLANATIONS["explicit_destination_match"]))
