import hashlib

import pytest

from scripts.ops.verify_rahgard_release_ledger import ReleaseSchemaMismatch, verify_release_ledger


def build_release(path, last):
    rows = []
    baseline = path / "database/tourism_points.sql"
    baseline.parent.mkdir(parents=True)
    baseline.write_bytes(b"SELECT 0;\n")
    rows.append({"migration_id": "0000_legacy_tourism_points_baseline",
                 "sha256": hashlib.sha256(baseline.read_bytes()).hexdigest()})
    for number in range(1, last + 1):
        folder = path / ("engineering/database-prep/sql" if number <= 12 else "engineering/pilot/sql")
        folder.mkdir(parents=True, exist_ok=True)
        suffix = "mixed_itinerary_provenance" if number == 31 else (
            "ai_gap_fill_proposals" if number == 32 else "example"
        )
        migration = folder / f"{number:03d}_{suffix}.sql"
        content = f"SELECT {number};\n".encode()
        migration.write_bytes(content)
        if number in {14, 15}:
            continue
        rows.append({"migration_id": "0" + migration.stem,
                     "sha256": hashlib.sha256(content).hexdigest()})
    return rows


def test_exact_g2b_ledger_and_g2a_rollback_rejection(tmp_path):
    old, new = tmp_path / "g2a", tmp_path / "g2b"
    old_ledger = build_release(old, 31)
    new_ledger = build_release(new, 32)
    assert len(old_ledger) == 30
    assert len(new_ledger) == 31
    verify_release_ledger(old, old_ledger)
    verify_release_ledger(new, new_ledger)
    with pytest.raises(ReleaseSchemaMismatch):
        verify_release_ledger(old, new_ledger)
    with pytest.raises(ReleaseSchemaMismatch):
        verify_release_ledger(new, old_ledger)


@pytest.mark.parametrize("damage", ["checksum", "id", "duplicate", "missing", "extra"])
def test_corrupt_or_unexpected_ledger_fails_closed(tmp_path, damage):
    ledger = build_release(tmp_path, 32)
    if damage == "checksum":
        ledger[-1]["sha256"] = "0" * 64
    elif damage == "id":
        ledger[-1]["migration_id"] = "0032_other"
    elif damage == "duplicate":
        ledger[-1] = dict(ledger[-2])
    elif damage == "missing":
        ledger.pop()
    else:
        ledger.append({"migration_id": "0033_unknown", "sha256": "0" * 64})
    with pytest.raises(ReleaseSchemaMismatch):
        verify_release_ledger(tmp_path, ledger)


def test_historical_crlf_allowed_but_missing_source_rejected(tmp_path):
    ledger = build_release(tmp_path, 32)
    ledger[1]["sha256"] = hashlib.sha256(b"SELECT 1;\r\n").hexdigest()
    verify_release_ledger(tmp_path, ledger)
    (tmp_path / "engineering/pilot/sql/031_mixed_itinerary_provenance.sql").unlink()
    with pytest.raises(ReleaseSchemaMismatch):
        verify_release_ledger(tmp_path, ledger)
