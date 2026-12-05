#!/usr/bin/env bash
# Guarded additive G2-B migration. Applies 0032 only; never restarts services.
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
rehearsal="${5:-}"
backup_gate="${6:-}"
restore_gate="${7:-}"
[[ "$expected_current_sha" =~ ^[0-9a-f]{40}$ && "$target_sha" =~ ^[0-9a-f]{40}$ \
  && "$backup_name" =~ ^rahgard-[A-Za-z0-9_.-]+\.dump\.enc$ \
  && "$backup_sha" =~ ^[0-9a-f]{64}$ \
  && "$backup_gate" == OFFHOST_COPY_VERIFIED \
  && "$restore_gate" == EXACT_BACKUP_RESTORED_AND_0032_REHEARSED \
  && "$rehearsal" == "$root/incoming/issue27-0032-rehearsal.json" ]] || {
  echo 'Usage: upgrade-032-ai-gap-fill-proposals.sh <current-sha> <target-sha> <backup-name> <backup-sha256> /opt/rahgard-staging/incoming/issue27-0032-rehearsal.json OFFHOST_COPY_VERIFIED EXACT_BACKUP_RESTORED_AND_0032_REHEARSED' >&2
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
  && -f "$target_dir/RELEASE_COMMIT" && ! -L "$target_dir/RELEASE_COMMIT" \
  && "$(cat "$target_dir/RELEASE_COMMIT")" == "$target_sha" ]] || {
  echo 'Current or target release identity differs from guarded arguments.' >&2; exit 2;
}
source "$current/deploy/staging/compose-runtime.sh"
compose=(); rahgard_compose_init "$env_file" "$current" compose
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
  echo 'Running image identities differ from the expected pre-migration release.' >&2; exit 2;
}
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}|{{.Name}}{{end}}{{end}}' "$db_id")
expected_volume=$(sed -n 's/^RAHGARD_PG_VOLUME=//p' "$env_file" | tail -n 1 | tr -d '\r')
expected_volume=${expected_volume:-rahgard_staging_pgdata}
[[ "$volume" == "volume|rahgard_staging_pgdata" && "$expected_volume" == rahgard_staging_pgdata ]] || {
  echo 'Persistent PG volume identity mismatch.' >&2; exit 2;
}
marker=$(cat "$root/state/database-marker")
[[ "$marker" =~ ^[a-fA-F0-9]{48}$ ]] || { echo 'Protected DB marker format is invalid.' >&2; exit 2; }
# Refuse any additional Rahgard API attached to the production DB network.
python3 - "$db_id" "$api_id" <<'PY'
import json,subprocess,sys
db_id,api_id=sys.argv[1:]
db=json.loads(subprocess.check_output(['docker','inspect',db_id],text=True))[0]
networks=set(db['NetworkSettings']['Networks'])
ids=subprocess.check_output(['docker','ps','-q'],text=True).split()
for offset in range(0,len(ids),48):
    for row in json.loads(subprocess.check_output(['docker','inspect',*ids[offset:offset+48]],text=True)):
        if row['Id']!=api_id and networks.intersection(row['NetworkSettings']['Networks']) \
                and row['Config'].get('Image','').startswith(('rahgard-api:','rahgard-v2-api:')):
            raise SystemExit('A second API writer can reach the persistent database network')
PY

