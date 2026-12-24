import type { Sql } from 'postgres';

export type SiteGoalStatus = 'open' | 'in_progress' | 'completed' | 'blocked' | 'cancelled';
export type SiteGoalHorizon = 'today' | 'week' | 'custom';
export type SiteGoalSignal = 'progress' | 'completed' | 'blocked';
export type SiteGoalMatchSource = 'ai' | 'heuristic' | 'manual';
export type SiteGoalCommitmentState = 'thought' | 'planned' | 'committed' | 'provisional';
export type SiteGoalScopeKind = 'planned' | 'change_order_candidate' | 'approved_change';
export type SiteGoalRiskLevel = 'none' | 'at_risk' | 'blocked';
export type SiteFollowupActionKind = 'check_worker' | 'remind_foreman' | 'confirm_delivery' | 'ask_status';
export type SiteFollowupStatus = 'scheduled' | 'sent' | 'completed' | 'cancelled' | 'held';

export interface SiteGoalRow {
    id: number;
    node_id: number;
    project_id: number;
    title: string;
    status: SiteGoalStatus;
    horizon: SiteGoalHorizon;
    due_date: string | null;
    blocker_note: string | null;
    blocker_bucket_id: number | null;
    completed_at: string | Date | null;
    completed_by_bucket_id: number | null;
    created_by_member_id: number | null;
    created_by_user_id: number | null;
    source: string;
    source_message_id: string | null;
    created_at: string | Date;
    updated_at: string | Date;
    // Operational Memory (0018) optional fields
    parent_goal_id?: number | null;
    commitment_state?: SiteGoalCommitmentState;
    target_date?: string | null;
    target_window_start?: string | null;
    target_window_end?: string | null;
    target_label?: string | null;
    assigned_member_id?: number | null;
    scope_kind?: SiteGoalScopeKind;
    is_provisional?: boolean;
    risk_level?: SiteGoalRiskLevel;
    risk_reason?: string | null;
    last_activity_at?: string | Date | null;
}

export interface SiteGoalRevisionRow {
    id: number;
    node_id: number;
    goal_id: number;
    field_changed: string;
    old_value: unknown;
    new_value: unknown;
    reason: string | null;
    source_message_id: string | null;
    source_excerpt: string | null;
    actor_member_id: number | null;
    actor_user_id: number | null;
    created_at: string | Date;
}

export interface SiteFollowupRow {
    id: number;
    node_id: number;
    project_id: number;
    goal_id: number | null;
    requested_by_member_id: number | null;
    requested_by_user_id: number | null;
    target_member_id: number | null;
    action_kind: SiteFollowupActionKind;
    prompt_text: string;
    due_at: string | Date;
    status: SiteFollowupStatus;
    source_message_id: string | null;
    executed_at: string | Date | null;
    outcome_note: string | null;
    created_at: string | Date;
}

export interface SiteGoalWithRollup extends SiteGoalRow {
    project_name: string;
    total_hours: number;
    ticket_count: number;
    photo_count: number;
    latest_bucket_id: number | null;
    latest_summary: string | null;
    latest_worker_name: string | null;
    completed_by_worker_name: string | null;
    assigned_member_name?: string | null;
    revision_count?: number;
}

export interface UnlinkedSiteWorkSummary {
    project_id: number;
    project_name: string;
    total_hours: number;
    ticket_count: number;
    recent_items: Array<{
        bucket_id: number;
        worker_name: string | null;
        hours: number;
        summary: string | null;
    }>;
}

export const ACTION_VERB_HEAD_RE =
    /^(?:get|finish|complete|wrap\s+up|fix|repair|dig|trench|pull|wire|run|hang|install|mount|frame|pour|patch|paint|clean|clear|sweep|haul|remove|replace|check|inspect|test|hook\s+up|set\s+up|move|build|grade|level|backfill|demo|demolish|seal|caulk|tile|grout|termin(?:ar?|e)|arregle|repare|instale|limpie|acaba(?:r)?|arregla(?:r)?|repara(?:r)?|excava(?:r)?|instala(?:r)?|limpia(?:r)?|revisa(?:r)?|pinta(?:r)?|monta(?:r)?|coloca(?:r)?|saca(?:r)?|quita(?:r)?|hace(?:r)?|haz)\b/i;

