"""Integration assertions executed inside the same isolated network namespace as PG17."""
from __future__ import annotations

import os
import uuid

import psycopg
from psycopg.rows import dict_row

from backend.app.modules.identity.staging_auth import password_material
from backend.scripts import server_owner_operator as operations


def main() -> None:
    marker = os.environ["RAHGARD_TEST_MARKER"]
    with psycopg.connect(host="127.0.0.1", port=5432, dbname="rahgard_pilot_vps_staging",
                         user="ai_tourism_owner", password="test-only", autocommit=True,
                         connect_timeout=5, row_factory=dict_row) as conn:
        operations._verify_database(conn, marker)
        owner_id = uuid.UUID("00000000-0000-0000-0000-000000000001")
        conn.execute("INSERT INTO identity.users VALUES (%s,'owner@example.test','active',false,%s)",
                     (owner_id, f"staging_invite:{owner_id}"))
        salt, verifier = password_material("initial-acceptable-password")
        conn.execute(
            "INSERT INTO identity.staging_password_credentials(user_id,login_name,salt,verifier,iterations) VALUES(%s,%s,%s,%s,600000)",
            (owner_id, "owner@example.test", salt, verifier),
        )
        conn.execute("INSERT INTO identity.web_sessions(session_id,user_id) VALUES(%s,%s)",
                     (uuid.uuid4(), owner_id))
        owner = operations._require_selected_account(conn, "owner@example.test", lock=True)
        with conn.transaction():
            conn.execute("SELECT pg_advisory_xact_lock(59321687584708)")
            owner = operations._require_selected_account(conn, "owner@example.test", lock=True)
            operations.bootstrap_owner(conn, owner)
        assert conn.execute(
            "SELECT count(*) AS n FROM partner.platform_grants WHERE user_id=%s AND revoked_at IS NULL", (owner_id,)
        ).fetchone()["n"] == 4
        assert conn.execute(
            "SELECT count(*) AS n FROM identity.catalogue_review_grants WHERE user_id=%s AND revoked_at IS NULL", (owner_id,)
        ).fetchone()["n"] == 3
        assert conn.execute("SELECT count(*) AS n FROM identity.ai_provider_admin_grants WHERE revoked_at IS NULL").fetchone()["n"] == 0
        assert conn.execute(
            "SELECT count(*) AS n FROM partner.platform_grant_events WHERE actor_principal='ssh:zoneroot' AND actor_user_id IS NULL"
        ).fetchone()["n"] == 7
        assert conn.execute("SELECT count(*) AS n FROM identity.server_operator_events WHERE action='owner_bootstrap'").fetchone()["n"] == 1
        try:
            conn.execute("UPDATE identity.server_operator_events SET reason='altered' WHERE action='owner_bootstrap'")
        except psycopg.Error:
            conn.rollback()
        else:
            raise AssertionError("append-only audit trigger accepted UPDATE")

        row_before = conn.execute("SELECT user_id FROM identity.users WHERE email='owner@example.test'").fetchone()["user_id"]
        with conn.transaction():
            owner = operations._require_selected_account(conn, "owner@example.test", lock=True)
            revoked = operations.recover_password(conn, owner, "recovered-unicode-password-🔐")
        assert revoked == 1
        assert conn.execute("SELECT user_id FROM identity.users WHERE email='owner@example.test'").fetchone()["user_id"] == row_before == owner_id
        assert conn.execute(
            "SELECT count(*) AS n FROM identity.web_sessions WHERE user_id=%s AND revoked_at IS NOT NULL AND revoked_reason='operator_password_recovery'",
            (owner_id,),
        ).fetchone()["n"] == 1
        assert conn.execute("SELECT count(*) AS n FROM identity.server_operator_events WHERE action='password_recovery'").fetchone()["n"] == 1
        assert conn.execute("SELECT count(*) AS n FROM system.schema_migrations").fetchone()["n"] == 28
    print("OWNER_OPERATOR_PG17_PASS migration=0029 capabilities=7 provider_admin=0 audit=append_only password_recovery=session_revocation identity_preserved=true")


if __name__ == "__main__":
    main()
