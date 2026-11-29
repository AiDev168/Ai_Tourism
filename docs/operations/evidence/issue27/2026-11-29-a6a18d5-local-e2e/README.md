# Issue 27 local final-source acceptance - 2026-11-29

Sanitized Chromium evidence for source `a6a18d5ccd5f0dae8c95d6f65fe5a6d57c0f72ba`. The authenticated traveler journey used the actual local LM Studio Qwen route, FastAPI and disposable PostgreSQL 17. Three provider invocations succeeded; extraction provenance was LLM; a correction and traveler edit were preserved; the generated plan was explicitly `provisional_unverified`, edited, saved and reopened after reauthentication. The production catalogue remained empty.

The positive partner roundtrip used isolated synthetic QA tenants only. It includes explicit share flow, protected request/itinerary views, cross-tenant denial, proposals, counterproposal and traveler decision. The provider admin UI check was authenticated and read-only. Screenshots contain harness-redacted request/message text.

The migration helper regression is independently tested in a network-isolated, tmpfs PG17 instance; the optional role check distinguishes absent, unprivileged, accidentally privileged and revoked states. The migrated local demo repeats the guarded 0028 check without DDL. No VPS, production database, DNS, provider configuration or secrets were touched.
