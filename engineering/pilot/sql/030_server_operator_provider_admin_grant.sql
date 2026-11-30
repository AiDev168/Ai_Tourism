\set ON_ERROR_STOP on
\getenv pilot_marker RAHGARD_PILOT_DATABASE_MARKER
\getenv migration_0028_hash RAHGARD_PILOT_MIGRATION_0028_SHA256
\getenv migration_0029_hash RAHGARD_PILOT_MIGRATION_0029_SHA256
\getenv migration_hash RAHGARD_PILOT_MIGRATION_0030_SHA256

-- Permit only the protected SSH operator to attribute the initial provider
-- capability to the already bootstrapped Server Owner. No HTTP/API role gains
-- grant-table access or an administrative escalation path.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
SELECT 1 / CASE WHEN current_database()='rahgard_pilot_vps_staging'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND COALESCE(inet_server_port(),0) <> 55433
    AND (SELECT count(*) FROM public.rahgard_private_pilot_marker)=1
    AND (SELECT min(marker_value) FROM public.rahgard_private_pilot_marker)=:'pilot_marker'
    AND :'pilot_marker' ~ '^[a-fA-F0-9]{32,128}$'
    AND :'migration_0028_hash' ~ '^[a-f0-9]{64}$'
    AND :'migration_0029_hash' ~ '^[a-f0-9]{64}$'
    AND :'migration_hash' ~ '^[a-f0-9]{64}$'
    AND EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id='0028_server_ai_provider_actor_context' AND sha256=:'migration_0028_hash')
    AND EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id='0029_server_operator_owner_bootstrap' AND sha256=:'migration_0029_hash')
    AND (SELECT count(*) FROM system.schema_migrations)=28
    AND (SELECT max(migration_id) FROM system.schema_migrations)='0029_server_operator_owner_bootstrap'
    AND NOT EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id='0030_server_operator_provider_admin_grant')
    AND NOT EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id IN ('0014_local_owner_login','0015_ai_provider_admin'))
    AND NOT EXISTS(SELECT 1 FROM system.schema_migrations WHERE migration_id NOT IN (
      '0000_legacy_tourism_points_baseline','0001_core_schema','0002_synthetic_knowledge_seed',
      '0003_synthetic_e2e_seed','0004_app_role_grants','0005_verified_unesco_destination_seed',
      '0006_verified_unesco_destination_seed_batch2','0007_shiraz_dalahoo_wikipedia_dataset_v1',
      '0008_authentication_foundation','0009_traveler_core','0010_task31_content_privacy_full_itinerary',
      '0011_internal_chat_turns','0012_task5_published_claim_evidence','0013_private_pilot_geo_audit',
      '0016_staging_invitation_auth','0017_provisional_itineraries','0018_national_catalogue_ingestion',
      '0019_partner_workspace','0020_archive_candidate_publication','0021_postgis_security_definer_publication',
      '0022_traveler_company_requests','0023_partner_trip_responses','0024_partner_review_audit_actions',
      '0025_owner_control_center','0026_platform_reviewer_mfa','0027_server_ai_provider_admin',
      '0028_server_ai_provider_actor_context','0029_server_operator_owner_bootstrap'))
    AND to_regclass('identity.ai_provider_admin_grants') IS NOT NULL
    AND to_regclass('identity.ai_provider_admin_grant_events') IS NOT NULL
    AND to_regclass('identity.server_operator_events') IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='identity.ai_provider_admin_grants'::regclass AND attname='granted_by_operator' AND NOT attisdropped)
    AND NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='identity.ai_provider_admin_grant_events'::regclass AND attname='actor_principal' AND NOT attisdropped)
    AND NOT EXISTS(SELECT 1 FROM identity.ai_provider_admin_grants WHERE granted_by IS NULL)
    AND NOT EXISTS(SELECT 1 FROM identity.ai_provider_admin_grant_events WHERE actor_user_id IS NULL)
    THEN 1 ELSE 0 END;

ALTER TABLE identity.ai_provider_admin_grants
  ADD COLUMN granted_by_operator TEXT;
ALTER TABLE identity.ai_provider_admin_grants
  ADD CONSTRAINT ai_provider_admin_grants_grant_actor_check
  CHECK ((granted_by IS NOT NULL AND granted_by_operator IS NULL)
      OR (granted_by IS NULL AND granted_by_operator='ssh:zoneroot'));

ALTER TABLE identity.ai_provider_admin_grant_events
  ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE identity.ai_provider_admin_grant_events
  ADD COLUMN actor_principal TEXT;
ALTER TABLE identity.ai_provider_admin_grant_events
  ADD CONSTRAINT ai_provider_admin_grant_events_actor_check
  CHECK ((actor_user_id IS NOT NULL AND actor_principal IS NULL AND actor_user_id<>target_user_id)
      OR (actor_user_id IS NULL AND actor_principal='ssh:zoneroot'));

ALTER TABLE identity.server_operator_events
  DROP CONSTRAINT server_operator_events_action_check;
ALTER TABLE identity.server_operator_events
  ADD CONSTRAINT server_operator_events_action_check
  CHECK (action IN ('owner_bootstrap','password_recovery','provider_admin_grant'));

INSERT INTO system.schema_migrations(migration_id,sha256)
VALUES('0030_server_operator_provider_admin_grant',:'migration_hash');
COMMIT;
