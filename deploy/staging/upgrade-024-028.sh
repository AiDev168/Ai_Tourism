#!/usr/bin/env bash
# Guarded, additive server-admin schema upgrade. Never deploys or restarts apps.
set -Eeuo pipefail
umask 077

root=/opt/rahgard-staging
database=rahgard_pilot_vps_staging
owner=ai_tourism_owner
env_file="${RAHGARD_DEPLOY_ENV_FILE:-$root/.env}"
expected_current_sha="${1:-}"
target_sha="${2:-}"
backup_name="${3:-}"
backup_sha="${4:-}"
backup_gate="${5:-}"
restore_gate="${6:-}"
approval_gate="${7:-}"
rehearsal_evidence="${8:-}"
[[ "$expected_current_sha" =~ ^[0-9a-f]{40}$ && "$target_sha" =~ ^[0-9a-f]{40}$ \
  && "$backup_name" =~ ^rahgard-[A-Za-z0-9_.-]+\.dump\.enc$ \
  && "$backup_sha" =~ ^[0-9a-f]{64}$ \
  && "$backup_gate" == OFFHOST_COPY_VERIFIED \
  && "$restore_gate" == EXACT_BACKUP_RESTORED_AND_0024_0028_REHEARSED \
  && "$approval_gate" == OWNER_APPROVED_T01_MIGRATION_024_028 \
  && "$rehearsal_evidence" == "$root/incoming/issue27-0024-0028-rehearsal.json" ]] || {
  echo 'Usage: upgrade-024-028.sh <expected-current-sha> <target-sha> <backup-basename> <backup-sha256> OFFHOST_COPY_VERIFIED EXACT_BACKUP_RESTORED_AND_0024_0028_REHEARSED OWNER_APPROVED_T01_MIGRATION_024_028 /opt/rahgard-staging/incoming/issue27-0024-0028-rehearsal.json' >&2
  exit 2
}

release_dir="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
[[ "$(cat "$release_dir/RELEASE_COMMIT")" == "$target_sha" ]] || { echo 'Target source marker mismatch.' >&2; exit 2; }
[[ "$env_file" == "$root/.env" || "$env_file" == "$root/.env.v2" ]] || {
  echo 'Deployment environment file must be the protected staging .env or .env.v2.' >&2; exit 2;
}
[[ -s "$env_file" && -f "$env_file" && ! -L "$env_file" && -f "$root/state/database-marker" && ! -L "$root/state/database-marker" \
  && -f "$root/state/database-initialization-complete" && ! -L "$root/state/database-initialization-complete" ]] || {
  echo 'Protected pilot state is incomplete.' >&2; exit 2;
}
[[ -L "$root/current" ]] || { echo 'Current release symlink is missing.' >&2; exit 2; }
current="$(readlink -f "$root/current")"
[[ "$current" == "$root/releases/"* && "$(cat "$current/RELEASE_COMMIT")" == "$expected_current_sha" ]] || {
  echo 'Current release identity changed or is outside the managed releases directory.' >&2; exit 2;
}

source "$release_dir/deploy/staging/compose-runtime.sh"
compose=()
rahgard_compose_init "$env_file" "$current" compose
ids=()
for service in db api web; do
  mapfile -t ids < <("${compose[@]}" ps -q "$service")
  [[ ${#ids[@]} -eq 1 && -n "${ids[0]}" && "$(docker inspect -f '{{.State.Running}}' "${ids[0]}")" == true \
    && "$(docker inspect -f '{{.State.Health.Status}}' "${ids[0]}")" == healthy ]] || {
    echo "Expected exactly one healthy managed $service container." >&2; exit 2;
  }
  case "$service" in db) db_id=${ids[0]} ;; api) api_id=${ids[0]} ;; web) web_id=${ids[0]} ;; esac
done
for active_id in "$api_id" "$web_id"; do
  [[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.environment_file"}}' "$active_id")" == "$env_file" ]] || {
    echo 'Running API/Web environment-file identity differs from the selected protected deployment config.' >&2; exit 2;
  }
