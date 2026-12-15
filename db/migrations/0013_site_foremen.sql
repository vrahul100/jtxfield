ALTER TABLE projects ADD COLUMN foreman_id integer REFERENCES members(id) ON DELETE SET NULL;
CREATE INDEX projects_foreman_idx ON projects (node_id, foreman_id) WHERE foreman_id IS NOT NULL;

-- Never choose arbitrarily between multiple former leads.
UPDATE projects p SET foreman_id = f.id
FROM (
    SELECT company_id, assigned_project_id, min(id) AS id
    FROM members WHERE member_kind = 'foreman' AND status = 'active'
    GROUP BY company_id, assigned_project_id HAVING count(*) = 1
) f WHERE p.node_id = f.company_id AND p.id = f.assigned_project_id AND NOT p.is_inbox;

-- Keep historical member columns for compatibility, but retire their values.
UPDATE members SET assigned_project_id = NULL, foreman_member_id = NULL
WHERE assigned_project_id IS NOT NULL OR foreman_member_id IS NOT NULL;

CREATE FUNCTION release_foreman_sites() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE projects SET foreman_id = NULL WHERE foreman_id = OLD.id
        AND (NEW.member_kind IS DISTINCT FROM 'foreman' OR NEW.status IS DISTINCT FROM 'active'
             OR NEW.company_id IS DISTINCT FROM node_id);
    RETURN NEW;
END $$;
CREATE TRIGGER release_foreman_sites AFTER UPDATE OF member_kind, status, company_id ON members
    FOR EACH ROW WHEN (OLD.member_kind = 'foreman') EXECUTE FUNCTION release_foreman_sites();

CREATE INDEX buckets_member_activity ON buckets (node_id, member_id, created_at DESC) WHERE project_id IS NOT NULL;
CREATE INDEX txns_member_activity ON txns (company_id, user_id, created_at DESC) WHERE project_id IS NOT NULL;

-- One latest signal per worker. Use the company's calendar day, never a permanent roster.
CREATE VIEW worker_site_activity WITH (security_invoker = true) AS
SELECT m.company_id, m.id AS member_id, p.id AS site_id, p.name AS site_name,
       p.foreman_id, a.at_time,
       (a.at_time AT TIME ZONE coalesce(n.timezone, 'UTC'))::date =
       (now() AT TIME ZONE coalesce(n.timezone, 'UTC'))::date AS today
FROM members m JOIN nodes n ON n.id = m.company_id
JOIN LATERAL (
    SELECT * FROM (
        SELECT m.last_confirmed_project_id AS site_id, m.project_confirmed_at AS at_time
        UNION ALL
        (SELECT b.project_id, b.created_at FROM buckets b WHERE b.node_id = m.company_id
            AND b.member_id = m.id AND b.project_id IS NOT NULL ORDER BY b.created_at DESC, b.id DESC LIMIT 1)
        UNION ALL
        (SELECT t.project_id, t.created_at FROM txns t WHERE t.company_id = m.company_id
            AND t.user_id = m.id AND t.project_id IS NOT NULL ORDER BY t.created_at DESC, t.id DESC LIMIT 1)
    ) signals WHERE site_id IS NOT NULL AND at_time IS NOT NULL ORDER BY at_time DESC LIMIT 1
) a ON true
JOIN projects p ON p.id = a.site_id AND p.node_id = m.company_id AND p.is_active AND NOT p.is_inbox
WHERE m.status = 'active' AND m.member_kind IS DISTINCT FROM 'foreman';