function capitalizeFirst(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return '';
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function cleanGoalClause(raw: string): string {
    let text = raw
        .trim()
        .replace(/^[\s•*\-–—]+/, '')
        .replace(/^\d+[.)]\s*/, '')
        .replace(/^(?:please\s+|need\s+(?:the\s+crew\s+|guys\s+|team\s+|you\s+)?to\s+|make\s+sure\s+(?:we\s+|they\s+|you\s+|to\s+)?|have\s+(?:the\s+crew\s+|guys\s+|them\s+)?|let'?s\s+|we\s+need\s+to\s+|i\s+want\s+(?:to|you\s+to|them\s+to)\s+|hay\s+que\s+|necesitamos\s+)/i, '')
        .replace(/[.!;,\s]+$/, '')
        .trim();

    // Transform "get the north trench dug" -> "Get the north trench dug" (natural & crisp)
    return capitalizeFirst(text);
}

/**
 * Splits a fluid Boss directive into 1..N distinct deliverables while keeping
 * single-verb noun pairs ("clean up debris and trash", "paint trim and baseboards") intact.
 */
export function splitCompoundObjectives(rawObjective: string): string[] {
    const cleaned = rawObjective.trim();
    if (!cleaned) return [];

    // Step 1: Split on newlines, semicolons, or explicit bullet markers
    const primaryParts = cleaned
        .split(/(?:\r?\n|;|•)+/)
        .map((s) => s.trim())
        .filter(Boolean);

    const results: string[] = [];
    for (const part of primaryParts) {
        // Step 2: Check comma / conjunction splits ONLY when RHS starts with a distinct action verb
        const segments = part.split(/\s*(?:,\s*(?:and|y|also|then)\s+|\s+(?:and\s+also|and\s+then|and|y|también|luego)\s+|,\s+)\s*/i);
        if (segments.length <= 1) {
            const c = cleanGoalClause(part);
            if (c) results.push(c);
            continue;
        }

        let buffer = segments[0];
        for (let i = 1; i < segments.length; i++) {
            const rhs = segments[i].trim();
            const rhsCleaned = rhs.replace(/^(?:also\s+|then\s+|please\s+|también\s+)/i, '');
            if (ACTION_VERB_HEAD_RE.test(rhsCleaned) && buffer.trim().split(/\s+/).length >= 2) {
                const emitted = cleanGoalClause(buffer);
                if (emitted) results.push(emitted);
                buffer = rhsCleaned;
            } else {
                // Re-join noun pair ("trim and baseboards")
                const idx = part.indexOf(rhs);
                const prevIdx = part.indexOf(buffer);
                if (idx > prevIdx && prevIdx >= 0) {
                    buffer = part.slice(prevIdx, idx + rhs.length);
                } else {
                    buffer = `${buffer} and ${rhs}`;
                }
            }
        }
        const finalClause = cleanGoalClause(buffer);
        if (finalClause) results.push(finalClause);
    }

    // Deduplicate case-insensitively while preserving order
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const item of results) {
        const key = normalizeGoalTitleKey(item);
        if (key && !seen.has(key)) {
            seen.add(key);
            unique.push(item);
        }
    }
    return unique;
}

export function normalizeGoalTitleKey(title: string): string {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .replace(/\b(?:the|a|an|el|la|los|las)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export interface CreateSiteGoalsInput {
    nodeId: number;
    projectId: number;
    objectiveText?: string;
    titles?: readonly string[];
    horizon?: SiteGoalHorizon;
    dueDate?: string | null;
    createdByMemberId?: number | null;
    createdByUserId?: number | null;
    source?: 'whatsapp' | 'sms' | 'web_chat' | 'web_ui' | 'seed';
    sourceMessageId?: string | null;
    // Operational Memory (0018) optional metadata
    parentGoalId?: number | null;
    commitmentState?: SiteGoalCommitmentState;
    targetDate?: string | null;
    targetWindowStart?: string | null;
    targetWindowEnd?: string | null;
    targetLabel?: string | null;
    assignedMemberId?: number | null;
    scopeKind?: SiteGoalScopeKind;
    isProvisional?: boolean;
}

export interface CreateSiteGoalsResult {
    created: SiteGoalRow[];
    existing: SiteGoalRow[];
    all: SiteGoalRow[];
}

let schemaCheckedNodes = new WeakSet<object>();

export async function isSiteGoalsSchemaAvailable(sql: Sql): Promise<boolean> {
    if (schemaCheckedNodes.has(sql as unknown as object)) return true;
    try {
        const [row] = await sql<{ ok: boolean }[]>`
            SELECT to_regclass('public.site_goals') IS NOT NULL AS ok
        `;
        if (row?.ok) {
            schemaCheckedNodes.add(sql as unknown as object);
            return true;
        }
        return false;
    } catch {
        return false;
    }
}

export async function createSiteGoals(
    sql: Sql,
    input: CreateSiteGoalsInput,
): Promise<CreateSiteGoalsResult> {
    const rawTitles = input.titles && input.titles.length > 0
        ? input.titles.map(cleanGoalClause).filter(Boolean)
        : splitCompoundObjectives(input.objectiveText ?? '');

    if (rawTitles.length === 0) {
        return { created: [], existing: [], all: [] };
    }

    const horizon: SiteGoalHorizon = input.horizon ?? 'today';
    const source = input.source ?? 'whatsapp';

    // Check active goals on this site to prevent duplicate entries
    const activeRows = await sql<SiteGoalRow[]>`
        SELECT *
        FROM site_goals
        WHERE node_id = ${input.nodeId}
          AND project_id = ${input.projectId}
          AND status IN ('open', 'in_progress', 'blocked')
        ORDER BY id ASC
    `;

    const existingByKey = new Map<string, SiteGoalRow>();
    for (const row of activeRows) {
        existingByKey.set(normalizeGoalTitleKey(row.title), row);
        if (input.sourceMessageId && row.source_message_id === input.sourceMessageId) {
            existingByKey.set(`sid:${input.sourceMessageId}:${normalizeGoalTitleKey(row.title)}`, row);
        }
    }

    const created: SiteGoalRow[] = [];
    const existing: SiteGoalRow[] = [];

    for (const title of rawTitles) {
        const key = normalizeGoalTitleKey(title);
        const match = existingByKey.get(key);
        if (match) {
            existing.push(match);
            continue;
        }

        const effectiveDueDate = input.targetDate ?? input.targetWindowEnd ?? input.dueDate ?? null;
        const commitmentState: SiteGoalCommitmentState = input.commitmentState ?? 'planned';
        const scopeKind: SiteGoalScopeKind = input.scopeKind ?? 'planned';
        const isProvisional = input.isProvisional ?? commitmentState === 'provisional';

        const [inserted] = await sql<SiteGoalRow[]>`
            INSERT INTO site_goals (
                node_id,
                project_id,
                title,
                status,
                horizon,
                due_date,
                parent_goal_id,
                commitment_state,
                target_date,
                target_window_start,
                target_window_end,
                target_label,
                assigned_member_id,
                scope_kind,
                is_provisional,
                created_by_member_id,
                created_by_user_id,
                source,
                source_message_id
            ) VALUES (
                ${input.nodeId},
                ${input.projectId},
                ${title},
                'open',
                ${horizon},
                ${effectiveDueDate},
                ${input.parentGoalId && input.parentGoalId > 0 ? input.parentGoalId : null},
                ${commitmentState},
                ${input.targetDate ?? null},
                ${input.targetWindowStart ?? null},
                ${input.targetWindowEnd ?? null},
                ${input.targetLabel ?? null},
                ${input.assignedMemberId && input.assignedMemberId > 0 ? input.assignedMemberId : null},
                ${scopeKind},
                ${isProvisional},
                ${input.createdByMemberId && input.createdByMemberId > 0 ? input.createdByMemberId : null},
                ${input.createdByUserId && input.createdByUserId > 0 ? input.createdByUserId : null},
                ${source},
                ${input.sourceMessageId ?? null}
            )
            RETURNING *
        `;

        await sql`
            INSERT INTO site_goal_events (
                node_id,
                goal_id,
                actor_member_id,
                actor_user_id,
                event_type,
                match_source,
                note
            ) VALUES (
                ${input.nodeId},
                ${inserted.id},
                ${input.createdByMemberId && input.createdByMemberId > 0 ? input.createdByMemberId : null},
                ${input.createdByUserId && input.createdByUserId > 0 ? input.createdByUserId : null},
                'created',
                'manual',
                ${title}
            )
        `;

        existingByKey.set(key, inserted);
        created.push(inserted);
    }

    return {
        created,
        existing,
        all: [...created, ...existing],
    };
}

/**
 * Returns site goals eligible for automatic crew ticket matching:
 * - All active goals ('open', 'in_progress', 'blocked')
 * - Plus goals completed within the last 12 hours so same-day crew logs still attach their hours.
 */
export async function listEligibleGoalsForMatching(
    sql: Sql,
    nodeId: number,
    projectId: number,
    now: Date = new Date(),
): Promise<SiteGoalRow[]> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return [];
    const recentCompletedCutoff = new Date(now.getTime() - 12 * 60 * 60 * 1000).toISOString();
    return sql<SiteGoalRow[]>`
        SELECT *
        FROM site_goals
        WHERE node_id = ${nodeId}
          AND project_id = ${projectId}
          AND (
              status IN ('open', 'in_progress', 'blocked')
              OR (status = 'completed' AND completed_at >= ${recentCompletedCutoff}::timestamptz)
          )
        ORDER BY
            CASE status
                WHEN 'blocked' THEN 0
                WHEN 'in_progress' THEN 1
                WHEN 'open' THEN 2
                ELSE 3
            END,
            id ASC
        LIMIT 20
    `;
}

export interface ListSiteGoalsFilter {
    nodeId: number;
    projectId?: number | null;
    includeCompletedSinceHours?: number;
    includeAllCompleted?: boolean;
    includeCancelled?: boolean;
    limit?: number;
}

export async function listSiteGoalsWithRollups(
    sql: Sql,
    filter: ListSiteGoalsFilter,
): Promise<SiteGoalWithRollup[]> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return [];

    const completedHours = filter.includeCompletedSinceHours ?? 36;
    const completedCutoff = new Date(Date.now() - completedHours * 60 * 60 * 1000).toISOString();
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);

    const rows = await sql<SiteGoalWithRollup[]>`
        SELECT
            g.*,
            p.name AS project_name,
            COALESCE(agg.total_hours, 0)::float8 AS total_hours,
            COALESCE(agg.ticket_count, 0)::int AS ticket_count,
            COALESCE(agg.photo_count, 0)::int AS photo_count,
            latest_b.id AS latest_bucket_id,
            COALESCE(NULLIF(latest_b.summary, ''), latest_b.raw_text) AS latest_summary,
            latest_m.full_name AS latest_worker_name,
            comp_m.full_name AS completed_by_worker_name,
            assigned_m.full_name AS assigned_member_name,
            COALESCE(rev_agg.revision_count, 0)::int AS revision_count
        FROM site_goals g
        JOIN projects p ON p.id = g.project_id
        LEFT JOIN members assigned_m ON assigned_m.id = g.assigned_member_id
        LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS revision_count
            FROM site_goal_revisions r
            WHERE r.goal_id = g.id AND r.node_id = g.node_id
        ) rev_agg ON true
        LEFT JOIN LATERAL (
            SELECT
                COALESCE(SUM(COALESCE(b.hours, 0)), 0) AS total_hours,
                COUNT(b.id) AS ticket_count,
                COUNT(b.id) FILTER (
                    WHERE b.image_urls IS NOT NULL
                      AND b.image_urls <> ''
                      AND b.image_urls <> '[]'
                ) AS photo_count
            FROM buckets b
            WHERE b.node_id = g.node_id
              AND (
                  b.goal_id = g.id
                  OR EXISTS (
                      SELECT 1
                      FROM site_goal_events e
                      WHERE e.goal_id = g.id
                        AND e.bucket_id = b.id
                        AND e.reverted_at IS NULL
                        AND e.event_type IN ('progress', 'completed', 'blocked')
                  )
              )
              AND COALESCE(b.status, 'open') NOT IN ('rejected', 'deleted')
        ) agg ON true
        LEFT JOIN LATERAL (
            SELECT b.id, b.summary, b.raw_text, b.member_id
            FROM buckets b
            WHERE b.node_id = g.node_id
              AND (
                  b.goal_id = g.id
                  OR EXISTS (
                      SELECT 1
                      FROM site_goal_events e
                      WHERE e.goal_id = g.id
                        AND e.bucket_id = b.id
                        AND e.reverted_at IS NULL
                        AND e.event_type IN ('progress', 'completed', 'blocked')
                  )
              )
              AND COALESCE(b.status, 'open') NOT IN ('rejected', 'deleted')
            ORDER BY b.created_at DESC NULLS LAST, b.id DESC
            LIMIT 1
        ) latest_b ON true
        LEFT JOIN members latest_m ON latest_m.id = latest_b.member_id
        LEFT JOIN buckets comp_b ON comp_b.id = g.completed_by_bucket_id
        LEFT JOIN members comp_m ON comp_m.id = comp_b.member_id
        WHERE g.node_id = ${filter.nodeId}
          AND (${filter.projectId ?? null}::int IS NULL OR g.project_id = ${filter.projectId ?? null})
          AND (
              g.status IN ('open', 'in_progress', 'blocked')
              OR (
                  g.status = 'completed'
                  AND (
                      ${Boolean(filter.includeAllCompleted)}
                      OR g.completed_at IS NULL
                      OR g.completed_at >= ${completedCutoff}::timestamptz
                  )
              )
              OR (${Boolean(filter.includeCancelled)} AND g.status = 'cancelled')
          )
        ORDER BY
            CASE g.status
                WHEN 'blocked' THEN 0
                WHEN 'in_progress' THEN 1
                WHEN 'open' THEN 2
                WHEN 'completed' THEN 3
                ELSE 4
            END,
            g.updated_at DESC,
            g.id DESC
        LIMIT ${limit}
    `;

    return rows;
}

