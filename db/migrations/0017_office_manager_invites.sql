-- Single-use invite links for onboarding delegated Office Managers (OM) onto an existing company (node).

CREATE TABLE IF NOT EXISTS office_manager_invites (
    id serial PRIMARY KEY,
    token_hash varchar(64) NOT NULL UNIQUE,
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    invited_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    email varchar(255),
    full_name varchar(255),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    used_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS office_manager_invites_node_idx
    ON office_manager_invites (node_id, created_at DESC);

ALTER TABLE office_manager_invites ENABLE ROW LEVEL SECURITY;