done
[[ "$(docker inspect -f '{{.Name}}' "$db_id" | sed 's#^/##')" == rahgard-staging-db-1 \
  && "$(docker inspect -f '{{.Config.Image}}' "$db_id")" == rahgard-postgres:17-postgis36-vector087 \
  && "$(docker inspect -f '{{.Config.Image}}' "$api_id")" == rahgard-api:9b5b07d0786578abdfac56848baf3c6d1260832e \
  && "$(docker inspect -f '{{.Config.Image}}' "$web_id")" == rahgard-web:9b5b07d0786578abdfac56848baf3c6d1260832e ]] || {
  echo 'Running DB/API/Web image identity differs from the verified migration target.' >&2; exit 2;
}
[[ "$(docker inspect -f '{{.State.Health.Status}}' "$db_id")" == healthy ]] || { echo 'PG17 is unhealthy.' >&2; exit 2; }
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}|{{.Name}}{{end}}{{end}}' "$db_id")
expected_volume=$(sed -n 's/^RAHGARD_PG_VOLUME=//p' "$env_file" | tail -n 1 | tr -d '\r')
expected_volume=${expected_volume:-rahgard_staging_pgdata}
[[ "$volume" == "volume|$expected_volume" ]] || { echo 'Persistent PG volume identity mismatch.' >&2; exit 2; }

# Prevent a second Rahgard API writer on any network attached to this database.
python3 - "$db_id" "$api_id" <<'PY'
import json, subprocess, sys
db_id, expected_api = sys.argv[1:]
db = json.loads(subprocess.check_output(["docker", "inspect", db_id], text=True))[0]
networks = set(db["NetworkSettings"]["Networks"])
ids = subprocess.check_output(["docker", "ps", "-q"], text=True).split()
for start in range(0, len(ids), 64):
    rows = json.loads(subprocess.check_output(["docker", "inspect", *ids[start:start+64]], text=True))
    for row in rows:
        if row["Id"] == expected_api:
            continue
        image = row["Config"].get("Image", "")
        attached = networks.intersection(row["NetworkSettings"]["Networks"])
        if attached and (image.startswith("rahgard-api:") or image.startswith("rahgard-v2-api:")):
            raise SystemExit("A second Rahgard API container can reach the production database network.")
PY

marker=$(cat "$root/state/database-marker")
[[ "$marker" =~ ^[a-fA-F0-9]{48}$ ]] || { echo 'Protected DB marker format is invalid.' >&2; exit 2; }
db_identity=$(docker exec "$db_id" psql -XqAt -U "$owner" -d "$database" -c \
  "SELECT current_database()||'|'||current_setting('server_version_num')::int/10000||'|'||current_user||'|'||(SELECT count(*) FROM public.rahgard_private_pilot_marker)||'|'||(SELECT min(marker_value) FROM public.rahgard_private_pilot_marker)||'|'||(CASE WHEN (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN 't' ELSE 'f' END)")
[[ "$db_identity" == "${database}|17|${owner}|1|${marker}|t" ]] || { echo 'Database name/version/role/marker or privileged migrator identity mismatch.' >&2; exit 2; }

backup="$root/backups/$backup_name"
[[ -f "$backup" && ! -L "$backup" && -s "$backup" \
  && -f "$backup.sha256" && ! -L "$backup.sha256" && -f "$backup.hmac" && ! -L "$backup.hmac" ]] || {
  echo 'Fresh protected encrypted backup bundle is incomplete.' >&2; exit 2;
}
actual_backup_sha=$(sha256sum "$backup" | cut -d' ' -f1)
[[ "$actual_backup_sha" == "$backup_sha" ]] || { echo 'Backup digest differs from the verified off-host copy.' >&2; exit 2; }
(cd "$root/backups" && sha256sum --check -- "$backup_name.sha256" >/dev/null) || { echo 'Backup checksum sidecar failed.' >&2; exit 2; }
[[ -f "$root/secrets/backup_encryption_passphrase" && ! -L "$root/secrets/backup_encryption_passphrase" \
  && -f "$root/secrets/portable_bundle_hmac_key" && ! -L "$root/secrets/portable_bundle_hmac_key" ]] || {
  echo 'Protected backup verification keys are unavailable.' >&2; exit 2;
}
python3 - "$root/secrets/portable_bundle_hmac_key" "$backup" "$backup.hmac" <<'PY'
import hashlib, hmac, os, re, sys
key_path, archive, sidecar = sys.argv[1:]
key = open(key_path, 'rb').read()
if len(key) < 32: raise SystemExit('Protected HMAC key is invalid.')
line = open(sidecar, encoding='ascii').read(257)
m = re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9_.-]+)\n', line)
if not m or m.group(2) != os.path.basename(archive): raise SystemExit('Backup HMAC sidecar is invalid.')
mac = hmac.new(key, digestmod=hashlib.sha256)
with open(archive, 'rb') as stream:
    for block in iter(lambda: stream.read(1024*1024), b''): mac.update(block)
