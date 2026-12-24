-- Operational Memory & Living Site Plan: graph columns, revision history, scheduled follow-ups,
-- and precomputed UTC schedules for multi-timezone EOD recaps and morning carryover sweeps.

-- 1. Extend site_goals with Living Plan graph, commitment state, target window, CO scope, and risk fields.
ALTER TABLE site_goals
    ADD COLUMN IF NOT EXISTS parent_goal_id integer REFERENCES site_goals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS commitment_state varchar(20) NOT NULL DEFAULT 'planned',
    ADD COLUMN IF NOT EXISTS target_date date,
    ADD COLUMN IF NOT EXISTS target_window_start date,
    ADD COLUMN IF NOT EXISTS target_window_end date,
    ADD COLUMN IF NOT EXISTS target_label varchar(64),
    ADD COLUMN IF NOT EXISTS assigned_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS scope_kind varchar(28) NOT NULL DEFAULT 'planned',
    ADD COLUMN IF NOT EXISTS is_provisional boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS risk_level varchar(16) NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS risk_reason text,
    ADD COLUMN IF NOT EXISTS last_activity_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'site_goals_commitment_state_check'
    ) THEN
        ALTER TABLE site_goals
            ADD CONSTRAINT site_goals_commitment_state_check
            CHECK (commitment_state IN ('thought', 'planned', 'committed', 'provisional'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'site_goals_scope_kind_check'
    ) THEN
        ALTER TABLE site_goals
            ADD CONSTRAINT site_goals_scope_kind_check
            CHECK (scope_kind IN ('planned', 'change_order_candidate', 'approved_change'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'site_goals_risk_level_check'
    ) THEN
        ALTER TABLE site_goals
            ADD CONSTRAINT site_goals_risk_level_check
            CHECK (risk_level IN ('none', 'at_risk', 'blocked'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS site_goals_parent_idx
    ON site_goals (node_id, parent_goal_id) WHERE parent_goal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_goals_target_idx
    ON site_goals (node_id, project_id, target_date)
    WHERE status IN ('open', 'in_progress', 'blocked');

CREATE INDEX IF NOT EXISTS site_goals_assignee_idx
    ON site_goals (node_id, assigned_member_id) WHERE assigned_member_id IS NOT NULL;

-- 2. Append-only revision history preserving prior commitments and why they changed.
CREATE TABLE IF NOT EXISTS site_goal_revisions (
    id bigserial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    goal_id integer NOT NULL REFERENCES site_goals(id) ON DELETE CASCADE,
    field_changed varchar(40) NOT NULL,
    old_value jsonb,
    new_value jsonb,
    reason text,
    source_message_id text,
    source_excerpt text,
    actor_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_goal_revisions_goal_idx
    ON site_goal_revisions (goal_id, created_at DESC);

-- 3. Scheduled check-ins and reminders ("check on Carlos after lunch").
CREATE TABLE IF NOT EXISTS site_followups (
    id serial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    goal_id integer REFERENCES site_goals(id) ON DELETE CASCADE,
    requested_by_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    requested_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    target_member_id integer REFERENCES members(id) ON DELETE SET NULL,
    action_kind varchar(24) NOT NULL
        CHECK (action_kind IN ('check_worker', 'remind_foreman', 'confirm_delivery', 'ask_status')),
    prompt_text text NOT NULL,
    due_at timestamptz NOT NULL,
    status varchar(16) NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'sent', 'completed', 'cancelled', 'held')),
    source_message_id text,
    executed_at timestamptz,
    outcome_note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS site_followups_due_idx
    ON site_followups (status, due_at) WHERE status = 'scheduled';

-- 4. Timezone overrides & precomputed UTC schedule columns for multi-timezone crons.
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS timezone varchar(64);

ALTER TABLE members
    ADD COLUMN IF NOT EXISTS timezone varchar(64),
    ADD COLUMN IF NOT EXISTS recap_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS recap_time_local varchar(5) NOT NULL DEFAULT '17:00',
    ADD COLUMN IF NOT EXISTS next_recap_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_recap_local_date varchar(10);

CREATE INDEX IF NOT EXISTS members_due_recap_idx
    ON members (next_recap_at)
    WHERE recap_enabled = true AND status = 'active' AND next_recap_at IS NOT NULL;

ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS next_carryover_at timestamptz;

ALTER TABLE site_goal_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_followups ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE tablename = 'site_goal_revisions' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON site_goal_revisions
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE tablename = 'site_followups' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON site_followups
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;
    END IF;
END $$;
