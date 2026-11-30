#!/usr/bin/env bash
# Guarded additive migration 0030. This script never replaces a volume or app.
set -Eeuo pipefail
umask 077

root=/opt/rahgard-staging
database=rahgard_pilot_vps_staging
db_owner=ai_tourism_owner
env_file="${RAHGARD_DEPLOY_ENV_FILE:-$root/.env.v2}"
expected_current_sha="${1:-}"
target_sha="${2:-}"
backup_name="${3:-}"
backup_sha="${4:-}"
backup_gate="${5:-}"
restore_gate="${6:-}"
rehearsal="${7:-}"
[[ "$expected_current_sha" =~ ^[0-9a-f]{40}$ && "$target_sha" =~ ^[0-9a-f]{40}$ \
  && "$backup_name" =~ ^rahgard-[A-Za-z0-9_.-]+\.dump\.enc$ \
  && "$backup_sha" =~ ^[0-9a-f]{64}$ \
  && "$backup_gate" == OFFHOST_COPY_VERIFIED \
  && "$restore_gate" == EXACT_BACKUP_RESTORED_AND_0030_REHEARSED \
  && "$rehearsal" == "$root/incoming/issue27-0030-rehearsal.json" ]] || {
  echo 'Usage: upgrade-030-provider-admin-grant.sh <current-sha> <target-sha> <backup-name> <backup-sha256> OFFHOST_COPY_VERIFIED EXACT_BACKUP_RESTORED_AND_0030_REHEARSED /opt/rahgard-staging/incoming/issue27-0030-rehearsal.json' >&2
  exit 2
}
[[ "$env_file" == "$root/.env.v2" && -s "$env_file" && -f "$env_file" && ! -L "$env_file" \
  && -L "$root/current" && -f "$root/state/database-marker" && ! -L "$root/state/database-marker" ]] || {
  echo 'Protected V2 deployment state is incomplete.' >&2; exit 2;
}
target_dir="$root/releases/$target_sha"
current="$(readlink -f "$root/current")"
[[ "$current" == "$root/releases/$expected_current_sha" \
  && "$(cat "$current/RELEASE_COMMIT")" == "$expected_current_sha" \
  && "$target_dir" == "$root/releases/$target_sha" \
  && -f "$target_dir/RELEASE_COMMIT" && ! -L "$target_dir/RELEASE_COMMIT" \
  && "$(cat "$target_dir/RELEASE_COMMIT")" == "$target_sha" ]] || {
  echo 'Current or target release identity differs from the guarded arguments.' >&2; exit 2;
}

source "$current/deploy/staging/compose-runtime.sh"
compose=()
rahgard_compose_init "$env_file" "$current" compose
ids=()
for service in db api web; do
  mapfile -t ids < <("${compose[@]}" ps -q "$service")
  [[ ${#ids[@]} -eq 1 && -n "${ids[0]}" \
    && "$(docker inspect -f '{{.State.Running}}' "${ids[0]}")" == true \
    && "$(docker inspect -f '{{.State.Health.Status}}' "${ids[0]}")" == healthy ]] || {
    echo "Expected exactly one healthy managed $service container." >&2; exit 2;
  }
  case "$service" in db) db_id=${ids[0]} ;; api) api_id=${ids[0]} ;; web) web_id=${ids[0]} ;; esac
done
[[ "$(docker inspect -f '{{.Config.Image}}' "$api_id")" == "rahgard-api:$expected_current_sha" \
  && "$(docker inspect -f '{{.Config.Image}}' "$web_id")" == "rahgard-web:$expected_current_sha" \
  && "$(docker inspect -f '{{.Config.Image}}' "$db_id")" == rahgard-postgres:17-postgis36-vector087 ]] || {
  echo 'Running image identities differ from the pre-migration release.' >&2; exit 2;
}
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}|{{.Name}}{{end}}{{end}}' "$db_id")
expected_volume=$(sed -n 's/^RAHGARD_PG_VOLUME=//p' "$env_file" | tail -n 1 | tr -d '\r')
expected_volume=${expected_volume:-rahgard_staging_pgdata}
[[ "$volume" == "volume|$expected_volume" ]] || { echo 'Persistent PG volume identity mismatch.' >&2; exit 2; }

