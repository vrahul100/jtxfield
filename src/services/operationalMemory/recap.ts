/**
 * Operational Memory Phase 4 (OM-09 / OM-10):
 * Intelligent End-of-Day Site Recap synthesizer & indexed multi-timezone cron worker.
 */
import type { Sql } from 'postgres';
import { PostgresHarnessStorage } from '../../harness/postgres.js';
import type { JsonValue } from '../../harness/storage.js';
import { zonedDayBounds } from '../foremanAgent/time.js';
import type { OperationalMemoryContext, PendingRecapAction } from './correlator.js';
import { computeNextRecapAt, resolveEffectiveTimeZone } from './timezones.js';

export interface SiteRecapItem {
    id: number;
    title: string;
    workerName: string | null;
    blockerNote: string | null;
    targetLabel: string | null;
    riskReason: string | null;
    hasEvidence: boolean;
}

export interface SiteRecapRollup {
    projectId: number;
    projectName: string;
    timeZone: string;
    localDate: string;
    weekdayLabel: string;
    completedToday: SiteRecapItem[];
    blockedItems: SiteRecapItem[];
    coCandidates: SiteRecapItem[];
    atRiskMilestones: SiteRecapItem[];
    openItems: SiteRecapItem[];
    availableWorkers: Array<{ id: number; firstName: string; fullName: string }>;
}

export interface RecapWorkerResult {
    claimed: number;
    enqueued: number;
    skippedQuiet: number;
    skippedDuplicate: number;
}

function hasMeaningfulActivity(rollup: SiteRecapRollup): boolean {
    return (
        rollup.completedToday.length > 0
        || rollup.blockedItems.length > 0
        || rollup.coCandidates.length > 0
        || rollup.atRiskMilestones.length > 0
    );
}

/**
 * Deterministic SQL rollup for a site's local day (zero hallucinated hours or completions).
 */
export async function buildSiteRecapRollup(
    sql: Sql,
    nodeId: number,
    projectId: number,
    projectName: string,
    timeZone: string,
    now = new Date(),
): Promise<SiteRecapRollup> {
    const bounds = zonedDayBounds(timeZone, now);
    const weekdayLabel = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'long',
    }).format(now);

    const rows = await sql<{
        id: number;
        title: string;
        status: string;
        blocker_note: string | null;
        completed_at: Date | string | null;
        completed_by_bucket_id: number | null;
        scope_kind: string;
        risk_level: string;
        risk_reason: string | null;
        target_label: string | null;
        assigned_member_id: number | null;
        worker_name: string | null;
    }[]>`
        SELECT
            g.id,
            g.title,
            g.status,
            g.blocker_note,
            g.completed_at,
            g.completed_by_bucket_id,
            g.scope_kind,
            g.risk_level,
            g.risk_reason,
            g.target_label,
            g.assigned_member_id,
            m.full_name AS worker_name
        FROM site_goals g
        LEFT JOIN members m ON m.id = g.assigned_member_id
        WHERE g.node_id = ${nodeId}
          AND g.project_id = ${projectId}
          AND g.status <> 'cancelled'
        ORDER BY g.id ASC
    `;

    const completedToday: SiteRecapItem[] = [];
    const blockedItems: SiteRecapItem[] = [];
    const coCandidates: SiteRecapItem[] = [];
    const atRiskMilestones: SiteRecapItem[] = [];
    const openItems: SiteRecapItem[] = [];
    const availableWorkerMap = new Map<number, { id: number; firstName: string; fullName: string }>();

    for (const r of rows) {
        const item: SiteRecapItem = {
            id: r.id,
            title: r.title,
            workerName: r.worker_name ?? null,
            blockerNote: r.blocker_note ?? null,
            targetLabel: r.target_label ?? null,
            riskReason: r.risk_reason ?? null,
            hasEvidence: r.completed_by_bucket_id !== null,
        };

        if (r.status === 'completed' && r.completed_at) {
            const cMs = new Date(r.completed_at).getTime();
            if (cMs >= bounds.start.getTime() && cMs < bounds.end.getTime()) {
                completedToday.push(item);
                if (r.assigned_member_id && r.worker_name) {
                    availableWorkerMap.set(r.assigned_member_id, {
                        id: r.assigned_member_id,
                        firstName: r.worker_name.split(/\s+/)[0] || r.worker_name,
                        fullName: r.worker_name,
                    });
                }
            }
            continue;
        }

        if (r.status === 'blocked') {
            blockedItems.push(item);
        } else if (r.scope_kind === 'change_order_candidate') {
            coCandidates.push(item);
        } else if (r.risk_level === 'at_risk') {
            atRiskMilestones.push(item);
        } else if (r.status === 'open' || r.status === 'in_progress') {
            openItems.push(item);
        }
    }

    // Remove workers who still have another open/in-progress assignment at this site.
    for (const r of rows) {
        if ((r.status === 'open' || r.status === 'in_progress') && r.assigned_member_id) {
            availableWorkerMap.delete(r.assigned_member_id);
        }
    }

    return {
        projectId,
        projectName,
        timeZone,
        localDate: bounds.label,
        weekdayLabel,
        completedToday,
        blockedItems,
        coCandidates,
        atRiskMilestones,
        openItems,
        availableWorkers: [...availableWorkerMap.values()],
    };
}