if not hmac.compare_digest(mac.hexdigest(), m.group(1)): raise SystemExit('Backup HMAC verification failed.')
PY
[[ "$(findmnt -T /dev/shm -n -o FSTYPE)" == tmpfs && -w /dev/shm ]] || { echo 'Writable tmpfs required for decryptability check.' >&2; exit 2; }
plain_dir=$(mktemp -d /dev/shm/rahgard-024-028.XXXXXX)
chmod 0700 "$plain_dir"
ddl_owner_prepared=0
cleanup_temporary_ddl_grants() {
  (( ddl_owner_prepared == 1 )) || return 0
  role_exists=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner')")
  if [[ "$role_exists" != t ]]; then ddl_owner_prepared=0; return 0; fi
  docker exec -i "$db_id" psql -Xq -v ON_ERROR_STOP=1 -U "$owner" -d "$database" <<'SQL'
REVOKE CREATE ON DATABASE rahgard_pilot_vps_staging FROM rahgard_pilot_ddl_owner;
REVOKE CREATE ON SCHEMA identity FROM rahgard_pilot_ddl_owner;
REVOKE REFERENCES ON identity.users FROM rahgard_pilot_ddl_owner;
REVOKE SELECT,INSERT ON system.schema_migrations FROM rahgard_pilot_ddl_owner;
REVOKE SELECT ON public.rahgard_private_pilot_marker FROM rahgard_pilot_ddl_owner;
REVOKE USAGE ON SCHEMA system,public FROM rahgard_pilot_ddl_owner;
SQL
  ddl_owner_prepared=0
}
cleanup_on_exit() {
  local status=$?
  if ! cleanup_temporary_ddl_grants; then
    echo 'WARNING: restricted DDL-owner temporary grant cleanup failed; inspect grants before any retry.' >&2
    status=3
  fi
  rm -rf -- "$plain_dir"
  exit "$status"
}
trap cleanup_on_exit EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:"$root/secrets/backup_encryption_passphrase" -in "$backup" -out "$plain_dir/backup.dump"
docker exec -i "$db_id" pg_restore --list < "$plain_dir/backup.dump" >/dev/null
rm -f -- "$plain_dir/backup.dump"

# Validate the exact old 0023 ledger and source SQL directly from this immutable
# release archive. Migration SQL hashes are derived from the deployed files.
[[ -f "$rehearsal_evidence" && ! -L "$rehearsal_evidence" ]] || { echo 'Exact-backup 0024–0028 rehearsal evidence is missing.' >&2; exit 2; }
python3 - "$rehearsal_evidence" "$target_sha" "$backup_sha" <<'PY'
import json, re, sys
path, source_sha, backup_sha = sys.argv[1:]
e = json.load(open(path, encoding='utf-8'))
if (e.get('migration_sql_source_sha') != source_sha
    or e.get('backup_sha256') != backup_sha
    or e.get('checksum_hmac_and_archive') != 'passed'
    or e.get('existing_account_and_credential_contents_preserved') is not True
    or e.get('counts_before') != e.get('counts_after')
    or e.get('rls_and_app_grants') != 'passed'):
    raise SystemExit('Rehearsal evidence is not bound to the exact source, backup and preservation assertions.')
rows = e.get('after_ledger')
if not isinstance(rows, list) or len(rows) != 27 or rows[-1].split('|', 1)[0] != '0028_server_ai_provider_actor_context':
    raise SystemExit('Rehearsal ledger does not end at the exact 0028 target.')
for row in rows:
    if not re.fullmatch(r'[0-9]{4}_[a-z0-9_]+\|[0-9a-f]{64}', row):
        raise SystemExit('Rehearsal ledger row is malformed.')
PY