# Refuse a second Rahgard API with access to the production database network.
python3 - "$db_id" "$api_id" <<'PY'
import json, subprocess, sys
db_id, expected_api = sys.argv[1:]
db = json.loads(subprocess.check_output(["docker", "inspect", db_id], text=True))[0]
networks = set(db["NetworkSettings"]["Networks"])
ids = subprocess.check_output(["docker", "ps", "-q"], text=True).split()
for start in range(0, len(ids), 64):
    for row in json.loads(subprocess.check_output(["docker", "inspect", *ids[start:start+64]], text=True)):
        if row["Id"] == expected_api:
            continue
        attached = networks.intersection(row["NetworkSettings"]["Networks"])
        if attached and row["Config"].get("Image", "").startswith(("rahgard-api:", "rahgard-v2-api:")):
            raise SystemExit("A second Rahgard API writer can reach the persistent DB network.")
PY

marker=$(cat "$root/state/database-marker")
[[ "$marker" =~ ^[a-fA-F0-9]{48}$ ]] || { echo 'Protected DB marker format is invalid.' >&2; exit 2; }
backup="$root/backups/$backup_name"
[[ -f "$backup" && ! -L "$backup" && -s "$backup" \
  && -f "$backup.sha256" && ! -L "$backup.sha256" \
  && -f "$backup.hmac" && ! -L "$backup.hmac" ]] || { echo 'Fresh encrypted backup bundle is incomplete.' >&2; exit 2; }
[[ "$(sha256sum "$backup" | cut -d' ' -f1)" == "$backup_sha" ]] || { echo 'Backup digest mismatch.' >&2; exit 2; }
(cd "$root/backups" && sha256sum --check -- "$backup_name.sha256" >/dev/null) || { echo 'Backup SHA sidecar failed.' >&2; exit 2; }
[[ -f "$root/secrets/portable_bundle_hmac_key" && -f "$root/secrets/backup_encryption_passphrase" ]] || {
  echo 'Protected backup verification keys unavailable.' >&2; exit 2;
}
python3 - "$root/secrets/portable_bundle_hmac_key" "$backup" "$backup.hmac" <<'PY'
import hashlib, hmac, os, re, sys
key_path, archive, sidecar = sys.argv[1:]
key = open(key_path, "rb").read()
line = open(sidecar, encoding="ascii").read(257)
match = re.fullmatch(r"([0-9a-f]{64})  ([A-Za-z0-9_.-]+)\n", line)
if len(key) < 32 or not match or match.group(2) != os.path.basename(archive):
    raise SystemExit("Backup HMAC structure is invalid.")
mac = hmac.new(key, digestmod=hashlib.sha256)
with open(archive, "rb") as stream:
    for block in iter(lambda: stream.read(1024*1024), b""):
        mac.update(block)
if not hmac.compare_digest(mac.hexdigest(), match.group(1)):
    raise SystemExit("Backup HMAC verification failed.")
PY
tmp=$(mktemp -d /dev/shm/rahgard-030.XXXXXX)
chmod 0700 "$tmp"
trap 'rm -rf -- "$tmp"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:"$root/secrets/backup_encryption_passphrase" \
  -in "$backup" -out "$tmp/database.dump" 2>/dev/null || { echo 'Backup decryptability check failed.' >&2; exit 2; }
docker exec -i "$db_id" pg_restore --list < "$tmp/database.dump" >/dev/null || { echo 'Backup is not a readable PostgreSQL archive.' >&2; exit 2; }

migration="$target_dir/engineering/pilot/sql/030_server_operator_provider_admin_grant.sql"
migration_28="$target_dir/engineering/pilot/sql/028_server_ai_provider_actor_context.sql"
migration_29="$target_dir/engineering/pilot/sql/029_server_operator_owner_bootstrap.sql"
[[ -f "$migration" && ! -L "$migration" && -f "$migration_28" && ! -L "$migration_28" \
  && -f "$migration_29" && ! -L "$migration_29" ]] || { echo 'Exact migration SQL is missing from the immutable target release.' >&2; exit 2; }