export async function getUnlinkedSiteWorkSummaries(
    sql: Sql,
    nodeId: number,
    options?: { projectId?: number | null; sinceIso?: string },
): Promise<UnlinkedSiteWorkSummary[]> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return [];
    const sinceIso = options?.sinceIso ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const rows = await sql<{
        bucket_id: number;
        project_id: number;
        project_name: string;
        worker_name: string | null;
        hours: number;
        summary: string | null;
    }[]>`
        SELECT
            b.id AS bucket_id,
            p.id AS project_id,
            p.name AS project_name,
            m.full_name AS worker_name,
            COALESCE(b.hours, 0)::float8 AS hours,
            COALESCE(NULLIF(b.summary, ''), b.raw_text) AS summary
        FROM buckets b
        JOIN projects p ON p.id = b.project_id
        LEFT JOIN members m ON m.id = b.member_id
        WHERE b.node_id = ${nodeId}
          AND (${options?.projectId ?? null}::int IS NULL OR b.project_id = ${options?.projectId ?? null})
          AND b.goal_id IS NULL
          AND COALESCE(b.status, 'open') NOT IN ('rejected', 'deleted', 'draft_project')
          AND b.created_at >= ${sinceIso}::timestamptz
        ORDER BY b.created_at DESC, b.id DESC
    `;

    const grouped = new Map<number, UnlinkedSiteWorkSummary>();
    for (const r of rows) {
        let entry = grouped.get(r.project_id);
        if (!entry) {
            entry = {
                project_id: r.project_id,
                project_name: r.project_name,
                total_hours: 0,
                ticket_count: 0,
                recent_items: [],
            };
            grouped.set(r.project_id, entry);
        }
        entry.total_hours = Math.round((entry.total_hours + (r.hours || 0)) * 100) / 100;
        entry.ticket_count += 1;
        if (entry.recent_items.length < 3) {
            entry.recent_items.push({
                bucket_id: r.bucket_id,
                worker_name: r.worker_name,
                hours: r.hours || 0,
                summary: r.summary,
            });
        }
    }
    return [...grouped.values()];
}

