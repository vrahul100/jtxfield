CREATE TABLE turn_commitments (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    provider text NOT NULL,
    account_id text NOT NULL,
    event_id text NOT NULL,
    created_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (node_id, pack_id, provider, account_id, event_id)
);
ALTER TABLE turn_commitments ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX outbound_intents_claim_token_idx
    ON outbound_intents (claim_token) WHERE claim_token IS NOT NULL;

CREATE TABLE outbound_acceptance_receipts (
    attempt_token uuid PRIMARY KEY,
    provider_message_id text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE outbound_acceptance_receipts ENABLE ROW LEVEL SECURITY;

-- Existing relay writers stored metadata separately from the canonical row, sometimes
-- as a JSON string. Preserve the question and rebuild the payload read by the tick.
UPDATE coordination_jobs
SET payload = jsonb_build_object(
    'nodeId', node_id, 'packId', pack_id, 'coordinatorId', coordinator_id,
    'scopeKind', scope_kind, 'scopeRef', scope_ref, 'id', id,
    'workflow', jsonb_build_object('template', 'relay', 'revision', 1), 'goal', NULL,
    'idempotencyKey', idempotency_key, 'status', status, 'expiresAt', expires_at, 'slaAt', sla_at,
    'relay', CASE WHEN jsonb_typeof(payload) = 'string' THEN (payload #>> '{}')::jsonb ELSE payload END
)
WHERE pack_id = 'construction' AND scope_kind = 'project' AND scope_ref = 'relay';

UPDATE coordination_deliveries d
SET status = 'SENT', provider_message_id = o.provider_message_id
FROM outbound_intents o
WHERE d.pack_id = 'construction' AND d.scope_kind = 'project' AND d.scope_ref = 'relay'
  AND d.status = 'HELD' AND o.state = 'accepted' AND o.provider_message_id IS NOT NULL
  AND o.node_id = d.node_id AND o.pack_id = d.pack_id
  AND o.effect_key = 'job:' || d.job_id || ':delivery:' || d.id;

UPDATE coordination_deliveries
SET payload = jsonb_build_object(
    'nodeId', node_id, 'packId', pack_id, 'coordinatorId', coordinator_id,
    'scopeKind', scope_kind, 'scopeRef', scope_ref, 'id', id, 'jobId', job_id,
    'recipientId', recipient_id, 'channel', channel, 'status', status,
    'releaseAt', release_at, 'providerMessageId', provider_message_id
)
WHERE pack_id = 'construction' AND scope_kind = 'project' AND scope_ref = 'relay';

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON turn_commitments
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON outbound_acceptance_receipts
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;
