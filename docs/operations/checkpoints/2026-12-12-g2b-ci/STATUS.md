# Rahgard development continuation — 2026-12-12

Status: G2-B code-contract CI validated; real managed TaHa1_VL acceptance pending. Not a stable deployment or authorization to mutate the operational database.

## Exact refs
- Operational G2-A: 0065497182c3cfb3adfe3f948cea18cd9ad359da (unchanged).
- Previous G2-B candidate: f309f55af24df206f4ce51772f7f629b4e6aecc8.
- Managed adapter repair: adaca2e4b4b1b7493659269d63a42382e2102445.
- Release ledger and rollback repair: 1cfa752cb19d24f255d1377e7aec5255f01b51a5.
- Candidate checkpoint (immutable, code-only): checkpoint/rahgard-2026-12-12-g2b-ci.
- Development branch: feat/rahgard-unified-travel-v2.
- Verified remote portable runtime checkpoint: checkpoint/rahgard-2026-12-09-portable-runtime = 0065497182c3cfb3adfe3f948cea18cd9ad359da.
- Verified remote portable tooling checkpoint: checkpoint/rahgard-2026-12-09-portable-tooling = e793efb136a116cae9d7bfa1f58cfd5f004a1899.

## Findings and implementation
The actual AdminManagedCapabilityAdapter creates OpenAiCompatibleProviderAdapter. Its previous _invoke_chat ignored gap_fill_days and used the intake schema; the existing RemoteChatAdapter gap-fill implementation and simulated endpoint acceptance did not prove the actual managed transport. This defect can explain a missing gap_fill_suggestions field and the earlier 422, but the prior private response was not captured.
- Reuse the shared gap-fill context, schema and parser in the managed transport, with bounded structured regeneration and explicit distinction between valid empty suggestions and missing contract.
- Forward confirmed constraints, soft/weather preferences, consent and saved supplemental stop names. Keep the 15-day per-request bound, without truncating confirmed constraints; preserve remaining empty days. Filter exact normalized collisions with eligible known names and aliases; never promote model output into a published record.
- Reuse deploy health checks for rollback. Compare the full live migration ledger to the archived target release source, including historical LF/CRLF handling and excluding local-only 0014/0015. Reject 0031-to-0032 incompatible application rollback; stop application writers on failed health if previous schema incompatible. No DB mutation by the new guard.
- The 0032 SQL migration is unchanged. Current live application and its 0031 ledger were not touched.

## Evidence directly inspected
CI run 48937247796 at 1cfa752cb19d24f255d1377e7aec5255f01b51a5: all four jobs passed. Backend 96 existing-contract tests and 121 focused transport/gap-fill/ledger tests passed; frontend 231 passed on Linux and 231 passed on Windows; PWA build, Ruff and schema docs checks passed. Run 48936781995 also passed at the first repair commit. These are mocked transport and code-contract tests, not live inference or isolated Docker deployment acceptance.

## Remaining acceptance, not another infrastructure phase
Use isolated PG17 restored from authenticated local backup, apply exact 0032 only in isolation, and use the exact candidate API/Web source or verified images. Reuse an existing genuine Shiraz catalogue QA fixture (never publish fixtures on the operational DB). Confirm a partial plan with actual eligible published canonical stops and empty days. Invoke the actual managed provider route once through authenticated gap-fill API, with synthetic traveler context only. Do not stub the runtime or select another model; use existing protected provider configuration. Verify one attributable logical provider invocation, a valid useful reviewed proposal, unchanged plan before acceptance, explicit accept/reject, save/reopen, immutable company share retains ai_model_unverified, stale rejection and schema-incompatible rollback rejection in isolation. If valid all-empty response, record it as such, do not claim usefulness or fabricate output. Capture only sanitized phases/status/counts and route revision/generation; no secrets or personal data. No production migration/deployment, public ingress, old VPS or repetitive historical test execution. Owner acceptance and a new stable checkpoint required before release.

## Permanent infrastructure policy (owner-approved)
Linux remains the temporary primary; public activation deferred, Cloudflare Tunnel suspended, LAN only when multi-device acceptance needs it. Zero old-VPS dependency. Portability, encrypted backups and proactive immutable checkpoints mandatory; no UPS/HA requirement. The 812 MB authenticated portable bundle passed isolated PG17 restore and isolated API/Web startup/restart including original overlays after external helper MFA directory mode 0700 correction. Post-reboot health passed, daily encrypted DB backup scheduled and checked. Independent protected storage copy is not confirmed. These runtime results are operator-reported. Preserve all local documentation work (fd06e06ceb929b80caf3f742bb054e0f57212dac and any uncommitted changes); do not reset it. This record independently captures the approved policy on the shared docs branch.
