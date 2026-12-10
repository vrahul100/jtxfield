ALTER TABLE members ADD COLUMN assigned_project_id integer REFERENCES projects(id) ON DELETE SET NULL;

CREATE TABLE foreman_contact_drafts (
    node_id integer NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    foreman_id integer NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    worker_name varchar(100) NOT NULL,
    worker_phone varchar(20) NOT NULL,
    language varchar(2) NOT NULL CHECK (language IN ('en', 'es')),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (node_id, foreman_id)
);

ALTER TABLE foreman_contact_drafts ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON foreman_contact_drafts
            AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;
