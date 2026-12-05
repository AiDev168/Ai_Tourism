# Full application-schema acceptance against a new tmpfs PostgreSQL 17 container.
# The container is created and removed by the guarded MVP runner; never targets shared or live DBs.
[CmdletBinding()]
param(
  [string]$ArchivePath,
  [ValidateSet('simulated','lm_studio','remote_vllm','forced_outage','mixed_itinerary')][string]$ChatProvider = 'simulated',
  [string]$ChatEndpoint,
  [string]$ChatModel,
  [ValidateRange(1024,65535)][int]$ChatLoopbackPort = 1234,
  [switch]$GapFillAcceptance
)
$ErrorActionPreference = 'Stop'
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Runner = Join-Path $ProjectRoot 'engineering\database-prep\scripts\Start-Disposable-Mvp-E2E.ps1'
$container = $null
$keys = @('DATABASE_PASSWORD','AUTH_INTEGRATION_TESTS','AUTH_TEST_DATABASE_HOST','AUTH_TEST_DATABASE_PORT','AUTH_TEST_DATABASE_NAME','AUTH_TEST_DATABASE_USER','AUTH_TEST_DATABASE_PASSWORD','AUTH_TEST_DATABASE_OWNER_PASSWORD','AUTH_TEST_DATABASE_MARKER','AI_TOURISM_MVP_E2E_CONTAINER','RAHGARD_NATIONAL_CATALOGUE_E2E','RAHGARD_MIXED_ITINERARY_E2E','RAHGARD_GAP_FILL_E2E','RAHGARD_REAL_GEO_E2E','RAHGARD_RUN_GEO_QA','RAHGARD_OWNER_ARCHIVE_PATH','RAHGARD_REAL_CHAT_PROVIDER','RAHGARD_REAL_CHAT_ENDPOINT','RAHGARD_REAL_CHAT_MODEL','RAHGARD_REAL_CHAT_TOKEN','RAHGARD_REAL_CHAT_LOOPBACK_HTTP_PORT','ASSISTANT_INTEGRATION_TESTS','TOURISM_RAG_ENABLED','RAHGARD_PLATFORM_MFA_POSTGRES_TESTS')
$before = @{}; foreach ($key in $keys) { $before[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }
if ($ChatProvider -eq 'simulated') {
  if (-not $ArchivePath) { throw 'Simulated national-catalogue mode requires the audited archive path.' }
  if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) { throw 'Owner archive file was not found.' }
  $archiveHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($archiveHash -ne '7e9a27654535590f593aeea8e9f7ba9422fb128ca2c4fc93129061c544aff397') {
    throw 'Owner archive checksum does not match the audited input.'
  }
}
else {
  if ($ChatProvider -eq 'lm_studio') {
    if (-not $ChatEndpoint) { $ChatEndpoint = "http://127.0.0.1:$ChatLoopbackPort/v1/chat/completions" }
    if (-not $ChatModel) { $ChatModel = 'qwen3-8b-abliterated' }
    # LM Studio's local endpoint does not require a provider secret. The
    # adapter requires a non-empty bearer field; this sentinel is not secret.
    $realChatToken = 'lm-studio-loopback-development'
  }
  elseif ($ChatProvider -eq 'remote_vllm') {
    if (-not $ChatEndpoint) { $ChatEndpoint = 'https://llm.hinaa.ir/v1/chat/completions' }
    if (-not $ChatModel) { $ChatModel = 'TaHa1_VL' }
    $realChatToken = [Environment]::GetEnvironmentVariable('RAHGARD_REAL_CHAT_TOKEN','Process')
    if (-not $realChatToken) { $realChatToken = [Environment]::GetEnvironmentVariable('INTERNAL_CHAT_TOKEN','Process') }
    if (-not $realChatToken) { throw 'Remote vLLM acceptance is blocked: no authorized provider token is configured in the process environment.' }
  }
  elseif ($ChatProvider -eq 'forced_outage') {
    if ($ChatLoopbackPort -eq 1234) { $ChatLoopbackPort = 1235 }
    $probe = New-Object System.Net.Sockets.TcpClient
    try {
      $connect = $probe.BeginConnect('127.0.0.1',$ChatLoopbackPort,$null,$null)
      if ($connect.AsyncWaitHandle.WaitOne(500) -and $probe.Connected) {
        throw 'Forced-outage acceptance requires the selected loopback port to be closed.'
      }
    } finally { $probe.Dispose() }
    $ChatEndpoint = "http://127.0.0.1:$ChatLoopbackPort/v1/chat/completions"
    $ChatModel = 'forced-unavailable-test'
    $realChatToken = 'local-fallback-test-sentinel'
  }
  if ($ChatProvider -eq 'mixed_itinerary') {
    foreach ($key in @('RAHGARD_REAL_CHAT_PROVIDER','RAHGARD_REAL_CHAT_ENDPOINT','RAHGARD_REAL_CHAT_MODEL','RAHGARD_REAL_CHAT_TOKEN','RAHGARD_REAL_CHAT_LOOPBACK_HTTP_PORT')) {
      [Environment]::SetEnvironmentVariable($key,$null,'Process')
    }
  } else {
    [Environment]::SetEnvironmentVariable('RAHGARD_REAL_CHAT_PROVIDER',$ChatProvider,'Process')
    [Environment]::SetEnvironmentVariable('RAHGARD_REAL_CHAT_ENDPOINT',$ChatEndpoint,'Process')
    [Environment]::SetEnvironmentVariable('RAHGARD_REAL_CHAT_MODEL',$ChatModel,'Process')
    [Environment]::SetEnvironmentVariable('RAHGARD_REAL_CHAT_TOKEN',$realChatToken,'Process')
    if ($ChatProvider -in @('lm_studio','forced_outage')) {
      [Environment]::SetEnvironmentVariable('RAHGARD_REAL_CHAT_LOOPBACK_HTTP_PORT',[string]$ChatLoopbackPort,'Process')
    }
  }
}
function Hex([int]$Length) {
  $buffer = New-Object byte[] $Length; $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
  return [BitConverter]::ToString($buffer).Replace('-','').ToLowerInvariant()
}
function Psql([string]$Db,[string]$Sql,[string]$User='ai_tourism_owner',[string]$Password=$env:AUTH_TEST_DATABASE_OWNER_PASSWORD) {
  $out = $Sql | & docker exec -i -e "PGPASSWORD=$Password" $container psql -X -q -A -t -v ON_ERROR_STOP=1 -U $User -d $Db
  if ($LASTEXITCODE -ne 0) { throw "Isolated PostgreSQL operation failed for $Db." }
  return $out
}
function Apply([string]$Id,[string]$File,[string]$User,[string]$Password,[hashtable]$Vars=@{}) {
  $path = Join-Path $ProjectRoot $File; $hash = (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant()
  $remote = "/tmp/$Id.sql"; & docker cp $path "$($container):$remote" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not stage isolated migration $Id." }
  $args = @('exec','-e',"PGPASSWORD=$Password",'-e',"RAHGARD_PILOT_DATABASE_MARKER=$marker")
  foreach ($entry in $Vars.GetEnumerator()) { $args += @('-e',"$($entry.Key)=$($entry.Value)") }
  $args += @($container,'psql','-h','127.0.0.1','-X','-q','-v','ON_ERROR_STOP=1','-v',"migration_hash=$hash",'-U',$User,'-d','rahgard_pilot_vps_staging')
  foreach ($entry in $Vars.GetEnumerator()) { $args += @('-v',"$($entry.Key)=$($entry.Value)") }
  $args += @('-f',$remote); & docker @args | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Isolated migration $Id failed." }
  return $hash
}
try {
  # Check syntax BEFORE creating the disposable PostgreSQL container or
  # running its migrations. This catches duplicate lexical declarations
  # and other Node parser failures without touching any database.
  $e2eScript = Join-Path $ProjectRoot 'frontend\scripts\traveler-e2e.mjs'
  & node --check $e2eScript
  if ($LASTEXITCODE -ne 0) { throw 'Traveler Chromium E2E JavaScript syntax validation failed; database was not started.' }
  . $Runner -ProjectRoot $ProjectRoot
  $container = $env:AI_TOURISM_MVP_E2E_CONTAINER
  if ($container -notmatch '^ai-tourism-mvp-pg17-[a-f0-9]{12}$' -or $env:AUTH_TEST_DATABASE_HOST -ne '127.0.0.1' -or [int]$env:AUTH_TEST_DATABASE_PORT -eq 55433) { throw 'Disposable database identity guard failed.' }
  $suffix = $container.Substring($container.Length - 12)
  $sourceDb = $env:AUTH_TEST_DATABASE_NAME
  $baseDb = "ai_tourism_auth_test_base_$suffix"
  $migrationTarget = 'rahgard_pilot_vps_staging'
  $marker = $env:AUTH_TEST_DATABASE_MARKER
  Psql 'postgres' "ALTER DATABASE $sourceDb RENAME TO $baseDb;" | Out-Null
  Psql 'postgres' "CREATE DATABASE $migrationTarget TEMPLATE $baseDb;" | Out-Null
  $ddlPassword = Hex 24
  $publisherPassword = Hex 24
  $setup = @'
\set ON_ERROR_STOP on
\getenv marker RAHGARD_PILOT_DATABASE_MARKER
\getenv ddl_password RAHGARD_TEST_DDL_PASSWORD
\getenv publisher_password RAHGARD_TEST_PUBLISHER_PASSWORD
CREATE TABLE public.rahgard_private_pilot_marker(marker_value text NOT NULL);
INSERT INTO public.rahgard_private_pilot_marker VALUES (:'marker');
GRANT USAGE ON SCHEMA public TO ai_tourism_app;
GRANT SELECT ON public.rahgard_private_pilot_marker TO ai_tourism_app;
GRANT USAGE ON SCHEMA system TO ai_tourism_app;
GRANT SELECT ON system.schema_migrations TO ai_tourism_app;
CREATE ROLE rahgard_pilot_geo_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE rahgard_pilot_geo_publisher LOGIN PASSWORD :'publisher_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE rahgard_pilot_ddl_owner LOGIN PASSWORD :'ddl_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT rahgard_pilot_geo_executor TO rahgard_pilot_ddl_owner;
GRANT USAGE ON SCHEMA identity, knowledge, operations, system, public TO rahgard_pilot_ddl_owner;
GRANT CREATE ON SCHEMA identity, operations TO rahgard_pilot_ddl_owner;
GRANT REFERENCES ON identity.users, identity.web_sessions TO rahgard_pilot_ddl_owner;
GRANT CREATE ON DATABASE rahgard_pilot_vps_staging TO rahgard_pilot_ddl_owner;
GRANT USAGE ON SCHEMA knowledge, operations, public TO rahgard_pilot_geo_executor;
GRANT CREATE ON SCHEMA operations TO rahgard_pilot_geo_executor;
GRANT USAGE ON SCHEMA operations, knowledge TO rahgard_pilot_geo_publisher;
GRANT SELECT ON knowledge.destinations, knowledge.destination_sources, knowledge.knowledge_sources,
    system.schema_migrations, public.rahgard_private_pilot_marker TO rahgard_pilot_ddl_owner;
GRANT SELECT ON knowledge.production_destinations TO rahgard_pilot_ddl_owner;
GRANT SELECT ON knowledge.destinations, knowledge.destination_sources, knowledge.knowledge_sources,
    public.rahgard_private_pilot_marker TO rahgard_pilot_geo_executor;
GRANT INSERT ON system.schema_migrations TO rahgard_pilot_ddl_owner;
GRANT UPDATE(status,updated_at), REFERENCES(destination_key) ON knowledge.destinations TO rahgard_pilot_ddl_owner;
GRANT UPDATE(status,updated_at) ON knowledge.destinations TO rahgard_pilot_geo_executor;
'@
  $setup | & docker exec -i -e "RAHGARD_PILOT_DATABASE_MARKER=$marker" -e "RAHGARD_TEST_DDL_PASSWORD=$ddlPassword" -e "RAHGARD_TEST_PUBLISHER_PASSWORD=$publisherPassword" $container psql -X -v ON_ERROR_STOP=1 -q -U ai_tourism_owner -d $migrationTarget
  if ($LASTEXITCODE -ne 0) { throw 'Could not prepare least-privilege migration roles in isolated PostgreSQL.' }
  $prior12 = (Get-FileHash (Join-Path $ProjectRoot 'engineering/database-prep/sql/012_task5_published_claim_evidence.sql') -Algorithm SHA256).Hash.ToLowerInvariant()
  $h13 = Apply '013_private_pilot_geo_audit' 'engineering/pilot/sql/013_private_pilot_geo_audit.sql' 'rahgard_pilot_ddl_owner' $ddlPassword @{ RAHGARD_PILOT_MIGRATION_0012_SHA256=$prior12 }
  $markerHasher = [Security.Cryptography.SHA256]::Create()
  try { $markerHash = [BitConverter]::ToString($markerHasher.ComputeHash([Text.Encoding]::ASCII.GetBytes($marker))).Replace('-','').ToLowerInvariant() }
  finally { $markerHasher.Dispose() }
  $qaDecisionHash = 'a' * 64
  if ($ChatProvider -ne 'mixed_itinerary' -or $GapFillAcceptance) {
  $authorizeGeo = @'
\set ON_ERROR_STOP on
\getenv marker_hash RAHGARD_TEST_MARKER_HASH
\getenv decision_hash RAHGARD_TEST_DECISION_HASH
GRANT EXECUTE ON FUNCTION operations.apply_private_geo_approval(TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ) TO rahgard_pilot_geo_publisher;
WITH allowed(destination_key, source_url, coordinate_role) AS (VALUES
    ('shiraz-hafezieh-v1','https://en.wikipedia.org/wiki/Tomb_of_Hafez','representative_point'),
    ('shiraz-eram-garden-v1','https://en.wikipedia.org/wiki/Eram_Garden','representative_point'),
    ('shiraz-vakil-bazaar-v1','https://en.wikipedia.org/wiki/Vakil_Bazaar','representative_point'),
    ('unesco-persepolis-v1','https://whc.unesco.org/en/list/114/maps/','property_reference')
)
INSERT INTO operations.private_pilot_geo_authorizations
    (destination_key, decision_sha256, marker_sha256, canonical_name, destination_type,
     province_name, city_name, latitude, longitude, coordinate_role, source_url,
     reviewer, approval_reference, reviewed_at, expires_at)
SELECT d.destination_key, :'decision_hash', :'marker_hash', d.canonical_name, d.destination_type,
       d.province_name, d.city_name, d.latitude, d.longitude, a.coordinate_role,
       a.source_url, 'QA_ONLY', 'ISOLATED_TEST_ONLY',
       '2000-01-01T00:00:00Z'::timestamptz, now() + interval '30 minutes'
FROM allowed a JOIN knowledge.destinations d USING (destination_key)
WHERE d.status IN ('needs_review','active') AND d.coordinate_role=a.coordinate_role
  AND EXISTS (
      SELECT 1 FROM knowledge.destination_sources ds
      JOIN knowledge.knowledge_sources s ON s.source_id=ds.source_id
      WHERE ds.destination_id=d.destination_id AND s.url=a.source_url
        AND s.verification_status='verified' AND s.is_synthetic=FALSE
        AND (ds.valid_from IS NULL OR ds.valid_from<=now())
        AND (ds.valid_until IS NULL OR ds.valid_until>=now())
  );
'@
  $authorizeGeo | & docker exec -i -e "PGPASSWORD=$ddlPassword" -e "RAHGARD_TEST_MARKER_HASH=$markerHash" -e "RAHGARD_TEST_DECISION_HASH=$qaDecisionHash" $container psql -h 127.0.0.1 -X -v ON_ERROR_STOP=1 -q -U rahgard_pilot_ddl_owner -d $migrationTarget
  if ($LASTEXITCODE -ne 0) { throw 'Could not establish the isolated QA-only owner-approved Persepolis prerequisite.' }
  $publishGeo = @'
\set ON_ERROR_STOP on
\getenv marker_hash RAHGARD_TEST_MARKER_HASH
\getenv decision_hash RAHGARD_TEST_DECISION_HASH
SELECT operations.apply_private_geo_approval('shiraz-hafezieh-v1', :'decision_hash', :'marker_hash', 'QA_ONLY', 'ISOLATED_TEST_ONLY', '2000-01-01T00:00:00Z'::timestamptz);
SELECT operations.apply_private_geo_approval('shiraz-eram-garden-v1', :'decision_hash', :'marker_hash', 'QA_ONLY', 'ISOLATED_TEST_ONLY', '2000-01-01T00:00:00Z'::timestamptz);
SELECT operations.apply_private_geo_approval('shiraz-vakil-bazaar-v1', :'decision_hash', :'marker_hash', 'QA_ONLY', 'ISOLATED_TEST_ONLY', '2000-01-01T00:00:00Z'::timestamptz);
SELECT operations.apply_private_geo_approval('unesco-persepolis-v1', :'decision_hash', :'marker_hash', 'QA_ONLY', 'ISOLATED_TEST_ONLY', '2000-01-01T00:00:00Z'::timestamptz);
'@
  $publishedBase = $publishGeo | & docker exec -i -e "PGPASSWORD=$publisherPassword" -e "RAHGARD_TEST_MARKER_HASH=$markerHash" -e "RAHGARD_TEST_DECISION_HASH=$qaDecisionHash" $container psql -h 127.0.0.1 -X -q -A -t -v ON_ERROR_STOP=1 -U rahgard_pilot_geo_publisher -d $migrationTarget
  $publishedResults = @($publishedBase | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -ne '' })
  if ($LASTEXITCODE -ne 0 -or $publishedResults.Count -ne 4 -or @($publishedResults | Where-Object { $_ -ne 't' }).Count -ne 0) {
    throw 'Isolated owner-approved canonical geo fixture activation failed.'
  }
  }
  # Exercise the server-authoritative Owner/Provider schema branch. Migrations
  # 0014/0015 are the separate local-owner/local-provider implementation and
  # create the same ai_provider schema that 0027 intentionally requires to be
  # absent. Migration 0027's guarded baseline explicitly supports the
  # 0024-0026 chain without this pair; do not attempt to stack both designs.
  $h16File = Join-Path $ProjectRoot 'engineering/pilot/sql/016_staging_invitation_auth.sql'
  $h16Expected = (Get-FileHash -LiteralPath $h16File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h16 = Apply '016_staging_invitation_auth' 'engineering/pilot/sql/016_staging_invitation_auth.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0013_SHA256=$h13; RAHGARD_PILOT_MIGRATION_0016_SHA256=$h16Expected }
  $h17File = Join-Path $ProjectRoot 'engineering/pilot/sql/017_provisional_itineraries.sql'
  $h17Expected = (Get-FileHash -LiteralPath $h17File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h17 = Apply '017_provisional_itineraries' 'engineering/pilot/sql/017_provisional_itineraries.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0016_SHA256=$h16; RAHGARD_PILOT_MIGRATION_0017_SHA256=$h17Expected }
  $h18File = Join-Path $ProjectRoot 'engineering/pilot/sql/018_national_catalogue_ingestion.sql'
  $h18Expected = (Get-FileHash -LiteralPath $h18File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h18 = Apply '018_national_catalogue_ingestion' 'engineering/pilot/sql/018_national_catalogue_ingestion.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0017_SHA256=$h17; RAHGARD_PILOT_MIGRATION_0018_SHA256=$h18Expected }
  $h19File = Join-Path $ProjectRoot 'engineering/pilot/sql/019_partner_workspace.sql'
  $h19Expected = (Get-FileHash -LiteralPath $h19File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h19 = Apply '019_partner_workspace' 'engineering/pilot/sql/019_partner_workspace.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0018_SHA256=$h18; RAHGARD_PILOT_MIGRATION_0019_SHA256=$h19Expected }
  Psql $migrationTarget 'GRANT USAGE ON SCHEMA partner TO rahgard_pilot_ddl_owner;' | Out-Null
  $h20File = Join-Path $ProjectRoot 'engineering/pilot/sql/020_archive_candidate_publication.sql'
  $h20Expected = (Get-FileHash -LiteralPath $h20File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h20 = Apply '020_archive_candidate_publication' 'engineering/pilot/sql/020_archive_candidate_publication.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0019_SHA256=$h19; RAHGARD_PILOT_MIGRATION_0020_SHA256=$h20Expected }
  $h21File = Join-Path $ProjectRoot 'engineering/pilot/sql/021_postgis_security_definer_publication.sql'
  $h21Expected = (Get-FileHash -LiteralPath $h21File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h21 = Apply '021_postgis_security_definer_publication' 'engineering/pilot/sql/021_postgis_security_definer_publication.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0020_SHA256=$h20; RAHGARD_PILOT_MIGRATION_0021_SHA256=$h21Expected }
  $h22File = Join-Path $ProjectRoot 'engineering/pilot/sql/022_traveler_company_requests.sql'
  $h22Expected = (Get-FileHash -LiteralPath $h22File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h22 = Apply '022_traveler_company_requests' 'engineering/pilot/sql/022_traveler_company_requests.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0021_SHA256=$h21; RAHGARD_PILOT_MIGRATION_0022_SHA256=$h22Expected }
  $migration22Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0022_traveler_company_requests')='$h22Expected', (SELECT relrowsecurity FROM pg_class WHERE oid='partner.traveler_request_shares'::regclass), (SELECT relrowsecurity FROM pg_class WHERE oid='partner.traveler_request_revisions'::regclass), (SELECT count(*) FROM information_schema.columns WHERE table_schema='partner' AND table_name='share_eligible_organizations'), has_table_privilege('ai_tourism_app','partner.traveler_request_revisions','INSERT'), has_table_privilege('ai_tourism_app','partner.traveler_request_inbox','INSERT')") | Out-String
  if (($migration22Assertions -join '').Trim() -ne 't|t|t|3|f|f') { throw "Migration 0022 assertions failed (checksum, RLS, view columns, unexpected write grants): $migration22Assertions" }
  $h23File = Join-Path $ProjectRoot 'engineering/pilot/sql/023_partner_trip_responses.sql'
  $h23Expected = (Get-FileHash -LiteralPath $h23File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h23 = Apply '023_partner_trip_responses' 'engineering/pilot/sql/023_partner_trip_responses.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0022_SHA256=$h22; RAHGARD_PILOT_MIGRATION_0023_SHA256=$h23Expected }
  $migration23Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0023_partner_trip_responses')='$h23Expected', (SELECT relrowsecurity FROM pg_class WHERE oid='partner.trip_company_responses'::regclass), has_table_privilege('ai_tourism_app','partner.trip_company_responses','SELECT'), has_table_privilege('ai_tourism_app','partner.trip_company_responses','INSERT'), has_column_privilege('ai_tourism_app','partner.trip_company_responses','traveler_decision','UPDATE')") | Out-String
  if (($migration23Assertions -join '').Trim() -ne 't|t|t|t|t') { throw "Migration 0023 assertions failed (checksum, RLS, grants): $migration23Assertions" }
  $h24File = Join-Path $ProjectRoot 'engineering/pilot/sql/024_partner_review_audit_actions.sql'
  $h24Expected = (Get-FileHash -LiteralPath $h24File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h24 = Apply '024_partner_review_audit_actions' 'engineering/pilot/sql/024_partner_review_audit_actions.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0023_SHA256=$h23; RAHGARD_PILOT_MIGRATION_0024_SHA256=$h24Expected }
  $migration24Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0024_partner_review_audit_actions')='$h24Expected', NOT has_table_privilege('ai_tourism_app','partner.platform_grants','INSERT'), NOT has_table_privilege('ai_tourism_app','partner.platform_grants','UPDATE'), (SELECT pg_get_constraintdef(oid) LIKE '%activate%' AND pg_get_constraintdef(oid) LIKE '%deactivate%' FROM pg_constraint WHERE conrelid='partner.review_events'::regclass AND conname='review_events_decision_check'), EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='partner.review_events'::regclass AND polname='review_events_platform_insert' AND pg_get_expr(polwithcheck,polrelid) ILIKE '%verification_case%' AND pg_get_expr(polwithcheck,polrelid) ILIKE '%organization_review%')") | Out-String
  if (($migration24Assertions -join '').Trim() -ne 't|t|t|t|t') { throw "Migration 0024 assertions failed (ledger, least privilege, audit vocabulary, reviewer audit RLS): $migration24Assertions" }
  $h25File = Join-Path $ProjectRoot 'engineering/pilot/sql/025_owner_control_center.sql'
  $h25Expected = (Get-FileHash -LiteralPath $h25File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h25 = Apply '025_owner_control_center' 'engineering/pilot/sql/025_owner_control_center.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0024_SHA256=$h24Expected; RAHGARD_PILOT_MIGRATION_0025_SHA256=$h25Expected }
  $migration25Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0025_owner_control_center')='$h25Expected', (SELECT count(*) IN (24,26) FROM system.schema_migrations), (SELECT max(migration_id)='0025_owner_control_center' FROM system.schema_migrations), (SELECT pg_get_constraintdef(oid) ILIKE '%admin_overview_read%' FROM pg_constraint WHERE conrelid='partner.platform_grants'::regclass AND conname='platform_grants_capability_check'), NOT has_table_privilege('ai_tourism_app','partner.platform_grant_events','SELECT'), NOT has_table_privilege('ai_tourism_app','partner.platform_grant_events','INSERT'), NOT has_table_privilege('ai_tourism_app','partner.platform_grants','INSERT'), NOT has_table_privilege('ai_tourism_app','partner.platform_grants','UPDATE'), has_function_privilege('ai_tourism_app','partner.admin_grant_counts()','EXECUTE'), (SELECT prosecdef FROM pg_proc WHERE oid='partner.admin_grant_counts()'::regprocedure)") | Out-String
  if (($migration25Assertions -join '').Trim() -ne 't|t|t|t|t|t|t|t|t|t') { throw "Migration 0025 assertions failed (ledger, capability vocabulary, operator-only grant audit, guarded aggregate function): $migration25Assertions" }
  $h26File = Join-Path $ProjectRoot 'engineering/pilot/sql/026_platform_reviewer_mfa.sql'
  $h26Expected = (Get-FileHash -LiteralPath $h26File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h26 = Apply '026_platform_reviewer_mfa' 'engineering/pilot/sql/026_platform_reviewer_mfa.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0024_SHA256=$h24Expected; RAHGARD_PILOT_MIGRATION_0025_SHA256=$h25Expected; RAHGARD_PILOT_MIGRATION_0026_SHA256=$h26Expected }
  $migration26Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0026_platform_reviewer_mfa')='$h26Expected', (SELECT count(*) IN (25,27) FROM system.schema_migrations), (SELECT max(migration_id)='0026_platform_reviewer_mfa' FROM system.schema_migrations), (SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('identity.platform_admin_mfa'::regclass,'identity.platform_admin_step_up'::regclass,'identity.platform_admin_mfa_events'::regclass)), has_table_privilege('ai_tourism_app','identity.platform_admin_mfa','SELECT'), has_table_privilege('ai_tourism_app','identity.platform_admin_mfa','INSERT'), has_table_privilege('ai_tourism_app','identity.platform_admin_step_up','UPDATE'), NOT has_table_privilege('ai_tourism_app','identity.platform_admin_mfa_events','SELECT'), NOT has_table_privilege('ai_tourism_app','partner.platform_grants','UPDATE'), has_function_privilege('ai_tourism_app','identity.record_platform_admin_mfa_event(text,uuid)','EXECUTE'), (SELECT prosecdef FROM pg_proc WHERE oid='identity.has_platform_admin_capability(uuid)'::regprocedure)") | Out-String
  if (($migration26Assertions -join '').Trim() -ne 't|t|t|t|t|t|t|t|t|t|t') { throw "Migration 0026 assertions failed (ledger, RLS, least privilege, operator-only grant audit, capability function): $migration26Assertions" }
  $baselineSpecs = @(
    @{Id='0000_legacy_tourism_points_baseline'; Path='database/tourism_points.sql'},
    @{Id='0001_core_schema'; Path='engineering/database-prep/sql/001_core_schema.sql'},
    @{Id='0002_synthetic_knowledge_seed'; Path='engineering/database-prep/sql/002_synthetic_knowledge_seed.sql'},
    @{Id='0003_synthetic_e2e_seed'; Path='engineering/database-prep/sql/003_synthetic_e2e_seed.sql'},
    @{Id='0004_app_role_grants'; Path='engineering/database-prep/sql/004_app_role_grants.sql'},
    @{Id='0005_verified_unesco_destination_seed'; Path='engineering/database-prep/sql/005_verified_unesco_destination_seed.sql'},
    @{Id='0006_verified_unesco_destination_seed_batch2'; Path='engineering/database-prep/sql/006_verified_unesco_destination_seed_batch2.sql'},
    @{Id='0007_shiraz_dalahoo_wikipedia_dataset_v1'; Path='engineering/database-prep/sql/007_shiraz_dalahoo_wikipedia_dataset_v1.sql'},
    @{Id='0008_authentication_foundation'; Path='engineering/database-prep/sql/008_authentication_foundation.sql'},
    @{Id='0009_traveler_core'; Path='engineering/database-prep/sql/009_traveler_core.sql'},
    @{Id='0010_task31_content_privacy_full_itinerary'; Path='engineering/database-prep/sql/010_task31_content_privacy_full_itinerary.sql'},
    @{Id='0011_internal_chat_turns'; Path='engineering/database-prep/sql/011_internal_chat_turns.sql'},
    @{Id='0012_task5_published_claim_evidence'; Path='engineering/database-prep/sql/012_task5_published_claim_evidence.sql'},
    @{Id='0013_private_pilot_geo_audit'; Path='engineering/pilot/sql/013_private_pilot_geo_audit.sql'},
    @{Id='0016_staging_invitation_auth'; Path='engineering/pilot/sql/016_staging_invitation_auth.sql'},
    @{Id='0017_provisional_itineraries'; Path='engineering/pilot/sql/017_provisional_itineraries.sql'},
    @{Id='0018_national_catalogue_ingestion'; Path='engineering/pilot/sql/018_national_catalogue_ingestion.sql'},
    @{Id='0019_partner_workspace'; Path='engineering/pilot/sql/019_partner_workspace.sql'},
    @{Id='0020_archive_candidate_publication'; Path='engineering/pilot/sql/020_archive_candidate_publication.sql'},
    @{Id='0021_postgis_security_definer_publication'; Path='engineering/pilot/sql/021_postgis_security_definer_publication.sql'},
    @{Id='0022_traveler_company_requests'; Path='engineering/pilot/sql/022_traveler_company_requests.sql'},
    @{Id='0023_partner_trip_responses'; Path='engineering/pilot/sql/023_partner_trip_responses.sql'},
    @{Id='0024_partner_review_audit_actions'; Path='engineering/pilot/sql/024_partner_review_audit_actions.sql'},
    @{Id='0025_owner_control_center'; Path='engineering/pilot/sql/025_owner_control_center.sql'},
    @{Id='0026_platform_reviewer_mfa'; Path='engineering/pilot/sql/026_platform_reviewer_mfa.sql'}
  )
  $expectedBaseline = @($baselineSpecs | ForEach-Object {
    "$($_.Id)|$((Get-FileHash -LiteralPath (Join-Path $ProjectRoot $_.Path) -Algorithm SHA256).Hash.ToLowerInvariant())"
  })
  $actualBaseline = @((Psql $migrationTarget 'SELECT migration_id||''|''||sha256 FROM system.schema_migrations ORDER BY migration_id').Trim() -split "`r?`n")
  if ($expectedBaseline.Count -ne 25 -or $actualBaseline.Count -ne 25 -or
      (Compare-Object $expectedBaseline $actualBaseline -SyncWindow 0)) {
    throw 'The exact 25-entry 0026 baseline ledger/checksum set did not match source; migration 0027 was not attempted.'
  }
  if ((Psql $migrationTarget "SELECT NOT EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id IN ('0014_local_owner_login','0015_ai_provider_admin'))").Trim() -ne 't') {
    throw 'Server-only baseline unexpectedly includes legacy migrations 0014/0015.'
  }
  $h27File = Join-Path $ProjectRoot 'engineering/pilot/sql/027_server_ai_provider_admin.sql'
  $h27Expected = (Get-FileHash -LiteralPath $h27File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h27 = Apply '027_server_ai_provider_admin' 'engineering/pilot/sql/027_server_ai_provider_admin.sql' 'rahgard_pilot_ddl_owner' $ddlPassword @{ RAHGARD_PILOT_MIGRATION_0024_SHA256=$h24Expected; RAHGARD_PILOT_MIGRATION_0025_SHA256=$h25Expected; RAHGARD_PILOT_MIGRATION_0026_SHA256=$h26Expected; RAHGARD_PILOT_MIGRATION_0027_SHA256=$h27Expected }
  $migration27Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0027_server_ai_provider_admin')='$h27Expected', (SELECT count(*)=26 FROM system.schema_migrations), (SELECT max(migration_id)='0027_server_ai_provider_admin' FROM system.schema_migrations), has_function_privilege('ai_tourism_app','identity.has_ai_provider_admin_capability(uuid)','EXECUTE'), has_function_privilege('ai_tourism_app','identity.has_ai_provider_admin_step_up()','EXECUTE'), NOT has_table_privilege('ai_tourism_app','identity.ai_provider_admin_grants','UPDATE')") | Out-String
  if (($migration27Assertions -join '').Trim() -ne 't|t|t|t|t|t') { throw "Migration 0027 assertions failed (server-only ledger, capability functions, or least privilege): $migration27Assertions" }
  $h28File = Join-Path $ProjectRoot 'engineering/pilot/sql/028_server_ai_provider_actor_context.sql'
  $h28Expected = (Get-FileHash -LiteralPath $h28File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h28 = Apply '028_server_ai_provider_actor_context' 'engineering/pilot/sql/028_server_ai_provider_actor_context.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0027_SHA256=$h27Expected; RAHGARD_PILOT_MIGRATION_0028_SHA256=$h28Expected }
  $migration28Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0028_server_ai_provider_actor_context')='$h28Expected', (SELECT count(*)=27 FROM system.schema_migrations), (SELECT max(migration_id)='0028_server_ai_provider_actor_context' FROM system.schema_migrations), has_function_privilege((SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='identity.has_ai_provider_admin_capability(uuid)'::regprocedure),'partner.current_actor_id()','EXECUTE'), has_function_privilege((SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='identity.has_ai_provider_admin_capability(uuid)'::regprocedure),'identity.has_platform_admin_capability(uuid)','EXECUTE'), has_function_privilege('ai_tourism_app','partner.current_actor_id()','EXECUTE'), NOT has_function_privilege('rahgard_pilot_geo_publisher','partner.current_actor_id()','EXECUTE'), NOT EXISTS(SELECT 1 FROM aclexplode((SELECT proacl FROM pg_proc WHERE oid='partner.current_actor_id()'::regprocedure)) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'), NOT EXISTS(SELECT 1 FROM aclexplode((SELECT proacl FROM pg_proc WHERE oid='identity.has_platform_admin_capability(uuid)'::regprocedure)) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')") | Out-String
  if (($migration28Assertions -join '').Trim() -ne 't|t|t|t|t|t|t|t|t') { throw "Migration 0028 assertions failed (ledger, exact function-owner grants, or PUBLIC isolation): $migration28Assertions" }
  $h29File = Join-Path $ProjectRoot 'engineering/pilot/sql/029_server_operator_owner_bootstrap.sql'
  $h29Expected = (Get-FileHash -LiteralPath $h29File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h29 = Apply '029_server_operator_owner_bootstrap' 'engineering/pilot/sql/029_server_operator_owner_bootstrap.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0028_SHA256=$h28Expected; RAHGARD_PILOT_MIGRATION_0029_SHA256=$h29Expected }
  $migration29Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0029_server_operator_owner_bootstrap')='$h29Expected', (SELECT count(*)=28 FROM system.schema_migrations), (SELECT max(migration_id)='0029_server_operator_owner_bootstrap' FROM system.schema_migrations), (SELECT NOT attnotnull FROM pg_attribute WHERE attrelid='partner.platform_grants'::regclass AND attname='granted_by' AND NOT attisdropped), NOT has_table_privilege('ai_tourism_app','identity.server_operator_events','INSERT')") | Out-String
  if (($migration29Assertions -join '').Trim() -ne 't|t|t|t|t') { throw "Migration 0029 assertions failed (operator bootstrap actor boundary): $migration29Assertions" }
  $h30File = Join-Path $ProjectRoot 'engineering/pilot/sql/030_server_operator_provider_admin_grant.sql'
  $h30Expected = (Get-FileHash -LiteralPath $h30File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h30 = Apply '030_server_operator_provider_admin_grant' 'engineering/pilot/sql/030_server_operator_provider_admin_grant.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0028_SHA256=$h28Expected; RAHGARD_PILOT_MIGRATION_0029_SHA256=$h29Expected; RAHGARD_PILOT_MIGRATION_0030_SHA256=$h30Expected }
  $migration30Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant')='$h30Expected', (SELECT count(*)=29 FROM system.schema_migrations), (SELECT max(migration_id)='0030_server_operator_provider_admin_grant' FROM system.schema_migrations), NOT has_table_privilege('ai_tourism_app','identity.ai_provider_admin_grants','SELECT'), NOT has_table_privilege('ai_tourism_app','identity.ai_provider_admin_grant_events','INSERT')") | Out-String
  if (($migration30Assertions -join '').Trim() -ne 't|t|t|t|t') { throw "Migration 0030 assertions failed (provider grant remains operator-only): $migration30Assertions" }
  $h31File = Join-Path $ProjectRoot 'engineering/pilot/sql/031_mixed_itinerary_provenance.sql'
  $h31Expected = (Get-FileHash -LiteralPath $h31File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h31 = Apply '031_mixed_itinerary_provenance' 'engineering/pilot/sql/031_mixed_itinerary_provenance.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0030_SHA256=$h30Expected; RAHGARD_PILOT_MIGRATION_0031_SHA256=$h31Expected }
  $migration31Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0031_mixed_itinerary_provenance')='$h31Expected', (SELECT count(*)=30 FROM system.schema_migrations), (SELECT max(migration_id)='0031_mixed_itinerary_provenance' FROM system.schema_migrations), (SELECT count(*)=1 FROM pg_attribute WHERE attrelid='travel.itineraries'::regclass AND attname='supplemental_stops' AND NOT attisdropped), (SELECT count(*)=1 FROM pg_attribute WHERE attrelid='travel.itinerary_stops'::regclass AND attname='source_snapshot' AND NOT attisdropped), has_function_privilege('ai_tourism_app','travel.valid_supplemental_itinerary_stops(jsonb,integer)','EXECUTE'), (SELECT count(*)=1 FROM pg_trigger WHERE tgrelid='travel.itineraries'::regclass AND tgname='trg_mixed_itinerary_stop_positions' AND tgenabled='O')") | Out-String
  if (($migration31Assertions -join '').Trim() -ne 't|t|t|t|t|t|t') { throw "Migration 0031 assertions failed (mixed itinerary schema and constraints): $migration31Assertions" }
  $h32File = Join-Path $ProjectRoot 'engineering/pilot/sql/032_ai_gap_fill_proposals.sql'
  $h32Expected = (Get-FileHash -LiteralPath $h32File -Algorithm SHA256).Hash.ToLowerInvariant()
  $h32 = Apply '032_ai_gap_fill_proposals' 'engineering/pilot/sql/032_ai_gap_fill_proposals.sql' 'ai_tourism_owner' $env:AUTH_TEST_DATABASE_OWNER_PASSWORD @{ RAHGARD_PILOT_MIGRATION_0031_SHA256=$h31Expected; RAHGARD_PILOT_MIGRATION_0032_SHA256=$h32Expected }
  $migration32Assertions = (Psql $migrationTarget "SELECT (SELECT sha256 FROM system.schema_migrations WHERE migration_id='0032_ai_gap_fill_proposals')='$h32Expected', (SELECT count(*)=31 FROM system.schema_migrations), (SELECT max(migration_id)='0032_ai_gap_fill_proposals' FROM system.schema_migrations), (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='travel.itinerary_gap_fill_proposals'::regclass), (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='travel.itinerary_gap_fill_attempts'::regclass), has_table_privilege('ai_tourism_app','travel.itinerary_gap_fill_proposals','SELECT'), has_table_privilege('ai_tourism_app','travel.itinerary_gap_fill_attempts','INSERT'), has_function_privilege('ai_tourism_app','travel.valid_supplemental_itinerary_stops(jsonb,integer)','EXECUTE')") | Out-String
  if (($migration32Assertions -join '').Trim() -ne 't|t|t|t|t|t|t|t') { throw "Migration 0032 assertions failed (proposal isolation, schema and provenance): $migration32Assertions" }
  # Evaluate the real admin capability query as the least-privilege app role
  # before starting Chromium. This exposes the PostgreSQL SQLSTATE for a
  # database permission regression that the HTTP boundary intentionally maps
  # to a generic 503, without logging account or request content.
  $capabilityProbe = @'
BEGIN;
SELECT set_config('app.actor_id','00000000-0000-0000-0000-000000000001',true);
SELECT partner.has_platform_capability('00000000-0000-0000-0000-000000000001','organization_review'),
       partner.has_platform_capability('00000000-0000-0000-0000-000000000001','service_review'),
       partner.has_platform_capability('00000000-0000-0000-0000-000000000001','offer_review'),
       partner.has_platform_capability('00000000-0000-0000-0000-000000000001','admin_overview_read'),
       identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000001','candidate_review'),
       identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000001','source_review'),
       identity.has_catalogue_review_capability('00000000-0000-0000-0000-000000000001','catalogue_publish'),
       identity.has_ai_provider_admin_capability('00000000-0000-0000-0000-000000000001');
ROLLBACK;
'@
  $capabilityProbe | & docker exec -i -e "PGPASSWORD=$env:AUTH_TEST_DATABASE_PASSWORD" $container psql -h 127.0.0.1 -X -q -A -t -v ON_ERROR_STOP=1 -U ai_tourism_app -d $migrationTarget
  if ($LASTEXITCODE -ne 0) { throw 'Least-privilege admin capability query failed before browser; inspect sanitized PostgreSQL SQLSTATE above.' }
  $migrationCount = (Psql $migrationTarget 'SELECT count(*) FROM system.schema_migrations').Trim()
  $testDb = $env:AUTH_TEST_DATABASE_NAME
  Psql 'postgres' "ALTER DATABASE $migrationTarget RENAME TO $testDb;" | Out-Null
  $env:AUTH_TEST_DATABASE_NAME = $testDb
  $env:DATABASE_PASSWORD = 'isolated-mfa-test-only'
  $env:RAHGARD_PLATFORM_MFA_POSTGRES_TESTS = '1'
  & uv run pytest -p no:cacheprovider backend/tests/test_platform_admin_mfa_postgres.py -q
  if ($LASTEXITCODE -ne 0) { throw 'Real-app MFA security test failed against disposable PostgreSQL 17.' }
  [Environment]::SetEnvironmentVariable('RAHGARD_PLATFORM_MFA_POSTGRES_TESTS',$null,'Process')
  $env:ASSISTANT_INTEGRATION_TESTS = '1'
  $env:TOURISM_RAG_ENABLED = 'false'
  if ($ChatProvider -eq 'simulated') {
    $env:RAHGARD_NATIONAL_CATALOGUE_E2E = '1'
    $env:RAHGARD_OWNER_ARCHIVE_PATH = (Resolve-Path -LiteralPath $ArchivePath).Path
  }
  else {
    if ($ChatProvider -ne 'mixed_itinerary') { $env:RAHGARD_REAL_CHAT_PROVIDER = $ChatProvider }
    if ($ChatProvider -in @('forced_outage','mixed_itinerary')) { $env:RAHGARD_MIXED_ITINERARY_E2E = '1' }
  }
  if ($GapFillAcceptance) {
    if ($ChatProvider -ne 'mixed_itinerary') { throw 'Simulated G2-B acceptance requires -ChatProvider mixed_itinerary.' }
    $env:RAHGARD_GAP_FILL_E2E = '1'
    $env:RAHGARD_REAL_GEO_E2E = '1'
    $env:RAHGARD_RUN_GEO_QA = '1'
  }
  Push-Location (Join-Path $ProjectRoot 'frontend')
  try { node scripts/traveler-e2e.mjs; if ($LASTEXITCODE -ne 0) { throw 'National-catalogue browser acceptance failed.' } }
  finally { Pop-Location }
  if ($ChatProvider -eq 'simulated') {
    Write-Host "PASS: full app migrations 0013-0032 without legacy 0014/0015 (ledger rows=$migrationCount) and authenticated national-catalogue Chromium journey completed in isolated PG17." -ForegroundColor Green
  }
  elseif ($ChatProvider -eq 'forced_outage') {
    Write-Host "PASS: production Chat adapter failure and deterministic fallback were exercised through authenticated Chromium/FastAPI on disposable PG17 through 0032 (without legacy 0014/0015; ledger rows=$migrationCount)." -ForegroundColor Green
  }
  elseif ($ChatProvider -eq 'mixed_itinerary') {
    Write-Host "PASS: authenticated traveler, mixed itinerary and company-share revision Chromium journey completed with simulated Chat on disposable PG17 through 0032 (without legacy 0014/0015; ledger rows=$migrationCount)." -ForegroundColor Green
  }
  else {
    Write-Host "PASS: authenticated real-provider Chromium journey via $ChatProvider completed on disposable PG17 through migration 0032 (without legacy 0014/0015; ledger rows=$migrationCount); no persistent database or VPS was used." -ForegroundColor Green
  }
  if ($GapFillAcceptance) {
    Write-Host 'PASS: G2-B ran through actual FastAPI/PostgreSQL 17/Chromium with an isolated simulated route. This is contract/persistence acceptance, not live model inference.' -ForegroundColor Yellow
  }
}
finally {
  if ($container -and $container -match '^ai-tourism-mvp-pg17-[a-f0-9]{12}$') {
    if (Get-Command Stop-RemoveOwnedContainer -ErrorAction SilentlyContinue) {
      Stop-RemoveOwnedContainer $container
    }
  }
  foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key,$before[$key],'Process') }
}
