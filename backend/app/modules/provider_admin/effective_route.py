"""One decision point for server Chat routing and safe readiness reporting."""

from __future__ import annotations

from typing import Any


def effective_chat_mode(settings: Any) -> str:
    """Return the explicitly selected route without probing a provider.

    Server deployments stay on the established internal gateway unless the
    operator explicitly enables managed Chat. Local pilot preserves its
    historical behavior when the new optional switch is unset.
    """
    selected = getattr(settings, "ai_provider_managed_chat_enabled", None)
    if selected is None:
        selected = (
            getattr(settings, "app_env", "").lower() == "local_pilot"
            and bool(getattr(settings, "ai_provider_admin_enabled", False))
        )
    if selected:
        return "managed"
    if bool(getattr(settings, "internal_chat_enabled", False)):
        return "server"
    return "disabled"


def effective_chat_status(settings: Any) -> dict[str, str | None]:
    """Return non-secret route mode and readiness from the same selection."""
    mode = effective_chat_mode(settings)
    if mode == "disabled":
        return {"mode": mode, "state": "disabled", "model_id": None, "revision": None}
    if mode == "server":
        configured = bool(
            getattr(settings, "internal_chat_enabled", False)
            and getattr(settings, "internal_chat_token", None) is not None
        )
        return {
            "mode": mode,
            "state": "configured" if configured else "disabled",
            "model_id": getattr(settings, "internal_chat_model", None) if configured else None,
            "revision": None,
        }
    if (not getattr(settings, "ai_provider_admin_enabled", False)
            or getattr(settings, "ai_provider_vault_dir", None) is None):
        return {"mode": mode, "state": "unavailable", "model_id": None, "revision": None}
    try:
        from app.modules.provider_admin.runtime import provider_registry

        registry = provider_registry(settings)
        active = registry.active_snapshot("chat")
        if active.revision_id is not None:
            try:
                eligible = registry.validated_snapshot("chat", active.revision_id)
            except Exception:
                eligible = None
            if eligible is not None and eligible.revision_id == active.revision_id:
                binding = (eligible.config or {}).get("capabilities", {}).get("chat", {})
                return {
                    "mode": mode,
                    "state": "configured",
                    "model_id": binding.get("model_id") if isinstance(binding, dict) else None,
                    "revision": str(active.revision_id),
                }

        # Fallback is only a readiness indication after the administrator has
        # explicitly enabled and ordered validated fallback revisions.
        policy = registry.get_fallback("chat")
        if policy.get("enabled"):
            for revision_id in policy.get("ordered_revision_ids", []):
                try:
                    eligible = registry.validated_snapshot("chat", revision_id)
                except Exception:
                    continue
                if eligible.revision_id == revision_id:
                    binding = (eligible.config or {}).get("capabilities", {}).get("chat", {})
                    return {
                        "mode": mode,
                        "state": "fallback_configured",
                        "model_id": binding.get("model_id") if isinstance(binding, dict) else None,
                        "revision": str(revision_id),
                    }
        if active.revision_id is not None:
            return {"mode": mode, "state": "unavailable", "model_id": None, "revision": None}
        profiles = registry.list_profiles()
        if not profiles:
            state = "not_configured"
        else:
            latest_statuses = [
                item.get("latest_validation")
                for profile in profiles
                for item in registry.list_revisions(profile["profile_id"])
                if item.get("config", {}).get("capabilities", {}).get("chat")
            ]
            state = "ready_to_activate" if "valid" in latest_statuses else "not_validated"
        return {"mode": mode, "state": state, "model_id": None, "revision": None}
    except Exception:
        return {"mode": mode, "state": "unavailable", "model_id": None, "revision": None}
