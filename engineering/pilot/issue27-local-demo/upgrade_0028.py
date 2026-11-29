"""Apply only the isolated local Issue 27 migration 0028, or report it applied.

The target is selected by the task-owned Compose container and private marker.
This helper never accepts a DSN or prints database content/secrets.
"""
from __future__ import annotations

import hashlib
import os
import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
DB = "rahgard_pilot_vps_staging"
CONTAINER = os.environ.get("RAHGARD_DEMO_DB_CONTAINER", "")
MARKER = os.environ.get("RAHGARD_PILOT_DATABASE_MARKER", "")


def migration_decision(ledger: str, recorded_checksum: str | None,
                       expected_checksum: str) -> str:
    """Fail closed unless at the exact pre-0028 or post-0028 local ledger."""
    if ledger == "27:0028_server_ai_provider_actor_context":
        if recorded_checksum != expected_checksum:
            raise ValueError("applied 0028 checksum differs")
        return "already_applied"
    if ledger == "26:0027_server_ai_provider_admin":
        if recorded_checksum is not None:
            raise ValueError("unexpected 0028 ledger row")
        return "apply"
    raise ValueError("exact 0027 baseline required")


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def docker(args: list[str], *, data: bytes | None = None,
           extra_env: dict[str, str] | None = None) -> bytes:
    command = ["docker", *args]
    result = subprocess.run(command, input=data, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            env={**os.environ, **(extra_env or {})})
    if result.returncode:
        stderr = result.stderr.decode("utf-8", errors="replace")
        state = re.search(r"ERROR:\s+([0-9A-Z]{5}):", stderr)
        suffix = f" sqlstate={state.group(1)}" if state else ""
        raise SystemExit(f"BLOCKED: local migration command failed{suffix}")
    return result.stdout


def scalar(sql: str) -> str:
    return docker([
        "exec", CONTAINER, "psql", "-X", "-q", "-A", "-t",
        "-U", "ai_tourism_owner", "-d", DB, "-c", sql,
    ]).decode("utf-8").strip()


def assert_database_identity() -> None:
    if scalar("SELECT current_database()") != DB:
        raise SystemExit("BLOCKED: database identity differs")
    if scalar("SELECT current_setting('server_version_num')::int BETWEEN 170000 AND 179999") != "t":
        raise SystemExit("BLOCKED: PostgreSQL major version differs")
    marker = scalar("SELECT count(*)||':'||min(marker_value) FROM public.rahgard_private_pilot_marker")
    if marker != f"1:{MARKER}":
        raise SystemExit("BLOCKED: local database marker mismatch")


def privilege_check_sql() -> str:
    """Check required grants while treating the optional publisher role safely.

    Some local demo databases predate the optional geo publisher role. Passing
    its name directly to has_function_privilege raises SQLSTATE 42704 after the
    migration has committed. An absent role cannot hold EXECUTE, so only check
    that privilege when the role exists.
    """
    return (
        "SELECT has_function_privilege((SELECT pg_get_userbyid(proowner) FROM pg_proc "
        "WHERE oid='identity.has_ai_provider_admin_capability(uuid)'::regprocedure),"
        "'partner.current_actor_id()','EXECUTE') AND "
        "has_function_privilege((SELECT pg_get_userbyid(proowner) FROM pg_proc "
        "WHERE oid='identity.has_ai_provider_admin_capability(uuid)'::regprocedure),"
        "'identity.has_platform_admin_capability(uuid)','EXECUTE') AND "
        "has_function_privilege('ai_tourism_app','partner.current_actor_id()','EXECUTE') AND "
        "NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rahgard_pilot_geo_publisher' "
        "AND has_function_privilege(rolname,'partner.current_actor_id()','EXECUTE'))"
    )


def verify_applied_postconditions(expected_checksum: str) -> None:
    final_ledger = scalar("SELECT count(*)||':'||max(migration_id) FROM system.schema_migrations")
    recorded = scalar(
        "SELECT sha256 FROM system.schema_migrations "
        "WHERE migration_id='0028_server_ai_provider_actor_context'"
    )
    if final_ledger != "27:0028_server_ai_provider_actor_context" or recorded != expected_checksum:
        raise SystemExit("BLOCKED: migration 0028 ledger/checksum verification failed")
    if scalar(privilege_check_sql()) != "t":
        raise SystemExit("BLOCKED: migration 0028 least-privilege checks failed")


