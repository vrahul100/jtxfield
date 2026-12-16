import type { Sql } from 'postgres';
import { listConstructionProjectCoordinators } from '../../harness/constructionScopes.js';
import { matchProjectInText, type CrewProjectInfo } from '../../harness/crew.js';
import { matchProjectWithJev } from '../../harness/jevOpenRouter.js';
import { PostgresHarnessStorage } from '../../harness/postgres.js';
import { isHarnessNodeEnabled } from '../../harness/rollout.js';
import type { CoordinationGoal, HarnessStorage } from '../../harness/storage.js';
import type { OutboundIntent } from '../../harness/types.js';
import {
    createSiteGoals,
    findSiteGoalByIdOrTitle,
    getUnlinkedSiteWorkSummaries,
    isSiteGoalsSchemaAvailable,
    listSiteGoalsWithRollups,
    updateSiteGoalStatus,
} from '../siteGoals.js';
import {
    buildForemanPortfolio,
    type CoordinatorPlanInstruction,
    reconcileProjectGoals,
} from './coordinator.js';
import { collapseAuthoritativeEvidence, type ConstructionConfig } from './evaluators.js';
import type { ForemanActor } from './handle.js';
import { isQuietHours, zonedDayBounds, zonedHourMinute, zonedPlanningPeriod } from './time.js';
import { canReceiveHoursReminder } from '../crewActivity.js';

const CHECKIN_TTL_MS = 8 * 60 * 60 * 1000;

export interface ForemanProjectRef {
    scopeRef: string;
    projectName: string;
}

export interface GoalTurnOptions {
    storage?: HarnessStorage;
    timeZone?: string;
    projects?: readonly ForemanProjectRef[];
    defaultScopeRef?: string;
    crewIds?: readonly number[];
    leadId?: number;
    memberNames?: Readonly<Record<number, string>>;
    config?: ConstructionConfig;
}

export type ForemanGoalTurnOptions = GoalTurnOptions;

export interface ForemanCheckinsOptions {
    storage?: HarnessStorage;
    config?: ConstructionConfig;
}

export type ParsedGoalCommand =
    | { kind: 'view' }
    | { kind: 'done'; id: string }
    | { kind: 'done_query'; query: string }
    | { kind: 'reopen'; query: string }
    | { kind: 'cancel'; id: string }
    | { kind: 'cancel_query'; query: string }
    | { kind: 'plan'; weekly: boolean; objective: string };

export function planningPrompt(es: boolean) {
    return es
        ? '¿Qué quieres lograr hoy o esta semana? Responde “Hoy: …” o dime qué necesitas hacer en cada obra. Envía “metas” para ver el avance.'
        : 'What do you want the crew to get done today or this week? Say e.g. “At Westside, dig north trench and fix back gate” or “Today: …”. Send “goals” for progress.';
}

