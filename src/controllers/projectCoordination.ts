import type { Context } from 'hono';
import type { Sql } from 'postgres';
import type { User } from '../services/auth.js';
import { isSiteGoalsSchemaAvailable, listSiteGoalsWithRollups } from '../services/siteGoals.js';

export async function getProjectCoordination(c: Context, sql: Sql) {
    const user: User = c.get('user');
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: 'Invalid project' }, 400);

    const [project] = await sql`
        SELECT id, name, node_id FROM projects
        WHERE id = ${id} ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}
    `;
    if (!project) return c.json({ error: 'Project unavailable' }, 404);

    const hasSiteGoals = await isSiteGoalsSchemaAvailable(sql);
    const reports = hasSiteGoals
        ? await sql`
            SELECT b.id, b.created_at, COALESCE(NULLIF(b.summary, ''), b.raw_text) AS summary,
                   b.hours, b.status, b.is_flagged, b.flag_reason, m.full_name AS worker,
                   b.goal_id, b.goal_signal, sg.title AS goal_title
            FROM buckets b
            LEFT JOIN members m ON m.id = b.member_id AND m.company_id = b.node_id
            LEFT JOIN site_goals sg ON sg.id = b.goal_id
            WHERE b.project_id = ${id} AND b.node_id = ${project.node_id}
            ORDER BY b.created_at DESC, b.id DESC LIMIT 20
        `
        : await sql`
            SELECT b.id, b.created_at, COALESCE(NULLIF(b.summary, ''), b.raw_text) AS summary,
                   b.hours, b.status, b.is_flagged, b.flag_reason, m.full_name AS worker
            FROM buckets b LEFT JOIN members m ON m.id = b.member_id AND m.company_id = b.node_id
            WHERE b.project_id = ${id} AND b.node_id = ${project.node_id}
            ORDER BY b.created_at DESC, b.id DESC LIMIT 20
        `;

    const siteGoals = hasSiteGoals
        ? await listSiteGoalsWithRollups(sql, {
            nodeId: project.node_id,
            projectId: id,
            includeCompletedSinceHours: 72,
        })
        : [];

    const [schema] = await sql`SELECT to_regclass('public.coordination_goals') IS NOT NULL AS available`;
    const legacyGoals = schema.available ? await sql`
        SELECT g.id, g.objective, g.status, g.deadline_at, g.revision, m.full_name AS owner
        FROM coordination_goals g LEFT JOIN members m ON m.id = g.owner_id AND m.company_id = g.node_id
        WHERE g.node_id = ${project.node_id} AND g.pack_id = 'construction'
          AND g.scope_kind = 'project' AND g.scope_ref = ${String(id)}
        ORDER BY g.deadline_at NULLS LAST, g.id
    ` : [];

    const goals = siteGoals.length > 0
        ? siteGoals.map((g) => ({
            id: g.id,
            objective: g.title,
            status: g.status,
            deadline_at: g.target_date ?? g.target_window_end ?? g.due_date,
            revision: Math.max(1, (g.revision_count ?? 0) + 1),
            owner: g.assigned_member_name || g.completed_by_worker_name || g.latest_worker_name || null,
            total_hours: g.total_hours,
            ticket_count: g.ticket_count,
            photo_count: g.photo_count,
            blocker_note: g.blocker_note,
            parent_goal_id: g.parent_goal_id ?? null,
            commitment_state: g.commitment_state ?? 'planned',
            scope_kind: g.scope_kind ?? 'planned',
            risk_level: g.risk_level ?? 'none',
            risk_reason: g.risk_reason ?? null,
            target_label: g.target_label ?? null,
            is_provisional: Boolean(g.is_provisional),
            revision_count: g.revision_count ?? 0,
        }))
        : schema.available
            ? legacyGoals
            : null;

    return c.json({ project: { id, name: project.name }, goals, siteGoals, reports });
}