/**
 * Finds a site goal by `#id` or fuzzy title match ("back gate" -> "Fix the back gate").
 */
export async function findSiteGoalByIdOrTitle(
    sql: Sql,
    nodeId: number,
    query: string,
    options?: { projectId?: number | null; includeCompleted?: boolean },
): Promise<SiteGoalRow | null> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return null;
    const raw = query.trim();
    if (!raw) return null;

    const idMatch = raw.match(/^#?(\d+)$/);
    if (idMatch) {
        const id = Number(idMatch[1]);
        const [byId] = await sql<SiteGoalRow[]>`
            SELECT *
            FROM site_goals
            WHERE node_id = ${nodeId}
              AND id = ${id}
              AND (${options?.projectId ?? null}::int IS NULL OR project_id = ${options?.projectId ?? null})
        `;
        return byId ?? null;
    }

    const candidates = await sql<SiteGoalRow[]>`
        SELECT *
        FROM site_goals
        WHERE node_id = ${nodeId}
          AND (${options?.projectId ?? null}::int IS NULL OR project_id = ${options?.projectId ?? null})
          AND (
              status IN ('open', 'in_progress', 'blocked')
              OR (${Boolean(options?.includeCompleted)} AND status = 'completed')
          )
        ORDER BY updated_at DESC, id DESC
    `;

    const normQuery = normalizeGoalTitleKey(raw);
    if (!normQuery) return null;
    const queryTokens = normQuery.split(' ').filter((t) => t.length >= 2);

    let best: { row: SiteGoalRow; score: number } | null = null;
    for (const row of candidates) {
        const normTitle = normalizeGoalTitleKey(row.title);
        if (!normTitle) continue;
        if (normTitle === normQuery) {
            return row;
        }
        let score = 0;
        if (normTitle.includes(normQuery) || normQuery.includes(normTitle)) {
            score = 0.85;
        } else if (queryTokens.length > 0) {
            const titleTokens = normTitle.split(' ');
            const hits = queryTokens.filter((qt) =>
                titleTokens.some((tt) => tt === qt || (qt.length >= 4 && (tt.startsWith(qt) || qt.startsWith(tt)))),
            ).length;
            score = hits / queryTokens.length;
        }
        if (score >= 0.5 && (!best || score > best.score)) {
            best = { row, score };
        }
    }
    return best?.row ?? null;
}

export interface UpdateSiteGoalStatusInput {
    nodeId: number;
    goalId: number;
    status?: SiteGoalStatus;
    title?: string;
    dueDate?: string | null;
    blockerNote?: string | null;
    actorMemberId?: number | null;
    actorUserId?: number | null;
    note?: string | null;
}

