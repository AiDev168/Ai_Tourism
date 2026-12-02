#!/usr/bin/env bash
# Guarded additive G2-A migration. Does not restart services or replace the DB volume.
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
  && "$restore_gate" == EXACT_BACKUP_RESTORED_AND_0031_REHEARSED \
  && "$rehearsal" == "$root/incoming/issue27-0031-rehearsal.json" ]] || {
  echo 'Usage: upgrade-031-mixed-itinerary-provenance.sh <current-sha> <target-sha> <backup-name> <backup-sha256> OFFHOST_COPY_VERIFIED EXACT_BACKUP_RESTORED_AND_0031_REHEARSED /opt/rahgard-staging/incoming/issue27-0031-rehearsal.json' >&2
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
[[ "$volume" == "volume|$expected_volume" ]] || { echo 'Persistent PG volume identity mismatch.' >&2; exit 2; }
marker=$(cat "$root/state/database-marker")
[[ "$marker" =~ ^[a-fA-F0-9]{48}$ ]] || { echo 'Protected DB marker format is invalid.' >&2; exit 2; }
# No second API writer may be attached to the persistent database network.
python3 - "$db_id" "$api_id" <<'PY'
import json,subprocess,sys
db_id,api_id=sys.argv[1:]
db=json.loads(subprocess.check_output(['docker','inspect',db_id],text=True))[0]
networks=set(db['NetworkSettings']['Networks'])
ids=subprocess.check_output(['docker','ps','-q'],text=True).split()
for offset in range(0,len(ids),48):
    for row in json.loads(subprocess.check_output(['docker','inspect',*ids[offset:offset+48]],text=True)):
        if row['Id']==api_id: continue
        if networks.intersection(row['NetworkSettings']['Networks']) and row['Config'].get('Image','').startswith(('rahgard-api:','rahgard-v2-api:')):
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
import hashlib, hmac, os, re, sys
key_path, archive, sidecar = sys.argv[1:]
key=open(key_path,'rb').read(); line=open(sidecar,encoding='ascii').read(257)
match=re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9_.-]+)\n',line)
if len(key)<32 or not match or match.group(2)!=os.path.basename(archive): raise SystemExit('Backup HMAC structure invalid')
mac=hmac.new(key,digestmod=hashlib.sha256)
with open(archive,'rb') as stream:
    for block in iter(lambda:stream.read(1024*1024),b''): mac.update(block)
if not hmac.compare_digest(mac.hexdigest(),match.group(1)): raise SystemExit('Backup HMAC verification failed')
PY
tmp=$(mktemp -d /dev/shm/rahgard-031.XXXXXX); chmod 0700 "$tmp"; trap 'rm -rf -- "$tmp"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:"$root/secrets/backup_encryption_passphrase" \
  -in "$backup" -out "$tmp/database.dump" 2>/dev/null || { echo 'Backup decryptability check failed.' >&2; exit 2; }
docker exec -i "$db_id" pg_restore --list < "$tmp/database.dump" >/dev/null || { echo 'Backup is not a readable PostgreSQL archive.' >&2; exit 2; }

migration="$target_dir/engineering/pilot/sql/031_mixed_itinerary_provenance.sql"
[[ -f "$migration" && ! -L "$migration" && -f "$rehearsal" && ! -L "$rehearsal" ]] || {
  echo 'Exact migration or rehearsal evidence is missing.' >&2; exit 2;
}
hash_31=$(sha256sum "$migration" | cut -d' ' -f1)
python3 - "$rehearsal" "$backup_sha" "$target_sha" "$hash_31" <<'PY'
import json,re,sys
path,backup,source,migration=sys.argv[1:]; e=json.load(open(path,encoding='utf-8'))
if (e.get('migration_sql_source_sha')!=source or e.get('migration_0031_sha256')!=migration
    or e.get('backup_sha256')!=backup or e.get('backup_hmac_decrypt_archive')!='passed'
    or e.get('data_counts_preserved') is not True or e.get('restore_isolated_networkless') is not True
    or e.get('migration_0031_rehearsal')!='passed'):
    raise SystemExit('Exact-backup 0031 rehearsal evidence is not bound to this release and backup')
rows=e.get('after_ledger')
if not isinstance(rows,list) or len(rows)!=30 or not rows[-1].startswith('0031_mixed_itinerary_provenance|'):
    raise SystemExit('Isolated rehearsal ledger does not end at exact 0031 migration')
if any(not re.fullmatch(r'[0-9]{4}_[a-z0-9_]+\|[0-9a-f]{64}',row) for row in rows):
    raise SystemExit('Rehearsal ledger row malformed')
PY

