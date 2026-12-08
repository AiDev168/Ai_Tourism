# Rahgard — shared development handoff / 2026-12-08

## Current accepted baseline and target
- Repository: AiDev168/Ai_Tourism.
- Stable and recovery refs independently verified at 0065497182c3cfb3adfe3f948cea18cd9ad359da.
- Historical checkpoint: RAHGARD-CP-2026-12-05-G2A. Do not move its ref or rewrite its original manifest.
- Preserved G2-B: feat/rahgard-unified-travel-v2 at f309f55af24df206f4ce51772f7f629b4e6aecc8; suspended, no 0032.
- Linux target: **LOCAL_STABLE_SERVER_READY (private, reported by operator)**. It is not a public cutover or full product acceptance. /opt/rahgard-staging is the runtime root; development checkout is separate.
- Database: authenticated rescue restored to a new permanent volume, survives container recreation; reported critical data counts, extensions, RLS and private DB authentication passed. 30 migration entries through 0031; old 31 count discrepancy resolved by source read-only check.
- Stable API/Web loaded from verified Actions artifact 15582231883 (run 46836278287). PostgreSQL image exported from VPS and matched historical ID sha256:a30c041297b2306a8bb79cc6ed737f16bfca3078a3024324bb8115b302e83535.
- API/Web healthy; Web bound only to 127.0.0.1:18080. Original MFA, keyring and encrypted vault accessible to API. No provider inference, actual Owner interactive login/MFA, public routing or DNS changes yet.
- Evidence: protected local restoration report, not directly read here. Full artifact and volume identities belong in that report; no sensitive contents in Git. See accompanying RELEASE_MANIFEST.json.
- Fresh rescue backup taken while source remained live; writes after the backup are not guaranteed present. No independent storage copy confirmed.

## Immediate next work (not a new development assignment)
1. Keep both rescued archives and verified images; make an independent protected copy when possible.
2. Provide private HTTPS browser access preserving real hostname/origin/secure-cookie checks. Inspect current Nginx first; do not replace unrelated vhosts or expose database. Use local hostname resolution or an approved private origin with trusted certificate; never bypass TLS validation or weaken auth. Owner performs actual login and MFA; verify existing traveler/trip and company data privately, and managed model route without invoking inference. Keep public routing unchanged.
3. Before any public cutover, determine source availability and data changes since rescue. Owner must authorize maintenance/final snapshot and one-writer cutover, or explicitly acknowledge the rescue snapshot recovery point if source is unavailable. Never allow two independent public write targets. Verify HTTPS, connectivity and rollback/forward-recovery plan. A public cutover is not authorized by this handoff.
4. Resume feature development only with owner direction; G2-B remains suspended. Do not repeat accepted historical test suites unless relevant to actual change.

## Resume from any Codex session (Linux or Windows)
At start, locate your cloned repository, preserve dirty/untracked work, fetch origin, read AGENTS.md from the intended development ref, then read the current handoff:

    git fetch origin
    git show origin/docs/rahgard-checkpoint-2026-12-05:docs/operations/DEVELOPMENT_HANDOFF.md
    git show origin/docs/rahgard-checkpoint-2026-12-05:docs/operations/RELEASE_MANIFEST.json

Read historical docs/operations/checkpoints/2026-12-05-g2a/PROJECT_STATUS_FA.md on the same docs branch as needed. Verify intended source SHA and report clean/dirty status. Use a named independent branch/worktree for new tasks from an explicitly agreed base. Do not reset another session's work, force-push, edit checkpoint/stable refs, or resume a suspended task by assumption.

GitHub is the source of truth for committed code and sanitized handoffs; no private data, keys, provider credentials or dumps are committed. Maintain one active owner-approved task per shared branch; before another system continues, commit and push reviewed changes and record task, exact SHA, checks completed, blockers and next action in handoff. Do not silently deploy unreviewed changes. Architect owns source design and reviews; Codex handles authorized local infrastructure/verification and specifically assigned implementation. Production deployment is independent of development checkout; test on separate DB/volumes. Do not synchronize live DB by copying it between developer machines. Any release requires exact accepted SHA and a verified recovery path. Update this handoff and release manifest when the operational state changes, without editing the original historical checkpoint.