hash_28=$(sha256sum "$migration_28" | cut -d' ' -f1)
hash_29=$(sha256sum "$migration_29" | cut -d' ' -f1)
hash_30=$(sha256sum "$migration" | cut -d' ' -f1)
[[ -f "$rehearsal" && ! -L "$rehearsal" ]] || { echo 'Exact-backup rehearsal evidence is missing.' >&2; exit 2; }
python3 - "$rehearsal" "$backup_sha" "$target_sha" "$hash_30" <<'PY'
import json, re, sys
path, backup_sha, source_sha, migration_sha = sys.argv[1:]
e=json.load(open(path,encoding="utf-8"))
if (e.get("migration_sql_source_sha") != source_sha
    or e.get("migration_0030_sha256") != migration_sha
    or e.get("backup_sha256") != backup_sha
    or e.get("backup_hmac_decrypt_archive") != "passed"
    or e.get("data_counts_preserved") is not True
    or e.get("restore_isolated_networkless") is not True
    or e.get("migration_0030_rehearsal") != "passed"):
    raise SystemExit("Restore/migration rehearsal evidence is not bound to this exact release and backup.")
rows=e.get("after_ledger")
if not isinstance(rows,list) or len(rows)!=29 or not rows[-1].startswith("0030_server_operator_provider_admin_grant|"):
    raise SystemExit("Isolated rehearsal ledger does not end at the exact 0030 migration.")
for row in rows:
    if not re.fullmatch(r"[0-9]{4}_[a-z0-9_]+\|[0-9a-f]{64}",row):
        raise SystemExit("Rehearsal ledger row malformed.")
PY

ledger=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM system.schema_migrations)||'|'||(SELECT max(migration_id) FROM system.schema_migrations)||'|'||(SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0028_server_ai_provider_actor_context')||'|'||(SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0029_server_operator_owner_bootstrap')||'|'||(SELECT count(*) FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant')||'|'||COALESCE((SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant'),'')")
identity=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT current_database(),current_setting('server_version_num')::int/10000,current_user,(SELECT count(*) FROM public.rahgard_private_pilot_marker),(SELECT min(marker_value) FROM public.rahgard_private_pilot_marker),(SELECT rolsuper FROM pg_roles WHERE rolname=current_user)")
[[ "$identity" == "$database|17|$db_owner|1|$marker|t" ]] || { echo 'Live database identity/role/marker mismatch; no DDL applied.' >&2; exit 2; }
if [[ "$ledger" == "29|0030_server_operator_provider_admin_grant|$hash_28|$hash_29|1|$hash_30" ]]; then
  echo "ALREADY_APPLIED source=$target_sha ledger_rows=29 migration_0030_sha256=$hash_30 no_ddl=true"
  exit 0
fi
[[ "$ledger" == "28|0029_server_operator_owner_bootstrap|$hash_28|$hash_29|0|" ]] || {
  echo 'Live migration ledger is not the exact expected 0029 prefix; no DDL applied.' >&2; exit 2;
}
counts_before=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.platform_grants WHERE revoked_at IS NULL),(SELECT count(*) FROM identity.catalogue_review_grants WHERE revoked_at IS NULL),(SELECT count(*) FROM identity.ai_provider_admin_grants WHERE revoked_at IS NULL)")
docker exec -i -e RAHGARD_PILOT_DATABASE_MARKER="$marker" \
  -e RAHGARD_PILOT_MIGRATION_0028_SHA256="$hash_28" \
  -e RAHGARD_PILOT_MIGRATION_0029_SHA256="$hash_29" \
  -e RAHGARD_PILOT_MIGRATION_0030_SHA256="$hash_30" "$db_id" \
  psql -Xq -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" < "$migration"
counts_after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.platform_grants WHERE revoked_at IS NULL),(SELECT count(*) FROM identity.catalogue_review_grants WHERE revoked_at IS NULL),(SELECT count(*) FROM identity.ai_provider_admin_grants WHERE revoked_at IS NULL)")
[[ "$counts_before" == "$counts_after" ]] || { echo 'Existing user/traveler/company/grant counts changed; inspect immediately.' >&2; exit 3; }
after=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM system.schema_migrations)||'|'||(SELECT max(migration_id) FROM system.schema_migrations)||'|'||(SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant')||'|'||(SELECT count(*) FROM identity.ai_provider_admin_grants WHERE granted_by_operator IS NOT NULL)||'|'||(SELECT count(*) FROM identity.ai_provider_admin_grant_events WHERE actor_principal='ssh:zoneroot' AND actor_user_id IS NULL)")
[[ "$after" == "29|0030_server_operator_provider_admin_grant|$hash_30|0|0" ]] || { echo 'Post-migration ledger/actor-contract verification failed.' >&2; exit 3; }
echo "MIGRATION_0030_PASS source=$target_sha ledger_rows=29 data_counts_preserved=true no_volume_change=true"