mapfile -t expected_rows < <(python3 - "$release_dir" <<'PY'
import hashlib, json, pathlib, re, sys
release = pathlib.Path(sys.argv[1])
manifest = json.loads((release/'docs/operations/evidence/issue27/R3-live-snapshot-2026-11-25.json').read_text(encoding='utf-8'))
db = manifest['vps']['database']
if (db.get('name') != 'rahgard_pilot_vps_staging' or db.get('volume') != 'rahgard_staging_pgdata'
    or db.get('marker_matches_protected_host_state') is not True or db.get('postgresql','').split('.')[0] != '17'
    or len(db.get('migration_ledger',[])) != 22):
    raise SystemExit('Committed baseline manifest is not the verified 0023 target.')
for row in db['migration_ledger']:
    print('BASE|' + row['migration_id'] + '|' + row['sha256'])
files = (
    ('0024_partner_review_audit_actions','024_partner_review_audit_actions.sql'),
    ('0025_owner_control_center','025_owner_control_center.sql'),
    ('0026_platform_reviewer_mfa','026_platform_reviewer_mfa.sql'),
    ('0027_server_ai_provider_admin','027_server_ai_provider_admin.sql'),
    ('0028_server_ai_provider_actor_context','028_server_ai_provider_actor_context.sql'),
)
for migration_id, filename in files:
    raw = (release/'engineering/pilot/sql'/filename).read_bytes()
    if not raw or b'\r' in raw.replace(b'\r\n',b''):
        raise SystemExit('Migration source missing or has unsupported line endings.')
    print('PENDING|' + migration_id + '|' + hashlib.sha256(raw).hexdigest())
PY
)
[[ ${#expected_rows[@]} -eq 27 ]] || { echo 'Committed baseline or migration source list is incomplete.' >&2; exit 2; }
expected_base=()
expected_pending=()
for row in "${expected_rows[@]}"; do
  IFS='|' read -r kind migration_id migration_hash <<<"$row"
  [[ "$migration_hash" =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid expected migration checksum.' >&2; exit 2; }
  if [[ "$kind" == BASE ]]; then expected_base+=("$migration_id:$migration_hash");
  elif [[ "$kind" == PENDING ]]; then expected_pending+=("$migration_id:$migration_hash");
  else echo 'Invalid expected migration row type.' >&2; exit 2; fi
done
[[ ${#expected_base[@]} -eq 22 && ${#expected_pending[@]} -eq 5 ]] || { echo 'Expected migration history has an invalid shape.' >&2; exit 2; }
ledger() {
  docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "BEGIN READ ONLY; SELECT migration_id||':'||rtrim(sha256) FROM system.schema_migrations ORDER BY migration_id; COMMIT;" | tr -d '\r'
}
aggregate_counts() {
  docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM knowledge.production_destinations)"
}
mapfile -t actual_rows < <(ledger)
[[ ${#actual_rows[@]} -ge 22 && ${#actual_rows[@]} -le 27 ]] || { echo 'Unexpected migration ledger row count.' >&2; exit 2; }
for index in "${!expected_base[@]}"; do
  [[ "${actual_rows[$index]}" == "${expected_base[$index]}" ]] || { echo 'Migration baseline checksum/order differs; no DDL applied.' >&2; exit 2; }
done
pending_count=$((${#actual_rows[@]} - 22))
for ((index=0; index<pending_count; index++)); do
  [[ "${actual_rows[22+index]}" == "${expected_pending[$index]}" ]] || { echo 'Migration prefix checksum/order differs; no DDL applied.' >&2; exit 2; }
done
if (( pending_count == 5 )); then
  owner_state=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "SELECT count(*)=1 AND bool_and(NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AND NOT rolcanlogin AND shobj_description(oid,'pg_authid')='rahgard-t01-0027-0028-ddl-owner') FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner' AND (SELECT count(*)=3 AND count(DISTINCT p.proowner)=1 FROM pg_proc p WHERE p.oid IN ('identity.has_ai_provider_admin_capability(uuid)'::regprocedure,'identity.has_ai_provider_admin_step_up()'::regprocedure,'identity.has_privileged_admin_step_up()'::regprocedure) AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner')) AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid=(SELECT oid FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner') OR m.member=(SELECT oid FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner'))")
  [[ "$owner_state" == t ]] || { echo 'Completed migrations do not have the exact restricted function owner.' >&2; exit 3; }
  ddl_owner_prepared=1
  cleanup_temporary_ddl_grants
  docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "SET ROLE ai_tourism_app; SET app.actor_id='00000000-0000-0000-0000-000000000000'; SELECT partner.has_platform_capability('00000000-0000-0000-0000-000000000000','organization_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','service_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','offer_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','admin_overview_read') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','candidate_review') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','source_review') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','catalogue_publish') IS FALSE AND identity.has_ai_provider_admin_capability('00000000-0000-0000-0000-000000000000') IS FALSE; RESET ROLE" \
    | grep -Fxq t || { echo 'Application-role admin capability query failed.' >&2; exit 3; }
  echo 'ALREADY_APPLIED: exact migrations 0024–0028 checksums match; no migration SQL replayed.'
  exit 0
fi
counts_before=$(aggregate_counts)

for index in "${!expected_pending[@]}"; do
  (( index >= pending_count )) || continue
  IFS=':' read -r migration_id migration_hash <<<"${expected_pending[$index]}"
  number=$((24 + index))
  filename="$(printf '%03d' "$number")_"
  migration_file=$(find "$release_dir/engineering/pilot/sql" -maxdepth 1 -type f -name "${filename}*.sql" -print -quit)
  [[ -n "$migration_file" && -f "$migration_file" && ! -L "$migration_file" ]] || { echo "Migration source $migration_id is missing." >&2; exit 2; }
  [[ "$(sha256sum "$migration_file" | cut -d' ' -f1)" == "$migration_hash" ]] || { echo "Migration source hash changed for $migration_id." >&2; exit 2; }
  if [[ "$number" == 27 ]]; then
    docker exec -i "$db_id" psql -Xq -v ON_ERROR_STOP=1 -U "$owner" -d "$database" <<'SQL'
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner') THEN
    EXECUTE 'CREATE ROLE rahgard_pilot_ddl_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
    EXECUTE 'COMMENT ON ROLE rahgard_pilot_ddl_owner IS ''rahgard-t01-0027-0028-ddl-owner''';
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner'
                AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolcanlogin
                     OR shobj_description(oid,'pg_authid') IS DISTINCT FROM 'rahgard-t01-0027-0028-ddl-owner'))
     OR EXISTS (SELECT 1 FROM pg_auth_members m
                WHERE m.roleid=(SELECT oid FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner')
                   OR m.member=(SELECT oid FROM pg_roles WHERE rolname='rahgard_pilot_ddl_owner')) THEN
    RAISE EXCEPTION 'existing restricted DDL owner role has unsafe attributes or ownership';
  END IF;
END
$role$;
SQL
    ddl_owner_prepared=1
    docker exec -i "$db_id" psql -Xq -v ON_ERROR_STOP=1 -U "$owner" -d "$database" <<'SQL'
GRANT CREATE ON DATABASE rahgard_pilot_vps_staging TO rahgard_pilot_ddl_owner;
GRANT USAGE,CREATE ON SCHEMA identity TO rahgard_pilot_ddl_owner;
GRANT REFERENCES ON identity.users TO rahgard_pilot_ddl_owner;
GRANT USAGE ON SCHEMA system,partner,public TO rahgard_pilot_ddl_owner;
GRANT SELECT,INSERT ON system.schema_migrations TO rahgard_pilot_ddl_owner;
GRANT SELECT ON public.rahgard_private_pilot_marker TO rahgard_pilot_ddl_owner;
GRANT SELECT (user_id,enabled_at) ON identity.platform_admin_mfa TO rahgard_pilot_ddl_owner;
GRANT SELECT (user_id,session_id,revoked_at,expires_at) ON identity.platform_admin_step_up TO rahgard_pilot_ddl_owner;
GRANT EXECUTE ON FUNCTION identity.has_platform_admin_capability(uuid),partner.current_actor_id() TO rahgard_pilot_ddl_owner;
SQL
  elif [[ "$number" == 28 ]]; then
    ddl_owner_prepared=1
    docker exec -i "$db_id" psql -Xq -v ON_ERROR_STOP=1 -U "$owner" -d "$database" <<'SQL'
GRANT USAGE ON SCHEMA system,partner,public TO rahgard_pilot_ddl_owner;
GRANT SELECT,INSERT ON system.schema_migrations TO rahgard_pilot_ddl_owner;
GRANT SELECT ON public.rahgard_private_pilot_marker TO rahgard_pilot_ddl_owner;
SQL
  fi
  env_args=(
    -e "RAHGARD_PILOT_DATABASE_MARKER=$marker"
    -e "RAHGARD_PILOT_MIGRATION_0023_SHA256=${expected_base[21]##*:}"
  )
  for prior_index in 0 1 2 3 4; do
    prior_number=$((24 + prior_index))
    prior_env=$(printf 'RAHGARD_PILOT_MIGRATION_%04d_SHA256' "$prior_number")
    env_args+=( -e "$prior_env=${expected_pending[$prior_index]##*:}" )
  done
  psql_user="$owner"
  migration_input="$migration_file"
  if [[ "$number" == 27 || "$number" == 28 ]]; then
    psql_user="$owner"
    { printf 'SET ROLE rahgard_pilot_ddl_owner;\n'; cat "$migration_file"; printf '\nRESET ROLE;\n'; } > "$plain_dir/migration.sql"
    migration_input="$plain_dir/migration.sql"
  fi
  docker exec -i "${env_args[@]}" "$db_id" psql -Xq -v ON_ERROR_STOP=1 -U "$psql_user" -d "$database" < "$migration_input"
  actual=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
    "SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='$migration_id'")
  [[ "$actual" == "$migration_hash" ]] || { echo "Recorded checksum differs after $migration_id." >&2; exit 3; }
  echo "MIGRATION_APPLIED $migration_id sha256=$migration_hash"
done

cleanup_temporary_ddl_grants
mapfile -t actual_rows < <(ledger)
[[ ${#actual_rows[@]} -eq 27 ]] || { echo 'Final migration ledger does not contain exactly 27 rows.' >&2; exit 3; }
for index in "${!expected_base[@]}"; do [[ "${actual_rows[$index]}" == "${expected_base[$index]}" ]] || { echo 'Baseline ledger changed after migration.' >&2; exit 3; }; done
for index in "${!expected_pending[@]}"; do [[ "${actual_rows[22+index]}" == "${expected_pending[$index]}" ]] || { echo 'Final ledger checksum/order mismatch.' >&2; exit 3; }; done
[[ "$(aggregate_counts)" == "$counts_before" ]] || { echo 'Critical application row counts changed during migration.' >&2; exit 3; }
docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
  "SELECT has_function_privilege('ai_tourism_app','identity.has_ai_provider_admin_capability(uuid)','EXECUTE') AND has_function_privilege('ai_tourism_app','identity.has_ai_provider_admin_step_up()','EXECUTE') AND has_function_privilege('ai_tourism_app','identity.has_platform_admin_capability(uuid)','EXECUTE') AND has_function_privilege('ai_tourism_app','partner.current_actor_id()','EXECUTE') AND has_function_privilege('rahgard_pilot_ddl_owner','partner.current_actor_id()','EXECUTE') AND has_function_privilege('rahgard_pilot_ddl_owner','identity.has_platform_admin_capability(uuid)','EXECUTE') AND NOT has_table_privilege('ai_tourism_app','identity.ai_provider_admin_grants','SELECT') AND NOT has_table_privilege('ai_tourism_app','identity.ai_provider_admin_grant_events','SELECT')" | grep -Fxq t || {
  echo 'Application-role provider/admin capability permission contract failed.' >&2; exit 3;
}
docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d "$database" -c \
  "SET ROLE ai_tourism_app; SET app.actor_id='00000000-0000-0000-0000-000000000000'; SELECT partner.has_platform_capability('00000000-0000-0000-0000-000000000000','organization_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','service_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','offer_review') IS FALSE AND partner.has_platform_capability('00000000-0000-0000-0000-000000000000','admin_overview_read') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','candidate_review') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','source_review') IS FALSE AND identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000000','catalogue_publish') IS FALSE AND identity.has_ai_provider_admin_capability('00000000-0000-0000-0000-000000000000') IS FALSE; RESET ROLE" \
  | grep -Fxq t || { echo 'Actual application-role capability query failed.' >&2; exit 3; }
trap - EXIT
echo 'PASS: guarded production migrations 0024–0028 applied; PostgreSQL volume and application records were preserved.'