export async function updateSiteGoalStatus(
    sql: Sql,
    input: UpdateSiteGoalStatusInput,
): Promise<SiteGoalRow | null> {
    const [current] = await sql<SiteGoalRow[]>`
        SELECT *
        FROM site_goals
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
    `;
    if (!current) return null;

    const nextStatus = input.status ?? current.status;
    const nextTitle = input.title !== undefined ? cleanGoalClause(input.title) || current.title : current.title;
    const nextDueDate = input.dueDate !== undefined ? input.dueDate : current.due_date;

    const nextCompletedAt =
        nextStatus === 'completed'
            ? (current.completed_at ?? new Date().toISOString())
            : nextStatus === 'open' || nextStatus === 'in_progress' || nextStatus === 'blocked'
                ? null
                : current.completed_at;

    const nextCompletedByBucket =
        nextStatus === 'open' || nextStatus === 'in_progress' || nextStatus === 'blocked'
            ? null
            : current.completed_by_bucket_id;

    const nextBlockerNote =
        nextStatus === 'blocked'
            ? (input.blockerNote ?? current.blocker_note)
            : nextStatus === 'completed' || nextStatus === 'open'
                ? null
                : current.blocker_note;

    const [updated] = await sql<SiteGoalRow[]>`
        UPDATE site_goals
        SET
            title = ${nextTitle},
            status = ${nextStatus},
            due_date = ${nextDueDate},
            blocker_note = ${nextBlockerNote},
            completed_at = ${nextCompletedAt},
            completed_by_bucket_id = ${nextCompletedByBucket},
            updated_at = now()
        WHERE id = ${current.id} AND node_id = ${input.nodeId}
        RETURNING *
    `;

    if (nextStatus !== current.status) {
        const eventType =
            nextStatus === 'completed'
                ? 'completed'
                : nextStatus === 'blocked'
                    ? 'blocked'
                    : nextStatus === 'cancelled'
                        ? 'cancelled'
                        : current.status === 'completed' || current.status === 'cancelled' || current.status === 'blocked'
                            ? 'reopened'
                            : 'progress';

        await sql`
            INSERT INTO site_goal_events (
                node_id,
                goal_id,
                actor_member_id,
                actor_user_id,
                event_type,
                match_source,
                note,
                prev_status,
                prev_blocker_note,
                prev_blocker_bucket_id,
                prev_completed_at,
                prev_completed_by_bucket_id
            ) VALUES (
                ${input.nodeId},
                ${current.id},
                ${input.actorMemberId && input.actorMemberId > 0 ? input.actorMemberId : null},
                ${input.actorUserId && input.actorUserId > 0 ? input.actorUserId : null},
                ${eventType},
                'manual',
                ${input.note ?? nextBlockerNote ?? null},
                ${current.status},
                ${current.blocker_note},
                ${current.blocker_bucket_id},
                ${current.completed_at},
                ${current.completed_by_bucket_id}
            )
        `;
    }

    return updated ?? null;
}

/**
 * Losslessly reverts all automated goal links & status flips caused by `bucketId`
 * (used on WhatsApp `UNDO`, project move, or manual Office unlinking).
 */
export async function revertGoalEventsForBucket(
    sql: Sql,
    nodeId: number,
    bucketId: number,
): Promise<void> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return;

    const events = await sql<{
        id: number;
        goal_id: number;
        prev_status: SiteGoalStatus | null;
        prev_blocker_note: string | null;
        prev_blocker_bucket_id: number | null;
        prev_completed_at: string | Date | null;
        prev_completed_by_bucket_id: number | null;
    }[]>`
        SELECT
            id,
            goal_id,
            prev_status,
            prev_blocker_note,
            prev_blocker_bucket_id,
            prev_completed_at,
            prev_completed_by_bucket_id
        FROM site_goal_events
        WHERE node_id = ${nodeId}
          AND bucket_id = ${bucketId}
          AND reverted_at IS NULL
        ORDER BY id DESC
    `;

    await sql`
        UPDATE buckets
        SET
            goal_id = NULL,
            goal_signal = NULL,
            goal_match_confidence = NULL,
            goal_match_source = NULL,
            updated_at = now()
        WHERE id = ${bucketId} AND node_id = ${nodeId}
    `;

    if (events.length === 0) return;

    const eventIds = events.map((e) => e.id);
    await sql`
        UPDATE site_goal_events
        SET reverted_at = now()
        WHERE id = ANY(${eventIds})
    `;

    // Group by goal_id (taking the earliest event's prev_* snapshot for that bucket on that goal)
    const earliestPerGoal = new Map<number, (typeof events)[number]>();
    for (const ev of events) {
        // Because ordered DESC, overwriting leaves the lowest `id` (earliest snapshot before this bucket touched it)
        earliestPerGoal.set(ev.goal_id, ev);
    }

    for (const [goalId, snapshot] of earliestPerGoal.entries()) {
        // Check if any OTHER active event occurred AFTER this bucket's events on the same goal
        const [newer] = await sql<{ id: number }[]>`
            SELECT id
            FROM site_goal_events
            WHERE goal_id = ${goalId}
              AND reverted_at IS NULL
              AND id > ${snapshot.id}
              AND event_type IN ('completed', 'blocked', 'reopened', 'cancelled')
            LIMIT 1
        `;
        if (newer) {
            continue;
        }

        if (snapshot.prev_status) {
            // Also check if other linked tickets still remain when rolling back to 'open'
            let targetStatus: SiteGoalStatus = snapshot.prev_status;
            if (targetStatus === 'open') {
                const [remaining] = await sql<{ cnt: number }[]>`
                    SELECT COUNT(*)::int AS cnt
                    FROM buckets
                    WHERE node_id = ${nodeId}
                      AND goal_id = ${goalId}
                      AND id <> ${bucketId}
                      AND COALESCE(status, 'open') NOT IN ('rejected', 'deleted')
                `;
                if ((remaining?.cnt ?? 0) > 0) {
                    targetStatus = 'in_progress';
                }
            }

            await sql`
                UPDATE site_goals
                SET
                    status = ${targetStatus},
                    blocker_note = ${snapshot.prev_blocker_note},
                    blocker_bucket_id = ${snapshot.prev_blocker_bucket_id},
                    completed_at = ${snapshot.prev_completed_at},
                    completed_by_bucket_id = ${snapshot.prev_completed_by_bucket_id},
                    updated_at = now()
                WHERE id = ${goalId} AND node_id = ${nodeId}
            `;
        }
    }
}

/**
 * Manual Office override from Edit Work Log modal (`PUT /api/worklog/:id`).
 */