backup="$root/backups/$backup_name"
[[ -f "$backup" && ! -L "$backup" && -s "$backup" \
  && -f "$backup.sha256" && ! -L "$backup.sha256" \
  && -f "$backup.hmac" && ! -L "$backup.hmac" \
  && -f "$root/secrets/portable_bundle_hmac_key" && -f "$root/secrets/backup_encryption_passphrase" ]] || {
  echo 'Fresh encrypted backup bundle or verification keys are unavailable.' >&2; exit 2;
}
[[ "$(sha256sum "$backup" | cut -d' ' -f1)" == "$backup_sha" ]] || { echo 'Backup digest mismatch.' >&2; exit 2; }
(cd "$root/backups" && sha256sum --check -- "$backup_name.sha256" >/dev/null) || { echo 'Backup SHA sidecar failed.' >&2; exit 2; }
python3 - "$root/secrets/portable_bundle_hmac_key" "$backup" "$backup.hmac" <<'PY'
import hashlib,hmac,os,re,sys
key_path,archive,sidecar=sys.argv[1:]
key=open(key_path,'rb').read(); line=open(sidecar,encoding='ascii').read(257)
match=re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9_.-]+)\n',line)
if len(key)<32 or not match or match.group(2)!=os.path.basename(archive): raise SystemExit('Backup HMAC structure invalid')
mac=hmac.new(key,digestmod=hashlib.sha256)
with open(archive,'rb') as stream:
    for block in iter(lambda:stream.read(1024*1024),b''): mac.update(block)
if not hmac.compare_digest(mac.hexdigest(),match.group(1)): raise SystemExit('Backup HMAC verification failed')
PY
tmp=$(mktemp -d /dev/shm/rahgard-032.XXXXXX); chmod 0700 "$tmp"; trap 'rm -rf -- "$tmp"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:"$root/secrets/backup_encryption_passphrase" \
  -in "$backup" -out "$tmp/database.dump" 2>/dev/null || { echo 'Backup decryptability check failed.' >&2; exit 2; }
docker exec -i "$db_id" pg_restore --list < "$tmp/database.dump" >/dev/null || { echo 'Backup is not a readable PostgreSQL archive.' >&2; exit 2; }

migration="$target_dir/engineering/pilot/sql/032_ai_gap_fill_proposals.sql"
[[ -f "$migration" && ! -L "$migration" && -f "$rehearsal" && ! -L "$rehearsal" ]] || {
  echo 'Exact migration or rehearsal evidence is missing.' >&2; exit 2;
}
hash_32=$(sha256sum "$migration" | cut -d' ' -f1)
[[ "$hash_32" == 9fa71c145d4bfb6ed26609b8b9f4629e9413f667546a74a8328c983025d74bb7 ]] || {
  echo 'Migration 0032 differs from the owner-pinned SQL checksum.' >&2; exit 2;
}
python3 - "$rehearsal" "$backup_sha" "$target_sha" "$hash_32" <<'PY'
import json,re,sys
path,backup,source,migration=sys.argv[1:]; e=json.load(open(path,encoding='utf-8'))
if (e.get('migration_sql_source_sha')!=source or e.get('migration_0032_sha256')!=migration
    or e.get('backup_sha256')!=backup or e.get('backup_hmac_decrypt_archive')!='passed'
    or e.get('data_counts_preserved') is not True or e.get('restore_isolated_networkless') is not True
    or e.get('migration_0032_rehearsal')!='passed'):
    raise SystemExit('Exact-backup 0032 rehearsal evidence is not bound to this release and backup')
before=e.get('before_ledger'); after=e.get('after_ledger')
if (not isinstance(before,list) or len(before)!=30 or not before[-1].startswith('0031_mixed_itinerary_provenance|')
    or not isinstance(after,list) or len(after)!=31 or not after[-1].startswith('0032_ai_gap_fill_proposals|')
    or after[:-1]!=before):
    raise SystemExit('Isolated rehearsal must prove exactly 0031 to 0032 without historical ledger changes')
if any(not re.fullmatch(r'[0-9]{4}_[a-z0-9_]+\|[0-9a-f]{64}',row) for row in before+after):
    raise SystemExit('Rehearsal ledger row malformed')
PY

