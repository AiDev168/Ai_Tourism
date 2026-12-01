"""Exact decimal parsing shared by partner price observation APIs.

Amounts remain Decimal throughout validation and persistence. Locale separators
are accepted at the API boundary, but are never used for arithmetic.
"""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation


_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_GROUPS = re.compile(r"[,٬\u00a0\u202f ]")
_INTEGER = re.compile(r"^\d+$")
PRICE_BASES = frozenset({
    "person", "group", "room", "night", "room_night", "vehicle", "route",
    "day", "hour", "meal", "service", "total",
})
_PRICE_BASIS_ALIASES = {
    "per_person": "person", "per_group": "group", "per_room": "room",
    "per_night": "night", "per_vehicle": "vehicle", "per_route": "route",
    "per_day": "day", "per_hour": "hour", "per_meal": "meal",
    "per_service": "service", "package": "total",
}


def parse_price_basis(value: str) -> str:
    """Normalize current and legacy basis tokens to the reusable vocabulary."""
    if not isinstance(value, str):
        raise ValueError("price_basis_unsupported")
    normalized = _PRICE_BASIS_ALIASES.get(value, value)
    if normalized not in PRICE_BASES:
        raise ValueError("price_basis_unsupported")
    return normalized


def parse_money_decimal(value: object) -> Decimal:
    """Parse a finite, nonnegative NUMERIC(14,2) amount without float math."""
    if isinstance(value, bool) or value is None:
        raise ValueError("price_amount_invalid")
    if isinstance(value, Decimal):
        amount = value
    elif isinstance(value, int):
        amount = Decimal(value)
    elif isinstance(value, str):
        text = value.strip().translate(_DIGITS).replace("٫", ".")
        if not text or text.startswith(("-", "−")):
            raise ValueError("price_amount_negative_or_empty")
        if text.startswith("+"):
            text = text[1:]
        if not text or re.search(r"[^0-9.,٬\u00a0\u202f ]", text):
            raise ValueError("price_amount_invalid")
        pieces = text.split(".")
        if len(pieces) > 2:
            raise ValueError("price_amount_invalid")
        integer = pieces[0]
        fraction = pieces[1] if len(pieces) == 2 else None
        if not integer or (fraction is not None and not _INTEGER.fullmatch(fraction)):
            raise ValueError("price_amount_invalid")
        if _GROUPS.search(integer):
            separators = set(_GROUPS.findall(integer))
            if len(separators) != 1:
                raise ValueError("price_amount_grouping_invalid")
            groups = _GROUPS.split(integer)
            if not re.fullmatch(r"\d{1,3}", groups[0]) or any(
                not re.fullmatch(r"\d{3}", group) for group in groups[1:]
            ):
                raise ValueError("price_amount_grouping_invalid")
            integer = "".join(groups)
        elif not _INTEGER.fullmatch(integer):
            raise ValueError("price_amount_invalid")
        if fraction is not None and len(fraction) > 2:
            raise ValueError("price_amount_precision_exceeded")
        try:
            amount = Decimal(integer + (f".{fraction}" if fraction is not None else ""))
        except InvalidOperation as exc:
            raise ValueError("price_amount_invalid") from exc
    else:
        # A JSON float may come from older clients. Convert its shortest decimal
        # representation once; all subsequent validation/storage is Decimal.
        if isinstance(value, float):
            amount = Decimal(str(value))
        else:
            raise ValueError("price_amount_invalid")

    if not amount.is_finite():
        raise ValueError("price_amount_invalid")
    if amount < 0:
        raise ValueError("price_amount_negative_or_empty")
    if amount.as_tuple().exponent < -2:
        raise ValueError("price_amount_precision_exceeded")
    if amount >= Decimal("1000000000000"):
        raise ValueError("price_amount_out_of_range")
    return amount
