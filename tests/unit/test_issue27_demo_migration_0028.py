from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = ROOT / "engineering/pilot/issue27-local-demo/upgrade_0028.py"
SPEC = importlib.util.spec_from_file_location("rahgard_local_upgrade_0028", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def test_local_0028_runner_accepts_only_exact_pre_and_post_ledgers() -> None:
    checksum = "a" * 64
    assert MODULE.migration_decision(
        "26:0027_server_ai_provider_admin", None, checksum
    ) == "apply"
    assert MODULE.migration_decision(
        "27:0028_server_ai_provider_actor_context", checksum, checksum
    ) == "already_applied"


@pytest.mark.parametrize(
    ("ledger", "recorded"),
    [
        ("27:0028_server_ai_provider_actor_context", "b" * 64),
        ("25:0026_platform_reviewer_mfa", None),
        ("28:0028_server_ai_provider_actor_context", "a" * 64),
        ("26:0027_server_ai_provider_admin", "a" * 64),
        ("unexpected", None),
    ],
)
def test_local_0028_runner_fails_closed_on_drift_or_partial_state(
    ledger: str, recorded: str | None
) -> None:
    with pytest.raises(ValueError):
        MODULE.migration_decision(ledger, recorded, "a" * 64)


def test_owner_demo_initializer_finishes_at_0028() -> None:
    source = (ROOT / "engineering/pilot/issue27-local-demo/initialize.py").read_text(
        encoding="utf-8"
    )
    assert '("0028_server_ai_provider_actor_context", "028_server_ai_provider_actor_context.sql"' in source
    assert 'count != "27"' in source
    assert 'latest != "0028_server_ai_provider_actor_context"' in source


def test_owner_demo_upgrade_has_a_separate_0028_step() -> None:
    source = (ROOT / "engineering/pilot/issue27-local-demo/Rahgard-OwnerDemo.ps1").read_text(
        encoding="utf-8"
    )
    assert "upgrade_0028.py" in source
    assert "27:0028_server_ai_provider_actor_context" in source
    assert "0028 checksum is current; no DDL executed." in source


def test_optional_geo_publisher_role_is_checked_only_when_it_exists() -> None:
    sql = MODULE.privilege_check_sql()
    assert "NOT EXISTS (SELECT 1 FROM pg_roles" in sql
    assert "rolname='rahgard_pilot_geo_publisher'" in sql
    assert "has_function_privilege(rolname,'partner.current_actor_id()','EXECUTE')" in sql
    assert "has_function_privilege('rahgard_pilot_geo_publisher'" not in sql


def test_already_applied_0028_path_rechecks_postconditions_without_ddl(monkeypatch) -> None:
    expected = MODULE.sha(ROOT / "engineering/pilot/sql/028_server_ai_provider_actor_context.sql")
    observed: list[str] = []

    def fake_scalar(sql: str) -> str:
        observed.append(sql)
        if "count(*)||':'||max(migration_id)" in sql:
            return "27:0028_server_ai_provider_actor_context"
        if "WHERE migration_id='0028_server_ai_provider_actor_context'" in sql:
            return expected
        if "NOT EXISTS (SELECT 1 FROM pg_roles" in sql:
            return "t"
        raise AssertionError("unexpected SQL in already-applied verification")

    monkeypatch.setattr(MODULE, "scalar", fake_scalar)
    result = MODULE.apply_or_verify()

    assert result == "ALREADY_APPLIED: migration 0028 checksum verified; NO DDL"
    assert any("pg_roles" in sql for sql in observed)
    assert len(observed) == 5
