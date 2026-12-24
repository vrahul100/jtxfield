import type { Context } from 'hono';
import type { Sql } from 'postgres';
import type { User } from '../services/auth.js';
import {
    createSiteGoals,
    isSiteGoalsSchemaAvailable,
    listSiteGoalRevisions,
    listSiteGoalsWithRollups,
    updateSiteGoalStatus,
    type SiteGoalHorizon,
    type SiteGoalStatus,
} from '../services/siteGoals.js';
import { getRequestBody } from '../utils/request.js';

function resolveScopedNodeId(c: Context, user: User): number | null {
    if (user.role === 'OM') return user.nodeId ?? null;
    const raw = c.req.query('nodeId');
    if (raw === undefined || raw === '') return user.nodeId ?? null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * GET /api/site-goals
 * List site goals with live ticket/hour/photo rollups.
 */
export async function getSiteGoals(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const nodeId = resolveScopedNodeId(c, user);
        if (!nodeId) {
            return c.json({ goals: [] });
        }
        if (!(await isSiteGoalsSchemaAvailable(sql))) {
            return c.json({ goals: [] });
        }

        const rawProjectId = c.req.query('projectId');
        const projectId = rawProjectId ? Number(rawProjectId) : null;
        if (rawProjectId && (!Number.isSafeInteger(projectId) || (projectId ?? 0) < 1)) {
            return c.json({ error: 'Invalid projectId' }, 400);
        }

        const includeAllCompleted = c.req.query('includeCompleted') === 'true';
        const includeCancelled = c.req.query('includeCancelled') === 'true';

        const goals = await listSiteGoalsWithRollups(sql, {
            nodeId,
            projectId,
            includeAllCompleted,
            includeCancelled,
        });

        return c.json({ goals });
    } catch (err) {
        console.error('[SiteGoals] GET error:', err);
        return c.json({ error: 'Failed to load site goals' }, 500);
    }
}

/**
 * POST /api/site-goals
 * Create 1 or more site asks from Web UI (supports compound sentences).
 */
export async function postSiteGoal(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const body = await getRequestBody<Record<string, unknown>>(c);
        const projectId = Number(body.projectId);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const horizon: SiteGoalHorizon =
            body.horizon === 'week' || body.horizon === 'custom' ? body.horizon : 'today';
        const dueDate = typeof body.dueDate === 'string' && body.dueDate.trim() ? body.dueDate.trim() : null;

        if (!Number.isSafeInteger(projectId) || projectId < 1) {
            return c.json({ error: 'Valid projectId is required' }, 400);
        }
        if (!title) {
            return c.json({ error: 'Goal description is required' }, 400);
        }

        const [project] = await sql<{ id: number; node_id: number; name: string }[]>`
            SELECT id, node_id, name
            FROM projects
            WHERE id = ${projectId}
              ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}
            LIMIT 1
        `;
        if (!project) {
            return c.json({ error: 'Project not found' }, 404);
        }

        const result = await createSiteGoals(sql, {
            nodeId: project.node_id,
            projectId: project.id,
            objectiveText: title,
            horizon,
            dueDate,
            createdByUserId: user.id,
            source: 'web_ui',
        });

        const rollups = await listSiteGoalsWithRollups(sql, {
            nodeId: project.node_id,
            projectId: project.id,
        });
        const createdIds = new Set(result.all.map((g) => g.id));
        const goals = rollups.filter((g) => createdIds.has(g.id));

        return c.json({
            goals,
            createdCount: result.created.length,
            existingCount: result.existing.length,
        }, result.created.length > 0 ? 201 : 200);
    } catch (err) {
        console.error('[SiteGoals] POST error:', err);
        return c.json({ error: 'Failed to create site goal' }, 500);
    }
}

/**
 * PATCH /api/site-goals/:id
 * Update title, status ('open' | 'in_progress' | 'completed' | 'blocked' | 'cancelled'), or dueDate.
 */
export async function patchSiteGoal(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const id = Number(c.req.param('id'));
        if (!Number.isSafeInteger(id) || id < 1) {
            return c.json({ error: 'Invalid goal ID' }, 400);
        }

        const [existing] = await sql<{ id: number; node_id: number }[]>`
            SELECT id, node_id
            FROM site_goals
            WHERE id = ${id}
              ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}
            LIMIT 1
        `;
        if (!existing) {
            return c.json({ error: 'Site goal not found' }, 404);
        }

        const body = await getRequestBody<Record<string, unknown>>(c);
        const allowedStatuses = new Set<SiteGoalStatus>(['open', 'in_progress', 'completed', 'blocked', 'cancelled']);
        const status =
            typeof body.status === 'string' && allowedStatuses.has(body.status as SiteGoalStatus)
                ? (body.status as SiteGoalStatus)
                : undefined;

        const updated = await updateSiteGoalStatus(sql, {
            nodeId: existing.node_id,
            goalId: existing.id,
            status,
            title: typeof body.title === 'string' ? body.title : undefined,
            dueDate: body.dueDate === null || typeof body.dueDate === 'string' ? body.dueDate : undefined,
            blockerNote: body.blockerNote === null || typeof body.blockerNote === 'string' ? body.blockerNote : undefined,
            actorUserId: user.id,
        });

        return c.json({ goal: updated });
    } catch (err) {
        console.error('[SiteGoals] PATCH error:', err);
        return c.json({ error: 'Failed to update site goal' }, 500);
    }
}

/**
 * GET /api/site-goals/:id/revisions
 * Returns append-only revision history for a site goal (scoped by tenant).
 */
export async function getSiteGoalRevisions(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const id = Number(c.req.param('id'));
        if (!Number.isSafeInteger(id) || id < 1) {
            return c.json({ error: 'Invalid goal ID' }, 400);
        }

        const [existing] = await sql<{ id: number; node_id: number }[]>`
            SELECT id, node_id
            FROM site_goals
            WHERE id = ${id}
              ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}
            LIMIT 1
        `;
        if (!existing) {
            return c.json({ error: 'Site goal not found' }, 404);
        }

        const revisions = await listSiteGoalRevisions(sql, existing.node_id, existing.id, 30);
        return c.json({ revisions });
    } catch (err) {
        console.error('[SiteGoals] GET revisions error:', err);
        return c.json({ error: 'Failed to load revision history' }, 500);
    }
}
