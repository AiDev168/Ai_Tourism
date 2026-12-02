\set ON_ERROR_STOP on
\getenv pilot_marker RAHGARD_PILOT_DATABASE_MARKER
\getenv migration_0030_hash RAHGARD_PILOT_MIGRATION_0030_SHA256
\getenv migration_hash RAHGARD_PILOT_MIGRATION_0031_SHA256

-- G2-A: one canonical itinerary aggregate may contain explicitly
-- traveler-entered supplemental stops. Canonical FK-backed stops stay intact.
BEGIN;
SELECT 1 / CASE WHEN current_database()='rahgard_pilot_vps_staging'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND COALESCE(inet_server_port(), 0) <> 55433
    AND current_user='ai_tourism_owner'
    AND (SELECT count(*) FROM public.rahgard_private_pilot_marker)=1
    AND (SELECT min(marker_value) FROM public.rahgard_private_pilot_marker)=:'pilot_marker'
    AND :'pilot_marker' ~ '^[a-fA-F0-9]{32,128}$'
    AND :'migration_0030_hash' ~ '^[a-f0-9]{64}$'
    AND :'migration_hash' ~ '^[a-f0-9]{64}$'
    AND (SELECT count(*) FROM system.schema_migrations)=29
    AND (SELECT max(migration_id) FROM system.schema_migrations)='0030_server_operator_provider_admin_grant'
    AND EXISTS (SELECT 1 FROM system.schema_migrations
                WHERE migration_id='0030_server_operator_provider_admin_grant'
                  AND sha256=:'migration_0030_hash')
    AND NOT EXISTS (SELECT 1 FROM system.schema_migrations
                    WHERE migration_id='0031_mixed_itinerary_provenance')
    THEN 1 ELSE 0 END;