def apply_or_verify() -> str:
    migration_dir = ROOT / "engineering" / "pilot" / "sql"
    target = migration_dir / "028_server_ai_provider_actor_context.sql"
    expected = sha(target)
    ledger = scalar("SELECT count(*)||':'||max(migration_id) FROM system.schema_migrations")

    recorded = None
    if ledger == "27:0028_server_ai_provider_actor_context":
        recorded = scalar("SELECT sha256 FROM system.schema_migrations WHERE migration_id='0028_server_ai_provider_actor_context'")
    try:
        decision = migration_decision(ledger, recorded, expected)
    except ValueError as error:
        raise SystemExit(f"BLOCKED: {error}") from None
    if decision == "already_applied":
        verify_applied_postconditions(expected)
        return "ALREADY_APPLIED: migration 0028 checksum verified; NO DDL"
    if scalar("SELECT EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id IN ('0014_local_owner_login','0015_ai_provider_admin'))") != "f":
        raise SystemExit("BLOCKED: legacy migration IDs are present; NO DDL")

    for migration_id, filename in (
        ("0024_partner_review_audit_actions", "024_partner_review_audit_actions.sql"),
        ("0025_owner_control_center", "025_owner_control_center.sql"),
        ("0026_platform_reviewer_mfa", "026_platform_reviewer_mfa.sql"),
        ("0027_server_ai_provider_admin", "027_server_ai_provider_admin.sql"),
    ):
        expected_prior = sha(migration_dir / filename)
        recorded = scalar(
            "SELECT sha256 FROM system.schema_migrations "
            f"WHERE migration_id='{migration_id}'"
        )
        if recorded != expected_prior:
            raise SystemExit(f"BLOCKED: {migration_id} checksum differs; NO DDL")

    # Migration 0028 only adds two narrowly scoped function EXECUTE grants and
    # its ledger row. Aggregate checks make accidental data writes fail closed.
    before = scalar(
        "SELECT (SELECT count(*) FROM identity.users)||':'||"
        "(SELECT count(*) FROM travel.trips)||':'||"
        "(SELECT count(*) FROM conversation.conversations)||':'||"
        "(SELECT count(*) FROM partner.organizations)"
    )
    env = {
        "RAHGARD_PILOT_DATABASE_MARKER": MARKER,
        "RAHGARD_PILOT_MIGRATION_0027_SHA256": sha(
            migration_dir / "027_server_ai_provider_admin.sql"
        ),
        "RAHGARD_PILOT_MIGRATION_0028_SHA256": expected,
    }
    script = b"\\getenv marker RAHGARD_PILOT_DATABASE_MARKER\n" + target.read_bytes()
    docker([
        "exec", "-i", "-e", f"RAHGARD_PILOT_DATABASE_MARKER={MARKER}",
        "-e", f"RAHGARD_PILOT_MIGRATION_0027_SHA256={env['RAHGARD_PILOT_MIGRATION_0027_SHA256']}",
        "-e", f"RAHGARD_PILOT_MIGRATION_0028_SHA256={expected}",
        CONTAINER, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose",
        "-U", "ai_tourism_owner", "-d", DB,
    ], data=script)

    after = scalar(
        "SELECT (SELECT count(*) FROM identity.users)||':'||"
        "(SELECT count(*) FROM travel.trips)||':'||"
        "(SELECT count(*) FROM conversation.conversations)||':'||"
        "(SELECT count(*) FROM partner.organizations)"
    )
    if before != after:
        raise SystemExit("BLOCKED: application row-count preservation check failed")
    verify_applied_postconditions(expected)
    final_ledger = scalar("SELECT count(*)||':'||max(migration_id) FROM system.schema_migrations")
    return f"PASS: migration 0028 checksum={expected}; ledger={final_ledger}; application_counts_preserved"


if __name__ == "__main__":
    if not re.fullmatch(r"rahgard-issue27-[0-9a-f]{12}-db-1", CONTAINER):
        raise SystemExit("BLOCKED: local database container identity is invalid")
    if not re.fullmatch(r"[a-f0-9]{48}", MARKER):
        raise SystemExit("BLOCKED: local database marker format is invalid")
    assert_database_identity()
    print(apply_or_verify())