export function parseGoalCommand(text: string): ParsedGoalCommand | null {
    const raw = text.trim();
    if (/^(?:my goals|goals|site asks|asks|projects|mis metas|metas|proyectos|where do things stand|how do things stand)[?!.]?$/i.test(raw)) {
        return { kind: 'view' };
    }
    const done = raw.match(/^(?:goal done|meta cumplida)\s+(?:number\s+|no\.?\s*)?#?(\d+)[.!?]?$/i);
    if (done) return { kind: 'done', id: done[1] };

    const doneByTitle =
        raw.match(/^(?:goal\s+done|mark\s+goal\s+done|complete\s+goal|meta\s+cumplida|cerrar\s+meta)\s+["“]?([^"”.!?]{2,100})["”]?[.!?]*$/i)
        ?? raw.match(/^(?:mark|set)\s+["“]?([^"”.!?]{2,80}?)["”]?\s+(?:goal\s+|ask\s+)?(?:as\s+)?(?:done|complete|completed)[.!?]*$/i);
    if (doneByTitle) {
        const q = doneByTitle[1].trim();
        if (/^#?\d+$/.test(q)) return { kind: 'done', id: q.replace(/^#/, '') };
        return { kind: 'done_query', query: q };
    }

    const reopen = raw.match(/^(?:reopen\s+goal|goal\s+reopen|reopen\s+ask|reopen|reabrir\s+meta|reabrir)\s+(?:number\s+|no\.?\s*)?["“]?([^"”.!?]{1,100})["”]?[.!?]*$/i);
    if (reopen) {
        return { kind: 'reopen', query: reopen[1].trim() };
    }

    const cancel = raw.match(/^(?:cancel goal|goal cancel|cancelar meta)\s+(?:number\s+|no\.?\s*)?#?(\d+)[.!?]?$/i);
    if (cancel) return { kind: 'cancel', id: cancel[1] };

    const cancelByTitle = raw.match(/^(?:cancel\s+goal|goal\s+cancel|drop\s+goal|cancel\s+ask|cancelar\s+meta)\s+["“]?([^"”.!?]{2,100})["”]?[.!?]*$/i);
    if (cancelByTitle) {
        const q = cancelByTitle[1].trim();
        if (/^#?\d+$/.test(q)) return { kind: 'cancel', id: q.replace(/^#/, '') };
        return { kind: 'cancel_query', query: q };
    }

    // Typed punctuation ("Today: ...", "This week - ...", "Goal: ...", "Site ask: ...")
    const explicitPlan = raw.match(/^(today|this week|hoy|esta semana|goal|new goal|site ask|ask|meta|nueva meta)\s*[:—-]\s*(\S[\s\S]*)$/i);
    if (explicitPlan) {
        return { kind: 'plan', weekly: /week|semana/i.test(explicitPlan[1]), objective: explicitPlan[2].trim() };
    }

    // Fluid natural Boss directives starting with "Goal for <site>: ..." or "At/On <site>, get/finish/fix/dig..."
    const fluidSiteDirective = raw.match(
        /^(?:(?:new\s+)?(?:goal|site\s+ask|meta)\s+(?:for|on|at|para|en)\s+[^:,\n]{2,45}\s*[:—,-]\s*|(?:at|on|for|en)\s+[A-Z0-9][\w\s.-]{1,35}?[,:]\s+(?:today\s+|this\s+week\s+)?(?=(?:get|finish|complete|wrap\s+up|fix|repair|dig|trench|pull|wire|hang|install|frame|pour|patch|paint|clean|clear|make\s+sure|we\s+need|need\s+to|have\s+the\s+crew|termina|arregla|excava|instala|limpia|hay\s+que|necesitamos)\b))(\S[\s\S]*)$/i,
    );
    if (fluidSiteDirective) {
        const fullText = raw.replace(/[.!]+$/, '').trim();
        const isQuestion = /\?$/.test(raw);
        const hasOwnHours = /\b\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(raw);
        if (!isQuestion && !hasOwnHours) {
            return {
                kind: 'plan',
                weekly: /\b(?:this\s+week|by\s+friday|esta\s+semana|viernes)\b/i.test(raw),
                objective: fullText,
            };
        }
    }

    const spokenPlan = raw.match(/^(today|this week|hoy|esta semana)(?:,\s*|\s+)(\S[\s\S]*)$/i);
    if (spokenPlan) {
        const objective = spokenPlan[2].trim();
        const isQuestion = /\?$/.test(objective)
            || /^(?:who|what|where|when|how|which|did|does|do|is|are|was|were|can|could|qui[eé]n|qu[eé]|d[oó]nde|cu[aá]ndo|c[oó]mo|cu[aá]nt)/i.test(objective);
        const isOwnHoursLog = /^\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(objective)
            || /^(?:i\s+(?:worked|did|logged|spent)|trabaj[eé]|hice)\b/i.test(objective);
        if (!isQuestion && !isOwnHoursLog && objective.split(/\s+/).length >= 2) {
            return { kind: 'plan', weekly: /week|semana/i.test(spokenPlan[1]), objective: objective.replace(/[.!]+$/, '').trim() };
        }
    }
    return null;
}

async function resolveTimeZone(sql: Sql, nodeId: number, explicitTimeZone?: string): Promise<string> {
    if (explicitTimeZone) return explicitTimeZone;
    try {
        const [node] = await sql`SELECT timezone FROM nodes WHERE id = ${nodeId}`;
        return (node?.timezone as string) || 'UTC';
    } catch {
        return 'UTC';
    }
}

async function resolveSupervisedProjects(
    sql: Sql,
    nodeId: number,
    foremanId: number,
    explicitProjects?: readonly ForemanProjectRef[],
): Promise<ForemanProjectRef[]> {
    if (explicitProjects && explicitProjects.length > 0) {
        return [...explicitProjects];
    }
    const rows = await sql<{ id: number; name: string }[]>`
        SELECT id, name FROM projects
        WHERE node_id = ${nodeId} AND is_active AND NOT is_inbox
        ORDER BY id
    `;
    return rows.map(r => ({ scopeRef: String(r.id), projectName: r.name }));
}

async function resolveNodeCrew(
    sql: Sql,
    boss: ForemanActor,
    explicitCrewIds?: readonly number[],
    explicitMemberNames?: Readonly<Record<number, string>>,
    siteRef?: string,
): Promise<{ crewIds: number[]; leadId: number | undefined; memberNames: Record<number, string> }> {
    const memberNames: Record<number, string> = { ...(explicitMemberNames ?? {}) };
    if (explicitCrewIds) {
        return { crewIds: [...explicitCrewIds], leadId: explicitCrewIds[0], memberNames };
    }
    try {
        const rows = await sql<{
            id: number;
            full_name: string | null;
            role?: string | null;
            member_kind?: string | null;
        }[]>`
            SELECT id, full_name, role, member_kind
            FROM members
            WHERE company_id = ${boss.company_id} AND status = 'active' AND id <> ${boss.id}
              AND (
                  ${siteRef ?? null}::text IS NULL
                  OR id IN (SELECT member_id FROM worker_site_activity WHERE today AND site_id::text = ${siteRef ?? null})
              )
        `;
        for (const r of rows) {
            if (r.full_name) memberNames[r.id] = r.full_name;
        }
        const pool = rows.filter(r => r.member_kind !== 'foreman');
        const leadRow = pool.find(r => /lead|foreman|supervisor/i.test(String(r.role ?? ''))) ?? pool[0];
        return {
            crewIds: pool.map(r => r.id),
            leadId: leadRow?.id,
            memberNames,
        };
    } catch {
        return { crewIds: [], leadId: undefined, memberNames };
    }
}

function matchProjectForObjective(objective: string, projects: readonly ForemanProjectRef[], defaultScopeRef?: string): ForemanProjectRef {
    const lower = objective.toLowerCase();
    for (const p of projects) {
        if (p.projectName && lower.includes(p.projectName.toLowerCase())) {
            return p;
        }
    }
    if (defaultScopeRef) {
        const found = projects.find(p => p.scopeRef === defaultScopeRef);
        if (found) return found;
    }
    return projects[0] ?? { scopeRef: defaultScopeRef ?? 'general', projectName: 'General' };
}

function extractSourceSid(goal: CoordinationGoal): string | null {
    if (goal.completionRule && typeof goal.completionRule === 'object' && !Array.isArray(goal.completionRule)) {
        const sid = (goal.completionRule as Record<string, unknown>).sourceSid;
        if (typeof sid === 'string' && sid) return sid;
    }
    return null;
}

function extractPlanKey(goal: CoordinationGoal): string {
    if (goal.completionRule && typeof goal.completionRule === 'object' && !Array.isArray(goal.completionRule)) {
        const key = (goal.completionRule as Record<string, unknown>).planKey;
        if (typeof key === 'string' && key) return key;
    }
    return String(goal.id);
}

async function projectDigest(sql: Sql, boss: ForemanActor, day: string, zone: string) {
    const rows = await sql`
        SELECT p.name, COUNT(t.id)::int AS reports, COALESCE(SUM(t.time), 0) AS hours
        FROM projects p LEFT JOIN txns t ON t.project_id = p.id AND t.company_id = p.node_id
          AND t.created_at >= (${day}::date::timestamp AT TIME ZONE ${zone})
          AND t.created_at < ((${day}::date + 1)::timestamp AT TIME ZONE ${zone})
        WHERE p.node_id = ${boss.company_id} AND p.is_active AND NOT p.is_inbox
        GROUP BY p.id, p.name ORDER BY p.name
    `;
    return rows.map(p => `${p.name}: ${p.hours}h (${p.reports})`).join('\n');
}

function escapeRegexLiteral(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripSiteReferenceFromObjective(
    rawObjective: string,
    project: { name: string; aliases?: readonly string[] },
): string {
    let text = rawObjective.trim();
    const candidates = [project.name, ...(project.aliases ?? [])]
        .filter(Boolean)
        .flatMap((n) => {
            const parts = n.trim().split(/\s+/);
            // Include full name and distinctive leading token (e.g. "Westside" for "Westside Mall Expansion")
            return parts.length > 1 && parts[0].length >= 3 ? [n.trim(), parts[0]] : [n.trim()];
        })
        .sort((a, b) => b.length - a.length);

    for (const cand of candidates) {
        const esc = escapeRegexLiteral(cand);
        const leadingRe = new RegExp(
            `^(?:(?:new\\s+)?(?:goal|site\\s+ask|ask|meta)\\s+(?:for|on|at|para|en)\\s+${esc}\\s*(?:project|site|obra)?\\s*[:—,-]?\\s*|(?:at|on|for|in|en|para)\\s+${esc}\\s*(?:project|site|obra)?\\s*(?:[,:—-]|\\s+(?=(?:today|this\\s+week|get|finish|fix|dig|pull|hang|install|clean|clear|make\\s+sure|we\\s+need|need\\s+to)))\\s*(?:today\\s*[:,-]?\\s*|this\\s+week\\s*[:,-]?\\s*)?)`,
            'i',
        );
        if (leadingRe.test(text)) {
            const stripped = text.replace(leadingRe, '').trim();
            if (stripped.length >= 3) {
                text = stripped;
                break;
            }
        }
    }

    for (const cand of candidates) {
        const esc = escapeRegexLiteral(cand);
        const trailingRe = new RegExp(`\\s+(?:at|on|for|in|en)\\s+${esc}(?:\\s+(?:project|site|obra))?[.!\\s]*$`, 'i');
        if (trailingRe.test(text)) {
            const stripped = text.replace(trailingRe, '').trim();
            if (stripped.split(/\s+/).length >= 2) {
                text = stripped;
                break;
            }
        }
    }

    return text;
}

async function handleFluidSiteGoalTurn(
    sql: Sql,
    boss: ForemanActor,
    cmd: ParsedGoalCommand,
    now: Date,
    zone: string,
    sid?: string | null,
    options?: GoalTurnOptions,
): Promise<string | null> {
    const es = boss.language_preference === 'es';
    const { label, start } = zonedDayBounds(zone, now);

    const projectRows = await sql<{
        id: number;
        name: string;
        aliases: string[] | null;
        address: string | null;
    }[]>`
        SELECT id, name, aliases, address
        FROM projects
        WHERE node_id = ${boss.company_id}
          AND is_active = true
          AND NOT is_inbox
        ORDER BY id ASC
    `;

    if (projectRows.length === 0) {
        return es ? 'No hay obras activas configuradas.' : 'No active sites configured yet.';
    }

    const crewProjects: CrewProjectInfo[] = projectRows.map((p) => ({
        scopeRef: String(p.id),
        name: p.name,
        aliases: Array.isArray(p.aliases) ? p.aliases : [],
    }));

    if (cmd.kind === 'plan') {
        let matched = matchProjectInText(cmd.objective, crewProjects);
        if (!matched && crewProjects.length > 1) {
            const jevPick = await matchProjectWithJev({
                nodeId: boss.company_id,
                text: cmd.objective,
                language: es ? 'es' : 'en',
                projects: projectRows.map((p) => ({
                    scopeRef: String(p.id),
                    name: p.name,
                    aliases: Array.isArray(p.aliases) ? p.aliases : [],
                    address: p.address,
                })),
            }).catch(() => null);
            if (jevPick) {
                matched = crewProjects.find((p) => p.scopeRef === jevPick.scopeRef) ?? null;
            }
        }
        if (!matched && options?.defaultScopeRef) {
            matched = crewProjects.find((p) => p.scopeRef === options.defaultScopeRef) ?? null;
        }
        if (!matched && crewProjects.length === 1) {
            matched = crewProjects[0];
        }

        if (!matched) {
            const names = crewProjects.map((p) => p.name).join(', ');
            return es
                ? `¿Para qué obra? Incluye el nombre de la obra (${names}).`
                : `Which site is that for? Include the site name (${names}).`;
        }

        const projectId = Number(matched.scopeRef);
        const cleanedObjective = stripSiteReferenceFromObjective(cmd.objective, matched);
        const periodInfo = zonedPlanningPeriod(zone, now, cmd.weekly);

        const { created, existing, all } = await createSiteGoals(sql, {
            nodeId: boss.company_id,
            projectId,
            objectiveText: cleanedObjective,
            horizon: cmd.weekly ? 'week' : 'today',
            dueDate: periodInfo.endsOn,
            createdByMemberId: boss.id > 0 ? boss.id : null,
            source: boss.id > 0 ? 'whatsapp' : 'web_chat',
            sourceMessageId: sid ?? null,
        });

        if (all.length === 0) {
            return planningPrompt(es);
        }

        if (created.length === 0 && existing.length > 0) {
            const titles = existing.map((g) => `"${g.title}"`).join(', ');
            return es
                ? `🎯 Ya estoy siguiendo en ${matched.name}: ${titles}.`
                : `🎯 Already tracking on ${matched.name}: ${titles}.`;
        }

        if (all.length === 1) {
            const g = all[0];
            return es
                ? `🎯 Anotado para ${matched.name}: "${g.title}" (#${g.id}). Vincularé los reportes del equipo automáticamente.`
                : `🎯 Noted for ${matched.name}: "${g.title}" (#${g.id}). I'll tie incoming crew updates to it automatically.`;
        }

        const bullets = all.map((g) => `• ${g.title} (#${g.id})`).join('\n');
        return es
            ? `🎯 Siguiendo ${all.length} metas en ${matched.name}:\n${bullets}\nVincularé los reportes del equipo automáticamente.`
            : `🎯 Tracking ${all.length} asks on ${matched.name}:\n${bullets}\nI'll tie incoming crew updates to them automatically.`;
    }

    if (cmd.kind === 'done' || cmd.kind === 'done_query') {
        const query = cmd.kind === 'done' ? `#${cmd.id}` : cmd.query;
        const found = await findSiteGoalByIdOrTitle(sql, boss.company_id, query, { includeCompleted: true });
        if (!found) {
            if (cmd.kind === 'done') return null; // Fall back to legacy coordination_goals if numeric ID wasn't in site_goals
            return es ? `No encontré la meta "${query}".` : `Couldn't find an active ask matching "${query}".`;
        }
        await updateSiteGoalStatus(sql, {
            nodeId: boss.company_id,
            goalId: found.id,
            status: 'completed',
            actorMemberId: boss.id > 0 ? boss.id : null,
        });
        return es
            ? `✅ Meta cumplida: "${found.title}" (#${found.id}).`
            : `✅ Marked done: "${found.title}" (#${found.id}).`;
    }

    if (cmd.kind === 'reopen') {
        const found = await findSiteGoalByIdOrTitle(sql, boss.company_id, cmd.query, { includeCompleted: true });
        if (!found) {
            return es ? `No encontré la meta "${cmd.query}".` : `Couldn't find an ask matching "${cmd.query}".`;
        }
        await updateSiteGoalStatus(sql, {
            nodeId: boss.company_id,
            goalId: found.id,
            status: 'open',
            actorMemberId: boss.id > 0 ? boss.id : null,
        });
        return es
            ? `🔄 Meta reabierta: "${found.title}" (#${found.id}).`
            : `🔄 Reopened: "${found.title}" (#${found.id}).`;
    }

    if (cmd.kind === 'cancel' || cmd.kind === 'cancel_query') {
        const query = cmd.kind === 'cancel' ? `#${cmd.id}` : cmd.query;
        const found = await findSiteGoalByIdOrTitle(sql, boss.company_id, query, { includeCompleted: false });
        if (!found) {
            if (cmd.kind === 'cancel') return null;
            return es ? `No encontré la meta "${query}".` : `Couldn't find an active ask matching "${query}".`;
        }
        await updateSiteGoalStatus(sql, {
            nodeId: boss.company_id,
            goalId: found.id,
            status: 'cancelled',
            actorMemberId: boss.id > 0 ? boss.id : null,
        });
        return es
            ? `Meta cancelada: "${found.title}" (#${found.id}).`
            : `Cancelled ask: "${found.title}" (#${found.id}).`;
    }

    // cmd.kind === 'view'
    const [goals, unlinked, digestText] = await Promise.all([
        listSiteGoalsWithRollups(sql, {
            nodeId: boss.company_id,
            includeCompletedSinceHours: 24,
        }),
        getUnlinkedSiteWorkSummaries(sql, boss.company_id, {
            sinceIso: start.toISOString(),
        }),
        projectDigest(sql, boss, label, zone).catch(() => ''),
    ]);

    if (goals.length === 0) {
        return [
            es ? 'Proyectos · horas y reportes de hoy' : 'Projects · crew hours and report counts today',
            digestText || projectRows.map((p) => `${p.name}: 0h (0)`).join('\n'),
            es
                ? 'Sin metas activas. Di p. ej. "En Westside, excavar zanja norte y arreglar puerta".'
                : 'No active site asks. Say e.g. "At Westside, dig north trench and fix back gate".',
        ].filter(Boolean).join('\n');
    }

    const lines: string[] = [];
    for (const proj of projectRows) {
        const siteGoals = goals.filter((g) => g.project_id === proj.id);
        const siteUnlinked = unlinked.find((u) => u.project_id === proj.id);
        if (siteGoals.length === 0 && !siteUnlinked) continue;

        lines.push(`📍 ${proj.name}`);
        for (const g of siteGoals) {
            const hrs = g.total_hours > 0 ? `${g.total_hours}h` : '0h';
            const logsLabel = g.ticket_count === 1 ? '1 log' : `${g.ticket_count} logs`;
            if (g.status === 'completed') {
                const who = g.completed_by_worker_name || g.latest_worker_name;
                const detail = [who, g.total_hours > 0 ? hrs : null, g.latest_bucket_id ? `#${g.latest_bucket_id}` : null]
                    .filter(Boolean)
                    .join(' · ');
                lines.push(`• ✅ ${g.title} — ${es ? 'Listo' : 'Done'}${detail ? ` (${detail})` : ''}`);
            } else if (g.status === 'blocked') {
                const quote = g.blocker_note ? `: "${g.blocker_note}"` : '';
                lines.push(`• ⚠️ ${g.title} — ${es ? 'Bloqueado' : 'Blocked'} (${hrs})${quote}`);
            } else if (g.status === 'in_progress' || g.ticket_count > 0) {
                const snippet = g.latest_summary ? ` — "${g.latest_summary.slice(0, 60)}"` : '';
                lines.push(`• 🔄 ${g.title} — ${es ? 'En curso' : 'In progress'} (${hrs} · ${logsLabel})${snippet}`);
            } else {
                lines.push(`• ⏳ ${g.title} — ${es ? 'Sin actividad aún' : 'No logs yet'}`);
            }
        }
        if (siteUnlinked && siteUnlinked.ticket_count > 0) {
            lines.push(
                es
                    ? `• ➕ Otro trabajo en obra: ${siteUnlinked.total_hours}h en ${siteUnlinked.ticket_count} reporte(s)`
                    : `• ➕ Other site work: ${siteUnlinked.total_hours}h across ${siteUnlinked.ticket_count} log(s)`,
            );
        }
    }

    return lines.join('\n');
}

async function canonicalGoalTurn(
    sql: Sql,
    storage: HarnessStorage,
    boss: ForemanActor,
    cmd: ParsedGoalCommand,
    now: Date,
    sid?: string | null,
    options?: GoalTurnOptions,
): Promise<string> {
    const es = boss.language_preference === 'es';
    const zone = await resolveTimeZone(sql, boss.company_id, options?.timeZone);

    // When connected to real PostgreSQL with `site_goals` (not an isolated in-memory storage unit test),
    // run the fluid site-scoped Office Manager goal ledger.
    const useFluidLedger =
        (!options?.storage || options.storage instanceof PostgresHarnessStorage)
        && (await isSiteGoalsSchemaAvailable(sql));

    if (useFluidLedger) {
        const fluidReply = await handleFluidSiteGoalTurn(sql, boss, cmd, now, zone, sid, options);
        if (fluidReply !== null) {
            return fluidReply;
        }
    }

    const { label } = zonedDayBounds(zone, now);
    const projects = await resolveSupervisedProjects(sql, boss.company_id, boss.id, options?.projects);
    if (!projects.length) return es ? 'No tienes obras asignadas.' : 'You have no assigned sites.';
    const { memberNames } = await resolveNodeCrew(sql, boss, options?.crewIds, options?.memberNames);
    const tenant = { nodeId: boss.company_id, packId: 'construction' as const };

    const allGoalsWithProject: { goal: CoordinationGoal; project: ForemanProjectRef }[] = [];
    for (const p of projects) {
        const goals = await storage.listGoals({
            ...tenant,
            coordinatorId: boss.id,
            scopeKind: 'project',
            scopeRef: p.scopeRef,
        });
        for (const g of goals) {
            allGoalsWithProject.push({ goal: g, project: p });
        }
    }

    if (cmd.kind === 'plan') {
        if (sid) {
            const existing = allGoalsWithProject.find(entry => extractSourceSid(entry.goal) === sid);
            if (existing) {
                return es
                    ? `Meta #${existing.goal.id} hasta ${existing.goal.period.endsOn}. Para cerrar: meta cumplida ${existing.goal.id}.`
                    : `Tracking goal #${existing.goal.id} through ${existing.goal.period.endsOn}. I'll check crew reports. To close it, reply “goal done ${existing.goal.id}”.`;
            }
        }

        if (projects.length > 1 && !options?.defaultScopeRef &&
            projects.filter(p => cmd.objective.toLowerCase().includes(p.projectName.toLowerCase())).length !== 1) {
            return (es ? '¿Para qué obra? Repite la meta con el nombre: ' : 'Which site? Repeat the goal with its name: ')
                + projects.map(p => p.projectName).join(', ');
        }
        const targetProject = matchProjectForObjective(cmd.objective, projects, options?.defaultScopeRef);
        const siteCrew = await resolveNodeCrew(sql, boss, options?.crewIds, options?.memberNames, targetProject.scopeRef);
        const maxId = allGoalsWithProject.reduce((max, item) => Math.max(max, item.goal.id), 0);
        const nextId = maxId + 1;
        const periodInfo = zonedPlanningPeriod(zone, now, cmd.weekly);
        const nowIso = now.toISOString();
        const ownerId = options?.leadId ?? siteCrew.leadId ?? boss.id;

        const addInst: CoordinatorPlanInstruction = {
            deltaId: sid ? `sid:${sid}` : `plan:${boss.id}:${nextId}:${now.getTime()}`,
            sourceMessageId: sid || `plan-${nextId}`,
            authorId: boss.id,
            effectiveAt: nowIso,
            goalId: String(nextId),
            numericGoalId: nextId,
            kind: 'add',
            period: { startsOn: periodInfo.startsOn, endsOn: periodInfo.endsOn },
            nextCheckpointAt: periodInfo.nextCheckpointAt,
            completionRuleObject: sid ? { sourceSid: sid } : undefined,
            terms: {
                objective: cmd.objective,
                ownerId,
                deadlineAt: periodInfo.deadlineAt,
                completionRule: '',
            },
        };

        const result = await reconcileProjectGoals(
            storage,
            tenant,
            boss.id,
            { scopeKind: 'project', scopeRef: targetProject.scopeRef, projectName: targetProject.projectName },
            [addInst],
            nowIso,
            {
                config: options?.config,
                timeZone: zone,
                language: es ? 'es' : 'en',
                rosterCrewIds: siteCrew.crewIds,
                memberNames: siteCrew.memberNames,
            },
        );

        const created = result.goals.find(g => g.id === nextId) ?? result.goals[result.goals.length - 1];
        if (created?.status === 'draft') {
            return es
                ? `Guardé el borrador #${created.id} (“${created.objective}”). Dime qué resultado verificable o responsable debo seguir para activarlo.`
                : `Saved draft goal #${created.id} (“${created.objective}”). Let me know the checkable milestone or assignee so I can start tracking it.`;
        }
        const dueDay = created?.period.endsOn ?? periodInfo.endsOn;
        const createdId = created?.id ?? nextId;
        return es
            ? `Meta #${createdId} hasta ${dueDay}. Para cerrar: meta cumplida ${createdId}.`
            : `Tracking goal #${createdId} through ${dueDay}. I'll check crew reports. To close it, reply “goal done ${createdId}”.`;
    }

    if (cmd.kind === 'done') {
        const targetId = Number(cmd.id);
        const found = allGoalsWithProject.find(
            entry => entry.goal.id === targetId && entry.goal.status !== 'cancelled',
        );
        if (!found) {
            return es ? 'No encuentro esa meta.' : 'I couldn’t find that goal.';
        }
        if (found.goal.status !== 'completed') {
            const completed: CoordinationGoal = {
                ...found.goal,
                revision: found.goal.revision + 1,
                status: 'completed',
                nextCheckpointAt: null,
            };
            await storage.saveGoal(completed, found.goal.revision);
        }
        return es ? `Meta #${cmd.id} cumplida.` : `Goal #${cmd.id} complete.`;
    }

    if (cmd.kind === 'cancel') {
        const targetId = Number(cmd.id);
        const found = allGoalsWithProject.find(
            entry => entry.goal.id === targetId && entry.goal.status !== 'cancelled',
        );
        if (!found) {
            return es ? 'No encuentro esa meta.' : 'I couldn’t find that goal.';
        }
        await reconcileProjectGoals(
            storage,
            tenant,
            boss.id,
            { scopeKind: 'project', scopeRef: found.project.scopeRef, projectName: found.project.projectName },
            [{
                deltaId: `cancel:${boss.id}:${targetId}:${now.getTime()}`,
                sourceMessageId: sid || `cancel-${targetId}`,
                authorId: boss.id,
                effectiveAt: now.toISOString(),
                goalId: extractPlanKey(found.goal),
                kind: 'cancel',
            }],
            now.toISOString(),
            { config: options?.config, timeZone: zone, language: es ? 'es' : 'en' },
        );
        return es ? `Meta #${cmd.id} cancelada.` : `Goal #${cmd.id} cancelled.`;
    }

    const portfolio = await buildForemanPortfolio(
        storage,
        tenant,
        boss.id,
        projects.map(p => ({ scopeKind: 'project', scopeRef: p.scopeRef, projectName: p.projectName })),
        memberNames,
        { config: options?.config },
    );

    let sqlDigest = '';
    try {
        sqlDigest = await projectDigest(sql, boss, label, zone);
    } catch {
        sqlDigest = '';
    }

    const projectLines = sqlDigest || portfolio.projects
        .map(p => `${p.projectName}: ${p.recentHours}h (${p.recentReportsCount})`)
        .join('\n');

    const openGoals = portfolio.projects
        .flatMap(p => p.goals)
        .filter(g => g.status !== 'completed' && g.status !== 'cancelled')
        .sort((a, b) => a.period.endsOn.localeCompare(b.period.endsOn) || a.id - b.id);

    const blockerLines = portfolio.projects
        .flatMap(p => p.blockers.map(b => `! ${p.projectName}: "${b.quote}"`));

    return [
        es ? 'Proyectos · horas y reportes de hoy' : 'Projects · crew hours and report counts today',
        projectLines,
        ...openGoals.map(g => `#${g.id} (${g.period.endsOn}) [${g.status}] ${g.objective}`),
        ...blockerLines,
    ].filter(Boolean).join('\n');
}

export async function goalTurn(
    sql: Sql,
    boss: ForemanActor,
    cmd: NonNullable<ReturnType<typeof parseGoalCommand>>,
    now: Date,
    sid?: string | null,
    options?: GoalTurnOptions,
) {
    const storage = options?.storage ?? new PostgresHarnessStorage(sql);
    return canonicalGoalTurn(sql, storage, boss, cmd, now, sid, options);
}

async function runCanonicalForemanCheckins(
    sql: Sql,
    storage: HarnessStorage,
    now: Date,
    options?: ForemanCheckinsOptions,
) {
    const [bosses, scopes] = await Promise.all([
        sql`SELECT m.*, n.timezone FROM members m JOIN nodes n ON n.id = m.company_id
            WHERE m.member_kind = 'foreman' AND m.status = 'active'`,
        listConstructionProjectCoordinators(sql),
    ]);
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + CHECKIN_TTL_MS).toISOString();

    for (const row of bosses) {
        const boss = row as unknown as ForemanActor;
        if (!isHarnessNodeEnabled(boss.company_id)) continue;
        const zone = (row.timezone as string) || 'UTC';
        if (isQuietHours(zone, now)) continue;
        const { hour } = zonedHourMinute(zone, now);
        const { label, start, end } = zonedDayBounds(zone, now);
        const es = boss.language_preference === 'es';
        const tenant = { nodeId: boss.company_id, packId: 'construction' as const };
        const projects = scopes.filter(scope => scope.node_id === boss.company_id && scope.coordinator_id === boss.id)
            .map(scope => ({ scopeRef: scope.scope_ref, projectName: scope.project_name }));
        if (!projects.length) continue;
        const defaultScopeRef = projects[0]?.scopeRef ?? 'general';

        const activeGoals: CoordinationGoal[] = [];
        for (const p of projects) {
            const { crewIds, memberNames } = await resolveNodeCrew(sql, boss, undefined, undefined, p.scopeRef);
            const reconciled = await reconcileProjectGoals(
                storage,
                tenant,
                boss.id,
                { scopeKind: 'project', scopeRef: p.scopeRef, projectName: p.projectName },
                [],
                nowIso,
                {
                    config: options?.config,
                    timeZone: zone,
                    language: es ? 'es' : 'en',
                    rosterCrewIds: crewIds,
                    memberNames,
                },
            );
            for (const g of reconciled.goals) {
                if (
                    g.status !== 'completed'
                    && g.status !== 'cancelled'
                    && g.period.startsOn <= label
                    && g.period.endsOn >= label
                ) {
                    activeGoals.push(g);
                }
            }
        }

        if (activeGoals.length === 0) {
            if (hour === 8) {
                const intent: OutboundIntent = {
                    nodeId: boss.company_id,
                    packId: 'construction',
                    scopeKind: 'project',
                    scopeRef: defaultScopeRef,
                    version: 1,
                    effectKey: `planning:${boss.company_id}:construction:coordinator:${boss.id}:period:${label}`,
                    goal: null,
                    source: { provider: 'harness', accountId: `node-${boss.company_id}`, eventId: `planning-${boss.id}-${label}` },
                    coordinatorId: boss.id,
                    recipientId: boss.id,
                    purpose: 'planning',
                    channel: 'whatsapp',
                    body: planningPrompt(es),
                    releaseAt: nowIso,
                    expiresAt,
                };
                await storage.enqueue(intent);
            }
            continue;
        }

        if (hour === 16) {
            const digestBody = await canonicalGoalTurn(sql, storage, boss, { kind: 'view' }, now, null, {
                storage,
                timeZone: zone,
                projects,
                config: options?.config,
            });
            const intent: OutboundIntent = {
                nodeId: boss.company_id,
                packId: 'construction',
                scopeKind: 'project',
                scopeRef: defaultScopeRef,
                version: 1,
                effectKey: `digest:${boss.company_id}:construction:coordinator:${boss.id}:date:${label}`,
                goal: null,
                source: { provider: 'harness', accountId: `node-${boss.company_id}`, eventId: `digest-${boss.id}-${label}` },
                coordinatorId: boss.id,
                recipientId: boss.id,
                purpose: 'digest',
                channel: 'whatsapp',
                body: digestBody,
                releaseAt: nowIso,
                expiresAt,
            };
            await storage.enqueue(intent);
        }

        if (hour < 12 || hour >= 16) continue;

        const reportedInHarness = new Set<number>();
        for (const p of projects) {
            const evs = await storage.listEvidence({
                ...tenant,
                scopeKind: 'project',
                scopeRef: p.scopeRef,
            });
            for (const ev of collapseAuthoritativeEvidence(evs).active) {
                if (ev.effectiveDate === label && ev.hours !== null && ev.hours > 0) {
                    reportedInHarness.add(ev.actorId);
                }
            }
        }

        let missingWorkers: { id: number; language_preference?: string | null; last_inbound_at?: Date | string | null }[] = [];
        try {
            missingWorkers = await sql`SELECT m.* FROM members m WHERE m.company_id = ${boss.company_id}
                AND m.status = 'active' AND COALESCE(m.member_kind, 'worker') <> 'foreman'
                AND NOT EXISTS (SELECT 1 FROM txns t WHERE t.user_id = m.id AND t.company_id = m.company_id
                    AND t.created_at >= ${start} AND t.created_at < ${end})
                AND NOT EXISTS (SELECT 1 FROM buckets b WHERE b.member_id = m.id AND b.node_id = m.company_id
                    AND b.created_at >= ${start} AND b.created_at < ${end})`;
        } catch {
            missingWorkers = [];
        }

        for (const worker of missingWorkers) {
            if (reportedInHarness.has(worker.id) || !canReceiveHoursReminder(worker.last_inbound_at, now)) continue;
            const session = await storage.getSession({
                ...tenant,
                memberId: worker.id,
                sessionDate: label,
            });
            if (session) {
                if (session.nudgeCount > 0) continue;
                if (session.snoozeNudgesUntil && Date.parse(session.snoozeNudgesUntil) > now.getTime()) continue;
            }
            const body = worker.language_preference === 'es'
                ? 'Envía tu proyecto, trabajo y horas de hoy.'
                : 'Send your project, work update and hours for today.';
            const intent: OutboundIntent = {
                nodeId: boss.company_id,
                packId: 'construction',
                scopeKind: 'project',
                scopeRef: defaultScopeRef,
                version: 1,
                effectKey: `checkin:${boss.company_id}:construction:member:${worker.id}:${label}`,
                goal: null,
                source: { provider: 'harness', accountId: `node-${boss.company_id}`, eventId: `checkin-${worker.id}-${label}` },
                coordinatorId: boss.id,
                recipientId: worker.id,
                purpose: 'missing_fact',
                missingFactField: 'hours',
                channel: 'whatsapp',
                body,
                releaseAt: nowIso,
                expiresAt,
            };
            await storage.enqueue(intent);
        }
    }
}

export async function runForemanCheckins(sql: Sql, now = new Date(), options?: ForemanCheckinsOptions) {
    const storage = options?.storage ?? new PostgresHarnessStorage(sql);
    await runCanonicalForemanCheckins(sql, storage, now, options);
}
