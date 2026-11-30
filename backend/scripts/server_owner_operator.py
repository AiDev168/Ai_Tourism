"""Host-operator-only discovery, recovery and one-time Server Owner bootstrap.

There is no HTTP route for these operations. The container is launched only by
the protected `deploy/staging/server-owner-operator.sh` wrapper as SSH user
zoneroot. Secrets are read interactively; database credentials are mounted as
Docker secrets and never printed or accepted as command-line arguments.
"""
from __future__ import annotations

import argparse
import getpass
import hmac
import os
import re
import stat
import sys
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

BACKEND = Path(__file__).resolve().parents[1]
ROOT = BACKEND.parent
sys.path.insert(0, str(BACKEND))
from app.modules.identity.staging_auth import normalize_login, password_material  # noqa: E402

DATABASE = "rahgard_pilot_vps_staging"
DATABASE_ROLE = "ai_tourism_owner"
OPERATOR_PRINCIPAL = "ssh:zoneroot"
MIGRATION_IDS = (
    "0024_partner_review_audit_actions",
    "0025_owner_control_center",
    "0026_platform_reviewer_mfa",
    "0027_server_ai_provider_admin",
    "0028_server_ai_provider_actor_context",
    "0029_server_operator_owner_bootstrap",
    "0030_server_operator_provider_admin_grant",
)
MIGRATION_FILES = (
    "024_partner_review_audit_actions.sql",
    "025_owner_control_center.sql",
    "026_platform_reviewer_mfa.sql",
    "027_server_ai_provider_admin.sql",
    "028_server_ai_provider_actor_context.sql",
    "029_server_operator_owner_bootstrap.sql",
    "030_server_operator_provider_admin_grant.sql",
)
CAPABILITIES = (
    ("partner", "admin_overview_read"),
    ("partner", "organization_review"),
    ("partner", "service_review"),
    ("partner", "offer_review"),
    ("catalogue", "candidate_review"),
    ("catalogue", "source_review"),
    ("catalogue", "catalogue_publish"),
)
REASON = "T01 owner access approved by account holder"
BOOTSTRAP_LOCK_KEY = 59321687584708


class OwnerOperatorBlocked(RuntimeError):
    """Safe, non-sensitive failure category for the operator CLI."""


def _password_file_mode_allowed(mode: int, file_owner_uid: int, process_uid: int) -> bool:
    if mode in {0o400, 0o440, 0o444, 0o600}:
        return True
    # The VPS read-only Compose secret is host-owned by the SSH operator
    # (0640) and mounted into this one-shot process. Accept it only when the
    # container UID maps to that exact owner; do not widen group/world access.
    return mode == 0o640 and file_owner_uid == process_uid


def mask_email(email: str) -> str:
    local, domain = email.split("@", 1)
    if len(local) <= 2:
        visible = local[:1] + "*" * max(1, len(local) - 1)
    else:
        visible = local[0] + "*" * (len(local) - 2) + local[-1]
    return f"{visible}@{domain}"


def _migration_hashes() -> dict[str, str]:
    sql_dir = ROOT / "engineering" / "pilot" / "sql"
    hashes: dict[str, str] = {}
    import hashlib

    for migration_id, filename in zip(MIGRATION_IDS, MIGRATION_FILES, strict=True):
        path = sql_dir / filename
        if not path.is_file() or path.is_symlink():
            raise OwnerOperatorBlocked("migration_source_unavailable")
        hashes[migration_id] = hashlib.sha256(path.read_bytes()).hexdigest()
    return hashes


