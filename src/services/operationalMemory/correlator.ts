/**
 * Operational Memory — Working Site Graph loader, natural recap/timezone preference
 * parser, and Ambient Correlator (Phase 2: OM-04 / OM-05).
 */
import type { Sql } from 'postgres';
import {
    createSiteGoals,
    flagSiteGoalScopeChange,
    isSiteGoalsSchemaAvailable,
    linkSiteGoalParent,
    normalizeGoalTitleKey,
    propagateMilestoneRisk,
    reassignSiteGoalWorker,
    recordGoalRevision,
    reviseSiteGoalDeadline,
    type SiteFollowupRow,
    type SiteGoalRevisionRow,
    type SiteGoalRow,
} from '../siteGoals.js';
import { zonedDayBounds, zonedLocalDateTime } from '../foremanAgent/time.js';
import {
    computeNextRecapAt,
    isValidIanaTimeZone,
    resolveEffectiveTimeZone,
    resolveTargetWindowFromPhrase,
} from './timezones.js';

export interface WorkingProject {
    id: number;
    name: string;
    aliases: string[];
    timezone: string | null;
}

export interface WorkingCrewMember {
    id: number;
    fullName: string;
    firstName: string;
    language: 'en' | 'es';
    memberKind: string | null;
}

export interface WorkingSiteGraph {
    nodeId: number;
    timeZone: string;
    projects: WorkingProject[];
    activeGoals: SiteGoalRow[];
    recentRevisions: SiteGoalRevisionRow[];
    openFollowups: SiteFollowupRow[];
    crew: WorkingCrewMember[];
}

export interface PendingOutreach {
    goalId: number;
    goalTitle: string;
    projectId: number;
    projectName: string;
    workerId: number;
    workerName: string;
    question: string;
    createdAt: string;
    expiresAt: string;
}

export interface PendingPivot {
    workerId: number;
    workerName: string;
    helperTargetId: number | null;
    helperTargetName: string | null;
    existingGoalId: number;
    existingGoalTitle: string;
    projectId: number;
    projectName: string;
    note: string;
    createdAt: string;
    expiresAt: string;
}

export interface PendingRecapAction {
    kind: 'confirm_delivery' | 'check_worker' | 'reassign_worker' | 'ask_status';
    projectId: number;
    projectName: string;
    goalId?: number | null;
    targetMemberId?: number | null;
    targetMemberName?: string | null;
    promptText: string;
    dueOffsetMinutes?: number;
}

export interface OperationalMemoryContext {
    activeSiteId?: number | null;
    activeGoalIds?: number[];
    pendingOutreach?: PendingOutreach | null;
    pendingPivot?: PendingPivot | null;
    pendingRecapPlan?: {
        actions: PendingRecapAction[];
        createdAt: string;
        expiresAt: string;
    } | null;
}

export interface CorrelatorInput {
    sql: Sql;
    nodeId: number;
    foremanMemberId: number;
    text: string;
    lang: 'en' | 'es';
    now: Date;
    sourceMessageId?: string | null;
    memory?: OperationalMemoryContext | null;
}

export type CorrelatorResult =
    | { handled: false }
    | {
        handled: true;
        reply: string;
        memoryPatch: Partial<OperationalMemoryContext>;
        mutatedGoalIds: number[];
    };

function parseAliases(raw: unknown): string[] {
    if (Array.isArray(raw)) {
        return raw.map((x) => String(x).trim()).filter(Boolean);
    }
    if (typeof raw === 'string' && raw.trim()) {
        return raw.split(',').map((x) => x.trim()).filter(Boolean);
    }
    return [];
}

