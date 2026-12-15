-- Configurable per-company conversation context window dial (0..30 recent turns)
-- and append-only conversation turn log shared across WhatsApp, SMS, and Web Chat.

ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS chat_context_messages integer NOT NULL DEFAULT 8;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'nodes_chat_context_messages_check'
    ) THEN
        ALTER TABLE nodes
            ADD CONSTRAINT nodes_chat_context_messages_check
            CHECK (chat_context_messages BETWEEN 0 AND 30);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS chat_conversation_turns (
    id bigserial PRIMARY KEY,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    member_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    role varchar(16) NOT NULL CHECK (role IN ('user', 'assistant')),
    surface varchar(16) NOT NULL DEFAULT 'whatsapp',
    text text NOT NULL,
    meta jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_conversation_turns_actor_recent_idx
    ON chat_conversation_turns (node_id, member_id, created_at DESC, id DESC);

ALTER TABLE chat_conversation_turns ENABLE ROW LEVEL SECURITY;