export async function setBucketGoalManualOverride(
    sql: Sql,
    input: {
        nodeId: number;
        bucketId: number;
        goalId: number | null;
        signal?: SiteGoalSignal | null;
        actorUserId?: number | null;
    },
): Promise<void> {
    if (!(await isSiteGoalsSchemaAvailable(sql))) return;

    // First cleanly revert any prior goal events caused by this bucket
    await revertGoalEventsForBucket(sql, input.nodeId, input.bucketId);

    if (input.goalId === null) {
        return;
    }

    const [goal] = await sql<SiteGoalRow[]>`
        SELECT *
        FROM site_goals
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
    `;
    if (!goal) return;

    const signal: SiteGoalSignal = input.signal ?? 'progress';

    await sql`
        UPDATE buckets
        SET
            goal_id = ${goal.id},
            goal_signal = ${signal},
            goal_match_confidence = 1.0,
            goal_match_source = 'manual',
            updated_at = now()
        WHERE id = ${input.bucketId} AND node_id = ${input.nodeId}
    `;

    const nextStatus: SiteGoalStatus =
        signal === 'completed'
            ? 'completed'
            : signal === 'blocked'
                ? 'blocked'
                : goal.status === 'open'
                    ? 'in_progress'
                    : goal.status;

    await sql`
        UPDATE site_goals
        SET
            status = ${nextStatus},
            completed_at = ${signal === 'completed' ? (goal.completed_at ?? new Date().toISOString()) : goal.completed_at},
            completed_by_bucket_id = ${signal === 'completed' ? input.bucketId : goal.completed_by_bucket_id},
            updated_at = now()
        WHERE id = ${goal.id} AND node_id = ${input.nodeId}
    `;

    await sql`
        INSERT INTO site_goal_events (
            node_id,
            goal_id,
            bucket_id,
            actor_user_id,
            event_type,
            confidence,
            match_source,
            prev_status,
            prev_blocker_note,
            prev_blocker_bucket_id,
            prev_completed_at,
            prev_completed_by_bucket_id
        ) VALUES (
            ${input.nodeId},
            ${goal.id},
            ${input.bucketId},
            ${input.actorUserId ?? null},
            ${signal},
            1.0,
            'manual',
            ${goal.status},
            ${goal.blocker_note},
            ${goal.blocker_bucket_id},
            ${goal.completed_at},
            ${goal.completed_by_bucket_id}
        )
    `;
}

// ---------------------------------------------------------------------------
// Operational Memory (0018): Living Plan graph, revisions, risk & follow-ups
// ---------------------------------------------------------------------------

const MAX_GOAL_GRAPH_DEPTH = 4;

export interface RecordGoalRevisionInput {
    nodeId: number;
    goalId: number;
    fieldChanged: string;
    oldValue: unknown;
    newValue: unknown;
    reason?: string | null;
    sourceMessageId?: string | null;
    sourceExcerpt?: string | null;
    actorMemberId?: number | null;
    actorUserId?: number | null;
}

export async function recordGoalRevision(
    sql: Sql,
    input: RecordGoalRevisionInput,
): Promise<SiteGoalRevisionRow> {
    const [row] = await sql<SiteGoalRevisionRow[]>`
        INSERT INTO site_goal_revisions (
            node_id,
            goal_id,
            field_changed,
            old_value,
            new_value,
            reason,
            source_message_id,
            source_excerpt,
            actor_member_id,
            actor_user_id
        ) VALUES (
            ${input.nodeId},
            ${input.goalId},
            ${input.fieldChanged},
            ${input.oldValue === undefined ? null : sql.json(input.oldValue as any)},
            ${input.newValue === undefined ? null : sql.json(input.newValue as any)},
            ${input.reason ?? null},
            ${input.sourceMessageId ?? null},
            ${input.sourceExcerpt ?? null},
            ${input.actorMemberId && input.actorMemberId > 0 ? input.actorMemberId : null},
            ${input.actorUserId && input.actorUserId > 0 ? input.actorUserId : null}
        )
        RETURNING *
    `;
    return row;
}

export async function listSiteGoalRevisions(
    sql: Sql,
    nodeId: number,
    goalId: number,
    limit = 30,
): Promise<SiteGoalRevisionRow[]> {
    return sql<SiteGoalRevisionRow[]>`
        SELECT *
        FROM site_goal_revisions
        WHERE node_id = ${nodeId} AND goal_id = ${goalId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${Math.max(1, Math.min(100, limit))}
    `;
}

/**
 * Link a goal under a parent milestone inside the same (node_id, project_id).
 * Rejects self-parenting, cycles, and graphs deeper than MAX_GOAL_GRAPH_DEPTH.
 */
export async function linkSiteGoalParent(
    sql: Sql,
    input: {
        nodeId: number;
        goalId: number;
        parentGoalId: number | null;
        reason?: string | null;
        sourceMessageId?: string | null;
        sourceExcerpt?: string | null;
        actorMemberId?: number | null;
        actorUserId?: number | null;
    },
): Promise<SiteGoalRow> {
    const [goal] = await sql<SiteGoalRow[]>`
        SELECT * FROM site_goals WHERE id = ${input.goalId} AND node_id = ${input.nodeId} LIMIT 1
    `;
    if (!goal) {
        throw new Error(`Goal #${input.goalId} not found.`);
    }

    if (input.parentGoalId !== null) {
        if (input.parentGoalId === input.goalId) {
            throw new Error('A goal cannot be its own parent.');
        }

        const projectGoals = await sql<{ id: number; parent_goal_id: number | null; project_id: number }[]>`
            SELECT id, parent_goal_id, project_id
            FROM site_goals
            WHERE node_id = ${input.nodeId} AND project_id = ${goal.project_id}
        `;
        const byId = new Map(projectGoals.map((g) => [g.id, g]));
        const parent = byId.get(input.parentGoalId);
        if (!parent) {
            throw new Error(`Parent goal #${input.parentGoalId} not found on the same site.`);
        }

        // Walk upward from proposed parent to detect cycles and compute ancestor depth
        let depth = 1; // new parent counts as 1 level above goal
        let cursor: number | null = parent.parent_goal_id ?? null;
        const seen = new Set<number>([parent.id]);
        while (cursor !== null) {
            if (cursor === input.goalId || seen.has(cursor)) {
                throw new Error('Linking these goals would create a cycle.');
            }
            seen.add(cursor);
            depth += 1;
            if (depth >= MAX_GOAL_GRAPH_DEPTH) {
                throw new Error(`Goal hierarchy cannot exceed ${MAX_GOAL_GRAPH_DEPTH} levels.`);
            }
            cursor = byId.get(cursor)?.parent_goal_id ?? null;
        }

        // Also count max subtree height beneath goal so total depth never exceeds cap
        let subtreeDepth = 0;
        let frontier: number[] = [input.goalId];
        const visitedSubtree = new Set<number>([input.goalId]);
        while (frontier.length > 0) {
            const next: number[] = [];
            for (const row of projectGoals) {
                if (row.parent_goal_id !== null && frontier.includes(row.parent_goal_id) && !visitedSubtree.has(row.id)) {
                    visitedSubtree.add(row.id);
                    next.push(row.id);
                }
            }
            if (next.length > 0) subtreeDepth += 1;
            frontier = next;
        }
        if (depth + 1 + subtreeDepth > MAX_GOAL_GRAPH_DEPTH) {
            throw new Error(`Goal hierarchy cannot exceed ${MAX_GOAL_GRAPH_DEPTH} levels.`);
        }
    }

    const prevParentId = goal.parent_goal_id ?? null;
    const [updated] = await sql<SiteGoalRow[]>`
        UPDATE site_goals
        SET parent_goal_id = ${input.parentGoalId},
            updated_at = now()
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
        RETURNING *
    `;

    if (prevParentId !== input.parentGoalId) {
        await recordGoalRevision(sql, {
            nodeId: input.nodeId,
            goalId: input.goalId,
            fieldChanged: 'parent_goal_id',
            oldValue: prevParentId,
            newValue: input.parentGoalId,
            reason: input.reason ?? null,
            sourceMessageId: input.sourceMessageId ?? null,
            sourceExcerpt: input.sourceExcerpt ?? null,
            actorMemberId: input.actorMemberId ?? null,
            actorUserId: input.actorUserId ?? null,
        });
        if (prevParentId) await propagateMilestoneRisk(sql, input.nodeId, prevParentId);
        if (input.parentGoalId) await propagateMilestoneRisk(sql, input.nodeId, input.parentGoalId);
    }

    return updated;
}