identity=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT current_database(),current_setting('server_version_num')::int/10000,current_user,(SELECT count(*) FROM public.rahgard_private_pilot_marker),(SELECT min(marker_value) FROM public.rahgard_private_pilot_marker),(SELECT rolsuper FROM pg_roles WHERE rolname=current_user)")
[[ "$identity" == "$database|17|$db_owner|1|$marker|t" ]] || { echo 'Database identity/role/marker mismatch; no DDL applied.' >&2; exit 2; }
ledger_json=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT COALESCE(json_agg(json_build_object('migration_id',migration_id,'sha256',rtrim(sha256)) ORDER BY migration_id),'[]'::json)::text FROM system.schema_migrations")
python3 - "$rehearsal" "$expected_current_sha" "$current" "$volume" "$marker" "$ledger_json" <<'PY'
import json,sys
path,expected,current,volume,marker,ledger=sys.argv[1:]
e=json.load(open(path,encoding='utf-8')); actual=json.loads(ledger)
before=[f"{r['migration_id']}|{r['sha256']}" for r in actual]
if (open(current+'/RELEASE_COMMIT',encoding='ascii').read().strip()!=expected
    or before!=e.get('before_ledger') or len(actual)!=30
    or actual[-1]['migration_id']!='0031_mixed_itinerary_provenance'
    or volume!='volume|rahgard_staging_pgdata' or len(marker)!=48):
    raise SystemExit('Live database differs from exact rehearsed 0031 identity/ledger')
PY

ledger=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT count(*)||'|'||COALESCE(max(migration_id),'')||'|'||COALESCE((SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0032_ai_gap_fill_proposals'),'') FROM system.schema_migrations")
if [[ "$ledger" == "31|0032_ai_gap_fill_proposals|$hash_32" ]]; then
  echo "ALREADY_APPLIED source=$target_sha ledger_rows=31 migration_0032_sha256=$hash_32 no_ddl=true"; exit 0
fi
[[ "$ledger" == "30|0031_mixed_itinerary_provenance|" ]] || { echo 'Ledger is not exact 30-entry 0031 prefix; no DDL applied.' >&2; exit 2; }
counts_before=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.traveler_request_shares),(SELECT count(*) FROM partner.traveler_request_revisions),(SELECT count(*) FROM partner.traveler_request_inbox)")
route_before=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT COALESCE(revision_id::text,''),generation FROM ai_provider.active_routes WHERE capability='chat'")
hash_31=$(docker exec "$db_id" psql -XqAt -U "$db_owner" -d "$database" -c \
  "SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0031_mixed_itinerary_provenance'")
docker exec -i -e RAHGARD_PILOT_DATABASE_MARKER="$marker" -e RAHGARD_PILOT_MIGRATION_0031_SHA256="$hash_31" \
  -e RAHGARD_PILOT_MIGRATION_0032_SHA256="$hash_32" "$db_id" \
  psql -Xq -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" < "$migration"
counts_after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.traveler_request_shares),(SELECT count(*) FROM partner.traveler_request_revisions),(SELECT count(*) FROM partner.traveler_request_inbox)")
route_after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT COALESCE(revision_id::text,''),generation FROM ai_provider.active_routes WHERE capability='chat'")
[[ "$counts_before" == "$counts_after" && "$route_before" == "$route_after" ]] || { echo 'Existing data counts or active provider route changed.' >&2; exit 3; }
after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT count(*),max(migration_id),rtrim((SELECT sha256 FROM system.schema_migrations WHERE migration_id='0032_ai_gap_fill_proposals')),(SELECT count(*) FROM pg_class WHERE oid='travel.itinerary_gap_fill_proposals'::regclass AND relrowsecurity AND relforcerowsecurity),(SELECT count(*) FROM pg_class WHERE oid='travel.itinerary_gap_fill_attempts'::regclass AND relrowsecurity AND relforcerowsecurity),(SELECT count(*) FROM pg_policy WHERE polrelid IN ('travel.itinerary_gap_fill_proposals'::regclass,'travel.itinerary_gap_fill_attempts'::regclass))")
[[ "$after" == "31|0032_ai_gap_fill_proposals|$hash_32|1|1|4" ]] || { echo 'Post-migration ledger or RLS verification failed.' >&2; exit 3; }
echo "MIGRATION_0032_PASS source=$target_sha ledger_rows=31 data_counts_preserved=true provider_route_unchanged=true volume=$expected_volume no_restart=true"
