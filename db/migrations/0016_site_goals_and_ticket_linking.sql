-- Site-scoped fluid goals ("Boss Asks") and automatic work-ticket linking ledger.

CREATE TABLE IF NOT EXISTS site_goals (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title text NOT NULL,
    status varchar(24) NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'in_progress', 'completed', 'blocked', 'cancelled')),
    horizon varchar(16) NOT NULL DEFAULT 'today'
        CHECK (horizon IN ('today', 'week', 'custom')),
    due_date date,
    blocker_note text,
    blocker_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    completed_at timestamptz,
    completed_by_bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    created_by_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    created_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    source varchar(24) NOT NULL DEFAULT 'whatsapp',
    source_message_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goals_active_lookup_idx
    ON site_goals (node_id, project_id, status, id);

CREATE TABLE IF NOT EXISTS site_goal_events (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    goal_id integer NOT NULL REFERENCES site_goals(id) ON DELETE CASCADE,
    bucket_id integer REFERENCES buckets(id) ON DELETE CASCADE,
    actor_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    event_type varchar(24) NOT NULL
        CHECK (event_type IN ('created', 'progress', 'completed', 'blocked', 'reopened', 'unlinked', 'cancelled', 'undone')),
    confidence numeric(4, 3),
    match_source varchar(16)
        CHECK (match_source IS NULL OR match_source IN ('ai', 'heuristic', 'manual')),
    note text,
    prev_status varchar(24),
    prev_blocker_note text,
    prev_blocker_bucket_id integer,
    prev_completed_at timestamptz,
    prev_completed_by_bucket_id integer,
    reverted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goal_events_bucket_idx
    ON site_goal_events (bucket_id) WHERE bucket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_goal_events_goal_idx
    ON site_goal_events (goal_id, created_at DESC);

ALTER TABLE buckets
    ADD COLUMN IF NOT EXISTS goal_id integer REFERENCES site_goals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS goal_signal varchar(24)
        CHECK (goal_signal IS NULL OR goal_signal IN ('progress', 'completed', 'blocked')),
    ADD COLUMN IF NOT EXISTS goal_match_confidence numeric(4, 3),
    ADD COLUMN IF NOT EXISTS goal_match_source varchar(16)
        CHECK (goal_match_source IS NULL OR goal_match_source IN ('ai', 'heuristic', 'manual'));

CREATE INDEX IF NOT EXISTS buckets_goal_id_idx
    ON buckets (node_id, goal_id) WHERE goal_id IS NOT NULL;

ALTER TABLE site_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_goal_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE tablename = 'site_goals' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON site_goals
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE tablename = 'site_goal_events' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON site_goal_events
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;
    END IF;
END $$;
