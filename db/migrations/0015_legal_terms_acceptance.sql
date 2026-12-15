-- Legal Terms of Service & Privacy Policy acceptance columns and append-only audit ledger.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
    ADD COLUMN IF NOT EXISTS terms_version varchar(32),
    ADD COLUMN IF NOT EXISTS terms_accepted_ip varchar(64);

ALTER TABLE members
    ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz,
    ADD COLUMN IF NOT EXISTS terms_version varchar(32),
    ADD COLUMN IF NOT EXISTS terms_accepted_channel varchar(24);

CREATE TABLE IF NOT EXISTS legal_acceptances (
    id bigserial PRIMARY KEY,
    actor_type varchar(16) NOT NULL CHECK (actor_type IN ('user', 'member')),
    actor_id integer NOT NULL,
    node_id integer REFERENCES nodes(id) ON DELETE SET NULL,
    terms_version varchar(32) NOT NULL,
    privacy_version varchar(32) NOT NULL,
    channel varchar(24) NOT NULL,
    ip_address varchar(64),
    user_agent text,
    provider_message_id varchar(128),
    accepted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS legal_acceptances_actor_idx
    ON legal_acceptances (actor_type, actor_id, accepted_at DESC);

ALTER TABLE legal_acceptances ENABLE ROW LEVEL SECURITY;
