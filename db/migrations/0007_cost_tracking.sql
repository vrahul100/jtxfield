-- Cost per conversation & interaction tracking: versioned rate cards + append-only usage event ledger.

CREATE TABLE IF NOT EXISTS provider_rate_cards (
    id serial PRIMARY KEY,
    provider text NOT NULL,
    model_or_channel text NOT NULL,
    unit_type text NOT NULL CHECK (unit_type IN ('per_1m_tokens', 'per_hour', 'per_message', 'per_segment')),
    input_rate_usd numeric(12, 6) NOT NULL DEFAULT 0,
    output_rate_usd numeric(12, 6) NOT NULL DEFAULT 0,
    flat_rate_usd numeric(12, 6) NOT NULL DEFAULT 0,
    effective_from timestamptz NOT NULL DEFAULT now(),
    notes text
);

ALTER TABLE provider_rate_cards ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX IF NOT EXISTS provider_rate_cards_provider_model_uidx
    ON provider_rate_cards (provider, model_or_channel);

INSERT INTO provider_rate_cards (provider, model_or_channel, unit_type, input_rate_usd, output_rate_usd, flat_rate_usd, notes)
VALUES
    ('twilio', 'whatsapp_inbound', 'per_message', 0, 0, 0.005000, 'Twilio WhatsApp inbound platform fee (Meta service window free)'),
    ('twilio', 'whatsapp_session', 'per_message', 0, 0, 0.005000, 'Twilio WhatsApp 24h session reply fee'),
    ('twilio', 'whatsapp_template', 'per_message', 0, 0, 0.014000, 'Twilio fee + US Meta utility template estimate'),
    ('twilio', 'sms_inbound', 'per_segment', 0.007900, 0, 0, 'US SMS inbound per segment estimate'),
    ('twilio', 'sms_segment', 'per_segment', 0.007900, 0, 0, 'US SMS outbound per segment estimate'),
    ('groq', 'openai/gpt-oss-20b', 'per_1m_tokens', 0.100000, 0.500000, 0, 'Groq gpt-oss-20b token rates per 1M'),
    ('groq', 'llama-3.3-70b-versatile', 'per_1m_tokens', 0.590000, 0.790000, 0, 'Groq Llama 3.3 70B token rates per 1M'),
    ('groq', 'llama-3.1-8b-instant', 'per_1m_tokens', 0.050000, 0.080000, 0, 'Groq Llama 3.1 8B token rates per 1M'),
    ('groq', 'meta-llama/llama-4-scout-17b-16e-instruct', 'per_1m_tokens', 0.110000, 0.340000, 0, 'Groq Llama 4 Scout vision token rates per 1M'),
    ('groq', 'qwen/qwen3.6-27b', 'per_1m_tokens', 0.200000, 0.600000, 0, 'Groq Qwen vision token rates per 1M'),
    ('groq', 'whisper-large-v3', 'per_hour', 0.111000, 0, 0, 'Groq Whisper Large v3 per audio hour'),
    ('groq', 'whisper-large-v3-turbo', 'per_hour', 0.040000, 0, 0, 'Groq Whisper Large v3 Turbo per audio hour'),
    ('openrouter', 'typesafe/jev-latest', 'per_message', 0, 0, 0.000500, 'Fallback estimate when OpenRouter omits usage.cost')
ON CONFLICT (provider, model_or_channel) DO NOTHING;

CREATE TABLE IF NOT EXISTS usage_events (
    id bigserial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    member_id integer REFERENCES members(id) ON DELETE SET NULL,
    conversation_id text NOT NULL,
    interaction_id text NOT NULL,
    bucket_id integer REFERENCES buckets(id) ON DELETE SET NULL,
    project_id integer REFERENCES projects(id) ON DELETE SET NULL,
    surface text NOT NULL,
    category text NOT NULL,
    provider text NOT NULL,
    model_or_channel text NOT NULL,
    provider_ref text,
    input_units numeric(14, 4) NOT NULL DEFAULT 0,
    output_units numeric(14, 4) NOT NULL DEFAULT 0,
    estimated_cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
    actual_cost_usd numeric(12, 6),
    cost_source text NOT NULL DEFAULT 'estimated' CHECK (cost_source IN ('estimated', 'provider_exact', 'reconciled')),
    latency_ms integer,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS usage_events_node_time_idx
    ON usage_events (node_id, created_at DESC);
CREATE INDEX IF NOT EXISTS usage_events_conv_idx
    ON usage_events (node_id, conversation_id, created_at);
CREATE INDEX IF NOT EXISTS usage_events_interaction_idx
    ON usage_events (node_id, interaction_id);
CREATE INDEX IF NOT EXISTS usage_events_bucket_idx
    ON usage_events (bucket_id) WHERE bucket_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS usage_events_provider_ref_uidx
    ON usage_events (provider, provider_ref) WHERE provider_ref IS NOT NULL;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON provider_rate_cards
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON usage_events
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;
