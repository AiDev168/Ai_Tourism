from decimal import Decimal

import pytest
from pydantic import ValidationError

from app.api.partners import PriceInput
from app.modules.partner_pricing import parse_money_decimal, parse_price_basis


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("۱۲۳٬۴۵۶٫۷۰", Decimal("123456.70")),
        ("١٬٢٣٤٫٥٠", Decimal("1234.50")),
        ("1,234.50", Decimal("1234.50")),
        ("0", Decimal("0")),
        (Decimal("12.34"), Decimal("12.34")),
        (123, Decimal("123")),
    ],
)
def test_price_amount_parsing_is_exact_and_accepts_persian_arabic_digits(raw, expected):
    result = parse_money_decimal(raw)
    assert result == expected
    assert isinstance(result, Decimal)


@pytest.mark.parametrize(
    "raw",
    ["", "-1", "1,23", "1 23", "1,234 567", "1.234", "NaN", "Infinity", "1e3", "1000000000000"],
)
def test_price_amount_rejects_invalid_or_unsupported_values(raw):
    with pytest.raises(ValueError):
        parse_money_decimal(raw)


def test_price_api_contract_keeps_unknown_without_amount_and_known_with_decimal():
    unknown = PriceInput(offer_id="00000000-0000-0000-0000-000000000001", price_state="unknown")
    assert unknown.amount is None
    known = PriceInput(
        offer_id="00000000-0000-0000-0000-000000000001",
        price_state="known", amount="۱٬۲۳۴٫۵۰", currency="IRR",
        denomination="toman", unit="person",
    )
    assert known.amount == Decimal("1234.50")
    assert isinstance(known.amount, Decimal)


def test_price_api_contract_rejects_excess_decimal_precision():
    with pytest.raises(ValidationError):
        PriceInput(
            offer_id="00000000-0000-0000-0000-000000000001",
            price_state="known", amount="1.234", currency="IRR",
            denomination="rial", unit="person",
        )


@pytest.mark.parametrize("basis", ["person", "group", "room_night", "vehicle", "total"])
def test_price_basis_uses_reusable_canonical_vocabulary(basis):
    assert parse_price_basis(basis) == basis


def test_price_basis_normalizes_legacy_api_token_without_changing_old_rows():
    assert parse_price_basis("per_person") == "person"
    observation = PriceInput(
        offer_id="00000000-0000-0000-0000-000000000001", price_state="known",
        amount="10", currency="IRR", denomination="toman", unit="per_person",
    )
    assert observation.unit == "person"


def test_price_basis_rejects_ambiguous_free_text_for_new_contracts():
    with pytest.raises(ValueError, match="price_basis_unsupported"):
        parse_price_basis("per person-ish")
