-- Jentyx GPS Site Check: schema additions for geofences, one-time worker consent,
-- anti-nag prompt tracking, carry-forward links, single-use tap tokens, and TIMESTAMPTZ
-- upgrade for WhatsApp server timestamps.

-- 1. Nodes: per-company opt-in, default geofence radius, raw-coordinate retention
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS gps_site_check_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS default_geofence_radius_m integer NOT NULL DEFAULT 250,
    ADD COLUMN IF NOT EXISTS location_retention_days integer NOT NULL DEFAULT 90;

-- 2. Projects: geofence center & address (projects.radius already exists)
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS latitude numeric(10, 7),
    ADD COLUMN IF NOT EXISTS longitude numeric(10, 7),
    ADD COLUMN IF NOT EXISTS address text;

-- 3. Members: one-time consent, separate prompt tracking (anti-nag), and active site-check pointer
ALTER TABLE members
    ADD COLUMN IF NOT EXISTS location_consent_at timestamptz,
    ADD COLUMN IF NOT EXISTS location_consent_version varchar(16),
    ADD COLUMN IF NOT EXISTS last_site_check_prompted_project_id integer REFERENCES projects(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS last_site_check_prompted_date varchar(10),
    ADD COLUMN IF NOT EXISTS last_site_check_project_id integer REFERENCES projects(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS last_site_check_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS last_site_check_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_site_check_date varchar(10);

-- 4. Buckets: honest site-check status, source (direct vs inherited), accuracy/distance, and origin link
ALTER TABLE buckets
    ADD COLUMN IF NOT EXISTS location_status varchar(24) NOT NULL DEFAULT 'not_confirmed',
    ADD COLUMN IF NOT EXISTS location_source varchar(16),
    ADD COLUMN IF NOT EXISTS location_accuracy_m integer,
    ADD COLUMN IF NOT EXISTS location_distance_m integer,
    ADD COLUMN IF NOT EXISTS location_captured_at timestamptz,
    ADD COLUMN IF NOT EXISTS location_inherited_from_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL;

-- Upgrade wa_sent_timestamp and wa_received_timestamp from timestamp without time zone -> TIMESTAMPTZ
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'buckets'
          AND column_name = 'wa_sent_timestamp' AND data_type = 'timestamp without time zone'
    ) THEN
        ALTER TABLE buckets
            ALTER COLUMN wa_sent_timestamp TYPE timestamptz
            USING wa_sent_timestamp AT TIME ZONE 'UTC';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'buckets'
          AND column_name = 'wa_received_timestamp' AND data_type = 'timestamp without time zone'
    ) THEN
        ALTER TABLE buckets
            ALTER COLUMN wa_received_timestamp TYPE timestamptz
            USING wa_received_timestamp AT TIME ZONE 'UTC';
    END IF;
END $$;

-- 5. Short-lived single-use tap tokens for /loc/:token (never mutated on GET)
CREATE TABLE IF NOT EXISTS location_check_tokens (
    token varchar(32) PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    member_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    bucket_id integer NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
    mode varchar(16) NOT NULL CHECK (mode IN ('picker', 'confirm')),
    expected_project_id integer REFERENCES projects(id) ON DELETE SET NULL,
    expected_ticket_revision integer,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_location_check_tokens_expires
    ON location_check_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_location_check_tokens_bucket
    ON location_check_tokens (bucket_id);