export async function loadWorkingSiteGraph(
    sql: Sql,
    nodeId: number,
    activeSiteId?: number | null,
): Promise<WorkingSiteGraph> {
    const [nodeRows, projectRows, memberRows] = await Promise.all([
        sql<{ timezone: string | null }[]>`SELECT timezone FROM nodes WHERE id = ${nodeId} LIMIT 1`,
        sql<{ id: number; name: string; aliases: unknown; timezone: string | null }[]>`
            SELECT id, name, aliases, timezone
            FROM projects
            WHERE node_id = ${nodeId} AND is_active = true AND NOT is_inbox
            ORDER BY name ASC, id ASC
        `,
        sql<{ id: number; full_name: string | null; phone_number: string; language_preference: string | null; member_kind: string | null }[]>`
            SELECT id, full_name, phone_number, language_preference, member_kind
            FROM members
            WHERE company_id = ${nodeId} AND status = 'active'
            ORDER BY id ASC
        `,
    ]);

    const timeZone = nodeRows[0]?.timezone || 'UTC';
    const projects: WorkingProject[] = projectRows.map((p) => ({
        id: p.id,
        name: p.name,
        aliases: parseAliases(p.aliases),
        timezone: p.timezone ?? null,
    }));

    const crew: WorkingCrewMember[] = memberRows
        .filter((m) => m.member_kind !== 'foreman')
        .map((m) => {
            const fullName = (m.full_name || m.phone_number).trim();
            return {
                id: m.id,
                fullName,
                firstName: fullName.split(/\s+/)[0] || fullName,
                language: m.language_preference === 'es' ? 'es' : 'en',
                memberKind: m.member_kind ?? null,
            };
        });

    let activeGoals: SiteGoalRow[] = [];
    let recentRevisions: SiteGoalRevisionRow[] = [];
    let openFollowups: SiteFollowupRow[] = [];

    if (await isSiteGoalsSchemaAvailable(sql)) {
        // Hard cap: <= 30 active goals per site (prioritize activeSiteId first)
        const rawGoals = await sql<SiteGoalRow[]>`
            SELECT *
            FROM site_goals
            WHERE node_id = ${nodeId}
              AND status IN ('open', 'in_progress', 'blocked')
              ${activeSiteId ? sql`ORDER BY CASE WHEN project_id = ${activeSiteId} THEN 0 ELSE 1 END, updated_at DESC, id DESC` : sql`ORDER BY updated_at DESC, id DESC`}
            LIMIT 60
        `;
        const perSiteCount = new Map<number, number>();
        activeGoals = rawGoals.filter((g) => {
            const count = perSiteCount.get(g.project_id) ?? 0;
            if (count >= 30) return false;
            perSiteCount.set(g.project_id, count + 1);
            return true;
        });

        try {
            recentRevisions = await sql<SiteGoalRevisionRow[]>`
                SELECT * FROM site_goal_revisions
                WHERE node_id = ${nodeId}
                ORDER BY created_at DESC, id DESC
                LIMIT 10
            `;
            openFollowups = await sql<SiteFollowupRow[]>`
                SELECT * FROM site_followups
                WHERE node_id = ${nodeId} AND status = 'scheduled'
                ORDER BY due_at ASC, id ASC
                LIMIT 20
            `;
        } catch {
            // Optional on legacy pre-0018 test DBs
        }
    }

    return {
        nodeId,
        timeZone,
        projects,
        activeGoals,
        recentRevisions,
        openFollowups,
        crew,
    };
}

const US_TZ_ALIASES: Array<{ re: RegExp; tz: string; label: string }> = [
    { re: /\b(?:pacific|pst|pdt|pac[ií]fico)\b/i, tz: 'America/Los_Angeles', label: 'Pacific' },
    { re: /\b(?:mountain|mst|mdt|monta[ñn]a)\b/i, tz: 'America/Denver', label: 'Mountain' },
    { re: /\b(?:arizona)\b/i, tz: 'America/Phoenix', label: 'Arizona' },
    { re: /\b(?:central|cst|cdt)\b/i, tz: 'America/Chicago', label: 'Central' },
    { re: /\b(?:eastern|est|edt|east\s+coast)\b/i, tz: 'America/New_York', label: 'Eastern' },
    { re: /\b(?:alaska|akst|akdt)\b/i, tz: 'America/Anchorage', label: 'Alaska' },
    { re: /\b(?:hawaii|hst)\b/i, tz: 'Pacific/Honolulu', label: 'Hawaii' },
];

/**
 * Parse natural chat updates for foreman EOD recap time or timezone override:
 * e.g. "Send my recap at 6 PM", "Turn off my recap", "I'm on Mountain time".
 */
