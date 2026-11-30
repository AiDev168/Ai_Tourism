"""Capture a sanitized, read-only identity snapshot of the running Rahgard V2 deployment."""
from __future__ import annotations

import json
import re
import subprocess
import sys

REMOTE = r'''import json,pathlib,re,subprocess,sys
root=pathlib.Path('/opt/rahgard-staging')
db_name='rahgard_pilot_vps_staging'
def run(args, phase):
    try:
        return subprocess.check_output(args,stderr=subprocess.DEVNULL,text=True,timeout=20).strip()
    except Exception:
        raise SystemExit('PHASE='+phase)
def require(value,phase):
    if not value: raise SystemExit('PHASE='+phase)
release_path=(root/'current').resolve(strict=True)
require(release_path.parent==root/'releases','CURRENT_RELEASE_PATH')
release=(release_path/'RELEASE_COMMIT').read_text().strip()
require(re.fullmatch(r'[0-9a-f]{40}',release),'RELEASE_COMMIT')
containers={}
for service in ('api','web','db'):
    name='rahgard-staging-'+service+'-1'
    row=json.loads(run(['docker','inspect',name],'CONTAINER_'+service.upper()))[0]
    require(row['State']['Running'] and row['State']['Health']['Status']=='healthy','HEALTH_'+service.upper())
    containers[service]=row
api_image=containers['api']['Config']['Image']
web_image=containers['web']['Config']['Image']
require(api_image=='rahgard-api:'+release and web_image=='rahgard-web:'+release,'IMAGE_SHA')
db=containers['db']
require(db['Config']['Image']=='rahgard-postgres:17-postgis36-vector087','DB_IMAGE')
volume=[m for m in db['Mounts'] if m['Destination']=='/var/lib/postgresql/data']
require(len(volume)==1 and volume[0]['Type']=='volume' and volume[0]['Name']=='rahgard_staging_pgdata','DB_VOLUME')
marker=(root/'state/database-marker').read_text().strip()
require(re.fullmatch(r'[0-9a-fA-F]{48}',marker),'HOST_MARKER')
def psql(statement):
    return run(['docker','exec','rahgard-staging-db-1','psql','-XqAt','-v','ON_ERROR_STOP=1','-U','ai_tourism_owner','-d',db_name,'-c',statement],'DATABASE_QUERY')
identity=psql("SELECT current_database()||'|'||(current_setting('server_version_num')::int/10000)::text||'|'||current_user||'|'||CASE WHEN (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN 'yes' ELSE 'no' END")
identity_parts=identity.split('|')
require(len(identity_parts)==4 and identity_parts[0]==db_name and identity_parts[1]=='17' and identity_parts[2]=='ai_tourism_owner' and identity_parts[3]=='yes','DATABASE_IDENTITY')
marker_match=psql("SELECT count(*) FROM public.rahgard_private_pilot_marker WHERE marker_value='"+marker+"'")
require(marker_match=='1','DATABASE_MARKER')
ledger=psql("SELECT migration_id||'|'||rtrim(sha256) FROM system.schema_migrations ORDER BY migration_id")
rows=[]
for line in ledger.splitlines():
    parts=line.split('|')
    require(len(parts)==2 and re.fullmatch(r'[0-9a-f]{64}',parts[1]),'MIGRATION_LEDGER')
    rows.append({'migration_id':parts[0],'sha256':parts[1]})
counts_sql="SELECT json_build_object('users',(SELECT count(*) FROM identity.users),'sessions',(SELECT count(*) FROM identity.web_sessions),'trips',(SELECT count(*) FROM travel.trips),'conversations',(SELECT count(*) FROM conversation.conversations),'itineraries',(SELECT count(*) FROM travel.itineraries),'organizations',(SELECT count(*) FROM partner.organizations),'published_destinations',(SELECT count(*) FROM knowledge.production_destinations))::text"
counts=json.loads(psql(counts_sql))
size=int(psql('SELECT pg_database_size(current_database())'))
require(size>0,'DATABASE_SIZE')
result={'captured_from':'read-only VPS inspection','vps':{'release_commit':release,'api_image':api_image,'web_image':web_image,'database':{'name':db_name,'volume':volume[0]['Name'],'marker_matches_protected_host_state':True,'postgresql':psql("SELECT (current_setting('server_version_num')::int/10000)::text||'.'||((current_setting('server_version_num')::int%10000)/100)::text"),'migration_ledger':rows,'aggregate_counts':counts,'database_bytes':size}}}
print(json.dumps(result,separators=(',',':'),sort_keys=True))
'''


def main() -> int:
    try:
        result = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
             "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "rahgard-vps",
             "sudo -n python3 -I -"],
            input=REMOTE, text=True, capture_output=True, check=False, timeout=60,
        )
        if result.returncode:
            phase = re.search(r"PHASE=([A-Z_]+)", result.stderr)
            print("BLOCKED: read-only snapshot failed at " + (phase.group(1) if phase else "SSH_OR_REMOTE"), file=sys.stderr)
            return 2
        # Reparse locally, reject unexpected envelope keys and print only aggregate metadata.
        snapshot = json.loads(result.stdout)
        if snapshot.get("captured_from") != "read-only VPS inspection":
            raise ValueError("Unexpected snapshot marker")
        print(json.dumps(snapshot, indent=2, sort_keys=True))
        return 0
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
        print("BLOCKED: read-only snapshot validation failed", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