CREATE FUNCTION travel.valid_supplemental_itinerary_stops(value JSONB, p_day_count INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path=pg_catalog
AS $function$
DECLARE
    stop JSONB;
    stop_ids TEXT[] := ARRAY[]::TEXT[];
    positions TEXT[] := ARRAY[]::TEXT[];
    stop_id TEXT;
    day_number INTEGER;
    stop_order INTEGER;
    note JSONB;
    note_key TEXT;
BEGIN
    IF jsonb_typeof(value) <> 'array' OR jsonb_array_length(value) > 1000 THEN
        RETURN FALSE;
    END IF;
    FOR stop IN SELECT elements.element FROM jsonb_array_elements(value) AS elements(element) LOOP
        IF jsonb_typeof(stop) <> 'object'
           OR NOT (stop ?& ARRAY['supplemental_stop_id','name','day_number','stop_order',
                                 'source_kind','verification_status','notes_by_locale'])
           OR EXISTS (SELECT 1 FROM jsonb_object_keys(stop) AS keys(key)
                      WHERE keys.key NOT IN ('supplemental_stop_id','name','day_number','stop_order',
                                        'source_kind','verification_status','notes_by_locale','created_at'))
           OR jsonb_typeof(stop->'supplemental_stop_id') <> 'string'
           OR (stop->>'supplemental_stop_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
           OR jsonb_typeof(stop->'name') <> 'string'
           OR length(btrim(stop->>'name')) NOT BETWEEN 1 AND 200
           OR jsonb_typeof(stop->'day_number') <> 'number'
           OR jsonb_typeof(stop->'stop_order') <> 'number'
           OR jsonb_typeof(stop->'source_kind') <> 'string'
           OR stop->>'source_kind' <> 'traveler_entered'
           OR jsonb_typeof(stop->'verification_status') <> 'string'
           OR stop->>'verification_status' <> 'unverified'
           OR jsonb_typeof(stop->'notes_by_locale') <> 'object' THEN
            RETURN FALSE;
        END IF;
        day_number := (stop->>'day_number')::INTEGER;
        stop_order := (stop->>'stop_order')::INTEGER;
        IF day_number NOT BETWEEN 1 AND LEAST(365,p_day_count) OR stop_order NOT BETWEEN 1 AND 50 THEN
            RETURN FALSE;
        END IF;
        stop_id := lower(stop->>'supplemental_stop_id');
        IF stop_id = ANY(stop_ids) OR (day_number::TEXT || ':' || stop_order::TEXT) = ANY(positions) THEN
            RETURN FALSE;
        END IF;
        stop_ids := array_append(stop_ids, stop_id);
        positions := array_append(positions, day_number::TEXT || ':' || stop_order::TEXT);
        FOR note_key, note IN SELECT key, item FROM jsonb_each(stop->'notes_by_locale') AS pair(key,item) LOOP
            IF note_key NOT IN ('fa-IR','en-US','ar') OR jsonb_typeof(note) <> 'string'
               OR length(note#>>'{}') > 2000 THEN
                RETURN FALSE;
            END IF;
        END LOOP;
        IF stop ? 'created_at' AND (jsonb_typeof(stop->'created_at') <> 'string'
           OR length(stop->>'created_at') > 64) THEN
            RETURN FALSE;
        END IF;
    END LOOP;
    RETURN TRUE;
EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
END;
$function$;
REVOKE ALL ON FUNCTION travel.valid_supplemental_itinerary_stops(JSONB,INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION travel.valid_supplemental_itinerary_stops(JSONB,INTEGER) TO ai_tourism_app, ai_tourism_owner;

ALTER TABLE travel.itinerary_stops
    ADD COLUMN source_snapshot JSONB NOT NULL DEFAULT '{}'::JSONB
        CHECK (jsonb_typeof(source_snapshot)='object' AND octet_length(source_snapshot::TEXT) <= 32768);

ALTER TABLE travel.itineraries
    ADD COLUMN supplemental_stops JSONB NOT NULL DEFAULT '[]'::JSONB
        CONSTRAINT itineraries_supplemental_stops_valid
        CHECK (travel.valid_supplemental_itinerary_stops(supplemental_stops,day_count));

CREATE FUNCTION travel.enforce_mixed_itinerary_stop_positions()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,travel AS $function$
BEGIN
    IF jsonb_array_length(NEW.supplemental_stops)>0 AND NOT EXISTS (
        SELECT 1 FROM travel.itinerary_stops s WHERE s.itinerary_id=NEW.itinerary_id AND NOT s.is_synthetic
    ) THEN
        RAISE EXCEPTION 'supplemental itinerary requires a canonical stop' USING ERRCODE='23514';
    END IF;
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(NEW.supplemental_stops) AS items(stop)
        JOIN travel.itinerary_stops s ON s.itinerary_id=NEW.itinerary_id AND NOT s.is_synthetic
          AND s.day_number=(items.stop->>'day_number')::INTEGER
          AND s.stop_order=(items.stop->>'stop_order')::INTEGER
    ) THEN
        RAISE EXCEPTION 'combined itinerary positions must be unique' USING ERRCODE='23514';
    END IF;
    IF EXISTS (
        SELECT 1 FROM (
            SELECT s.day_number FROM travel.itinerary_stops s
             WHERE s.itinerary_id=NEW.itinerary_id AND NOT s.is_synthetic
            UNION ALL
            SELECT (items.stop->>'day_number')::INTEGER
              FROM jsonb_array_elements(NEW.supplemental_stops) AS items(stop)
        ) positions GROUP BY day_number HAVING count(*)>50
    ) THEN
        RAISE EXCEPTION 'itinerary day stop limit exceeded' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$function$;
CREATE TRIGGER trg_mixed_itinerary_stop_positions
BEFORE INSERT OR UPDATE OF day_count,supplemental_stops ON travel.itineraries
FOR EACH ROW EXECUTE FUNCTION travel.enforce_mixed_itinerary_stop_positions();

CREATE FUNCTION travel.prevent_itinerary_source_snapshot_rewrite()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $function$
BEGIN
    IF OLD.source_snapshot <> '{}'::jsonb AND NEW.source_snapshot IS DISTINCT FROM OLD.source_snapshot THEN
        RAISE EXCEPTION 'itinerary provenance snapshot is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$function$;
CREATE TRIGGER trg_itinerary_source_snapshot_immutable
BEFORE UPDATE OF source_snapshot ON travel.itinerary_stops
FOR EACH ROW EXECUTE FUNCTION travel.prevent_itinerary_source_snapshot_rewrite();

CREATE OR REPLACE FUNCTION partner.capture_trip_request_revision(
    p_trip_id UUID, p_event_kind TEXT, p_share_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, partner, travel, conversation, knowledge
SET row_security=off
AS $function$
DECLARE
    trip_row travel.trips%ROWTYPE;
    share_row partner.traveler_request_shares%ROWTYPE;
    next_revision INTEGER;
    request_body JSONB;
    itinerary_body JSONB;
    legacy_itineraries JSONB;
    combined_itineraries JSONB;
    revision_row UUID;
    original_text TEXT;
BEGIN
    SELECT * INTO trip_row FROM travel.trips WHERE trip_id=p_trip_id;
    IF NOT FOUND OR trip_row.is_synthetic OR trip_row.confirmed_requirements IS NULL
       OR trip_row.confirmed_requirements='{}'::jsonb THEN
        RETURN;
    END IF;
    SELECT m.content INTO original_text
      FROM conversation.messages m
     WHERE m.trip_id=p_trip_id AND m.role='user'
     ORDER BY m.created_at,m.message_id LIMIT 1;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'itinerary_id',i.itinerary_id,'version',i.version,'title',i.title,
        'day_count',i.day_count,'stops',COALESCE(stops.items,'[]'::jsonb)
    ) ORDER BY i.version DESC),'[]'::jsonb)
      INTO legacy_itineraries
      FROM travel.itineraries i
      LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
              'destination_id',s.destination_id,'day_number',s.day_number,
              'stop_order',s.stop_order,'notes_fa',s.notes_fa
          ) ORDER BY s.day_number,s.stop_order) AS items
            FROM travel.itinerary_stops s WHERE s.itinerary_id=i.itinerary_id AND NOT s.is_synthetic
      ) stops ON TRUE
     WHERE i.trip_id=p_trip_id AND NOT i.is_synthetic;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'itinerary_id',i.itinerary_id,
        'version',i.version,
        'title',i.title,
        'title_by_locale',i.title_by_locale,
        'day_count',i.day_count,
        'coverage_status',CASE WHEN jsonb_array_length(coverage.days)=0 THEN 'complete' ELSE 'partial' END,
        'unplanned_days',coverage.days,
        'information_status',CASE WHEN supplements.items='[]'::jsonb
            THEN 'published_identity_not_operationally_verified' ELSE 'mixed_unverified' END,
        'stops',COALESCE(canonical.items,'[]'::jsonb) || COALESCE(supplements.items,'[]'::jsonb)
    ) ORDER BY i.version DESC),'[]'::jsonb)
      INTO combined_itineraries
      FROM travel.itineraries i
      LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
              'stop_type','catalogue',
              'stop_id',s.itinerary_stop_id,
              'destination_id',s.destination_id,
              'recommendation_id',s.recommendation_id,
              'day_number',s.day_number,
              'stop_order',s.stop_order,
              'source_kind','catalogue_published',
              'name',COALESCE(s.source_snapshot->>'canonical_name',''),
              'localized_names',COALESCE(s.source_snapshot->'localized_names','{}'::jsonb),
              'source_references',COALESCE(s.source_snapshot->'source_references','[]'::jsonb),
              'source_checked_at',s.source_snapshot->'captured_at',
              'current_publication_status',CASE WHEN EXISTS (
                    SELECT 1 FROM knowledge.production_destinations d WHERE d.destination_id=s.destination_id
                ) THEN 'published' ELSE 'withdrawn' END
          ) ORDER BY s.day_number,s.stop_order) AS items
            FROM travel.itinerary_stops s WHERE s.itinerary_id=i.itinerary_id AND NOT s.is_synthetic
      ) canonical ON TRUE
      LEFT JOIN LATERAL (
          SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'stop_type','supplemental',
              'stop_id',stop->>'supplemental_stop_id',
              'name',stop->>'name',
              'day_number',(stop->>'day_number')::INTEGER,
              'stop_order',(stop->>'stop_order')::INTEGER,
              'source_kind','traveler_entered',
              'verification_status','unverified'
          ) ORDER BY (stop->>'day_number')::INTEGER,(stop->>'stop_order')::INTEGER),'[]'::jsonb) AS items
            FROM jsonb_array_elements(i.supplemental_stops) AS items(stop)
      ) supplements ON TRUE
      LEFT JOIN LATERAL (
          SELECT COALESCE((
              SELECT jsonb_agg(days.day_number ORDER BY days.day_number)
                FROM generate_series(1,i.day_count) AS days(day_number)
               WHERE NOT EXISTS (
                   SELECT 1 FROM travel.itinerary_stops s
                    WHERE s.itinerary_id=i.itinerary_id AND NOT s.is_synthetic
                      AND s.day_number=days.day_number
                   UNION ALL
                   SELECT 1 FROM jsonb_array_elements(i.supplemental_stops) AS items(stop)
                    WHERE (stop->>'day_number')::INTEGER=days.day_number
               )
          ),'[]'::jsonb) AS days
      ) coverage ON TRUE
     WHERE i.trip_id=p_trip_id AND NOT i.is_synthetic;

    itinerary_body := jsonb_build_object(
        'published_itineraries',legacy_itineraries,
        'provisional',(SELECT jsonb_build_object('day_count',p.day_count,'locale',p.locale,
             'title_by_locale',p.title_by_locale,'days',p.days,'status',p.status)
             FROM travel.provisional_itineraries p WHERE p.trip_id=p_trip_id),
        'combined_itinerary_version',1,
        'combined_itineraries',combined_itineraries
    );

    FOR share_row IN SELECT * FROM partner.traveler_request_shares
        WHERE trip_id=p_trip_id AND revoked_at IS NULL
          AND (p_share_id IS NULL OR share_id=p_share_id)
    LOOP
        request_body := jsonb_build_object('requirements',trip_row.confirmed_requirements,
            'original_request',CASE WHEN share_row.include_original_request THEN original_text ELSE NULL END,
            'trip_id',p_trip_id);
        SELECT COALESCE(MAX(revision_number),0)+1 INTO next_revision
          FROM partner.traveler_request_revisions WHERE share_id=share_row.share_id;
        INSERT INTO partner.traveler_request_revisions(
            share_id,organization_id,revision_number,trip_version,event_kind,
            request_snapshot,itinerary_snapshot,created_by,is_synthetic
        ) VALUES (share_row.share_id,share_row.organization_id,next_revision,trip_row.version,
            p_event_kind,request_body,itinerary_body,trip_row.user_id,FALSE)
        RETURNING revision_id INTO revision_row;
        INSERT INTO partner.traveler_request_inbox(organization_id,revision_id,event_kind)
            VALUES (share_row.organization_id,revision_row,p_event_kind);
    END LOOP;
END;
$function$;

INSERT INTO system.schema_migrations(migration_id,sha256)
VALUES ('0031_mixed_itinerary_provenance',:'migration_hash');
COMMIT;
