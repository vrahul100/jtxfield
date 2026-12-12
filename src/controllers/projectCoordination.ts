import type { Context } from 'hono';
import type { Sql } from 'postgres';
import type { User } from '../services/auth.js';

export async function getProjectCoordination(c: Context, sql: Sql) {
    const user: User = c.get('user');
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: 'Invalid project' }, 400);

    const [project] = await sql`
        SELECT id, name, node_id FROM projects
        WHERE id = ${id} ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}
    `;
    if (!project) return c.json({ error: 'Project unavailable' }, 404);

    const reports = await sql`
        SELECT b.id, b.created_at, COALESCE(NULLIF(b.summary, ''), b.raw_text) AS summary,
               b.hours, b.status, b.is_flagged, b.flag_reason, m.full_name AS worker
        FROM buckets b LEFT JOIN members m ON m.id = b.member_id AND m.company_id = b.node_id
        WHERE b.project_id = ${id} AND b.node_id = ${project.node_id}
        ORDER BY b.created_at DESC, b.id DESC LIMIT 20
    `;
    const [schema] = await sql`SELECT to_regclass('public.coordination_goals') IS NOT NULL AS available`;
    const goals = schema.available ? await sql`
        SELECT g.id, g.objective, g.status, g.deadline_at, g.revision, m.full_name AS owner
        FROM coordination_goals g LEFT JOIN members m ON m.id = g.owner_id AND m.company_id = g.node_id
        WHERE g.node_id = ${project.node_id} AND g.pack_id = 'construction'
          AND g.scope_kind = 'project' AND g.scope_ref = ${String(id)}
        ORDER BY g.deadline_at NULLS LAST, g.id
    ` : null;
    return c.json({ project: { id, name: project.name }, goals, reports });
}
