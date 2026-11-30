from __future__ import annotations

import hashlib

import pytest

from backend.scripts import server_owner_operator as owner_ops


class Result:
    def __init__(self, row=None, rowcount=0):
        self.row = row
        self.rowcount = rowcount

    def fetchone(self):
        return self.row


class RecordingConnection:
    def __init__(self, *, active=False, mfa=False):
        self.active = active
        self.mfa = mfa
        self.statements = []

    def execute(self, sql, params=None):
        compact = " ".join(sql.split())
        self.statements.append((compact, params))
        if "AS active" in compact and "platform_grants" in compact:
            return Result({"active": self.active})
        if "identity.platform_admin_mfa WHERE" in compact:
            return Result({"exists": True} if self.mfa else None)
        if compact.startswith("UPDATE identity.web_sessions"):
            return Result(rowcount=3)
        if compact.startswith("UPDATE identity.staging_password_credentials"):
            return Result(rowcount=1)
        return Result()


def test_mask_email_keeps_only_a_small_recognition_hint():
    assert owner_ops.mask_email("owner.person@example.com") == "o**********n@example.com"
    assert owner_ops.mask_email("ab@example.com") == "a*@example.com"


def test_operator_database_secret_accepts_0640_only_for_owning_container_uid():
    assert owner_ops._password_file_mode_allowed(0o640, 1002, 1002)
    assert not owner_ops._password_file_mode_allowed(0o640, 1002, 10001)
    assert not owner_ops._password_file_mode_allowed(0o660, 1002, 1002)


def test_bootstrap_grants_only_t01_capabilities_and_audits_operator_principal():
    conn = RecordingConnection()
    owner = {"user_id": "owner-uuid", "account_status": "active", "is_synthetic": False}
    owner_ops.bootstrap_owner(conn, owner)

    grants = [s for s, _ in conn.statements if s.startswith("INSERT INTO partner.platform_grants")
              or s.startswith("INSERT INTO identity.catalogue_review_grants")]
    events = [s for s, _ in conn.statements if s.startswith("INSERT INTO partner.platform_grant_events")]
    assert len(grants) == 7
    assert len(events) == 7
    assert any("server_operator_events" in s for s, _ in conn.statements)
    assert all("ai_provider_admin" not in str(p) for _, p in conn.statements)


def test_bootstrap_fails_if_any_admin_already_exists():
    conn = RecordingConnection(active=True)
    with pytest.raises(owner_ops.OwnerOperatorBlocked, match="initial_owner_bootstrap_already_consumed"):
        owner_ops.bootstrap_owner(conn, {"user_id": "owner-uuid", "account_status": "active", "is_synthetic": False})
    assert not any("INSERT INTO partner.platform_grants" in s for s, _ in conn.statements)


def test_bootstrap_rejects_preexisting_mfa_state():
    conn = RecordingConnection(mfa=True)
    with pytest.raises(owner_ops.OwnerOperatorBlocked, match="owner_mfa_state_already_exists"):
        owner_ops.bootstrap_owner(conn, {"user_id": "owner-uuid", "account_status": "active", "is_synthetic": False})


def test_password_recovery_uses_existing_hash_contract_and_revokes_sessions():
    conn = RecordingConnection()
    revoked = owner_ops.recover_password(
        conn, {"user_id": "existing-user", "account_status": "active", "is_synthetic": False},
        "a-new-unicode-🔐-password",
    )
    assert revoked == 3
    update = next((params for sql, params in conn.statements
                   if sql.startswith("UPDATE identity.staging_password_credentials")), None)
    assert update is not None
    salt, verifier, user_id = update
    assert len(salt) == 32 and len(verifier) == 32 and user_id == "existing-user"
    assert hashlib.pbkdf2_hmac("sha256", "a-new-unicode-🔐-password".encode(), salt, 600_000, 32) == verifier
    assert any("operator_password_recovery" in sql for sql, _ in conn.statements)
    assert any("password_recovery" in sql for sql, _ in conn.statements)


def test_password_recovery_rejects_out_of_policy_password():
    with pytest.raises(ValueError):
        owner_ops.recover_password(
            RecordingConnection(), {"user_id": "existing-user", "account_status": "active", "is_synthetic": False},
            "short",
        )
