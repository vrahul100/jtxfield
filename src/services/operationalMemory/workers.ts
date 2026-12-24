/**
 * Operational Memory Phase 3 (OM-07 / OM-08):
 * - Indexed `site_followups` tick worker (`FOR UPDATE SKIP LOCKED LIMIT 50`).
 * - Per-company local-morning carryover sweep (`nodes.next_carryover_at`).
 */
import type { Sql } from 'postgres';
import { PostgresHarnessStorage } from '../../harness/postgres.js';
import { nextQuietHoursRelease } from '../../harness/policy.js';
import { isQuietHours, addDaysToDateLabel, zonedDayBounds, zonedLocalDateTime } from '../foremanAgent/time.js';
import { propagateMilestoneRisk } from '../siteGoals.js';
import { normalizeIanaTimeZone, resolveEffectiveTimeZone } from './timezones.js';

export interface FollowupWorkerResult {
    claimed: number;
    sent: number;
    held: number;
    skipped: number;
}

export interface CarryoverSweepResult {
    nodesChecked: number;
    goalsMarkedAtRisk: number;
}

interface DueFollowupRow {
    id: number;
    node_id: number;
    project_id: number;
    goal_id: number | null;
    requested_by_member_id: number | null;
    target_member_id: number | null;
    action_kind: 'check_worker' | 'remind_foreman' | 'confirm_delivery' | 'ask_status';
    prompt_text: string;
    due_at: string | Date;
    member_tz: string | null;
    project_tz: string | null;
    node_tz: string | null;
}

/**
 * Atomically claim up to 50 due scheduled follow-ups and enqueue outbound messages
 * through the Harness outbox (`outbound_intents`), honoring quiet hours.
 */
export async function processDueSiteFollowups(
    sql: Sql,
    options?: { now?: Date; limit?: number },
): Promise<FollowupWorkerResult> {
    const now = options?.now ?? new Date();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 50));
    const result: FollowupWorkerResult = { claimed: 0, sent: 0, held: 0, skipped: 0 };

    const dueRows = await sql.begin(async (tx) => {
        const rows = await tx<DueFollowupRow[]>`
            SELECT
                f.id,
                f.node_id,
                f.project_id,
                f.goal_id,
                f.requested_by_member_id,
                f.target_member_id,
                f.action_kind,
                f.prompt_text,
                f.due_at,
                m.timezone AS member_tz,
                p.timezone AS project_tz,
                n.timezone AS node_tz
            FROM site_followups f
            JOIN nodes n ON n.id = f.node_id
            LEFT JOIN projects p ON p.id = f.project_id
            LEFT JOIN members m ON m.id = f.target_member_id
            WHERE f.status = 'scheduled'
              AND f.due_at <= ${now.toISOString()}
            ORDER BY f.due_at ASC, f.id ASC
            LIMIT ${limit}
            FOR UPDATE OF f SKIP LOCKED
        `;

        if (rows.length > 0) {
            const ids = rows.map((r) => r.id);
            await tx`
                UPDATE site_followups
                SET status = 'sent', executed_at = ${now.toISOString()}
                WHERE id = ANY(${ids})
            `;
        }
        return rows;
    });

    result.claimed = dueRows.length;
    if (dueRows.length === 0) return result;

    const storage = new PostgresHarnessStorage(sql);

    for (const row of dueRows) {
        const effectiveTz = resolveEffectiveTimeZone({
            memberTz: row.member_tz,
            projectTz: row.project_tz,
            nodeTz: row.node_tz,
        });
        const recipientId = row.target_member_id ?? row.requested_by_member_id;
        if (!recipientId) {
            await sql`
                UPDATE site_followups
                SET status = 'cancelled', outcome_note = 'No recipient member configured'
                WHERE id = ${row.id}
            `;
            result.skipped += 1;
            continue;
        }

        // Respect quiet hours (18:00–06:29 local): hold & release at next 06:30 local
        if (isQuietHours(effectiveTz, now)) {
            const releaseAt = nextQuietHoursRelease(effectiveTz, now);
            await sql`
                UPDATE site_followups
                SET status = 'held',
                    due_at = ${releaseAt.toISOString()},
                    outcome_note = 'Held for quiet hours'
                WHERE id = ${row.id}
            `;
            result.held += 1;
            continue;
        }

        const coordinatorId = row.requested_by_member_id ?? recipientId;
        const purpose = row.action_kind === 'remind_foreman' || row.action_kind === 'confirm_delivery'
            ? 'planning'
            : 'relay';
        const effectKey = `site-followup:${row.id}`;

        await storage.enqueue({
            nodeId: row.node_id,
            packId: 'construction',
            coordinatorId,
            scopeKind: 'project',
            scopeRef: String(row.project_id),
            effectKey,
            version: 1,
            goal: null,
            source: {
                provider: 'harness',
                accountId: `node-${row.node_id}`,
                eventId: effectKey,
            },
            recipientId,
            purpose,
            channel: 'whatsapp',
            body: row.prompt_text,
            releaseAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString(),
        });
        result.sent += 1;
    }

    return result;
}

/**
 * Per-company local-morning carryover sweep:
 * Identifies overdue incomplete site_goals, marks them `at_risk` (never fabricating completion),
 * propagates risk to parent milestones, and schedules the next sweep at tomorrow 05:30 local.
 */
export async function processDueCarryoverSweeps(
    sql: Sql,
    now = new Date(),
    limit = 25,
): Promise<CarryoverSweepResult> {
    const result: CarryoverSweepResult = { nodesChecked: 0, goalsMarkedAtRisk: 0 };

    const dueNodes = await sql<{ id: number; timezone: string | null }[]>`
        SELECT id, timezone
        FROM nodes
        WHERE next_carryover_at IS NULL OR next_carryover_at <= ${now.toISOString()}
        ORDER BY next_carryover_at NULLS FIRST, id ASC
        LIMIT ${Math.max(1, Math.min(100, limit))}
    `;

    for (const node of dueNodes) {
        result.nodesChecked += 1;
        const tz = normalizeIanaTimeZone(node.timezone, 'UTC');
        const today = zonedDayBounds(tz, now).label;
        const tomorrow = addDaysToDateLabel(today, 1);
        const nextSweepAt = zonedLocalDateTime(tz, tomorrow, 5, 30);

        const overdueGoals = await sql<{ id: number; parent_goal_id: number | null }[]>`
            UPDATE site_goals
            SET risk_level = CASE WHEN status = 'blocked' THEN 'blocked' ELSE 'at_risk' END,
                risk_reason = COALESCE(risk_reason, 'Carried forward (past target date)'),
                updated_at = now()
            WHERE node_id = ${node.id}
              AND status IN ('open', 'in_progress', 'blocked')
              AND COALESCE(target_date, target_window_end, due_date) < ${today}::date
              AND risk_level = 'none'
            RETURNING id, parent_goal_id
        `;

        result.goalsMarkedAtRisk += overdueGoals.length;

        const parentIds = new Set<number>();
        for (const g of overdueGoals) {
            if (g.parent_goal_id) parentIds.add(g.parent_goal_id);
        }
        for (const pid of parentIds) {
            await propagateMilestoneRisk(sql, node.id, pid).catch(() => {});
        }

        await sql`
            UPDATE nodes
            SET next_carryover_at = ${nextSweepAt.toISOString()}
            WHERE id = ${node.id}
        `;
    }

    return result;
}
