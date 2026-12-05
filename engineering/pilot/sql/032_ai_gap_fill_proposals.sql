\set ON_ERROR_STOP on
\getenv pilot_marker RAHGARD_PILOT_DATABASE_MARKER
\getenv migration_0031_hash RAHGARD_PILOT_MIGRATION_0031_SHA256
\getenv migration_hash RAHGARD_PILOT_MIGRATION_0032_SHA256

-- G2-B: server-authoritative pending proposals for empty days in a mixed plan.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
SELECT 1 / CASE WHEN current_database()='rahgard_pilot_vps_staging'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND COALESCE(inet_server_port(),0) <> 55433
    AND current_user='ai_tourism_owner'
    AND (SELECT count(*) FROM public.rahgard_private_pilot_marker)=1
    AND (SELECT min(marker_value) FROM public.rahgard_private_pilot_marker)=:'pilot_marker'
    AND :'pilot_marker' ~ '^[a-fA-F0-9]{32,128}$'
    AND :'migration_0031_hash' ~ '^[a-f0-9]{64}$'
    AND :'migration_hash' ~ '^[a-f0-9]{64}$'
    AND (SELECT count(*) FROM system.schema_migrations)=30
    AND (SELECT max(migration_id) FROM system.schema_migrations)='0031_mixed_itinerary_provenance'
    AND EXISTS (SELECT 1 FROM system.schema_migrations WHERE migration_id='0031_mixed_itinerary_provenance'
                AND sha256=:'migration_0031_hash')
    AND NOT EXISTS (SELECT 1 FROM system.schema_migrations WHERE migration_id='0032_ai_gap_fill_proposals')
    THEN 1 ELSE 0 END;

CREATE OR REPLACE FUNCTION travel.valid_supplemental_itinerary_stops(value JSONB,p_day_count INTEGER)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $function$
DECLARE stop JSONB; stop_ids TEXT[]:=ARRAY[]::TEXT[]; positions TEXT[]:=ARRAY[]::TEXT[];
        stop_id TEXT; day_number INTEGER; stop_order INTEGER; note JSONB; note_key TEXT;
