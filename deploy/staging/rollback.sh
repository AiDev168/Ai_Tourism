#!/usr/bin/env bash
# Rollback uses the same ledger and health admission as a normal release.
set -Eeuo pipefail
root=/opt/rahgard-staging
sha="${1:-}"
confirm="${2:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ && "$confirm" == schema-compatible ]] || {
  echo 'Usage: rollback.sh <previous-tested-commit-sha> schema-compatible' >&2; exit 2
}
release="$root/releases/$sha"
test -s "$release/RELEASE_COMMIT" && test "$(cat "$release/RELEASE_COMMIT")" = "$sha"
# Use the current tooling, not the older target script, which may not
# understand the active schema provenance contract.
tooling="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec bash "$tooling/deploy.sh" "$sha" --prebuilt-only
