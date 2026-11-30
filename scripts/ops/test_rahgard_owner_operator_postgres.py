"""Run migrations 0029/0030 and Server Owner operations against networkless PG17."""
from __future__ import annotations

import argparse
import hashlib
import secrets
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "engineering/pilot/sql/029_server_operator_owner_bootstrap.sql"
MIGRATION_030 = ROOT / "engineering/pilot/sql/030_server_operator_provider_admin_grant.sql"
MARKER = secrets.token_hex(24)


def run(command: list[str], *, input_text: str | None = None) -> str:
    result = subprocess.run(command, input=input_text, text=True, capture_output=True, check=False)
    if result.returncode:
        detail = result.stderr[-500:].replace("\n", " ")
        raise RuntimeError(f"command failed ({result.returncode}): {command[0]}: {detail}")
    return result.stdout


def psql(container: str, sql: str, env: dict[str, str] | None = None) -> str:
    args = ["docker", "exec", "-i"]
    for key, value in (env or {}).items():
        args.extend(("-e", f"{key}={value}"))
    args.extend((container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "ai_tourism_owner",
                 "-d", "rahgard_pilot_vps_staging"))
    return run(args, input_text=sql)


def _ledger_seed() -> tuple[str, dict[str, str]]:
    sql_dir = ROOT / "engineering/pilot/sql"
    names = (
        "0000_legacy_tourism_points_baseline", "0001_core_schema", "0002_synthetic_knowledge_seed",
        "0003_synthetic_e2e_seed", "0004_app_role_grants", "0005_verified_unesco_destination_seed",
        "0006_verified_unesco_destination_seed_batch2", "0007_shiraz_dalahoo_wikipedia_dataset_v1",
        "0008_authentication_foundation", "0009_traveler_core", "0010_task31_content_privacy_full_itinerary",
        "0011_internal_chat_turns", "0012_task5_published_claim_evidence", "0013_private_pilot_geo_audit",
        "0016_staging_invitation_auth", "0017_provisional_itineraries", "0018_national_catalogue_ingestion",
        "0019_partner_workspace", "0020_archive_candidate_publication", "0021_postgis_security_definer_publication",
        "0022_traveler_company_requests", "0023_partner_trip_responses",
    )
    rows = [(name, hashlib.sha256(f"fixture-{i}".encode()).hexdigest()) for i, name in enumerate(names)]
    files = (
        ("0024_partner_review_audit_actions", "024_partner_review_audit_actions.sql"),
        ("0025_owner_control_center", "025_owner_control_center.sql"),
        ("0026_platform_reviewer_mfa", "026_platform_reviewer_mfa.sql"),
        ("0027_server_ai_provider_admin", "027_server_ai_provider_admin.sql"),
        ("0028_server_ai_provider_actor_context", "028_server_ai_provider_actor_context.sql"),
    )
    hashes = {}
    for migration_id, filename in files:
        digest = hashlib.sha256((sql_dir / filename).read_bytes()).hexdigest()
        hashes[migration_id] = digest
        rows.append((migration_id, digest))
    values = ",\n".join("('%s','%s')" % row for row in rows)
    return f"INSERT INTO system.schema_migrations(migration_id,sha256) VALUES {values};", hashes


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--postgres-image", default="postgres:17-alpine")
    parser.add_argument("--client-image", required=True,
                        help="A local API image containing the locked app Python environment.")
    args = parser.parse_args()
    name = f"rahgard-owner-operator-test-{secrets.token_hex(5)}"
    network_created = container_created = False
    try:
        run(["docker", "image", "inspect", args.postgres_image])
        run(["docker", "image", "inspect", args.client_image])
        run(["docker", "network", "create", "--internal", name])
        network_created = True
        # No port is published. The test client later shares this DB's network
        # namespace, so the whole acceptance cannot reach a production network.
        run(["docker", "run", "--rm", "-d", "--name", name, "--network", "none",
             "-e", "POSTGRES_DB=rahgard_pilot_vps_staging",
             "-e", "POSTGRES_USER=ai_tourism_owner", "-e", "POSTGRES_PASSWORD=test-only",
             args.postgres_image])
        container_created = True
        for _ in range(40):
            ready = subprocess.run(
                ["docker", "exec", name, "pg_isready", "-U", "ai_tourism_owner",
                 "-d", "rahgard_pilot_vps_staging"], capture_output=True,
            ).returncode == 0
            if ready:
                time.sleep(0.5)
                if subprocess.run(
                    ["docker", "exec", name, "pg_isready", "-U", "ai_tourism_owner",
                     "-d", "rahgard_pilot_vps_staging"], capture_output=True,
                ).returncode == 0:
                    break
            time.sleep(0.5)
        else:
            raise RuntimeError("disposable PG17 did not become ready")

        schema = f"""
CREATE ROLE ai_tourism_app NOLOGIN;
CREATE SCHEMA identity; CREATE SCHEMA partner; CREATE SCHEMA system;
CREATE TABLE public.rahgard_private_pilot_marker(marker_value text NOT NULL);
INSERT INTO public.rahgard_private_pilot_marker VALUES ('{MARKER}');
CREATE TABLE system.schema_migrations(migration_id text PRIMARY KEY,sha256 char(64) NOT NULL);
CREATE TABLE identity.users(user_id uuid PRIMARY KEY,email text,account_status text NOT NULL,is_synthetic boolean NOT NULL,auth_subject text);
CREATE TABLE identity.web_sessions(session_id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES identity.users,revoked_at timestamptz,revoked_reason text);
CREATE TABLE identity.staging_password_credentials(user_id uuid PRIMARY KEY REFERENCES identity.users,login_name text NOT NULL UNIQUE,salt bytea NOT NULL,verifier bytea NOT NULL,iterations integer NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE identity.catalogue_review_grants(user_id uuid NOT NULL REFERENCES identity.users,capability text NOT NULL,granted_by uuid NOT NULL REFERENCES identity.users,reason text NOT NULL,granted_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz);
CREATE TABLE partner.platform_grants(user_id uuid NOT NULL REFERENCES identity.users,capability text NOT NULL,granted_by uuid NOT NULL REFERENCES identity.users,reason text NOT NULL,granted_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz);
CREATE TABLE partner.platform_grant_events(event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),grant_domain text NOT NULL,target_user_id uuid NOT NULL REFERENCES identity.users,capability text NOT NULL,action text NOT NULL,actor_user_id uuid NOT NULL REFERENCES identity.users,reason text NOT NULL,occurred_at timestamptz NOT NULL DEFAULT now(),CHECK(target_user_id<>actor_user_id));
CREATE TABLE identity.ai_provider_admin_grants(user_id uuid PRIMARY KEY REFERENCES identity.users,granted_at timestamptz NOT NULL DEFAULT now(),granted_by uuid REFERENCES identity.users,grant_reason text NOT NULL DEFAULT 'fixture provider reason',revoked_at timestamptz,revoked_by uuid REFERENCES identity.users,revoke_reason text,CHECK(revoked_at IS NULL OR revoked_at>=granted_at),CHECK((revoked_at IS NULL)=(revoke_reason IS NULL)),CHECK(revoked_at IS NULL OR length(btrim(revoke_reason)) BETWEEN 10 AND 1000));
CREATE TABLE identity.ai_provider_admin_grant_events(event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_user_id uuid NOT NULL REFERENCES identity.users,target_user_id uuid NOT NULL REFERENCES identity.users,action text NOT NULL CHECK(action IN ('granted','revoked')),reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 10 AND 1000),occurred_at timestamptz NOT NULL DEFAULT now(),CHECK(actor_user_id<>target_user_id));
CREATE TABLE identity.platform_admin_mfa(user_id uuid PRIMARY KEY REFERENCES identity.users,enabled_at timestamptz);
"""
        psql(name, schema)
        ledger_sql, hashes = _ledger_seed()
        psql(name, ledger_sql)
        hashes["0029_server_operator_owner_bootstrap"] = hashlib.sha256(MIGRATION.read_bytes()).hexdigest()
        psql(name, MIGRATION.read_text(encoding="utf-8"), {
            "RAHGARD_PILOT_DATABASE_MARKER": MARKER,
            "RAHGARD_PILOT_MIGRATION_0028_SHA256": hashes["0028_server_ai_provider_actor_context"],
            "RAHGARD_PILOT_MIGRATION_0029_SHA256": hashes["0029_server_operator_owner_bootstrap"],
        })
        hashes["0030_server_operator_provider_admin_grant"] = hashlib.sha256(MIGRATION_030.read_bytes()).hexdigest()
        psql(name, MIGRATION_030.read_text(encoding="utf-8"), {
            "RAHGARD_PILOT_DATABASE_MARKER": MARKER,
            "RAHGARD_PILOT_MIGRATION_0028_SHA256": hashes["0028_server_ai_provider_actor_context"],
            "RAHGARD_PILOT_MIGRATION_0029_SHA256": hashes["0029_server_operator_owner_bootstrap"],
            "RAHGARD_PILOT_MIGRATION_0030_SHA256": hashes["0030_server_operator_provider_admin_grant"],
        })
        client = [
            "docker", "run", "--rm", "--network", f"container:{name}",
            "-v", f"{ROOT}:/workspace:ro", "-w", "/workspace",
            "-e", "PYTHONPATH=/workspace/backend:/workspace", "-e", f"RAHGARD_TEST_MARKER={MARKER}",
            "--entrypoint", "python", args.client_image,
            "/workspace/scripts/ops/rahgard_owner_operator_integration_client.py",
        ]
        print(run(client), end="")
        return 0
    finally:
        if container_created:
            run(["docker", "rm", "-f", name])
        if network_created:
            run(["docker", "network", "rm", name])


if __name__ == "__main__":
    raise SystemExit(main())