BEGIN
 IF jsonb_typeof(value)<>'array' OR jsonb_array_length(value)>1000 THEN RETURN FALSE; END IF;
 FOR stop IN SELECT element FROM jsonb_array_elements(value) AS x(element) LOOP
  IF jsonb_typeof(stop)<>'object'
    OR NOT(stop ?& ARRAY['supplemental_stop_id','name','day_number','stop_order','source_kind','verification_status','notes_by_locale'])
    OR EXISTS(SELECT 1 FROM jsonb_object_keys(stop) AS keys(key) WHERE key NOT IN
      ('supplemental_stop_id','name','day_number','stop_order','source_kind','verification_status','notes_by_locale',
       'created_at','city_or_area','fit_explanation','suggested_activity','approximate_visit_minutes','generation_proposal_id'))
    OR jsonb_typeof(stop->'supplemental_stop_id')<>'string'
    OR (stop->>'supplemental_stop_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR jsonb_typeof(stop->'name')<>'string' OR length(btrim(stop->>'name')) NOT BETWEEN 1 AND 200
    OR jsonb_typeof(stop->'day_number')<>'number' OR jsonb_typeof(stop->'stop_order')<>'number'
    OR stop->>'source_kind' NOT IN ('traveler_entered','ai_model_unverified')
    OR stop->>'verification_status'<>'unverified' OR jsonb_typeof(stop->'notes_by_locale')<>'object' THEN RETURN FALSE; END IF;
  IF stop->>'source_kind'='ai_model_unverified' AND
     (jsonb_typeof(stop->'generation_proposal_id')<>'string' OR
      (stop->>'generation_proposal_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      OR jsonb_typeof(stop->'fit_explanation')<>'string' OR length(stop->>'fit_explanation')>240
      OR jsonb_typeof(stop->'suggested_activity')<>'string' OR length(stop->>'suggested_activity')>240) THEN RETURN FALSE; END IF;
  IF stop ? 'city_or_area' AND (jsonb_typeof(stop->'city_or_area') NOT IN ('string','null')
      OR length(COALESCE(stop->>'city_or_area',''))>100) THEN RETURN FALSE; END IF;
  IF stop ? 'approximate_visit_minutes' AND (jsonb_typeof(stop->'approximate_visit_minutes') NOT IN ('number','null')
      OR (stop->>'approximate_visit_minutes')::INTEGER NOT BETWEEN 15 AND 720) THEN RETURN FALSE; END IF;
  day_number:=(stop->>'day_number')::INTEGER; stop_order:=(stop->>'stop_order')::INTEGER;
  IF day_number NOT BETWEEN 1 AND LEAST(365,p_day_count) OR stop_order NOT BETWEEN 1 AND 50 THEN RETURN FALSE; END IF;
  stop_id:=lower(stop->>'supplemental_stop_id');
  IF stop_id=ANY(stop_ids) OR (day_number::TEXT||':'||stop_order::TEXT)=ANY(positions) THEN RETURN FALSE; END IF;
  stop_ids:=array_append(stop_ids,stop_id); positions:=array_append(positions,day_number::TEXT||':'||stop_order::TEXT);
  FOR note_key,note IN SELECT key,item FROM jsonb_each(stop->'notes_by_locale') AS pair(key,item) LOOP
   IF note_key NOT IN ('fa-IR','en-US','ar') OR jsonb_typeof(note)<>'string' OR length(note#>>'{}')>2000 THEN RETURN FALSE; END IF;
  END LOOP;
 END LOOP;
 RETURN TRUE;
EXCEPTION WHEN OTHERS THEN RETURN FALSE;
END $function$;
REVOKE ALL ON FUNCTION travel.valid_supplemental_itinerary_stops(JSONB,INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION travel.valid_supplemental_itinerary_stops(JSONB,INTEGER) TO ai_tourism_app,ai_tourism_owner;

CREATE TABLE travel.itinerary_gap_fill_proposals (
 proposal_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id UUID NOT NULL REFERENCES identity.users(user_id) ON DELETE CASCADE,
 trip_id UUID NOT NULL REFERENCES travel.trips(trip_id) ON DELETE CASCADE,
 itinerary_id UUID NOT NULL REFERENCES travel.itineraries(itinerary_id) ON DELETE CASCADE,
 itinerary_revision INTEGER NOT NULL CHECK(itinerary_revision>=1),
 trip_profile_version INTEGER NOT NULL CHECK(trip_profile_version>=1),
 recommendation_request_id UUID NOT NULL REFERENCES recommendation.recommendation_requests(recommendation_request_id) ON DELETE CASCADE,
 catalogue_fingerprint TEXT NOT NULL CHECK(catalogue_fingerprint ~ '^[a-f0-9]{64}$'),
 provider_profile_id UUID NOT NULL REFERENCES ai_provider.profiles(profile_id),
 provider_revision_id UUID NOT NULL REFERENCES ai_provider.revisions(revision_id),
 activation_generation BIGINT NOT NULL CHECK(activation_generation>=1),
 candidates JSONB NOT NULL CHECK(jsonb_typeof(candidates)='array' AND octet_length(candidates::text)<=32768),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','discarded','expired')),
 rejected_candidate_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
 generated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 expires_at TIMESTAMPTZ NOT NULL,
 accepted_at TIMESTAMPTZ,
 CHECK(expires_at>generated_at AND expires_at<=generated_at+interval '1 hour'),
 CHECK((status='accepted')=(accepted_at IS NOT NULL))
);
CREATE INDEX itinerary_gap_fill_proposals_owner_recent
 ON travel.itinerary_gap_fill_proposals(user_id,itinerary_id,generated_at DESC);
ALTER TABLE travel.itinerary_gap_fill_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE travel.itinerary_gap_fill_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY itinerary_gap_fill_proposals_owner ON travel.itinerary_gap_fill_proposals
 USING(user_id::text=current_setting('app.actor_id',true))
 WITH CHECK(user_id::text=current_setting('app.actor_id',true));
CREATE POLICY itinerary_gap_fill_proposals_owner_maintenance ON travel.itinerary_gap_fill_proposals
 FOR ALL TO ai_tourism_owner USING(TRUE) WITH CHECK(TRUE);

CREATE TABLE travel.itinerary_gap_fill_attempts (
 attempt_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id UUID NOT NULL REFERENCES identity.users(user_id) ON DELETE CASCADE,
 itinerary_id UUID NOT NULL REFERENCES travel.itineraries(itinerary_id) ON DELETE CASCADE,
 outcome TEXT NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','completed','failed')),
 attempted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX itinerary_gap_fill_attempts_owner_recent
 ON travel.itinerary_gap_fill_attempts(user_id,attempted_at DESC);
ALTER TABLE travel.itinerary_gap_fill_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE travel.itinerary_gap_fill_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY itinerary_gap_fill_attempts_owner ON travel.itinerary_gap_fill_attempts
 USING(user_id::text=current_setting('app.actor_id',true))
 WITH CHECK(user_id::text=current_setting('app.actor_id',true));
CREATE POLICY itinerary_gap_fill_attempts_maintenance ON travel.itinerary_gap_fill_attempts
 FOR ALL TO ai_tourism_owner USING(TRUE) WITH CHECK(TRUE);
REVOKE ALL ON travel.itinerary_gap_fill_attempts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON travel.itinerary_gap_fill_attempts TO ai_tourism_app;
GRANT ALL ON travel.itinerary_gap_fill_attempts TO ai_tourism_owner;
REVOKE ALL ON travel.itinerary_gap_fill_proposals FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON travel.itinerary_gap_fill_proposals TO ai_tourism_app;
GRANT ALL ON travel.itinerary_gap_fill_proposals TO ai_tourism_owner;

-- Preserve AI provenance in immutable company snapshots. Fail closed if the
-- exact expected 0031 expression is not present in the stored function body.
DO $migration$
DECLARE definition TEXT; changed TEXT;
BEGIN
 definition:=pg_get_functiondef('partner.capture_trip_request_revision(uuid,text,uuid)'::regprocedure);
 changed:=replace(definition,$old$'source_kind', 'traveler_entered'$old$,
                            $new$'source_kind', stop->>'source_kind'$new$);
 IF changed=definition THEN
  changed:=replace(definition,$old$'source_kind','traveler_entered'$old$,
                              $new$'source_kind',stop->>'source_kind'$new$);
 END IF;
 IF changed=definition THEN RAISE EXCEPTION '0031 company snapshot provenance expression mismatch'; END IF;
 EXECUTE changed;
END $migration$;

INSERT INTO system.schema_migrations(migration_id,sha256)
VALUES('0032_ai_gap_fill_proposals',:'migration_hash');
COMMIT;
