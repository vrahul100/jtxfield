-- Application-owned coordination state. Versioned payloads retain the workflow/API shape;
-- relational columns identify records, enforce revisions, and support scoped queries.

CREATE TABLE inbound_receipts (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    provider text NOT NULL,
    account_id text NOT NULL,
    event_id text NOT NULL,
    payload jsonb NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processed')),
    acknowledgement text,
    PRIMARY KEY (provider, account_id, event_id),
    CHECK ((state = 'processed') = (acknowledgement IS NOT NULL))
);

CREATE TABLE evidence_events (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    record_kind text NOT NULL,
    record_id integer NOT NULL,
    record_revision integer NOT NULL CHECK (record_revision > 0),
    occurred_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, scope_kind, scope_ref, record_kind, record_id, record_revision)
);

CREATE TABLE coordination_goals (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    coordinator_id integer NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    id integer NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    owner_id integer,
    objective text NOT NULL,
    status text NOT NULL CHECK (status IN ('draft', 'active', 'blocked', 'completed', 'overdue', 'cancelled')),
    deadline_at timestamptz NOT NULL,
    next_checkpoint_at timestamptz,
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id)
);

CREATE INDEX coordination_goals_scope ON coordination_goals (node_id, pack_id, scope_kind, scope_ref, id);

CREATE TABLE coordination_goal_revisions (
    node_id integer NOT NULL,
    pack_id text NOT NULL,
    coordinator_id integer NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    id integer NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision),
    FOREIGN KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id)
        REFERENCES coordination_goals (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id)
);

CREATE TABLE coordination_jobs (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    coordinator_id integer NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    id integer NOT NULL,
    idempotency_key text NOT NULL,
    goal_id integer,
    goal_revision integer,
    status text NOT NULL CHECK (status IN ('OPEN', 'HELD', 'COMPLETED', 'EXPIRED', 'CANCELLED')),
    expires_at timestamptz NOT NULL,
    sla_at timestamptz,
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id),
    UNIQUE (node_id, pack_id, idempotency_key),
    CHECK ((goal_id IS NULL) = (goal_revision IS NULL)),
    FOREIGN KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, goal_id, goal_revision)
        REFERENCES coordination_goal_revisions (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id, revision)
);

CREATE SEQUENCE coordination_job_ids;

CREATE TABLE coordination_deliveries (
    node_id integer NOT NULL,
    pack_id text NOT NULL,
    coordinator_id integer NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    id integer NOT NULL,
    job_id integer NOT NULL,
    recipient_id integer NOT NULL,
    channel text NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
    status text NOT NULL CHECK (status IN ('HELD', 'SENT', 'ANSWERED', 'TIMED_OUT', 'SKIPPED_POLICY')),
    release_at timestamptz,
    provider_message_id text,
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id),
    UNIQUE (node_id, pack_id, coordinator_id, scope_kind, scope_ref, job_id, recipient_id, channel),
    FOREIGN KEY (node_id, pack_id, coordinator_id, scope_kind, scope_ref, job_id)
        REFERENCES coordination_jobs (node_id, pack_id, coordinator_id, scope_kind, scope_ref, id)
);

CREATE SEQUENCE coordination_delivery_ids;

CREATE TABLE actor_sessions (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    member_id integer NOT NULL REFERENCES members(id),
    session_date date NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, member_id, session_date)
);

CREATE TABLE outbound_intents (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    effect_key text NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    due_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    state text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'sending', 'accepted', 'rejected', 'reconcile', 'expired')),
    claim_token uuid,
    lease_until timestamptz,
    provider_message_id text,
    PRIMARY KEY (node_id, pack_id, effect_key),
    CHECK ((state IN ('sending', 'reconcile')) = (claim_token IS NOT NULL)),
    CHECK ((state = 'sending') = (lease_until IS NOT NULL)),
    CHECK ((state = 'accepted') = (provider_message_id IS NOT NULL))
);

CREATE INDEX outbound_due ON outbound_intents (node_id, pack_id, due_at, effect_key)
    WHERE state = 'queued';
CREATE INDEX outbound_lease ON outbound_intents (node_id, pack_id, lease_until)
    WHERE state = 'sending';
CREATE INDEX outbound_reconciliation ON outbound_intents (node_id, pack_id, effect_key)
    WHERE state = 'reconcile';

ALTER TABLE inbound_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE coordination_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE coordination_goal_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE coordination_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE coordination_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE actor_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbound_intents ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON inbound_receipts AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON evidence_events AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON coordination_goals AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON coordination_goal_revisions AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON coordination_jobs AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON coordination_deliveries AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON actor_sessions AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON outbound_intents AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;
