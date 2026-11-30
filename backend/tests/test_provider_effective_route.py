from types import SimpleNamespace
from uuid import uuid4

import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.modules.provider_admin.effective_route import effective_chat_mode, effective_chat_status


def settings(**overrides):
    values = {
        "app_env": "staging",
        "ai_provider_admin_enabled": True,
        "ai_provider_managed_chat_enabled": False,
        "ai_provider_vault_dir": "/protected/vault",
        "internal_chat_enabled": True,
        "internal_chat_token": object(),
        "internal_chat_model": "legacy-model",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_provider_admin_can_be_enabled_without_changing_legacy_server_route():
    config = settings()
    assert effective_chat_mode(config) == "server"
    assert effective_chat_status(config) == {
        "mode": "server", "state": "configured", "model_id": "legacy-model", "revision": None,
    }


def test_managed_inference_requires_explicit_server_switch():
    assert effective_chat_mode(settings(ai_provider_managed_chat_enabled=True)) == "managed"
    # Existing local-pilot installations retain their pre-switch behavior.
    assert effective_chat_mode(settings(
        app_env="local_pilot", ai_provider_managed_chat_enabled=None,
    )) == "managed"
    assert effective_chat_mode(settings(
        app_env="staging", ai_provider_managed_chat_enabled=None,
    )) == "server"


def test_managed_empty_registry_is_reported_as_unconfigured_and_never_rewrites_to_legacy(monkeypatch):
    class Registry:
        def active_snapshot(self, _capability):
            return SimpleNamespace(revision_id=None)

        def get_fallback(self, _capability):
            return {"enabled": False, "ordered_revision_ids": []}

        def list_profiles(self):
            return []

    monkeypatch.setattr(
        "app.modules.provider_admin.runtime.provider_registry", lambda _settings: Registry()
    )
    status = effective_chat_status(settings(ai_provider_managed_chat_enabled=True))
    assert status["mode"] == "managed"
    assert status["state"] == "not_configured"
    assert status["model_id"] is None


def test_managed_route_uses_only_a_validated_active_revision(monkeypatch):
    revision_id = uuid4()

    class Registry:
        def active_snapshot(self, _capability):
            return SimpleNamespace(revision_id=revision_id)

        def validated_snapshot(self, _capability, selected):
            assert selected == revision_id
            return SimpleNamespace(
                revision_id=revision_id,
                config={"capabilities": {"chat": {"model_id": "verified-model"}}},
            )

    monkeypatch.setattr(
        "app.modules.provider_admin.runtime.provider_registry", lambda _settings: Registry()
    )
    status = effective_chat_status(settings(ai_provider_managed_chat_enabled=True))
    assert status == {
        "mode": "managed", "state": "configured", "model_id": "verified-model",
        "revision": str(revision_id),
    }


def test_managed_active_but_unavailable_is_not_silently_rewritten_to_legacy(monkeypatch):
    revision_id = uuid4()

    class Registry:
        def active_snapshot(self, _capability):
            return SimpleNamespace(revision_id=revision_id)

        def validated_snapshot(self, _capability, _selected):
            raise RuntimeError("not currently validated")

    monkeypatch.setattr(
        "app.modules.provider_admin.runtime.provider_registry", lambda _settings: Registry()
    )
    status = effective_chat_status(settings(ai_provider_managed_chat_enabled=True))
    assert status["mode"] == "managed"
    assert status["state"] == "unavailable"
    assert status["model_id"] is None


def test_managed_unavailable_active_reports_only_an_explicit_validated_fallback(monkeypatch):
    active_id, fallback_id = uuid4(), uuid4()

    class Registry:
        def active_snapshot(self, _capability):
            return SimpleNamespace(revision_id=active_id)

        def validated_snapshot(self, _capability, selected):
            if selected == active_id:
                raise RuntimeError("active route is no longer eligible")
            return SimpleNamespace(
                revision_id=fallback_id,
                config={"capabilities": {"chat": {"model_id": "approved-fallback"}}},
            )

        def get_fallback(self, _capability):
            return {"enabled": True, "ordered_revision_ids": [fallback_id]}

    monkeypatch.setattr(
        "app.modules.provider_admin.runtime.provider_registry", lambda _settings: Registry()
    )
    status = effective_chat_status(settings(ai_provider_managed_chat_enabled=True))
    assert status == {
        "mode": "managed", "state": "fallback_configured", "model_id": "approved-fallback",
        "revision": str(fallback_id),
    }


def test_managed_chat_cannot_be_enabled_without_provider_administration():
    with pytest.raises(ValueError, match="Managed Chat requires"):
        Settings(
            _env_file=None, app_env="test", database_password=SecretStr("test-only"),
            ai_provider_managed_chat_enabled=True,
        )