identity=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT current_database(),current_setting('server_version_num')::int/10000,current_user,(SELECT count(*) FROM public.rahgard_private_pilot_marker),(SELECT min(marker_value) FROM public.rahgard_private_pilot_marker),(SELECT rolsuper FROM pg_roles WHERE rolname=current_user)")
[[ "$identity" == "$database|17|$db_owner|1|$marker|t" ]] || { echo 'Live database identity/role/marker mismatch; no DDL applied.' >&2; exit 2; }
ledger_json=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT COALESCE(json_agg(json_build_object('migration_id',migration_id,'sha256',rtrim(sha256)) ORDER BY migration_id),'[]'::json)::text FROM system.schema_migrations")
release=$(cat "$current/RELEASE_COMMIT")
counts_json=$(docker exec "$db_id" psql -XqAt -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT json_build_object('users',(SELECT count(*) FROM identity.users),'sessions',(SELECT count(*) FROM identity.web_sessions),'trips',(SELECT count(*) FROM travel.trips),'conversations',(SELECT count(*) FROM conversation.conversations),'itineraries',(SELECT count(*) FROM travel.itineraries),'organizations',(SELECT count(*) FROM partner.organizations),'published_destinations',(SELECT count(*) FROM knowledge.production_destinations))::text")
api_image=$(docker inspect -f '{{.Config.Image}}' "$api_id"); web_image=$(docker inspect -f '{{.Config.Image}}' "$web_id")
python3 - "$target_dir" "$expected_current_sha" "$release" "$api_image" "$web_image" "$volume" "$marker" "$ledger_json" <<'PY'
import hashlib,json,sys
from pathlib import Path
target,expected,release,api,web,volume,marker,ledger=sys.argv[1:]
root=Path(target)
contract=json.loads((root/'scripts/ops/rahgard_0030_ledger_baseline.json').read_text(encoding='utf-8'))
actual=json.loads(ledger)
base=contract.get('ledger')
if (contract.get('baseline_release')!=expected or release!=expected
    or contract.get('database')!='rahgard_pilot_vps_staging'
    or contract.get('volume')!='rahgard_staging_pgdata'
    or contract.get('postgres_major')!=17 or volume!='volume|'+contract['volume']
    or len(marker)!=48 or len(base)!=29 or actual[:29]!=base):
    raise SystemExit('Current database identity or complete 29-row baseline ledger mismatch')
source30=root/'engineering/pilot/sql/030_server_operator_provider_admin_grant.sql'
if hashlib.sha256(source30.read_bytes()).hexdigest()!=base[-1]['sha256']:
    raise SystemExit('Immutable 0030 source checksum differs from the protected ledger contract')
source31=root/'engineering/pilot/sql/031_mixed_itinerary_provenance.sql'
hash31=hashlib.sha256(source31.read_bytes()).hexdigest()
if len(actual)==30:
    if actual[-1]!={'migration_id':'0031_mixed_itinerary_provenance','sha256':hash31}:
        raise SystemExit('Unexpected or checksum-mismatched migration after 0030')
elif actual!=base:
    raise SystemExit('Unexpected partial or reordered migration ledger')
PY

ledger=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT count(*)||'|'||COALESCE(max(migration_id),'')||'|'||COALESCE((SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0031_mixed_itinerary_provenance'),'') FROM system.schema_migrations")
if [[ "$ledger" == "30|0031_mixed_itinerary_provenance|$hash_31" ]]; then
  echo "ALREADY_APPLIED source=$target_sha ledger_rows=30 migration_0031_sha256=$hash_31 no_ddl=true"; exit 0
fi
[[ "$ledger" == "29|0030_server_operator_provider_admin_grant|" ]] || { echo 'Ledger is not exact 29-entry 0030 prefix; no DDL applied.' >&2; exit 2; }
counts_before=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.traveler_request_shares),(SELECT count(*) FROM partner.traveler_request_revisions),(SELECT count(*) FROM partner.traveler_request_inbox)")
docker exec -i -e RAHGARD_PILOT_DATABASE_MARKER="$marker" -e RAHGARD_PILOT_MIGRATION_0030_SHA256="$(docker exec "$db_id" psql -XqAt -U "$db_owner" -d "$database" -c "SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant'")" -e RAHGARD_PILOT_MIGRATION_0031_SHA256="$hash_31" "$db_id" \
  psql -Xq -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" < "$migration"
counts_after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT (SELECT count(*) FROM identity.users),(SELECT count(*) FROM identity.web_sessions),(SELECT count(*) FROM travel.trips),(SELECT count(*) FROM conversation.conversations),(SELECT count(*) FROM travel.itineraries),(SELECT count(*) FROM partner.organizations),(SELECT count(*) FROM partner.traveler_request_shares),(SELECT count(*) FROM partner.traveler_request_revisions),(SELECT count(*) FROM partner.traveler_request_inbox)")
[[ "$counts_before" == "$counts_after" ]] || { echo 'Existing account/traveler/company/share counts changed.' >&2; exit 3; }
after=$(docker exec "$db_id" psql -XqAt -F '|' -v ON_ERROR_STOP=1 -U "$db_owner" -d "$database" -c \
  "SELECT count(*),max(migration_id),rtrim((SELECT sha256 FROM system.schema_migrations WHERE migration_id='0031_mixed_itinerary_provenance')),(SELECT count(*) FROM pg_attribute WHERE attrelid='travel.itineraries'::regclass AND attname='supplemental_stops' AND NOT attisdropped),(SELECT count(*) FROM pg_attribute WHERE attrelid='travel.itinerary_stops'::regclass AND attname='source_snapshot' AND NOT attisdropped) FROM system.schema_migrations")
[[ "$after" == "30|0031_mixed_itinerary_provenance|$hash_31|1|1" ]] || { echo 'Post-migration ledger or schema verification failed.' >&2; exit 3; }
echo "MIGRATION_0031_PASS source=$target_sha ledger_rows=30 data_counts_preserved=true volume=$expected_volume no_restart=true"