/**
 * Formats an actionable EOD site recap and returns proposed next-day coordination actions
 * so replying "Yes" executes them cleanly via `site_followups` / `tellExecutor`.
 */
export function formatIntelligentRecap(
    rollup: SiteRecapRollup,
    lang: 'en' | 'es' = 'en',
): { text: string; proposedActions: PendingRecapAction[] } {
    const es = lang === 'es';
    const shortName = rollup.projectName.split(/\s+Mall|\s+Plaza|\s+Expansion/i)[0] || rollup.projectName;
    const lines: string[] = [];
    const proposedActions: PendingRecapAction[] = [];

    lines.push(`*${shortName} | ${rollup.weekdayLabel} ${es ? 'resumen' : 'recap'}*`);
    lines.push('');

    for (const c of rollup.completedToday) {
        const who = c.workerName ? c.workerName.split(/\s+/)[0] : null;
        const proof = c.hasEvidence ? '' : (es ? ' (confirmado verbalmente)' : ' (verbally closed)');
        lines.push(who
            ? `✅ ${who} ${es ? 'completó' : 'completed'} ${c.title.toLowerCase()}${proof}.`
            : `✅ ${c.title} ${es ? 'completado' : 'completed'}${proof}.`);
    }

    for (const b of rollup.blockedItems) {
        const note = b.blockerNote ? ` — ${b.blockerNote}` : '';
        lines.push(`⚠️ ${b.title}${note}`);
    }

    for (const co of rollup.coCandidates) {
        lines.push(`📋 ${co.title} ${es ? 'pendiente de aprobación (posible cambio).' : 'awaiting approval (potential CO).'}`);
    }

    if (rollup.atRiskMilestones.length > 0) {
        lines.push('');
        lines.push(es ? '*Objetivo en riesgo*' : '*Objective at risk*');
        for (const m of rollup.atRiskMilestones.slice(0, 2)) {
            const reason = m.riskReason ? `: ${m.riskReason}.` : '.';
            lines.push(`${m.title} ${es ? 'está en riesgo' : 'is at risk'}${reason}`);
        }
    }

    const suggestions: string[] = [];
    if (rollup.blockedItems.length > 0) {
        const firstBlocked = rollup.blockedItems[0];
        suggestions.push(
            es
                ? `confirmar "${firstBlocked.title}" a primera hora`
                : `confirming status on "${firstBlocked.title}" first thing`,
        );
        proposedActions.push({
            kind: 'confirm_delivery',
            projectId: rollup.projectId,
            projectName: rollup.projectName,
            goalId: firstBlocked.id,
            promptText: `Morning check-in for ${rollup.projectName}: any update on "${firstBlocked.title}"?`,
        });
    }

    if (rollup.availableWorkers.length > 0 && rollup.openItems.length > 0) {
        const worker = rollup.availableWorkers[0];
        const nextTask = rollup.openItems[0];
        suggestions.push(
            es
                ? `mover a ${worker.firstName} a "${nextTask.title}"`
                : `moving ${worker.firstName} to "${nextTask.title}"`,
        );
        proposedActions.push({
            kind: 'check_worker',
            projectId: rollup.projectId,
            projectName: rollup.projectName,
            goalId: nextTask.id,
            targetMemberId: worker.id,
            targetMemberName: worker.fullName,
            promptText: `Morning update: can you pick up "${nextTask.title}" at ${rollup.projectName} today?`,
            dueOffsetMinutes: 30,
        });
    }

    if (suggestions.length > 0) {
        lines.push('');
        lines.push(es ? '*Mañana*' : '*Tomorrow*');
        lines.push(es
            ? `Sugiero ${suggestions.join(' y ')}.`
            : `I suggest ${suggestions.join(' and ')}.`);
        lines.push('');
        lines.push(es ? '¿Quieres que lo coordine?' : 'Want me to coordinate this?');
    }

    return { text: lines.join('\n'), proposedActions };
}

/**
 * Indexed partial-index multi-timezone cron worker (`members_due_recap_idx`).
 * Runs in O(due recipients), guarantees 1 recap per local date, and skips silent days.
 */