def _verify_database(conn, marker: str) -> None:
    if not re.fullmatch(r"[a-fA-F0-9]{32,128}", marker):
        raise OwnerOperatorBlocked("pilot_marker_invalid")
    row = conn.execute(
        """SELECT current_database() AS db, current_user AS db_role,
                  current_setting('server_version_num')::int AS version_num,
                  COALESCE(inet_server_port(),0) AS port,
                  (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS is_superuser,
                  (SELECT count(*) FROM public.rahgard_private_pilot_marker) AS marker_count,
                  (SELECT min(marker_value) FROM public.rahgard_private_pilot_marker) AS marker,
                  (SELECT count(*) FROM system.schema_migrations) AS ledger_count,
                  (SELECT max(migration_id) FROM system.schema_migrations) AS latest,
                  EXISTS(SELECT 1 FROM system.schema_migrations
                         WHERE migration_id IN ('0014_local_owner_login','0015_ai_provider_admin')) AS local_admin_sql"""
    ).fetchone()
    if (row["db"] != DATABASE or row["db_role"] != DATABASE_ROLE
            or not row["is_superuser"] or not 170000 <= row["version_num"] < 180000
            or row["port"] == 55433 or row["marker_count"] != 1 or row["marker"] != marker
            or row["ledger_count"] != 29
            or row["latest"] != MIGRATION_IDS[-1] or row["local_admin_sql"]):
        raise OwnerOperatorBlocked("database_identity_or_ledger_mismatch")
    expected = _migration_hashes()
    actual = conn.execute(
        "SELECT migration_id, rtrim(sha256) AS sha256 FROM system.schema_migrations "
        "WHERE migration_id = ANY(%s)", (list(MIGRATION_IDS),),
    ).fetchall()
    if {item["migration_id"]: item["sha256"] for item in actual} != expected:
        raise OwnerOperatorBlocked("migration_checksum_mismatch")


def _connect(environ: dict[str, str] | None = None):
    env = environ if environ is not None else os.environ
    if env.get("RAHGARD_SERVER_OPERATOR_PRINCIPAL") != OPERATOR_PRINCIPAL:
        raise OwnerOperatorBlocked("authorized_ssh_operator_required")
    marker = env.get("RAHGARD_PILOT_DATABASE_MARKER", "")
    if (env.get("DATABASE_HOST") != "db" or env.get("DATABASE_PORT") != "5432"
            or env.get("DATABASE_NAME") != DATABASE or env.get("DATABASE_USER") != DATABASE_ROLE):
        raise OwnerOperatorBlocked("operator_database_target_not_allowed")
    password_file = Path(env.get("DATABASE_PASSWORD_FILE", ""))
    try:
        info = password_file.lstat()
        if (password_file != Path("/run/secrets/pg_owner_password")
                or not password_file.is_file() or password_file.is_symlink()):
            raise OwnerOperatorBlocked("database_secret_file_invalid")
        if os.name != "nt" and not _password_file_mode_allowed(
            stat.S_IMODE(info.st_mode), info.st_uid, os.getuid()
        ):
            raise OwnerOperatorBlocked("database_secret_file_permissions_invalid")
        password = password_file.read_text(encoding="utf-8").strip()
    except OSError:
        raise OwnerOperatorBlocked("database_secret_file_unavailable") from None
    if not password or not marker:
        raise OwnerOperatorBlocked("operator_configuration_incomplete")
    conn = psycopg.connect(
        host=env.get("DATABASE_HOST", ""),
        port=int(env.get("DATABASE_PORT", "5432")),
        dbname=env.get("DATABASE_NAME", ""),
        user=env.get("DATABASE_USER", ""),
        password=password,
        connect_timeout=5,
        row_factory=dict_row,
        autocommit=True,
        options="-c statement_timeout=10000 -c lock_timeout=3000",
        application_name="rahgard-server-owner-operator",
    )
    try:
        _verify_database(conn, marker)
        return conn
    except Exception:
        conn.close()
        raise


def _lookup_account(conn, email: str, *, lock: bool = False):
    suffix = " FOR UPDATE OF u,c" if lock else ""
    return conn.execute(
        """SELECT u.user_id,u.account_status,u.is_synthetic,c.login_name,c.created_at
           FROM identity.staging_password_credentials c
           JOIN identity.users u ON u.user_id=c.user_id
           WHERE c.login_name=%s AND lower(u.email)=c.login_name""" + suffix,
        (email,),
    ).fetchone()


def list_candidates(conn) -> list[dict[str, object]]:
    rows = conn.execute(
        """SELECT c.login_name,u.account_status,u.is_synthetic,c.created_at::date AS created_date
           FROM identity.staging_password_credentials c
           JOIN identity.users u ON u.user_id=c.user_id
           WHERE u.account_status='active' AND u.is_synthetic=FALSE
             AND u.email IS NOT NULL AND lower(u.email)=c.login_name
           ORDER BY c.created_at DESC"""
    ).fetchall()
    return [dict(row) for row in rows]


