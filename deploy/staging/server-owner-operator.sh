#!/usr/bin/env bash
# Protected host entry point for the one-time owner bootstrap/recovery tool.
set -Eeuo pipefail
umask 077

root=/opt/rahgard-staging
expected_user=zoneroot
[[ "$(id -un)" == "$expected_user" ]] || { echo 'BLOCKED: authorized SSH operator required.' >&2; exit 2; }
env_file="${RAHGARD_DEPLOY_ENV_FILE:-$root/.env.v2}"
[[ "$env_file" == "$root/.env.v2" && -f "$env_file" && ! -L "$env_file" ]] || {
  echo 'BLOCKED: V2 deployment environment is not the protected apex configuration.' >&2; exit 2;
}
[[ "$(stat -c '%a' "$env_file")" == 600 || "$(stat -c '%a' "$env_file")" == 640 ]] || {
  echo 'BLOCKED: protected V2 environment file permissions are unsafe.' >&2; exit 2;
}
[[ -L "$root/current" && -f "$root/state/database-marker" && ! -L "$root/state/database-marker" ]] || {
  echo 'BLOCKED: managed V2 release or database marker is unavailable.' >&2; exit 2;
}
release=$(readlink -f "$root/current")
[[ "$release" == "$root/releases/"* && -f "$release/RELEASE_COMMIT" ]] || {
  echo 'BLOCKED: current release is outside the managed release directory.' >&2; exit 2;
}
sha=$(cat "$release/RELEASE_COMMIT")
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'BLOCKED: release identity is invalid.' >&2; exit 2; }
for service in api web db; do
  count=$(docker ps --filter "label=com.docker.compose.project=rahgard-staging" --filter "label=com.docker.compose.service=$service" -q | wc -l)
  [[ "$count" == 1 ]] || { echo "BLOCKED: expected one running $service container." >&2; exit 2; }
done
api_image=$(docker inspect -f '{{.Config.Image}}' "$(docker ps --filter 'label=com.docker.compose.project=rahgard-staging' --filter 'label=com.docker.compose.service=api' -q)")
web_image=$(docker inspect -f '{{.Config.Image}}' "$(docker ps --filter 'label=com.docker.compose.project=rahgard-staging' --filter 'label=com.docker.compose.service=web' -q)")
[[ "$api_image" == "rahgard-api:$sha" && "$web_image" == "rahgard-web:$sha" ]] || {
  echo 'BLOCKED: running API/Web image identities differ from the current release.' >&2; exit 2;
}
marker=$(cat "$root/state/database-marker")
[[ "$marker" =~ ^[a-fA-F0-9]{48}$ ]] || { echo 'BLOCKED: protected database marker is invalid.' >&2; exit 2; }
export RAHGARD_RELEASE_SHA="$sha"
export RAHGARD_PILOT_DATABASE_MARKER="$marker"
export RAHGARD_SERVER_OPERATOR_PRINCIPAL=ssh:zoneroot

tmp=$(mktemp "${TMPDIR:-/tmp}/rahgard-owner-compose.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
# The dedicated MFA directory is intentionally mode 0700 and owned by the API
# UID. Validate its path and fixed credential filenames as root, while keeping
# the authenticated operator process and Docker client under zoneroot.
sudo -n python3 "$release/scripts/ops/rahgard_runtime_compose.py" \
  --env-file "$env_file" --release "$release" --format nul > "$tmp"
mapfile -d '' -t compose < "$tmp"
rm -f -- "$tmp"
trap - EXIT
[[ ${#compose[@]} -ge 6 && "${compose[0]}" == docker && "${compose[1]}" == compose ]] || {
  echo 'BLOCKED: protected Compose selector returned invalid arguments.' >&2; exit 2;
}
compose+=( -f "$release/deploy/staging/compose.owner-operator.yaml" )
operator_uid=$(id -u)
operator_gid=$(id -g)
[[ "$operator_uid" =~ ^[0-9]+$ && "$operator_gid" =~ ^[0-9]+$ ]] || {
  echo 'BLOCKED: authorized operator numeric identity is invalid.' >&2; exit 2;
}
"${compose[@]}" run --rm --no-deps --interactive --user "$operator_uid:$operator_gid" owner-operator "$@"