export async function reviseSiteGoalDeadline(
    sql: Sql,
    input: {
        nodeId: number;
        goalId: number;
        targetDate?: string | null;
        targetWindowStart?: string | null;
        targetWindowEnd?: string | null;
        targetLabel?: string | null;
        horizon?: SiteGoalHorizon;
        reason?: string | null;
        sourceMessageId?: string | null;
        sourceExcerpt?: string | null;
        actorMemberId?: number | null;
        actorUserId?: number | null;
    },
): Promise<SiteGoalRow> {
    const [goal] = await sql<SiteGoalRow[]>`
        SELECT * FROM site_goals WHERE id = ${input.goalId} AND node_id = ${input.nodeId} LIMIT 1
    `;
    if (!goal) {
        throw new Error(`Goal #${input.goalId} not found.`);
    }

    const nextTargetDate = input.targetDate !== undefined ? input.targetDate : (goal.target_date ?? null);
    const nextStart = input.targetWindowStart !== undefined ? input.targetWindowStart : (goal.target_window_start ?? null);
    const nextEnd = input.targetWindowEnd !== undefined ? input.targetWindowEnd : (goal.target_window_end ?? null);
    const nextLabel = input.targetLabel !== undefined ? input.targetLabel : (goal.target_label ?? null);
    const nextDue = nextTargetDate ?? nextEnd ?? goal.due_date ?? null;
    const nextHorizon = input.horizon ?? goal.horizon;

    const [updated] = await sql<SiteGoalRow[]>`
        UPDATE site_goals
        SET target_date = ${nextTargetDate},
            target_window_start = ${nextStart},
            target_window_end = ${nextEnd},
            target_label = ${nextLabel},
            due_date = ${nextDue},
            horizon = ${nextHorizon},
            updated_at = now()
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
        RETURNING *
    `;

    await recordGoalRevision(sql, {
        nodeId: input.nodeId,
        goalId: input.goalId,
        fieldChanged: 'target_window',
        oldValue: {
            targetDate: goal.target_date ?? null,
            targetWindowStart: goal.target_window_start ?? null,
            targetWindowEnd: goal.target_window_end ?? null,
            targetLabel: goal.target_label ?? null,
            dueDate: goal.due_date ?? null,
        },
        newValue: {
            targetDate: nextTargetDate,
            targetWindowStart: nextStart,
            targetWindowEnd: nextEnd,
            targetLabel: nextLabel,
            dueDate: nextDue,
        },
        reason: input.reason ?? null,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceExcerpt: input.sourceExcerpt ?? null,
        actorMemberId: input.actorMemberId ?? null,
        actorUserId: input.actorUserId ?? null,
    });

    return updated;
}

export async function reassignSiteGoalWorker(
    sql: Sql,
    input: {
        nodeId: number;
        goalId: number;
        assignedMemberId: number | null;
        reason?: string | null;
        sourceMessageId?: string | null;
        sourceExcerpt?: string | null;
        actorMemberId?: number | null;
        actorUserId?: number | null;
    },
): Promise<SiteGoalRow> {
    const [goal] = await sql<SiteGoalRow[]>`
        SELECT * FROM site_goals WHERE id = ${input.goalId} AND node_id = ${input.nodeId} LIMIT 1
    `;
    if (!goal) {
        throw new Error(`Goal #${input.goalId} not found.`);
    }

    const prevMemberId = goal.assigned_member_id ?? null;
    const [updated] = await sql<SiteGoalRow[]>`
        UPDATE site_goals
        SET assigned_member_id = ${input.assignedMemberId},
            updated_at = now()
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
        RETURNING *
    `;

    if (prevMemberId !== input.assignedMemberId) {
        await recordGoalRevision(sql, {
            nodeId: input.nodeId,
            goalId: input.goalId,
            fieldChanged: 'assigned_member_id',
            oldValue: prevMemberId,
            newValue: input.assignedMemberId,
            reason: input.reason ?? null,
            sourceMessageId: input.sourceMessageId ?? null,
            sourceExcerpt: input.sourceExcerpt ?? null,
            actorMemberId: input.actorMemberId ?? null,
            actorUserId: input.actorUserId ?? null,
        });
    }

    return updated;
}