export async function tryHandleRecapOrTimezonePreference(
    sql: Sql,
    foreman: { id: number; company_id: number; language_preference: string | null },
    text: string,
    now: Date,
): Promise<{ handled: false } | { handled: true; reply: string }> {
    const raw = text.trim();
    const es = foreman.language_preference === 'es';
    if (!raw || raw.length > 160 || foreman.id <= 0) return { handled: false };

    const wantsRecapOff = /^(?:turn\s+off|stop|disable|pause|apaga|desactiva)\s+(?:my\s+|the\s+|mi\s+)?(?:daily\s+|eod\s+)?(?:recap|summary|resumen)[.!]?$/i.test(raw);
    const wantsRecapOn = /^(?:turn\s+on|enable|start|activa|enciende)\s+(?:my\s+|the\s+|mi\s+)?(?:daily\s+|eod\s+)?(?:recap|summary|resumen)[.!]?$/i.test(raw);
    const recapTimeMatch = raw.match(
        /(?:send|move|change|set|env[ií]a|manda|cambia)?\s*(?:my\s+|mi\s+)?(?:daily\s+|eod\s+)?(?:recap|summary|resumen)\s+(?:at|to|for|a\s+las)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i,
    );
    const tzIanaMatch = raw.match(/(?:i'?m\s+on|switch\s+(?:me\s+)?to|use|my\s+timezone\s+is|timezone[:\s]+)\s*([A-Za-z_]+\/[A-Za-z_]+)/i);
    const tzAliasMatch = /(?:i'?m\s+on|switch\s+(?:me\s+)?to|use|my\s+timezone\s+is|estoy\s+en|hora\s+del)\b/i.test(raw)
        ? US_TZ_ALIASES.find((a) => a.re.test(raw))
        : undefined;

    if (!wantsRecapOff && !wantsRecapOn && !recapTimeMatch && !tzIanaMatch && !tzAliasMatch) {
        return { handled: false };
    }

    const [row] = await sql<{ member_tz: string | null; recap_time_local: string | null; recap_enabled: boolean | null; node_tz: string | null }[]>`
        SELECT m.timezone AS member_tz, m.recap_time_local, m.recap_enabled, n.timezone AS node_tz
        FROM members m
        JOIN nodes n ON n.id = m.company_id
        WHERE m.id = ${foreman.id} AND m.company_id = ${foreman.company_id}
        LIMIT 1
    `;
    if (!row) return { handled: false };

    let nextTz = row.member_tz;
    let tzDisplay: string | null = null;
    if (tzIanaMatch && isValidIanaTimeZone(tzIanaMatch[1])) {
        nextTz = tzIanaMatch[1].trim();
        tzDisplay = nextTz;
    } else if (tzAliasMatch) {
        nextTz = tzAliasMatch.tz;
        tzDisplay = tzAliasMatch.label;
    }

    let nextTime = row.recap_time_local || '17:00';
    let nextEnabled = Boolean(row.recap_enabled);

    if (wantsRecapOff) nextEnabled = false;
    if (wantsRecapOn) nextEnabled = true;

    if (recapTimeMatch) {
        let hour = Number(recapTimeMatch[1]);
        const minute = recapTimeMatch[2] ? Number(recapTimeMatch[2]) : 0;
        const ampm = recapTimeMatch[3]?.toLowerCase();
        if (ampm === 'pm' && hour < 12) hour += 12;
        if (ampm === 'am' && hour === 12) hour = 0;
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
            nextTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
            nextEnabled = true;
        }
    }

    const effectiveTz = resolveEffectiveTimeZone({ memberTz: nextTz, nodeTz: row.node_tz });
    const nextRecapAt = nextEnabled ? computeNextRecapAt(effectiveTz, nextTime, now) : null;

    await sql`
        UPDATE members
        SET timezone = ${nextTz},
            recap_enabled = ${nextEnabled},
            recap_time_local = ${nextTime},
            next_recap_at = ${nextRecapAt ? nextRecapAt.toISOString() : null}
        WHERE id = ${foreman.id} AND company_id = ${foreman.company_id}
    `;

    if (wantsRecapOff) {
        return {
            handled: true,
            reply: es
                ? 'Listo — apagué tu resumen diario.'
                : 'Done — turned off your daily recap.',
        };
    }

    const formattedTime = (() => {
        const [hh, mm] = nextTime.split(':').map(Number);
        const suffix = hh >= 12 ? 'PM' : 'AM';
        const h12 = hh % 12 === 0 ? 12 : hh % 12;
        return mm === 0 ? `${h12} ${suffix}` : `${h12}:${String(mm).padStart(2, '0')} ${suffix}`;
    })();

    if (tzDisplay && recapTimeMatch) {
        return {
            handled: true,
            reply: es
                ? `Listo — cambié tu zona a ${tzDisplay} y enviaré tu resumen diario a las ${formattedTime}.`
                : `Done — switched you to ${tzDisplay} time and set your daily recap for ${formattedTime}.`,
        };
    }
    if (tzDisplay) {
        return {
            handled: true,
            reply: es
                ? `Listo — cambié tu zona horaria a ${tzDisplay}.`
                : `Done — switched your timezone to ${tzDisplay} (${effectiveTz}).`,
        };
    }
    return {
        handled: true,
        reply: es
            ? `Listo — enviaré tu resumen diario a las ${formattedTime} (${effectiveTz}).`
            : `Done — I'll send your daily recap at ${formattedTime} (${effectiveTz}).`,
    };
}

/**
 * Parse simple follow-up time phrases like "after lunch", "at 2pm", "first thing tomorrow".
 */
export function resolveFollowupDueAt(phrase: string, timeZone: string, now: Date): Date {
    const today = zonedDayBounds(timeZone, now).label;
    const lower = phrase.toLowerCase();

    if (/\b(?:after\s+lunch|despu[eé]s\s+de\s+comer|despu[eé]s\s+del\s+almuerzo)\b/i.test(lower)) {
        const afterLunch = zonedLocalDateTime(timeZone, today, 13, 30);
        if (afterLunch.getTime() > now.getTime()) return afterLunch;
        return new Date(now.getTime() + 90 * 60_000);
    }

    if (/\b(?:first\s+thing\s+tomorrow|ma[ñn]ana\s+temprano|tomorrow\s+morning)\b/i.test(lower)) {
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
        const tomorrowLabel = zonedDayBounds(timeZone, tomorrow).label;
        return zonedLocalDateTime(timeZone, tomorrowLabel, 7, 30);
    }

    const atTime = lower.match(/\b(?:at|a\s+las)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
    if (atTime) {
        let hour = Number(atTime[1]);
        const minute = atTime[2] ? Number(atTime[2]) : 0;
        const ampm = atTime[3]?.toLowerCase();
        if (ampm === 'pm' && hour < 12) hour += 12;
        if (ampm === 'am' && hour === 12) hour = 0;
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
            const candidate = zonedLocalDateTime(timeZone, today, hour, minute);
            if (candidate.getTime() > now.getTime()) return candidate;
            const next = new Date(now.getTime() + 24 * 60 * 60_000);
            return zonedLocalDateTime(timeZone, zonedDayBounds(timeZone, next).label, hour, minute);
        }
    }

    return new Date(now.getTime() + 2 * 60 * 60_000);
}

function matchProjectsInUtterance(text: string, projects: WorkingProject[]): WorkingProject[] {
    const lower = text.toLowerCase();
    const exact: WorkingProject[] = [];
    for (const p of projects) {
        const candidates = [p.name, ...p.aliases].filter(Boolean);
        if (candidates.some((name) => {
            const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`\\b${escaped}\\b`, 'i').test(lower);
        })) {
            exact.push(p);
        }
    }
    if (exact.length > 0) return exact;

    // Prefix / first significant token match ("Hillsdale" -> "Hillsdale Mall Expansion")
    const prefixHits: WorkingProject[] = [];
    for (const p of projects) {
        const firstWord = p.name.split(/\s+/)[0]?.toLowerCase();
        if (firstWord && firstWord.length >= 3 && new RegExp(`\\b${firstWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) {
            prefixHits.push(p);
        }
    }
    return prefixHits;
}

function findCrewInUtterance(text: string, crew: WorkingCrewMember[]): WorkingCrewMember[] {
    const lower = text.toLowerCase();
    return crew.filter((m) => {
        const first = m.firstName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const full = m.fullName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return (full.length >= 3 && new RegExp(`\\b${full}\\b`, 'i').test(lower))
            || (first.length >= 3 && new RegExp(`\\b${first}\\b`, 'i').test(lower));
    });
}

function tokenizeSignificant(text: string): string[] {
    const stop = new Set([
        'the', 'a', 'an', 'on', 'at', 'in', 'to', 'for', 'of', 'by', 'and', 'or', 'with', 'this', 'next', 'that',
        'need', 'needs', 'should', 'must', 'have', 'get', 'finish', 'complete', 'done', 'all', 'work', 'we',
        'let', 'lets', 'focus', 'push', 'move', 'today', 'tomorrow', 'week', 'month', 'end', 'actually',
        'want', 'wants', 'another', 'extra', 'is', 'are', 'was', 'be', 'from', 'into', 'our', 'their', 'him', 'her',
        'el', 'la', 'los', 'las', 'en', 'de', 'del', 'para', 'por', 'con', 'que', 'una', 'uno', 'esta', 'este',
        'hoy', 'mañana', 'semana', 'mes', 'fin', 'hay', 'necesitamos', 'terminar', 'hacer', 'otro', 'otra',
    ]);
    return text
        .toLowerCase()
        .replace(/[^a-z0-9áéíóúñ\s-]/gi, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !stop.has(w));
}

function findBestMatchingGoal(text: string, goals: SiteGoalRow[]): SiteGoalRow | null {
    const key = normalizeGoalTitleKey(text);
    const tokens = tokenizeSignificant(text);
    if (goals.length === 0) return null;

    let best: { goal: SiteGoalRow; score: number } | null = null;
    for (const g of goals) {
        const gKey = normalizeGoalTitleKey(g.title);
        if (key && (key.includes(gKey) || gKey.includes(key)) && gKey.length >= 4) {
            const score = 10 + gKey.length / 100;
            if (!best || score > best.score) best = { goal: g, score };
            continue;
        }
        const gTokens = tokenizeSignificant(g.title);
        const overlap = tokens.filter((t) => gTokens.some((gt) => gt === t || (t.length >= 4 && gt.startsWith(t)) || (gt.length >= 4 && t.startsWith(gt)))).length;
        if (overlap > 0) {
            const score = overlap / Math.max(1, gTokens.length) + overlap * 0.25;
            if (!best || score > best.score) best = { goal: g, score };
        }
    }
    return best && best.score >= 0.6 ? best.goal : null;
}

function toDateLabel(value: unknown): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    const s = String(value).trim();
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
}

function cleanObjectiveTitle(sentence: string, site: WorkingProject | null): string {
    let t = sentence
        .trim()
        .replace(/^(?:we\s+need\s+to\s+|need\s+to\s+|let'?s\s+(?:focus\s+on\s+|get\s+)?|also\s+|necesitamos\s+|hay\s+que\s+)/i, '')
        .replace(/\b(?:by\s+month[\s-]*end|at\s+month[\s-]*end|this\s+month|this\s+week|today|tomorrow|next\s+\w+|by\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|para\s+fin\s+de\s+mes|esta\s+semana|hoy|ma[ñn]ana)\b/gi, '')
        .replace(/\b(?:done|completed|finished)\s*$/i, '')
        .replace(/[.!?,;\s]+$/g, '')
        .trim();

    if (site) {
        const names = [site.name, ...site.aliases, site.name.split(/\s+/)[0]].filter((s) => s && s.length >= 3);
        for (const n of names) {
            const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            t = t.replace(new RegExp(`\\s*(?:at|on|for|en|de)\\s+(?:the\\s+)?${esc}\\b`, 'i'), '').trim();
        }
    }
    t = t.replace(/\s{2,}/g, ' ').replace(/^[,\s-]+|[,\s-]+$/g, '').trim();
    if (!t) return sentence.trim().slice(0, 120);
    return t.charAt(0).toUpperCase() + t.slice(1);
}

function looksLikeParentObjective(parent: SiteGoalRow, childTitle: string): boolean {
    const pEnd = parent.target_window_end ?? parent.target_date ?? parent.due_date;
    if (!pEnd) return false;
    const pLower = parent.title.toLowerCase();
    const cLower = childTitle.toLowerCase();
    if (pLower === cLower) return false;
    // Broad phase/trade objective (e.g. "electrical", "framing", "plumbing") or month-end / week horizon
    if (parent.target_label && /month-end|this week/i.test(parent.target_label)) {
        return true;
    }
    return /\b(?:complete|all|finish|electrical|plumbing|framing|phase|floor|piso)\b/i.test(pLower);
}

/**
 * Ambient Correlator: interprets free-flowing foreman thoughts without rigid prefixes,
 * maintains the Living Plan graph silently, and enforces confirm-before-send authority.
 */
export async function correlateForemanThought(input: CorrelatorInput): Promise<CorrelatorResult> {
    const text = input.text.trim();
    const es = input.lang === 'es';
    if (!text) return { handled: false };

    // Skip questions and bare self-labor hour logs so QA and crew logging stay fast & clean.
    if (text.endsWith('?')) return { handled: false };
    if (/^\s*(?:\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas))\b/i.test(text)) return { handled: false };
    if (/^(?:ok|okay|yes|no|si|sí|thanks|gracias|undo|deshacer|hi|hello|hey|hola)\b[.!]*$/i.test(text)) {
        return { handled: false };
    }

    // Only engage when message carries planning, deadline, scope, blocker, pivot, or assignment cues.
    const isDeadlineShift = /\b(?:push|move|delay|slip|shift|bump|extend|recorrer|mover|atrasar)\b[\s\S]*\b(?:to|until|al|para|hasta)\s+(?:next\s+|this\s+|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|month[\s-]*end|lunes|martes|mi[eé]rcoles|jueves|viernes|ma[ñn]ana)/i.test(text);
    const isExtraScope = /\b(?:gc|client|owner|architect|cliente|due[ñn]o)\s+(?:wants|asked\s+for|added|needs|requested|quiere|pidi[oó]|agreg[oó])\b|\b(?:additional|extra|change\s+order|adicional(?:es)?)\s+\d+|\b(?:another|other)\s+\d+\s+\w+/i.test(text);
    const isBlocker = /\b(?:waiting\s+on|awaiting|blocked\s+by|stuck\s+on|delayed\s+by|no\s+delivery|esperando|bloqueado|falta\s+(?:material|entrega))\b/i.test(text);
    const isPivot = /\b(?:actually|instead|never\s*mind|change\s+of\s+plan|en\s+vez\s+de|mejor\s+que)\b[\s\S]*\b(?:help|move|switch|put|have|ayude|mueve|pon)\b/i.test(text);
    const isAmbientAssign = /\b(?:should|needs?\s+to|has\s+to|ought\s+to|debe|tiene\s+que|necesita)\s+(?:finish|complete|do|handle|work\s+on|wrap\s+up|fix|install|run|pull|terminar|hacer|arreglar|instalar)\b/i.test(text);
    const isPlanningThought = /\b(?:need\s+to\s+(?:finish|complete|get|wrap\s+up|do)|let'?s\s+(?:get|focus\s+on|finish|do|knock\s+out)|goal|milestone|by\s+month[\s-]*end|end\s+of\s+(?:the\s+)?month|this\s+week|next\s+week|necesitamos\s+terminar|hay\s+que\s+terminar|esta\s+semana|fin\s+de\s+mes)\b/i.test(text);

    if (!isDeadlineShift && !isExtraScope && !isBlocker && !isPivot && !isAmbientAssign && !isPlanningThought) {
        return { handled: false };
    }

    if (!(await isSiteGoalsSchemaAvailable(input.sql))) return { handled: false };

    const graph = await loadWorkingSiteGraph(input.sql, input.nodeId, input.memory?.activeSiteId ?? null);
    if (graph.projects.length === 0) return { handled: false };

    const matchedProjects = matchProjectsInUtterance(text, graph.projects);
    let site: WorkingProject | null = matchedProjects.length === 1
        ? matchedProjects[0]
        : (input.memory?.activeSiteId
            ? graph.projects.find((p) => p.id === input.memory!.activeSiteId) ?? null
            : (graph.projects.length === 1 ? graph.projects[0] : null));

    const effectiveTz = resolveEffectiveTimeZone({ projectTz: site?.timezone, nodeTz: graph.timeZone });
    const siteGoals = site ? graph.activeGoals.filter((g) => g.project_id === site!.id) : graph.activeGoals;
    const mentionedCrew = findCrewInUtterance(text, graph.crew);

    // If no site resolved directly, see if a uniquely matching active goal identifies the site!
    if (!site) {
        const matchAcrossAll = findBestMatchingGoal(text, graph.activeGoals);
        if (matchAcrossAll) {
            site = graph.projects.find((p) => p.id === matchAcrossAll.project_id) ?? null;
        }
    }

    // 1. Mid-day pivot / conflicting instruction ("Actually, have Carlos help David after lunch")
    if (isPivot && mentionedCrew.length >= 1) {
        const primaryWorker = mentionedCrew[0];
        const helperTarget = mentionedCrew.length >= 2 ? mentionedCrew[1] : null;
        const workerGoal = (site ? siteGoals : graph.activeGoals).find(
            (g) => g.assigned_member_id === primaryWorker.id && g.status !== 'completed',
        );
        if (workerGoal) {
            const siteObj = graph.projects.find((p) => p.id === workerGoal.project_id) ?? site;
            const pivot: PendingPivot = {
                workerId: primaryWorker.id,
                workerName: primaryWorker.fullName,
                helperTargetId: helperTarget?.id ?? null,
                helperTargetName: helperTarget?.fullName ?? null,
                existingGoalId: workerGoal.id,
                existingGoalTitle: workerGoal.title,
                projectId: workerGoal.project_id,
                projectName: siteObj?.name ?? 'the site',
                note: text,
                createdAt: input.now.toISOString(),
                expiresAt: new Date(input.now.getTime() + 60 * 60_000).toISOString(),
            };
            return {
                handled: true,
                reply: es
                    ? `Entendido. ¿${primaryWorker.firstName} ya terminó "${workerGoal.title}" o lo retoma mañana?`
                    : `Got it. Did ${primaryWorker.firstName} finish "${workerGoal.title}", or should they pick it back up tomorrow?`,
                memoryPatch: {
                    activeSiteId: workerGoal.project_id,
                    activeGoalIds: [workerGoal.id],
                    pendingPivot: pivot,
                },
                mutatedGoalIds: [],
            };
        }
    }

    // 2. Deadline shift ("We need to push the second floor to next Tuesday")
    if (isDeadlineShift) {
        const window = resolveTargetWindowFromPhrase(text, effectiveTz, input.now);
        const targetGoal = findBestMatchingGoal(text, siteGoals);
        if (targetGoal && (window.targetDate || window.targetWindowEnd)) {
            const oldLabel = targetGoal.target_label || targetGoal.target_window_end || targetGoal.target_date || targetGoal.due_date || 'unscheduled';
            const updated = await reviseSiteGoalDeadline(input.sql, {
                nodeId: input.nodeId,
                goalId: targetGoal.id,
                targetDate: window.targetDate,
                targetWindowStart: window.targetWindowStart,
                targetWindowEnd: window.targetWindowEnd,
                targetLabel: window.targetLabel,
                horizon: window.derivedHorizon,
                reason: text,
                sourceMessageId: input.sourceMessageId ?? null,
                sourceExcerpt: text,
                actorMemberId: input.foremanMemberId > 0 ? input.foremanMemberId : null,
                actorUserId: input.foremanMemberId < 0 ? -input.foremanMemberId : null,
            });
            const parentNote = targetGoal.parent_goal_id
                ? (() => {
                    const p = graph.activeGoals.find((g) => g.id === targetGoal.parent_goal_id);
                    if (!p) return '';
                    const pEnd = toDateLabel(p.target_window_end) ?? toDateLabel(p.target_date) ?? toDateLabel(p.due_date);
                    const newEnd = toDateLabel(window.targetDate) ?? toDateLabel(window.targetWindowEnd);
                    if (pEnd && newEnd && newEnd <= pEnd) {
                        return es
                            ? ` La meta "${p.title}" sigue dentro de plazo.`
                            : ` "${p.title}" (${p.target_label || pEnd}) is still intact.`;
                    }
                    if (pEnd && newEnd && newEnd > pEnd) {
                        return es
                            ? ` Ojo: esto puede impactar "${p.title}" (${pEnd}).`
                            : ` Heads up — that puts "${p.title}" (${pEnd}) at risk.`;
                    }
                    return '';
                })()
                : '';

            return {
                handled: true,
                reply: es
                    ? `Actualizado — "${updated.title}" pasó de ${oldLabel} a ${window.targetLabel || window.targetDate || window.targetWindowEnd}.${parentNote}`
                    : `Updated — "${updated.title}" moved from ${oldLabel} to ${window.targetLabel || window.targetDate || window.targetWindowEnd}.${parentNote}`,
                memoryPatch: {
                    activeSiteId: targetGoal.project_id,
                    activeGoalIds: [targetGoal.id],
                },
                mutatedGoalIds: [targetGoal.id],
            };
        }
    }

    // 3. Blocker recording ("Panel installation awaiting delivery")
    if (isBlocker && site) {
        const targetGoal = findBestMatchingGoal(text, siteGoals);
        if (targetGoal) {
            await input.sql`
                UPDATE site_goals
                SET status = 'blocked',
                    blocker_note = ${text.slice(0, 220)},
                    risk_level = 'blocked',
                    risk_reason = ${text.slice(0, 220)},
                    updated_at = now()
                WHERE id = ${targetGoal.id} AND node_id = ${input.nodeId}
            `;
            await recordGoalRevision(input.sql, {
                nodeId: input.nodeId,
                goalId: targetGoal.id,
                fieldChanged: 'status',
                oldValue: targetGoal.status,
                newValue: 'blocked',
                reason: text,
                sourceMessageId: input.sourceMessageId ?? null,
                sourceExcerpt: text,
                actorMemberId: input.foremanMemberId > 0 ? input.foremanMemberId : null,
                actorUserId: input.foremanMemberId < 0 ? -input.foremanMemberId : null,
            });
            if (targetGoal.parent_goal_id) {
                await propagateMilestoneRisk(input.sql, input.nodeId, targetGoal.parent_goal_id);
            }
            return {
                handled: true,
                reply: es
                    ? `Marqué "${targetGoal.title}" como bloqueada en ${site.name} y actualicé el riesgo del hito.`
                    : `Marked "${targetGoal.title}" as blocked at ${site.name} and updated milestone risk.`,
                memoryPatch: { activeSiteId: site.id, activeGoalIds: [targetGoal.id] },
                mutatedGoalIds: [targetGoal.id],
            };
        }
    }

    // 4. Extra scope / Change Order candidate ("GC wants another 12 outlets")
    if (isExtraScope && site) {
        const title = cleanObjectiveTitle(
            text.replace(/^(?:the\s+)?(?:gc|client|owner|architect|cliente|due[ñn]o)\s+(?:wants|asked\s+for|added|needs|requested|quiere|pidi[oó]|agreg[oó])\s*/i, ''),
            site,
        );
        const parentMilestone = siteGoals.find((g) => g.target_label && /this week|next week/i.test(g.target_label))
            ?? siteGoals.find((g) => looksLikeParentObjective(g, title))
            ?? null;
        const createdRes = await createSiteGoals(input.sql, {
            nodeId: input.nodeId,
            projectId: site.id,
            titles: [title],
            horizon: 'custom',
            parentGoalId: parentMilestone?.id ?? null,
            commitmentState: 'thought',
            scopeKind: 'change_order_candidate',
            source: 'whatsapp',
            sourceMessageId: input.sourceMessageId ?? null,
            createdByMemberId: input.foremanMemberId > 0 ? input.foremanMemberId : null,
            createdByUserId: input.foremanMemberId < 0 ? -input.foremanMemberId : null,
        });
        const goal = createdRes.all[0];
        if (createdRes.existing.length > 0 && createdRes.created.length === 0) {
            await flagSiteGoalScopeChange(input.sql, {
                nodeId: input.nodeId,
                goalId: goal.id,
                scopeKind: 'change_order_candidate',
                reason: text,
                sourceMessageId: input.sourceMessageId ?? null,
            });
        }
        return {
            handled: true,
            reply: es
                ? `Anotado en ${site.name} como alcance extra (posible cambio): "${goal.title}".`
                : `Noted under ${site.name} as extra scope (potential change order): "${goal.title}".`,
            memoryPatch: { activeSiteId: site.id, activeGoalIds: [goal.id] },
            mutatedGoalIds: [goal.id],
        };
    }

    // 5. Ambient worker assignment with Confirm-Before-Send ("Carlos should finish the rough-in today")
    if (isAmbientAssign && mentionedCrew.length === 1 && site) {
        const worker = mentionedCrew[0];
        const window = resolveTargetWindowFromPhrase(text, effectiveTz, input.now);
        const cleanedClause = text
            .replace(new RegExp(`^.*?\\b${worker.firstName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b\\s+(?:should|needs?\\s+to|has\\s+to|ought\\s+to|debe|tiene\\s+que|necesita)\\s+`, 'i'), '');
        const title = cleanObjectiveTitle(cleanedClause, site);

        // Pick best parent milestone automatically (prefer weekly/floor milestone over root)
        const weeklyParent = siteGoals.find((g) => g.parent_goal_id !== null && g.target_label && /week/i.test(g.target_label))
            ?? siteGoals.find((g) => g.target_label && /week/i.test(g.target_label))
            ?? siteGoals.find((g) => looksLikeParentObjective(g, title))
            ?? null;

        const createdRes = await createSiteGoals(input.sql, {
            nodeId: input.nodeId,
            projectId: site.id,
            titles: [title],
            horizon: window.derivedHorizon,
            parentGoalId: weeklyParent?.id ?? null,
            commitmentState: 'planned',
            targetDate: window.targetDate,
            targetWindowStart: window.targetWindowStart,
            targetWindowEnd: window.targetWindowEnd,
            targetLabel: window.targetLabel,
            assignedMemberId: worker.id,
            source: 'whatsapp',
            sourceMessageId: input.sourceMessageId ?? null,
            createdByMemberId: input.foremanMemberId > 0 ? input.foremanMemberId : null,
            createdByUserId: input.foremanMemberId < 0 ? -input.foremanMemberId : null,
        });
        const goal = createdRes.all[0];
        if (createdRes.existing.length > 0 && createdRes.created.length === 0) {
            await reassignSiteGoalWorker(input.sql, {
                nodeId: input.nodeId,
                goalId: goal.id,
                assignedMemberId: worker.id,
                reason: text,
                sourceMessageId: input.sourceMessageId ?? null,
            });
        }

        const outreach: PendingOutreach = {
            goalId: goal.id,
            goalTitle: goal.title,
            projectId: site.id,
            projectName: site.name,
            workerId: worker.id,
            workerName: worker.fullName,
            question: `${goal.title} at ${site.name}${window.targetLabel ? ` (${window.targetLabel.toLowerCase()})` : ''}.`,
            createdAt: input.now.toISOString(),
            expiresAt: new Date(input.now.getTime() + 2 * 60 * 60_000).toISOString(),
        };

        const whereLabel = weeklyParent
            ? `${site.name}'s "${weeklyParent.title}"`
            : site.name;

        return {
            handled: true,
            reply: createdRes.created.length === 0
                ? (es
                    ? `Ya lo estaba siguiendo en ${whereLabel}. ¿Quieres que le avise a ${worker.firstName}?`
                    : `Already tracking that under ${whereLabel}. Want me to tell ${worker.firstName}?`)
                : (es
                    ? `Agregado a ${whereLabel}. ¿Quieres que le avise a ${worker.firstName}?`
                    : `Added to ${whereLabel}. Want me to tell ${worker.firstName}?`),
            memoryPatch: {
                activeSiteId: site.id,
                activeGoalIds: [goal.id],
                pendingOutreach: outreach,
            },
            mutatedGoalIds: [goal.id],
        };
    }

    // 6. Free-flowing multi-sentence or single planning objective (Monday / Tuesday style)
    if (isPlanningThought) {
        // Ambiguous site: multiple plausible matches or zero active/named site
        const isProvisional = !site;
        const resolvedSite = site ?? graph.projects[0];
        if (!site && graph.projects.length > 1) {
            // Do not silently write to the wrong site when completely ambiguous
            const names = graph.projects.slice(0, 4).map((p) => p.name).join(', ');
            return {
                handled: true,
                reply: es
                    ? `¿Para qué obra es esto? Tengo: ${names}.`
                    : `Which site is that for? I have: ${names}.`,
                memoryPatch: {},
                mutatedGoalIds: [],
            };
        }

        const sentences = text
            .split(/(?<=[.!?])\s+|\n+/)
            .map((s) => s.trim())
            .filter((s) => s.length >= 4);

        const createdSummaries: string[] = [];
        const mutatedIds: number[] = [];
        let lastCreatedParentId: number | null = null;
        let existingCount = 0;

        for (let i = 0; i < sentences.length; i += 1) {
            const s = sentences[i];
            const window = resolveTargetWindowFromPhrase(s, effectiveTz, input.now);
            const title = cleanObjectiveTitle(s, resolvedSite);

            // Auto-link second sentence under first sentence (or under existing broader active goal on the site)
            let parentId: number | null = null;
            if (i > 0 && lastCreatedParentId) {
                parentId = lastCreatedParentId;
            } else {
                const candidateParent = siteGoals.find((g) => looksLikeParentObjective(g, title));
                if (candidateParent && normalizeGoalTitleKey(candidateParent.title) !== normalizeGoalTitleKey(title)) {
                    parentId = candidateParent.id;
                }
            }

            const res = await createSiteGoals(input.sql, {
                nodeId: input.nodeId,
                projectId: resolvedSite.id,
                titles: [title],
                horizon: window.derivedHorizon,
                parentGoalId: parentId,
                commitmentState: isProvisional ? 'provisional' : 'planned',
                isProvisional,
                targetDate: window.targetDate,
                targetWindowStart: window.targetWindowStart,
                targetWindowEnd: window.targetWindowEnd,
                targetLabel: window.targetLabel,
                source: 'whatsapp',
                sourceMessageId: input.sourceMessageId ?? null,
                createdByMemberId: input.foremanMemberId > 0 ? input.foremanMemberId : null,
                createdByUserId: input.foremanMemberId < 0 ? -input.foremanMemberId : null,
            });
            const g = res.all[0];
            if (g) {
                mutatedIds.push(g.id);
                if (i === 0) lastCreatedParentId = g.id;
                if (res.existing.length > 0 && res.created.length === 0) {
                    existingCount += 1;
                } else {
                    const labelPart = window.targetLabel ? ` (${window.targetLabel.toLowerCase()})` : '';
                    createdSummaries.push(`${g.title}${labelPart}`);
                }
                if (parentId && res.created.length > 0 && g.parent_goal_id !== parentId) {
                    await linkSiteGoalParent(input.sql, {
                        nodeId: input.nodeId,
                        goalId: g.id,
                        parentGoalId: parentId,
                        reason: 'Auto-linked from planning note',
                        sourceMessageId: input.sourceMessageId ?? null,
                    }).catch(() => {});
                }
            }
        }

        if (createdSummaries.length === 0 && existingCount > 0) {
            return {
                handled: true,
                reply: es
                    ? `Ya lo estaba siguiendo en ${resolvedSite.name}.`
                    : `Already tracking that at ${resolvedSite.name}.`,
                memoryPatch: { activeSiteId: resolvedSite.id, activeGoalIds: mutatedIds },
                mutatedGoalIds: mutatedIds,
            };
        }

        return {
            handled: true,
            reply: es
                ? `Anotado en ${resolvedSite.name}: ${createdSummaries.join(', ')}.`
                : `Got it. ${resolvedSite.name}: ${createdSummaries.join(', ')}.`,
            memoryPatch: {
                activeSiteId: resolvedSite.id,
                activeGoalIds: mutatedIds,
            },
            mutatedGoalIds: mutatedIds,
        };
    }

    return { handled: false };
}