def _require_selected_account(conn, email: str, *, lock: bool = False):
    try:
        login = normalize_login(email)
    except ValueError:
        raise OwnerOperatorBlocked("selected_account_not_found") from None
    row = _lookup_account(conn, login, lock=lock)
    if (row is None or row["account_status"] != "active" or row["is_synthetic"]
            or row["login_name"] != login):
        raise OwnerOperatorBlocked("selected_account_not_active_or_not_eligible")
    return row


def _active_admin_exists(conn) -> bool:
    row = conn.execute(
        """SELECT
          EXISTS(SELECT 1 FROM partner.platform_grants WHERE revoked_at IS NULL)
          OR EXISTS(SELECT 1 FROM identity.catalogue_review_grants WHERE revoked_at IS NULL)
          OR EXISTS(SELECT 1 FROM identity.ai_provider_admin_grants WHERE revoked_at IS NULL)
          AS active"""
    ).fetchone()
    return bool(row["active"])


def bootstrap_owner(conn, owner, *, actor: str = OPERATOR_PRINCIPAL) -> None:
    if actor != OPERATOR_PRINCIPAL:
        raise OwnerOperatorBlocked("authorized_ssh_operator_required")
    if owner.get("account_status") != "active" or owner.get("is_synthetic") is not False:
        raise OwnerOperatorBlocked("selected_account_not_active_or_not_eligible")
    if _active_admin_exists(conn):
        raise OwnerOperatorBlocked("initial_owner_bootstrap_already_consumed")
    if conn.execute(
        "SELECT 1 FROM identity.server_operator_events WHERE action='owner_bootstrap' LIMIT 1"
    ).fetchone():
        raise OwnerOperatorBlocked("initial_owner_bootstrap_already_consumed")
    if conn.execute(
        "SELECT 1 FROM identity.platform_admin_mfa WHERE user_id=%s", (owner["user_id"],)
    ).fetchone():
        raise OwnerOperatorBlocked("owner_mfa_state_already_exists")
    for domain, capability in CAPABILITIES:
        if domain == "partner":
            conn.execute(
                """INSERT INTO partner.platform_grants
                   (user_id,capability,granted_by,granted_by_operator,reason)
                   VALUES (%s,%s,NULL,%s,%s)""",
                (owner["user_id"], capability, actor, REASON),
            )
        else:
            conn.execute(
                """INSERT INTO identity.catalogue_review_grants
                   (user_id,capability,granted_by,granted_by_operator,reason)
                   VALUES (%s,%s,NULL,%s,%s)""",
                (owner["user_id"], capability, actor, REASON),
            )
        conn.execute(
            """INSERT INTO partner.platform_grant_events
               (grant_domain,target_user_id,capability,action,actor_user_id,actor_principal,reason)
               VALUES (%s,%s,%s,'granted',NULL,%s,%s)""",
            (domain, owner["user_id"], capability, actor, REASON),
        )
    conn.execute(
        """INSERT INTO identity.server_operator_events
           (actor_principal,target_user_id,action,reason)
           VALUES (%s,%s,'owner_bootstrap',%s)""", (actor, owner["user_id"], REASON),
    )


def recover_password(conn, owner, password: str, *, actor: str = OPERATOR_PRINCIPAL) -> int:
    if actor != OPERATOR_PRINCIPAL:
        raise OwnerOperatorBlocked("authorized_ssh_operator_required")
    if owner.get("account_status") != "active" or owner.get("is_synthetic") is not False:
        raise OwnerOperatorBlocked("selected_account_not_active_or_not_eligible")
    salt, verifier = password_material(password)
    updated = conn.execute(
        """UPDATE identity.staging_password_credentials
           SET salt=%s,verifier=%s,iterations=600000 WHERE user_id=%s""",
        (salt, verifier, owner["user_id"]),
    ).rowcount
    if updated != 1:
        raise OwnerOperatorBlocked("existing_password_credential_not_found")
    changed = conn.execute(
        """UPDATE identity.web_sessions
           SET revoked_at=now(),revoked_reason='operator_password_recovery'
           WHERE user_id=%s AND revoked_at IS NULL""", (owner["user_id"],),
    ).rowcount
    conn.execute(
        """INSERT INTO identity.server_operator_events
           (actor_principal,target_user_id,action,reason)
           VALUES (%s,%s,'password_recovery','Owner-authorized same-account password recovery')""",
        (actor, owner["user_id"]),
    )
    return int(changed)