export async function processDueForemanRecaps(
    sql: Sql,
    options?: { now?: Date; limit?: number },
): Promise<RecapWorkerResult> {
    const now = options?.now ?? new Date();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 50));
    const result: RecapWorkerResult = { claimed: 0, enqueued: 0, skippedQuiet: 0, skippedDuplicate: 0 };

    const dueForemen = await sql.begin(async (tx) => {
        const rows = await tx<{
            id: number;
            company_id: number;
            full_name: string | null;
            language_preference: string | null;
            member_tz: string | null;
            recap_time_local: string | null;
            last_recap_local_date: string | null;
            node_tz: string | null;
        }[]>`
            SELECT
                m.id,
                m.company_id,
                m.full_name,
                m.language_preference,
                m.timezone AS member_tz,
                m.recap_time_local,
                m.last_recap_local_date,
                n.timezone AS node_tz
            FROM members m
            JOIN nodes n ON n.id = m.company_id
            WHERE m.recap_enabled = true
              AND m.status = 'active'
              AND m.next_recap_at IS NOT NULL
              AND m.next_recap_at <= ${now.toISOString()}
            ORDER BY m.next_recap_at ASC, m.id ASC
            LIMIT ${limit}
            FOR UPDATE OF m SKIP LOCKED
        `;

        // Advance next_recap_at atomically inside the lock so concurrent workers never double-send.
        for (const f of rows) {
            const effectiveTz = resolveEffectiveTimeZone({ memberTz: f.member_tz, nodeTz: f.node_tz });
            const nextAt = computeNextRecapAt(effectiveTz, f.recap_time_local || '17:00', now, { skipToday: true });
            const todayLabel = zonedDayBounds(effectiveTz, now).label;
            await tx`
                UPDATE members
                SET next_recap_at = ${nextAt.toISOString()},
                    last_recap_local_date = ${todayLabel}
                WHERE id = ${f.id}
            `;
        }

        return rows;
    });

    result.claimed = dueForemen.length;
    if (dueForemen.length === 0) return result;

    const storage = new PostgresHarnessStorage(sql);

    for (const f of dueForemen) {
        const effectiveTz = resolveEffectiveTimeZone({ memberTz: f.member_tz, nodeTz: f.node_tz });
        const todayLabel = zonedDayBounds(effectiveTz, now).label;

        if (f.last_recap_local_date === todayLabel) {
            result.skippedDuplicate += 1;
            continue;
        }

        const lang: 'en' | 'es' = f.language_preference === 'es' ? 'es' : 'en';
        const projects = await sql<{ id: number; name: string; timezone: string | null }[]>`
            SELECT id, name, timezone
            FROM projects
            WHERE node_id = ${f.company_id} AND is_active = true AND NOT is_inbox
            ORDER BY id ASC
        `;

        const sections: string[] = [];
        const allProposedActions: PendingRecapAction[] = [];

        for (const p of projects) {
            const siteTz = resolveEffectiveTimeZone({ memberTz: f.member_tz, projectTz: p.timezone, nodeTz: f.node_tz });
            const rollup = await buildSiteRecapRollup(sql, f.company_id, p.id, p.name, siteTz, now);
            if (!hasMeaningfulActivity(rollup)) continue;
            const formatted = formatIntelligentRecap(rollup, lang);
            sections.push(formatted.text);
            allProposedActions.push(...formatted.proposedActions);
        }

        if (sections.length === 0) {
            result.skippedQuiet += 1;
            continue;
        }

        // Persist proposed next-day coordination actions on ActorSession for one-reply "Yes"
        if (allProposedActions.length > 0) {
            try {
                const existing = await storage.getSession({
                    nodeId: f.company_id,
                    packId: 'construction',
                    memberId: f.id,
                    sessionDate: todayLabel,
                });
                const existingOp = (existing?.operationalMemory && typeof existing.operationalMemory === 'object' && !Array.isArray(existing.operationalMemory))
                    ? (existing.operationalMemory as OperationalMemoryContext)
                    : {};
                const nextOp = {
                    ...existingOp,
                    pendingRecapPlan: {
                        actions: allProposedActions,
                        createdAt: now.toISOString(),
                        expiresAt: new Date(now.getTime() + 18 * 60 * 60 * 1000).toISOString(),
                    },
                } as unknown as JsonValue;
                if (existing) {
                    await storage.saveSession({ ...existing, revision: existing.revision + 1, operationalMemory: nextOp }, existing.revision);
                } else {
                    await storage.saveSession({
                        nodeId: f.company_id,
                        packId: 'construction',
                        memberId: f.id,
                        sessionDate: todayLabel,
                        revision: 1,
                        context: null,
                        pendingTurn: null,
                        lastUndoableAction: null,
                        recentTurns: [],
                        recentTargets: [],
                        nudgeCount: 0,
                        lastNudgeAt: null,
                        snoozeNudgesUntil: null,
                        shiftReconciled: false,
                        operationalMemory: nextOp,
                    }, null);
                }
            } catch {
                // Non-fatal
            }
        }

        const effectKey = `eod-recap:${f.id}:${todayLabel}`;
        await storage.enqueue({
            nodeId: f.company_id,
            packId: 'construction',
            coordinatorId: f.id,
            scopeKind: 'coordinator',
            scopeRef: String(f.id),
            effectKey,
            version: 1,
            goal: null,
            source: {
                provider: 'harness',
                accountId: `node-${f.company_id}`,
                eventId: effectKey,
            },
            recipientId: f.id,
            purpose: 'digest',
            channel: 'whatsapp',
            body: sections.join('\n\n---\n\n'),
            releaseAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000).toISOString(),
        });
        result.enqueued += 1;
    }

    return result;
}
