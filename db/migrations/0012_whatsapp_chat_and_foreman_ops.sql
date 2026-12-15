-- WhatsApp Chat Utilities & Zero-Dashboard Foreman Ops
-- 1. outbound_message_log: enables reliable quote-reply Translate for both async Twilio alerts
--    (e.g. photo-mismatch warnings, GPS requests) and synchronous TwiML replies.
-- 2. foreman_pending_actions: stores short-lived (5-10 min) YES/NO destructive confirmations
--    (deactivate worker, close site) and multi-step site-pin / crew-site picker drafts.

CREATE TABLE IF NOT EXISTS outbound_message_log (
    id bigserial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    member_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    provider_message_id text,
    channel varchar(16) NOT NULL DEFAULT 'whatsapp',
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_outbound_msg_log_member_recent
    ON outbound_message_log (node_id, member_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_outbound_msg_log_provider_sid
    ON outbound_message_log (provider_message_id)
    WHERE provider_message_id IS NOT NULL;

ALTER TABLE outbound_message_log ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS foreman_pending_actions (
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    foreman_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    action_type varchar(32) NOT NULL,
    payload jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (node_id, foreman_id)
);

ALTER TABLE foreman_pending_actions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE tablename = 'outbound_message_log' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON outbound_message_log
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE tablename = 'foreman_pending_actions' AND policyname = 'Enable full access for service_role'
        ) THEN
            CREATE POLICY "Enable full access for service_role" ON foreman_pending_actions
                AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        END IF;
    END IF;
END $$;
