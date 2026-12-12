"""Verify the exact server migration ledger against an immutable release archive.

The local-only migrations 0014/0015 are excluded from the server ledger.
A source checkpoint alone cannot make an older serializer schema-compatible.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


class ReleaseSchemaMismatch(ValueError):
    """The target source cannot be admitted against this migration ledger."""


def _hashes(path: Path) -> set[str]:
    if not path.is_file() or path.is_symlink():
        raise ReleaseSchemaMismatch("missing or unsafe migration source")
    raw = path.read_bytes()
    lf = raw.replace(b"\r\n", b"\n")
    if b"\r" in lf:
        raise ReleaseSchemaMismatch("unsupported migration line endings")
    # Historical migrations were applied from both LF and CRLF files.
    return {hashlib.sha256(data).hexdigest() for data in (lf, lf.replace(b"\n", b"\r\n"))}


def release_migrations(release: Path) -> dict[str, set[str]]:
    numbered: dict[int, Path] = {}
    for folder, lower, upper in (
        ("engineering/database-prep/sql", 1, 12),
        ("engineering/pilot/sql", 13, 999),
    ):
        for path in (release / folder).glob("*.sql"):
            match = re.fullmatch(r"(\d{3})_[a-z0-9_]+\.sql", path.name)
            if not match:
                continue
            number = int(match.group(1))
            if not lower <= number <= upper or number in {14, 15}:
                continue
            if number in numbered:
                raise ReleaseSchemaMismatch("duplicate numbered migration")
            numbered[number] = path
    if not numbered or max(numbered) < 16:
        raise ReleaseSchemaMismatch("incomplete server migration sources")
    if set(numbered) != set(range(1, max(numbered) + 1)) - {14, 15}:
        raise ReleaseSchemaMismatch("non-contiguous server migration sources")
    expected = {"0000_legacy_tourism_points_baseline": _hashes(release / "database/tourism_points.sql")}
    expected.update({"0" + path.stem: _hashes(path) for _, path in sorted(numbered.items())})
    return expected


def verify_release_ledger(release: Path, ledger: object) -> None:
    expected = release_migrations(release)
    if not isinstance(ledger, list) or len(ledger) != len(expected):
        raise ReleaseSchemaMismatch("release and database migration counts differ")
    if any(not isinstance(row, dict) or set(row) != {"migration_id", "sha256"} for row in ledger):
        raise ReleaseSchemaMismatch("malformed database migration ledger")
    if [row["migration_id"] for row in ledger] != list(expected):
        raise ReleaseSchemaMismatch("release and database migration identities differ")
    for row in ledger:
        digest = row["sha256"]
        if not isinstance(digest, str) or digest not in expected[row["migration_id"]]:
            raise ReleaseSchemaMismatch("release and database migration checksums differ")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path)
    args = parser.parse_args()
    try:
        verify_release_ledger(args.release, json.load(sys.stdin))
    except (OSError, ValueError, TypeError):
        print("BLOCKED: target release does not match the live migration ledger.", file=sys.stderr)
        return 2
    print("Release migration ledger compatibility: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
