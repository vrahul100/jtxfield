-- Durable async media copy + vision interpretation jobs, correlated 1:1 with inbound_receipts
-- so Twilio retries never duplicate media uploads or vision calls.

CREATE TABLE media_jobs (
    node_id integer NOT NULL REFERENCES nodes(id),
    pack_id text NOT NULL,
    provider text NOT NULL,
    account_id text NOT NULL,
    event_id text NOT NULL,
    bucket_id integer NOT NULL REFERENCES buckets(id),
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    actor_id integer NOT NULL,
    raw_text text NOT NULL DEFAULT '',
    image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
    audio_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
    state text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'processing', 'completed', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    claim_token uuid,
    lease_until timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (node_id, pack_id, provider, account_id, event_id),
    CHECK ((state = 'processing') = (claim_token IS NOT NULL AND lease_until IS NOT NULL))
);

CREATE INDEX media_jobs_due ON media_jobs (node_id, pack_id, created_at)
    WHERE state = 'queued';
CREATE INDEX media_jobs_lease ON media_jobs (node_id, pack_id, lease_until)
    WHERE state = 'processing';

ALTER TABLE media_jobs ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON media_jobs
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;