export async function flagSiteGoalScopeChange(
    sql: Sql,
    input: {
        nodeId: number;
        goalId: number;
        scopeKind: SiteGoalScopeKind;
        reason?: string | null;
        sourceMessageId?: string | null;
        sourceExcerpt?: string | null;
        actorMemberId?: number | null;
        actorUserId?: number | null;
    },
): Promise<SiteGoalRow> {
    const [goal] = await sql<SiteGoalRow[]>`
        SELECT * FROM site_goals WHERE id = ${input.goalId} AND node_id = ${input.nodeId} LIMIT 1
    `;
    if (!goal) {
        throw new Error(`Goal #${input.goalId} not found.`);
    }

    const prevScope = goal.scope_kind ?? 'planned';
    const [updated] = await sql<SiteGoalRow[]>`
        UPDATE site_goals
        SET scope_kind = ${input.scopeKind},
            updated_at = now()
        WHERE id = ${input.goalId} AND node_id = ${input.nodeId}
        RETURNING *
    `;

    if (prevScope !== input.scopeKind) {
        await recordGoalRevision(sql, {
            nodeId: input.nodeId,
            goalId: input.goalId,
            fieldChanged: 'scope_kind',
            oldValue: prevScope,
            newValue: input.scopeKind,
            reason: input.reason ?? null,
            sourceMessageId: input.sourceMessageId ?? null,
            sourceExcerpt: input.sourceExcerpt ?? null,
            actorMemberId: input.actorMemberId ?? null,
            actorUserId: input.actorUserId ?? null,
        });
    }

    return updated;
}

/**
 * Recompute risk_level and risk_reason up the ancestor chain (max 4 hops).
 * Any active child that is blocked or at_risk marks its parent `at_risk`.
 */
export async function propagateMilestoneRisk(
    sql: Sql,
    nodeId: number,
    startingParentGoalId: number,
): Promise<void> {
    let currentParentId: number | null = startingParentGoalId;
    const visited = new Set<number>();

    for (let hop = 0; hop < MAX_GOAL_GRAPH_DEPTH && currentParentId !== null; hop += 1) {
        if (visited.has(currentParentId)) break;
        visited.add(currentParentId);

        const [parent] = await sql<SiteGoalRow[]>`
            SELECT * FROM site_goals WHERE id = ${currentParentId} AND node_id = ${nodeId} LIMIT 1
        `;
        if (!parent) break;

        const children = await sql<Pick<SiteGoalRow, 'id' | 'title' | 'status' | 'risk_level' | 'blocker_note'>[]>`
            SELECT id, title, status, risk_level, blocker_note
            FROM site_goals
            WHERE node_id = ${nodeId}
              AND parent_goal_id = ${currentParentId}
              AND status IN ('open', 'in_progress', 'blocked')
            ORDER BY id ASC
        `;

        const troubled = children.filter((c) => c.status === 'blocked' || c.risk_level === 'blocked' || c.risk_level === 'at_risk');
        const nextRisk: SiteGoalRiskLevel = troubled.length > 0 ? 'at_risk' : 'none';
        const nextReason = troubled.length > 0
            ? troubled
                .slice(0, 3)
                .map((c) => (c.blocker_note ? `${c.title} (${c.blocker_note})` : c.title))
                .join('; ')
            : null;

        await sql`
            UPDATE site_goals
            SET risk_level = ${nextRisk},
                risk_reason = ${nextReason},
                updated_at = now()
            WHERE id = ${currentParentId} AND node_id = ${nodeId}
        `;

        currentParentId = parent.parent_goal_id ?? null;
    }
}

export async function scheduleSiteFollowup(
    sql: Sql,
    input: {
        nodeId: number;
        projectId: number;
        goalId?: number | null;
        requestedByMemberId?: number | null;
        requestedByUserId?: number | null;
        targetMemberId?: number | null;
        actionKind: SiteFollowupActionKind;
        promptText: string;
        dueAt: Date | string;
        sourceMessageId?: string | null;
    },
): Promise<SiteFollowupRow> {
    const dueIso = input.dueAt instanceof Date ? input.dueAt.toISOString() : new Date(input.dueAt).toISOString();
    const [row] = await sql<SiteFollowupRow[]>`
        INSERT INTO site_followups (
            node_id,
            project_id,
            goal_id,
            requested_by_member_id,
            requested_by_user_id,
            target_member_id,
            action_kind,
            prompt_text,
            due_at,
            status,
            source_message_id
        ) VALUES (
            ${input.nodeId},
            ${input.projectId},
            ${input.goalId && input.goalId > 0 ? input.goalId : null},
            ${input.requestedByMemberId && input.requestedByMemberId > 0 ? input.requestedByMemberId : null},
            ${input.requestedByUserId && input.requestedByUserId > 0 ? input.requestedByUserId : null},
            ${input.targetMemberId && input.targetMemberId > 0 ? input.targetMemberId : null},
            ${input.actionKind},
            ${input.promptText.trim()},
            ${dueIso},
            'scheduled',
            ${input.sourceMessageId ?? null}
        )
        RETURNING *
    `;
    return row;
}

export async function listSiteFollowups(
    sql: Sql,
    nodeId: number,
    options?: { projectId?: number; status?: SiteFollowupStatus; limit?: number },
): Promise<SiteFollowupRow[]> {
    const limit = Math.max(1, Math.min(100, options?.limit ?? 50));
    if (options?.projectId && options?.status) {
        return sql<SiteFollowupRow[]>`
            SELECT * FROM site_followups
            WHERE node_id = ${nodeId} AND project_id = ${options.projectId} AND status = ${options.status}
            ORDER BY due_at ASC, id ASC
            LIMIT ${limit}
        `;
    }
    if (options?.projectId) {
        return sql<SiteFollowupRow[]>`
            SELECT * FROM site_followups
            WHERE node_id = ${nodeId} AND project_id = ${options.projectId}
            ORDER BY due_at ASC, id ASC
            LIMIT ${limit}
        `;
    }
    if (options?.status) {
        return sql<SiteFollowupRow[]>`
            SELECT * FROM site_followups
            WHERE node_id = ${nodeId} AND status = ${options.status}
            ORDER BY due_at ASC, id ASC
            LIMIT ${limit}
        `;
    }
    return sql<SiteFollowupRow[]>`
        SELECT * FROM site_followups
        WHERE node_id = ${nodeId}
        ORDER BY due_at ASC, id ASC
        LIMIT ${limit}
    `;
}
