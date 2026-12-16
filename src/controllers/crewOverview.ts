import type { Context } from 'hono';
import type { Sql } from 'postgres';
import type { User } from '../services/auth.js';
import { INACTIVITY_DAYS, inactivityCutoff } from '../services/crewActivity.js';
import {
    getUnlinkedSiteWorkSummaries,
    isSiteGoalsSchemaAvailable,
    listSiteGoalsWithRollups,
} from '../services/siteGoals.js';

export async function getCrewOverview(c: Context, sql: Sql) {
    const user: User = c.get('user');
    const requestedNode = user.role === 'SU' ? c.req.query('nodeId') : undefined;
    const nodeId = requestedNode === undefined ? user.nodeId : Number(requestedNode);
    if (requestedNode !== undefined && (!Number.isSafeInteger(nodeId) || Number(nodeId) < 1)) {
        return c.json({ error: 'Invalid workspace' }, 400);
    }

    try {
        const workspaces = user.role === 'SU'
            ? await sql`SELECT id, name, timezone FROM nodes ORDER BY name, id`
            : await sql`SELECT id, name, timezone FROM nodes WHERE id = ${nodeId}`;
        const workspace = workspaces.find((entry) => entry.id === nodeId) ?? null;
        if (!workspace && (nodeId !== null || user.role === 'OM')) {
            return c.json({ error: 'Workspace unavailable' }, 404);
        }

        const sender = process.env.TWILIO_FROM_WHATSAPP?.trim().replace(/^whatsapp:/i, '');
        const whatsappUrl = sender && /^\+[1-9]\d{7,14}$/.test(sender) ? `https://wa.me/${sender.slice(1)}` : null;
        const base = { workspace, workspaces, whatsappUrl, activityWindowDays: INACTIVITY_DAYS };
        if (!workspace) return c.json({ ...base, activity: null });

        const recentSince = inactivityCutoff(new Date());
        const hasSiteGoals = await isSiteGoalsSchemaAvailable(sql);
        const [[roster], [review], recentLogs, siteGoals, unlinkedSiteWork, activeProjects] = await Promise.all([
            sql`
                SELECT
                    COUNT(*) FILTER (WHERE m.status = 'pending')::int AS "pendingInvites",
                    COUNT(*) FILTER (WHERE m.status = 'active' AND m.last_inbound_at > ${recentSince})::int AS "recentlyMessaged",
                    COUNT(*) FILTER (WHERE m.status = 'active' AND m.last_inbound_at <= ${recentSince})::int AS "quiet",
                    COUNT(*) FILTER (WHERE m.status = 'active' AND m.last_inbound_at IS NULL)::int AS "neverMessaged"
                FROM members m
                WHERE (m.status = 'pending' AND (m.pending_node_id = ${workspace.id} OR m.company_id = ${workspace.id}))
                    OR (m.status = 'active' AND m.company_id = ${workspace.id} AND COALESCE(m.member_kind, 'worker') <> 'foreman')
            `,
            sql`
                SELECT COUNT(*)::int AS count
                FROM buckets b
                WHERE b.node_id = ${workspace.id}
                  AND (b.is_flagged = true OR b.status IN ('flagged', 'pending_review'))
            `,
            hasSiteGoals
                ? sql`
                    SELECT
                        b.id, b.status, b.hours, b.source, b.created_at AS "createdAt",
                        NULLIF(b.summary, '') AS summary, m.full_name AS worker,
                        b.is_flagged AS "flagged", b.potential_change AS "extraWork",
                        NULLIF(NULLIF(b.image_urls, ''), '[]') IS NOT NULL AS "hasPhotos",
                        NULLIF(NULLIF(b.audio_urls, ''), '[]') IS NOT NULL AS "hasVoice",
                        b.goal_id AS "goalId", b.goal_signal AS "goalSignal", sg.title AS "goalTitle"
                    FROM buckets b
                    LEFT JOIN members m ON m.id = b.member_id
                    LEFT JOIN site_goals sg ON sg.id = b.goal_id
                    WHERE b.node_id = ${workspace.id}
                      AND b.source IN ('whatsapp', 'sms')
                    ORDER BY b.created_at DESC NULLS LAST, b.id DESC
                    LIMIT 8
                `
                : sql`
                    SELECT
                        b.id, b.status, b.hours, b.source, b.created_at AS "createdAt",
                        NULLIF(b.summary, '') AS summary, m.full_name AS worker,
                        b.is_flagged AS "flagged", b.potential_change AS "extraWork",
                        NULLIF(NULLIF(b.image_urls, ''), '[]') IS NOT NULL AS "hasPhotos",
                        NULLIF(NULLIF(b.audio_urls, ''), '[]') IS NOT NULL AS "hasVoice"
                    FROM buckets b
                    LEFT JOIN members m ON m.id = b.member_id
                    WHERE b.node_id = ${workspace.id}
                      AND b.source IN ('whatsapp', 'sms')
                    ORDER BY b.created_at DESC NULLS LAST, b.id DESC
                    LIMIT 8
                `,
            hasSiteGoals
                ? listSiteGoalsWithRollups(sql, { nodeId: workspace.id, includeCompletedSinceHours: 36 })
                : Promise.resolve([]),
            hasSiteGoals
                ? getUnlinkedSiteWorkSummaries(sql, workspace.id)
                : Promise.resolve([]),
            sql<{ id: number; name: string }[]>`
                SELECT id, name
                FROM projects
                WHERE node_id = ${workspace.id} AND is_active = true AND NOT is_inbox
                ORDER BY name ASC, id ASC
            `,
        ]);

        return c.json({
            ...base,
            projects: activeProjects,
            siteGoals,
            unlinkedSiteWork,
            activity: { ...roster, needsReview: review.count, recentLogs },
        });
    } catch (error) {
        console.error('[Crew overview] Failed to load workspace activity:', error);
        return c.json({ error: 'Could not load crew activity' }, 500);
    }
}
