\set ON_ERROR_STOP on
\getenv pilot_marker RAHGARD_PILOT_DATABASE_MARKER
\getenv migration_0028_hash RAHGARD_PILOT_MIGRATION_0028_SHA256
\getenv migration_hash RAHGARD_PILOT_MIGRATION_0029_SHA256

-- A narrowly scoped, host-operator-attributed first Owner bootstrap. This
-- does not create users or expose an application/API privilege-escalation path.
BEGIN;
SELECT 1 / CASE WHEN current_database() = 'rahgard_pilot_vps_staging'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND COALESCE(inet_server_port(), 0) <> 55433
    AND (SELECT count(*) FROM public.rahgard_private_pilot_marker) = 1
    AND (SELECT min(marker_value) FROM public.rahgard_private_pilot_marker) = :'pilot_marker'
    AND :'pilot_marker' ~ '^[a-fA-F0-9]{32,128}$'
    AND :'migration_0028_hash' ~ '^[a-f0-9]{64}$'
    AND :'migration_hash' ~ '^[a-f0-9]{64}$'
    AND EXISTS (SELECT 1 FROM system.schema_migrations
        WHERE migration_id='0028_server_ai_provider_actor_context'
          AND sha256=:'migration_0028_hash')
    AND (SELECT count(*) FROM system.schema_migrations) = 27
    AND (SELECT max(migration_id) FROM system.schema_migrations)='0028_server_ai_provider_actor_context'
    AND NOT EXISTS (SELECT 1 FROM system.schema_migrations WHERE migration_id IN (
        '0014_local_owner_login','0015_ai_provider_admin','0029_server_operator_owner_bootstrap'))
    AND (SELECT attnotnull FROM pg_attribute
         WHERE attrelid='partner.platform_grants'::regclass AND attname='granted_by' AND NOT attisdropped)
    AND (SELECT attnotnull FROM pg_attribute
         WHERE attrelid='identity.catalogue_review_grants'::regclass AND attname='granted_by' AND NOT attisdropped)
    AND (SELECT attnotnull FROM pg_attribute
         WHERE attrelid='partner.platform_grant_events'::regclass AND attname='actor_user_id' AND NOT attisdropped)
    AND NOT EXISTS (SELECT 1 FROM pg_attribute
         WHERE attrelid='partner.platform_grants'::regclass AND attname='granted_by_operator' AND NOT attisdropped)
    THEN 1 ELSE 0 END;

-- Human grants continue to reference their real user actor. Only the
-- operator-only one-time bootstrap may use the fixed host principal below.
ALTER TABLE partner.platform_grants ALTER COLUMN granted_by DROP NOT NULL;
ALTER TABLE partner.platform_grants ADD COLUMN granted_by_operator TEXT;
ALTER TABLE partner.platform_grants ADD CONSTRAINT platform_grants_grant_actor_check
  CHECK ((granted_by IS NOT NULL AND granted_by_operator IS NULL)
      OR (granted_by IS NULL AND granted_by_operator='ssh:zoneroot'));

ALTER TABLE identity.catalogue_review_grants ALTER COLUMN granted_by DROP NOT NULL;
ALTER TABLE identity.catalogue_review_grants ADD COLUMN granted_by_operator TEXT;
ALTER TABLE identity.catalogue_review_grants ADD CONSTRAINT catalogue_review_grants_grant_actor_check
  CHECK ((granted_by IS NOT NULL AND granted_by_operator IS NULL)
      OR (granted_by IS NULL AND granted_by_operator='ssh:zoneroot'));

ALTER TABLE partner.platform_grant_events ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE partner.platform_grant_events ADD COLUMN actor_principal TEXT;
ALTER TABLE partner.platform_grant_events ADD CONSTRAINT platform_grant_events_actor_check
  CHECK ((actor_user_id IS NOT NULL AND actor_principal IS NULL)
      OR (actor_user_id IS NULL AND actor_principal='ssh:zoneroot'));

CREATE TABLE identity.server_operator_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_principal TEXT NOT NULL CHECK (actor_principal='ssh:zoneroot'),
    target_user_id UUID NOT NULL REFERENCES identity.users(user_id) ON DELETE RESTRICT,
    action TEXT NOT NULL CHECK (action IN ('owner_bootstrap','password_recovery')),
    reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_server_operator_events_target_time
  ON identity.server_operator_events(target_user_id,occurred_at DESC);
CREATE UNIQUE INDEX uq_server_operator_owner_bootstrap_once
  ON identity.server_operator_events(action) WHERE action='owner_bootstrap';
REVOKE ALL ON identity.server_operator_events FROM PUBLIC, ai_tourism_app;

CREATE FUNCTION identity.reject_server_operator_event_mutation()
RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog
AS $$ BEGIN
  RAISE EXCEPTION 'server operator audit events are append-only' USING ERRCODE='42501';
END $$;
REVOKE ALL ON FUNCTION identity.reject_server_operator_event_mutation() FROM PUBLIC;
CREATE TRIGGER server_operator_events_append_only
  BEFORE UPDATE OR DELETE ON identity.server_operator_events
  FOR EACH ROW EXECUTE FUNCTION identity.reject_server_operator_event_mutation();

INSERT INTO system.schema_migrations(migration_id,sha256)
VALUES ('0029_server_operator_owner_bootstrap',:'migration_hash');
COMMIT;