def grant_provider_admin(conn, owner, *, actor: str = OPERATOR_PRINCIPAL) -> bool:
    """Grant provider administration only to the already bootstrapped Owner."""
    if actor != OPERATOR_PRINCIPAL:
        raise OwnerOperatorBlocked("authorized_ssh_operator_required")
    if owner.get("account_status") != "active" or owner.get("is_synthetic") is not False:
        raise OwnerOperatorBlocked("selected_account_not_active_or_not_eligible")
    user_id = owner["user_id"]
    if not conn.execute(
        "SELECT 1 FROM identity.server_operator_events "
        "WHERE target_user_id=%s AND action='owner_bootstrap' LIMIT 1", (user_id,),
    ).fetchone():
        raise OwnerOperatorBlocked("selected_account_is_not_the_bootstrapped_owner")
    if not conn.execute(
        "SELECT 1 FROM identity.platform_admin_mfa "
        "WHERE user_id=%s AND enabled_at IS NOT NULL", (user_id,),
    ).fetchone():
        raise OwnerOperatorBlocked("selected_owner_mfa_not_enrolled")
    partner_grants = {
        row["capability"] for row in conn.execute(
            "SELECT capability FROM partner.platform_grants "
            "WHERE user_id=%s AND revoked_at IS NULL", (user_id,),
        ).fetchall()
    }
    catalogue_grants = {
        row["capability"] for row in conn.execute(
            "SELECT capability FROM identity.catalogue_review_grants "
            "WHERE user_id=%s AND revoked_at IS NULL", (user_id,),
        ).fetchall()
    }
    if partner_grants != {"admin_overview_read", "organization_review", "service_review", "offer_review"} \
            or catalogue_grants != {"candidate_review", "source_review", "catalogue_publish"}:
        raise OwnerOperatorBlocked("existing_owner_capability_set_mismatch")
    if conn.execute(
        "SELECT 1 FROM identity.ai_provider_admin_grants WHERE user_id=%s AND revoked_at IS NULL",
        (user_id,),
    ).fetchone():
        return False
    reason = "T02 authorized provider administration for existing Server Owner"
    conn.execute(
        """INSERT INTO identity.ai_provider_admin_grants
             (user_id,granted_by,granted_by_operator,grant_reason)
           VALUES (%s,NULL,%s,%s)
           ON CONFLICT(user_id) DO UPDATE SET granted_at=pg_catalog.now(),granted_by=NULL,
             granted_by_operator=EXCLUDED.granted_by_operator,grant_reason=EXCLUDED.grant_reason,
             revoked_at=NULL,revoked_by=NULL,revoke_reason=NULL""",
        (user_id, actor, reason),
    )
    conn.execute(
        """INSERT INTO identity.ai_provider_admin_grant_events
             (actor_user_id,actor_principal,target_user_id,action,reason)
           VALUES (NULL,%s,%s,'granted',%s)""",
        (actor, user_id, reason),
    )
    conn.execute(
        """INSERT INTO identity.server_operator_events
             (actor_principal,target_user_id,action,reason)
           VALUES (%s,%s,'provider_admin_grant',%s)""",
        (actor, user_id, reason),
    )
    return True


def _selected_email() -> str:
    return getpass.getpass("Existing Owner account email (hidden): ").strip()


def _confirm_selected_email(email: str) -> None:
    again = getpass.getpass("Re-enter the selected email to confirm (hidden): ").strip()
    if not hmac.compare_digest(email.casefold().encode(), again.casefold().encode()):
        raise OwnerOperatorBlocked("account_confirmation_mismatch")


def _password_pair() -> str:
    first = getpass.getpass("New account password (8-256 Unicode characters): ")
    second = getpass.getpass("Repeat the new password: ")
    if not hmac.compare_digest(first.encode("utf-8"), second.encode("utf-8")):
        raise OwnerOperatorBlocked("password_confirmation_mismatch")
    try:
        password_material(first)
    except (ValueError, UnicodeError):
        raise OwnerOperatorBlocked("password_policy_rejected") from None
    return first


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--list-candidates", action="store_true")
    mode.add_argument("--bootstrap-owner", action="store_true")
    mode.add_argument("--recover-password", action="store_true")
    mode.add_argument("--grant-provider-admin", action="store_true")
    parser.add_argument("--apply", action="store_true", help="Apply after the dry-run checks.")
    args = parser.parse_args()
    conn = None
    try:
        if args.apply and not sys.stdin.isatty():
            raise OwnerOperatorBlocked("interactive_confirmation_required")
        conn = _connect()
        if args.list_candidates:
            rows = list_candidates(conn)
            for row in rows:
                print(f"{mask_email(str(row['login_name']))} | {row['account_status']} | password credential present | {row['created_date']}")
            print(f"CANDIDATE_COUNT={len(rows)}; addresses are masked; no UUIDs displayed")
            return 0
        email = _selected_email()
        _confirm_selected_email(email)
        owner = _require_selected_account(conn, email, lock=args.apply)
        if args.bootstrap_owner:
            if args.apply:
                phrase = getpass.getpass("Type BOOTSTRAP EXISTING OWNER to continue: ")
                if phrase != "BOOTSTRAP EXISTING OWNER":
                    raise OwnerOperatorBlocked("bootstrap_confirmation_missing")
                with conn.transaction():
                    conn.execute("SELECT pg_advisory_xact_lock(%s)", (BOOTSTRAP_LOCK_KEY,))
                    # Re-read and lock the canonical user and credential under
                    # the same transaction as all grant/audit writes.
                    owner = _require_selected_account(conn, email, lock=True)
                    bootstrap_owner(conn, owner)
                print("APPLIED: existing account received the T01 capability set; enrollment remains private in the browser.")
            else:
                if _active_admin_exists(conn):
                    raise OwnerOperatorBlocked("initial_owner_bootstrap_already_consumed")
                print("DRY_RUN: selected active existing account is eligible; no account or grant was changed.")
        elif args.recover_password:
            password = _password_pair() if args.apply else ""
            if args.apply:
                phrase = getpass.getpass("Type RECOVER EXISTING ACCOUNT to continue: ")
                if phrase != "RECOVER EXISTING ACCOUNT":
                    raise OwnerOperatorBlocked("password_recovery_confirmation_missing")
                with conn.transaction():
                    owner = _require_selected_account(conn, email, lock=True)
                    revoked = recover_password(conn, owner, password)
                password = ""
                print(f"APPLIED: same-account password recovered; active sessions revoked={revoked}.")
            else:
                print("DRY_RUN: selected active existing account is eligible; no credential or session was changed.")
        else:
            if args.apply:
                phrase = getpass.getpass("Type GRANT PROVIDER ADMIN TO EXISTING OWNER to continue: ")
                if phrase != "GRANT PROVIDER ADMIN TO EXISTING OWNER":
                    raise OwnerOperatorBlocked("provider_grant_confirmation_missing")
                with conn.transaction():
                    conn.execute("SELECT pg_advisory_xact_lock(%s)", (BOOTSTRAP_LOCK_KEY,))
                    owner = _require_selected_account(conn, email, lock=True)
                    changed = grant_provider_admin(conn, owner)
                print("APPLIED: provider administration granted to the already bootstrapped Owner." if changed
                      else "NO_CHANGE: the existing Owner already has provider administration.")
            else:
                if not conn.execute(
                    "SELECT 1 FROM identity.server_operator_events "
                    "WHERE target_user_id=%s AND action='owner_bootstrap' LIMIT 1", (owner["user_id"],),
                ).fetchone():
                    raise OwnerOperatorBlocked("selected_account_is_not_the_bootstrapped_owner")
                print("DRY_RUN: selected account is the existing bootstrapped Owner; no grant was changed.")
        return 0
    except (OwnerOperatorBlocked, psycopg.Error, OSError, ValueError) as exc:
        message = str(exc) if isinstance(exc, OwnerOperatorBlocked) else "operator_operation_failed"
        print(f"BLOCKED code={message}", file=sys.stderr)
        return 2
    finally:
        if conn is not None:
            conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
