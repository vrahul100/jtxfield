import { planInstructions, planTools } from './tellPlan.js';
import { executePlan } from './tellExecutor.js';
import { createHarnessDispatcher } from '../../harness/channels.js';
import { runConciergeDecision } from '../../harness/concierge.js';
import { dispatchDueIntents } from '../../harness/delivery.js';
import { listPackProcesses } from '../../harness/pack.js';
import { createConstructionDispatchPolicy, nextQuietHoursRelease } from '../../harness/policy.js';
import { PostgresHarnessStorage } from '../../harness/postgres.js';
import { createDefaultChannelAdapters, resolveMemberParticipant } from '../../harness/runtime.js';
import type { ActorSession, CoordinationJob, HarnessStorage, JsonValue } from '../../harness/storage.js';
import { syncDeliveryAfterOutcome } from '../../harness/tick.js';
import type { CoordinationScope, Dispatcher, OutboundIntent, SourceRef, Tenant } from '../../harness/types.js';
import type { Sql, TransactionSql } from 'postgres';
import { classifyForemanMessage, type ForemanIntent } from './classify.js';
import { goalTurn, parseGoalCommand, planningPrompt } from './goals.js';
import {
    parseRecentMemoryTurns,
    runForemanQA,
    type ForemanActionHandlers,
    type ForemanQAOptions,
} from './qa.js';
import {
    formatCrewSnapshot,
    matchesCrewJob,
    matchCrewMember,
    workerQuestion,
    type CrewMemberDay,
} from './snapshot.js';
import { ticketIdFromText } from '../ticketLifecycle.js';
import { loadRecentConversationTurns, resolveChatContextLimit } from '../chatTools/memory.js';
import {
    correlateForemanThought,
    resolveFollowupDueAt,
    tryHandleRecapOrTimezonePreference,
    type OperationalMemoryContext,
} from '../operationalMemory/correlator.js';
import { scheduleSiteFollowup } from '../siteGoals.js';
import { isQuietHours, zonedDayBounds } from './time.js';

export interface ForemanActor {
    id: number;
    company_id: number;
    full_name: string | null;
    phone_number: string;
    language_preference: string | null;
}

export interface ForemanTurnInput {
    sql: Sql;
    foreman: ForemanActor;
    text: string;
    hasMedia: boolean;
    messageSid?: string | null;
    accountId?: string;
    surface?: 'web_chat' | 'sms' | 'whatsapp';
    receivedAt?: Date;
    now?: Date;
    /** Required for ask/fan-out: all outreach goes enqueue → policy → dispatcher. */
    harnessStorage: HarnessStorage;
    dispatcher?: Dispatcher;
    /** Optional overrides (e.g. mock completion) for System 2 read-only Q&A. */
    qaOptions?: ForemanQAOptions;
}

export type ForemanTurnResult = { handled: false } | { handled: true; reply: string; committed?: boolean };

interface MemberRow {
    id: number;
    full_name: string | null;
    phone_number: string;
    language_preference: string | null;
    last_inbound_at: Date | string | null;
    member_kind: string | null;
    assigned_job: string | null;
}

interface TxnRow {
    user_id: number;
    time: string | number | null;
    project_name: string | null;
}

interface DraftRow {
    member_id: number;
    summary: string | null;
    project_name: string | null;
}

function langOf(pref: string | null | undefined): 'en' | 'es' {
    return pref === 'es' ? 'es' : 'en';
}

const MAX_STORED_RECENT_TURNS = 10;

async function resolveSessionDate(sql: Sql, companyId: number, now: Date): Promise<string> {
    try {
        const nodes = await sql<{ timezone: string | null }[]>`
            SELECT timezone FROM nodes WHERE id = ${companyId}
        `;
        const timeZone = nodes[0]?.timezone || 'UTC';
        return zonedDayBounds(timeZone, now).label;
    } catch {
        return now.toISOString().slice(0, 10);
    }
}

async function loadForemanSession(
    sql: Sql,
    storage: HarnessStorage,
    foreman: ForemanActor,
    now: Date,
): Promise<{ session: ActorSession | null; sessionDate: string }> {
    const sessionDate = await resolveSessionDate(sql, foreman.company_id, now);
    try {
        const session = await storage.getSession({
            nodeId: foreman.company_id,
            packId: 'construction',
            memberId: foreman.id,
            sessionDate,
        });
        return { session, sessionDate };
    } catch {
        return { session: null, sessionDate };
    }
}

function isPendingTurnActive(session: ActorSession | null, now: Date): boolean {
    const pending = session?.pendingTurn;
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return false;
    const expiresAt = (pending as Record<string, unknown>).expiresAt;
    if (typeof expiresAt === 'string') {
        return new Date(expiresAt).getTime() > now.getTime();
    }
    return true;
}

async function rememberForemanTurn(
    sql: Sql,
    storage: HarnessStorage,
    foreman: ForemanActor,
    now: Date,
    userText: string,
    assistantReply: string,
): Promise<void> {
    try {
        const { session, sessionDate } = await loadForemanSession(sql, storage, foreman, now);
        const nowIso = now.toISOString();
        const existing = Array.isArray(session?.recentTurns) ? session.recentTurns : [];
        const appended: JsonValue[] = [
            ...existing,
            { role: 'user', text: userText.slice(0, 500), at: nowIso },
            { role: 'assistant', text: assistantReply.slice(0, 600), at: nowIso },
        ].slice(-MAX_STORED_RECENT_TURNS);

        if (session) {
            await storage.saveSession(
                { ...session, revision: session.revision + 1, recentTurns: appended },
                session.revision,
            );
        } else {
            await storage.saveSession(
                {
                    nodeId: foreman.company_id,
                    packId: 'construction',
                    memberId: foreman.id,
                    sessionDate,
                    revision: 1,
                    context: null,
                    pendingTurn: null,
                    lastUndoableAction: null,
                    recentTurns: appended,
                    recentTargets: [],
                    nudgeCount: 0,
                    lastNudgeAt: null,
                    snoozeNudgesUntil: null,
                    shiftReconciled: false,
                },
                null,
            );
        }
    } catch {
        // Non-fatal: turn memory is best-effort and must never fail a foreman reply.
    }
}

export async function handleForemanTurn(input: ForemanTurnInput): Promise<ForemanTurnResult> {
    const now = input.now ?? new Date();
    const result = await resolveForemanTurn(input, now);
    if (result.handled && input.text.trim()) {
        await rememberForemanTurn(input.sql, input.harnessStorage, input.foreman, now, input.text.trim(), result.reply);
    }
    return result;
}

async function loadOperationalMemory(
    sql: Sql,
    storage: HarnessStorage,
    foreman: ForemanActor,
    now: Date,
): Promise<OperationalMemoryContext> {
    const { session } = await loadForemanSession(sql, storage, foreman, now);
    if (session?.operationalMemory && typeof session.operationalMemory === 'object' && !Array.isArray(session.operationalMemory)) {
        return session.operationalMemory as OperationalMemoryContext;
    }
    // Carry forward activeSiteId / pending plans across days from the most recent session row.
    try {
        const rows = await sql<{ payload: Record<string, unknown> }[]>`
            SELECT payload
            FROM actor_sessions
            WHERE node_id = ${foreman.company_id}
              AND pack_id = 'construction'
              AND member_id = ${foreman.id}
              AND payload ? 'operationalMemory'
            ORDER BY session_date DESC
            LIMIT 1
        `;
        const prev = rows[0]?.payload?.operationalMemory;
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
            return prev as OperationalMemoryContext;
        }
    } catch {
        // Non-fatal fallback
    }
    return {};
}

async function saveOperationalMemoryPatch(
    sql: Sql,
    storage: HarnessStorage,
    foreman: ForemanActor,
    now: Date,
    patch: Partial<OperationalMemoryContext>,
): Promise<void> {
    try {
        const { session, sessionDate } = await loadForemanSession(sql, storage, foreman, now);
        const existingOp = (session?.operationalMemory && typeof session.operationalMemory === 'object' && !Array.isArray(session.operationalMemory))
            ? (session.operationalMemory as OperationalMemoryContext)
            : {};
        const mergedOp = { ...existingOp, ...patch } as unknown as JsonValue;

        if (session) {
            await storage.saveSession(
                { ...session, revision: session.revision + 1, operationalMemory: mergedOp },
                session.revision,
            );
        } else {
            await storage.saveSession(
                {
                    nodeId: foreman.company_id,
                    packId: 'construction',
                    memberId: foreman.id,
                    sessionDate,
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
                    operationalMemory: mergedOp,
                },
                null,
            );
        }
    } catch (err) {
        console.warn('[OperationalMemory] saveSession skipped:', err instanceof Error ? err.message : err);
    }
}

function isFreshIso(expiresAt: string | undefined, now: Date): boolean {
    if (!expiresAt) return false;
    const ms = Date.parse(expiresAt);
    return Number.isFinite(ms) && ms > now.getTime();
}

async function resolveForemanTurn(input: ForemanTurnInput, now: Date): Promise<ForemanTurnResult> {
    const lang = langOf(input.foreman.language_preference);

    // Operational Memory Authority Bridge: confirm-before-send, pivot resolution, recap coordination, & TZ prefs
    if (!input.hasMedia && input.text.trim()) {
        const trimmed = input.text.trim();
        const opMemory = await loadOperationalMemory(input.sql, input.harnessStorage, input.foreman, now);

        const isAffirmative = /^(?:yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|send it|please do|s[ií]|dale|claro|hazlo|por favor)\b/i.test(trimmed);
        const isNegative = /^(?:no|nope|not now|cancel|hold off|skip|no gracias|ahora no|cancelar)\b[.!]*$/i.test(trimmed);

        // 1. Pending outreach confirmation ("Want me to tell Carlos?" -> "Yes, and check on him after lunch")
        if (opMemory.pendingOutreach && isFreshIso(opMemory.pendingOutreach.expiresAt, now) && (isAffirmative || isNegative)) {
            const pending = opMemory.pendingOutreach;
            if (isNegative) {
                await saveOperationalMemoryPatch(input.sql, input.harnessStorage, input.foreman, now, { pendingOutreach: null });
                return {
                    handled: true,
                    reply: lang === 'es'
                        ? 'Listo — lo mantengo en tu plan sin escribirle al equipo.'
                        : 'Got it — kept on your plan without texting the crew.',
                };
            }

            // Promote goal to committed and send relay to worker
            await input.sql`
                UPDATE site_goals
                SET commitment_state = 'committed', updated_at = now()
                WHERE id = ${pending.goalId} AND node_id = ${input.foreman.company_id}
            `.catch(() => {});

            const { crew, timeZone } = await loadCrewDay(input.sql, input.foreman, now);
            const relayReply = await askWorker(
                input,
                { kind: 'ask_worker', workerName: pending.workerName, question: pending.question },
                crew,
                timeZone,
                now,
                lang,
            );

            // Check if the confirmation also asked to schedule a follow-up ("and check on him after lunch")
            let followupNote = '';
            if (/\b(?:check(?:\s+in)?|follow\s*up|remind|revisa|checa|recu[eé]rdame)\b/i.test(trimmed)) {
                const dueAt = resolveFollowupDueAt(trimmed, timeZone, now);
                await scheduleSiteFollowup(input.sql, {
                    nodeId: input.foreman.company_id,
                    projectId: pending.projectId,
                    goalId: pending.goalId,
                    requestedByMemberId: input.foreman.id > 0 ? input.foreman.id : null,
                    targetMemberId: pending.workerId,
                    actionKind: 'check_worker',
                    promptText: `Checking in on "${pending.goalTitle}" at ${pending.projectName} — how is it coming along?`,
                    dueAt,
                    sourceMessageId: input.messageSid ?? null,
                }).catch(() => {});
                const localDue = new Intl.DateTimeFormat('en-US', {
                    timeZone,
                    hour: 'numeric',
                    minute: '2-digit',
                }).format(dueAt);
                followupNote = lang === 'es'
                    ? ` También le doy seguimiento alrededor de las ${localDue}.`
                    : ` I'll also check in around ${localDue}.`;
            }

            await saveOperationalMemoryPatch(input.sql, input.harnessStorage, input.foreman, now, { pendingOutreach: null });
            return {
                handled: true,
                committed: true,
                reply: `${relayReply}${followupNote}`,
            };
        }

        // 2. Pending EOD recap coordination ("Want me to coordinate this?" -> "Yes")
        if (opMemory.pendingRecapPlan && isFreshIso(opMemory.pendingRecapPlan.expiresAt, now) && (isAffirmative || isNegative)) {
            const plan = opMemory.pendingRecapPlan;
            if (isNegative) {
                await saveOperationalMemoryPatch(input.sql, input.harnessStorage, input.foreman, now, { pendingRecapPlan: null });
                return {
                    handled: true,
                    reply: lang === 'es' ? 'Entendido — no envié nada.' : 'Got it — held off on coordinating.',
                };
            }

            const { timeZone } = await loadCrewDay(input.sql, input.foreman, now);
            const tomorrowMorning = resolveFollowupDueAt('first thing tomorrow', timeZone, now);
            const scheduled: string[] = [];

            for (const act of plan.actions) {
                const dueAt = act.dueOffsetMinutes
                    ? new Date(tomorrowMorning.getTime() + act.dueOffsetMinutes * 60_000)
                    : tomorrowMorning;
                await scheduleSiteFollowup(input.sql, {
                    nodeId: input.foreman.company_id,
                    projectId: act.projectId,
                    goalId: act.goalId ?? null,
                    requestedByMemberId: input.foreman.id > 0 ? input.foreman.id : null,
                    targetMemberId: act.targetMemberId ?? (input.foreman.id > 0 ? input.foreman.id : null),
                    actionKind: act.kind === 'confirm_delivery' ? 'confirm_delivery' : act.kind === 'check_worker' ? 'check_worker' : 'ask_status',
                    promptText: act.promptText,
                    dueAt,
                    sourceMessageId: input.messageSid ?? null,
                }).catch(() => {});
                scheduled.push(act.promptText);
            }

            await saveOperationalMemoryPatch(input.sql, input.harnessStorage, input.foreman, now, { pendingRecapPlan: null });
            return {
                handled: true,
                committed: true,
                reply: lang === 'es'
                    ? `Listo — programé ${scheduled.length} seguimiento(s) para mañana.`
                    : `Will do — scheduled ${scheduled.length} coordination step(s) for tomorrow morning.`,
            };
        }

        // 3. Natural recap time & timezone preference overrides ("Send my recap at 6 PM", "I'm on Mountain time")
        const prefResult = await tryHandleRecapOrTimezonePreference(input.sql, input.foreman, trimmed, now).catch(() => ({ handled: false as const }));
        if (prefResult.handled) {
            return { handled: true, reply: prefResult.reply };
        }
    }

    if (!input.hasMedia) {
        const plan = planInstructions(input.text);
        if (plan && input.harnessStorage instanceof PostgresHarnessStorage) {
            return { handled: true, committed: true, reply: await executePlan(input, plan) };
        }
    }
    let batchStarted = false;
    const executeBatch: ForemanActionHandlers['executeBatch'] =
        !input.hasMedia && input.harnessStorage instanceof PostgresHarnessStorage ? calls => {
            batchStarted = true;
            return executePlan(input, planTools(input.text, calls));
        } : undefined;
    const command = !input.hasMedia && parseGoalCommand(input.text);
    if (command) {
        try {
            return {
                handled: true,
                reply: await goalTurn(
                    input.sql,
                    input.foreman,
                    command,
                    now,
                    input.messageSid,
                    { storage: input.harnessStorage },
                ),
            };
        } catch (error) {
            console.error('[Foreman] goal command failed', error);
            return { handled: true, reply: input.foreman.language_preference === 'es'
                ? 'No pude acceder al plan. Intenta de nuevo.' : 'Couldn’t access the project plan. Please try again.' };
        }
    }
    const intent = classifyForemanMessage(input.text, input.hasMedia);

    if (intent.kind === 'fall_through') {
        const { session } = await loadForemanSession(input.sql, input.harnessStorage, input.foreman, now);
        if (isPendingTurnActive(session, now)) {
            return { handled: false };
        }
        const actions: ForemanActionHandlers = {
            executeBatch,
            askWorker: async (workerName, question) => {
                const { crew, timeZone } = await loadCrewDay(input.sql, input.foreman, now);
                return askWorker(input, { kind: 'ask_worker', workerName, question }, crew, timeZone, now, lang);
            },
            collectProjectStatus: async (projectName, question) => {
                const { crew, timeZone } = await loadCrewDay(input.sql, input.foreman, now);
                return collectProjectStatus(
                    input,
                    { kind: 'collect_project_status', projectName, question },
                    crew,
                    timeZone,
                    now,
                    lang,
                );
            },
            createGoal: async (weekly, objective) => goalTurn(
                input.sql,
                input.foreman,
                { kind: 'plan', weekly, objective },
                now,
                input.messageSid,
                { storage: input.harnessStorage },
            ),
            updateGoalStatus: async (status, goalQuery) => goalTurn(
                input.sql,
                input.foreman,
                status === 'open'
                    ? { kind: 'reopen', query: goalQuery }
                    : status === 'cancelled'
                        ? { kind: 'cancel_query', query: goalQuery }
                        : { kind: 'done_query', query: goalQuery },
                now,
                input.messageSid,
                { storage: input.harnessStorage },
            ),
        };
        // Ambient Concierge 2-way mediation: if the foreman has an active blocked goal and
        // sends an authorization/instruction, relay it directly to the blocked worker.
        if (!input.hasMedia && input.text.trim()) {
            try {
                const projectRows = await input.sql<{ id: number; name: string }[]>`
                    SELECT id, name FROM projects WHERE node_id = ${input.foreman.company_id} AND is_active = true AND NOT is_inbox
                `;
                if (Array.isArray(projectRows) && projectRows.length > 0) {
                    const scopes: CoordinationScope[] = projectRows.map(p => ({
                        nodeId: input.foreman.company_id,
                        packId: 'construction',
                        coordinatorId: input.foreman.id,
                        scopeKind: 'project',
                        scopeRef: String(p.id),
                    }));
                    const scopeNames = new Map(projectRows.map(p => [String(p.id), p.name]));
                    const decisionStorage = input.harnessStorage ?? new PostgresHarnessStorage(input.sql);
                    const decision = await runConciergeDecision(
                        listPackProcesses('construction'),
                        {
                            nodeId: input.foreman.company_id,
                            packId: 'construction',
                            coordinatorId: input.foreman.id,
                            coordinatorName: input.foreman.full_name || 'Your foreman',
                            coordinatorLang: lang,
                            text: input.text,
                            source: {
                                provider: 'twilio',
                                accountId: input.accountId || `node-${input.foreman.company_id}`,
                                eventId: input.messageSid || `foreman-decision-${input.foreman.id}-${now.getTime()}`,
                            },
                            scopes,
                            scopeNames,
                            now,
                            resolveParticipant: (tenant, memberId) => resolveMemberParticipant(input.sql, tenant, memberId),
                        },
                        decisionStorage,
                    );
                    if (decision.handled) {
                        return { handled: true, reply: decision.reply };
                    }
                }
            } catch (err) {
                console.warn('[Foreman] concierge decision check skipped:', err);
            }
        }

        const historyLimit = await resolveChatContextLimit(input.sql, input.foreman.company_id);
        const dbTurns = await loadRecentConversationTurns(input.sql, input.foreman.company_id, input.foreman.id, historyLimit);
        const effectiveTurns = dbTurns.length > 0
            ? dbTurns.map((t) => ({ role: t.role, text: t.text, at: t.at }))
            : parseRecentMemoryTurns(session?.recentTurns, historyLimit);

        // Operational Memory Ambient Correlator: free-flowing goal capture, parent linking,
        // deadline revisions, blockers, extra CO scope, pivots, & confirm-before-send outreach.
        if (!input.hasMedia && input.text.trim()) {
            try {
                const opMemory = await loadOperationalMemory(input.sql, input.harnessStorage, input.foreman, now);
                const correlated = await correlateForemanThought({
                    sql: input.sql,
                    nodeId: input.foreman.company_id,
                    foremanMemberId: input.foreman.id,
                    text: input.text,
                    lang,
                    now,
                    sourceMessageId: input.messageSid ?? null,
                    memory: opMemory,
                });
                if (correlated.handled) {
                    if (Object.keys(correlated.memoryPatch).length > 0) {
                        await saveOperationalMemoryPatch(
                            input.sql,
                            input.harnessStorage,
                            input.foreman,
                            now,
                            correlated.memoryPatch,
                        );
                    }
                    return { handled: true, reply: correlated.reply };
                }
            } catch (err) {
                console.warn('[OperationalMemory] correlator skipped:', err instanceof Error ? err.message : err);
            }
        }

        const qa = await runForemanQA({
            sql: input.sql,
            foreman: input.foreman,
            text: input.text,
            hasMedia: input.hasMedia,
            now,
            harnessStorage: input.harnessStorage,
            recentTurns: effectiveTurns,
            historyLimit,
            actions,
            options: input.qaOptions,
        });
        if (qa.handled) {
            return { handled: true, reply: qa.reply, ...(batchStarted ? { committed: true } : {}) };
        }
        return { handled: false };
    }

    const name = input.foreman.full_name || (lang === 'es' ? 'jefe' : 'there');

    if (intent.kind === 'greeting') {
        const first = name.split(/\s+/)[0];
        return {
            handled: true,
            reply: `${lang === 'es' ? 'Hola' : 'Hey'} ${first}. ${planningPrompt(lang === 'es')}`,
        };
    }

    if (intent.kind === 'help') {
        return {
            handled: true,
            reply: lang === 'es'
                ? 'Escríbeme como a un dispatcher.\n• "quién falta" / "cómo va la cuadrilla"\n• "dile a Carlos que agregue fotos a #12" o "@Carlos revisa #12"\n• "avisa a la cuadrilla que la inspección es a las 2"\n• "Hoy: terminar framing en Westside"\n• "cierre"\n\nLas fotos y "4 horas tablaroca" siguen registrando tu propio trabajo.\nNo invento horas ni cambio el tiempo de nadie desde aquí.'
                : 'Text me like a dispatcher.\n• "who\'s missing hours" / "how\'s the crew"\n• "tell Carlos to add photos to #12" or "@Carlos check #12"\n• "let the team know inspection is at 2pm" or "ask the Westside crew for an update"\n• "Today: finish Westside framing"\n• "wrap up"\n\nPhotos and "4 hours drywall" still log your own work.\nI won\'t invent hours or rewrite someone\'s time from this thread.',
        };
    }

    if (intent.kind === 'refuse_payroll_edit') {
        return {
            handled: true,
            reply: lang === 'es'
                ? 'No cambio horas desde este chat. Eso es nómina. Que la persona mande la corrección, o edítalo en la oficina.'
                : 'I won\'t change hours from this chat. That writes payroll. Have them text the correction, or edit the ticket in the office app.',
        };
    }

    try {
        const { crew, label, timeZone } = await loadCrewDay(input.sql, input.foreman, now);
        if (intent.kind === 'crew_status' || intent.kind === 'end_of_day') {
            const closing = intent.kind === 'end_of_day'
                ? (lang === 'es'
                    ? 'Esto no cierra la nómina. Cada quien sigue pudiendo corregir su propio ticket hasta el sello del día.'
                    : 'This does not lock payroll. Each person can still correct their own ticket until the day is sealed.')
                : null;
            const projectName = intent.kind === 'crew_status' ? intent.projectName : undefined;
            return { handled: true, reply: formatCrewSnapshot(crew, label, lang, closing, projectName) };
        }
        if (intent.kind === 'collect_project_status') {
            return {
                handled: true,
                reply: await collectProjectStatus(input, intent, crew, timeZone, now, lang),
            };
        }
        // If regex-parsed workerName doesn't match anyone on the crew (e.g. natural phrasing),
        // give System 2 QA a chance to interpret the foreman's intent before replying "can't find".
        if (matchCrewMember(crew, intent.workerName).length === 0) {
            const { session } = await loadForemanSession(input.sql, input.harnessStorage, input.foreman, now);
            const historyLimit = await resolveChatContextLimit(input.sql, input.foreman.company_id);
            const dbTurns = await loadRecentConversationTurns(input.sql, input.foreman.company_id, input.foreman.id, historyLimit);
            const effectiveTurns = dbTurns.length > 0
                ? dbTurns.map((t) => ({ role: t.role, text: t.text, at: t.at }))
                : parseRecentMemoryTurns(session?.recentTurns, historyLimit);

            const qa = await runForemanQA({
                sql: input.sql,
                foreman: input.foreman,
                text: input.text,
                hasMedia: input.hasMedia,
                now,
                harnessStorage: input.harnessStorage,
                recentTurns: effectiveTurns,
                historyLimit,
                actions: {
                    executeBatch,
                    askWorker: (workerName, question) =>
                        askWorker(input, { kind: 'ask_worker', workerName, question }, crew, timeZone, now, lang),
                    collectProjectStatus: (projectName, question) =>
                        collectProjectStatus(input, { kind: 'collect_project_status', projectName, question }, crew, timeZone, now, lang),
                    createGoal: (weekly, objective) =>
                        goalTurn(input.sql, input.foreman, { kind: 'plan', weekly, objective }, now, input.messageSid, { storage: input.harnessStorage }),
                    updateGoalStatus: (status, goalQuery) =>
                        goalTurn(
                            input.sql,
                            input.foreman,
                            status === 'open'
                                ? { kind: 'reopen', query: goalQuery }
                                : status === 'cancelled'
                                    ? { kind: 'cancel_query', query: goalQuery }
                                    : { kind: 'done_query', query: goalQuery },
                            now,
                            input.messageSid,
                            { storage: input.harnessStorage },
                        ),
                },
                options: input.qaOptions,
            });
            if (qa.handled) {
                return { handled: true, reply: qa.reply, ...(batchStarted ? { committed: true } : {}) };
            }
        }
        return {
            handled: true,
            reply: await askWorker(input, intent, crew, timeZone, now, lang),
        };
    } catch (error) {
        if (batchStarted) throw error;
        console.error('[Foreman] crew turn failed:', error);
        return {
            handled: true,
            reply: lang === 'es'
                ? 'Todavía no puedo ver la cuadrilla. Verifica que este teléfono esté marcado como foreman (member_kind) y que la migración del harness esté aplicada.'
                : 'I can\'t see the crew yet. Check that this phone is marked as a foreman (member_kind) and the harness migration is applied.',
        };
    }
}

interface RelayDeliveryRow {
    delivery_id: number;
    provider_message_id: string | null;
    job_id: number;
    coordinator_id: number;
    job_status: 'OPEN' | 'HELD';
    foreman_name: string | null;
    question: string | null;
    release_at: Date | null;
    sent_at?: Date | string | null;
}

function relayScope(nodeId: number, coordinatorId: number): CoordinationScope {
    return { nodeId, packId: 'construction', coordinatorId, scopeKind: 'project', scopeRef: 'relay' };
}

async function listOpenRelayDeliveries(
    sql: Sql | TransactionSql,
    nodeId: number,
    workerId: number,
    now: Date,
    reply?: { providerMessageId?: string | null },
): Promise<RelayDeliveryRow[]> {
    const statuses = reply ? sql`d.status = 'SENT'` : sql`d.status IN ('SENT', 'HELD')`;
    const quote = reply?.providerMessageId ? sql`AND d.provider_message_id = ${reply.providerMessageId}` : sql``;
    const lock = reply ? sql`FOR UPDATE OF j, d` : sql``;
    return sql<RelayDeliveryRow[]>`
        SELECT d.id AS delivery_id, d.provider_message_id, d.release_at, j.id AS job_id,
            j.coordinator_id, j.status AS job_status, m.full_name AS foreman_name,
            j.payload->'relay'->>'question' AS question,
            COALESCE(d.release_at, j.expires_at - INTERVAL '8 hours') AS sent_at
        FROM coordination_deliveries d
        JOIN coordination_jobs j
          ON j.node_id = d.node_id AND j.pack_id = d.pack_id AND j.coordinator_id = d.coordinator_id
         AND j.scope_kind = d.scope_kind AND j.scope_ref = d.scope_ref AND j.id = d.job_id
        JOIN members m ON m.id = j.coordinator_id AND m.company_id = j.node_id
            AND m.member_kind = 'foreman' AND m.status = 'active'
        WHERE d.node_id = ${nodeId} AND d.pack_id = 'construction'
          AND d.scope_kind = 'project' AND d.scope_ref = 'relay' AND d.recipient_id = ${workerId} AND ${statuses}
          AND j.status IN ('OPEN', 'HELD') AND j.expires_at > ${now} ${quote}
        ORDER BY d.id DESC
        LIMIT 10 ${lock}
    `;
}

/**
 * Filter out (and auto-close) stale ticket-specific relays where the worker already updated
 * that ticket after the relay was sent, and check whether any remaining open relay conflicts
 * with the new question (same #ticket, or duplicate general ping when neither targets a ticket).
 */
async function findBlockingOpenRelays(
    sql: Sql | TransactionSql,
    nodeId: number,
    workerId: number,
    question: string,
    now: Date,
    storage?: PostgresHarnessStorage,
): Promise<RelayDeliveryRow[]> {
    const open = await listOpenRelayDeliveries(sql, nodeId, workerId, now);
    if (open.length === 0) return [];

    const active: RelayDeliveryRow[] = [];
    for (const row of open) {
        const refTicketId = row.question ? ticketIdFromText(row.question) : null;
        const sentAt = row.sent_at ?? row.release_at;
        if (refTicketId !== null && sentAt) {
            try {
                const [updated] = await sql<{ id: number }[]>`
                    SELECT id FROM buckets
                    WHERE id = ${refTicketId} AND node_id = ${nodeId} AND member_id = ${workerId}
                      AND (
                          CASE
                              WHEN pg_typeof(updated_at) = 'timestamp without time zone'::regtype
                                  THEN (updated_at AT TIME ZONE 'UTC')
                              ELSE updated_at
                          END
                      ) > ${new Date(sentAt)}
                    LIMIT 1
                `;
                if (updated) {
                    if (storage) {
                        const rowScope = relayScope(nodeId, row.coordinator_id);
                        await storage.updateDelivery(rowScope, row.delivery_id, 'SENT', {
                            status: 'ANSWERED',
                            releaseAt: row.release_at?.toISOString() ?? null,
                            providerMessageId: row.provider_message_id,
                        });
                        await storage.updateJobStatus(rowScope, row.job_id, row.job_status, 'COMPLETED');
                    }
                    continue;
                }
            } catch {
                // Non-fatal in unit tests with stubbed SQL.
            }
        }
        active.push(row);
    }

    const newTicketId = ticketIdFromText(question);
    if (newTicketId !== null) {
        // Ticket-specific ask only conflicts with an already-open unanswered relay on the SAME ticket.
        return active.filter(row => row.question && ticketIdFromText(row.question) === newTicketId);
    }
    // General (non-ticket) ask still honors the 1-open-general-relay anti-spam guard.
    return active.filter(row => !row.question || ticketIdFromText(row.question) === null);
}

export async function enqueueWorkerRelay(
    input: ForemanTurnInput,
    worker: CrewMemberDay,
    question: string,
    body: string,
    timeZone: string,
    now: Date,
    kind: 'relay_one' | 'fan_out',
    project?: string,
    groupId?: string,
): Promise<OutboundIntent | null> {
    const scope = relayScope(input.foreman.company_id, input.foreman.id);
    const releaseAt = isQuietHours(timeZone, now) ? nextQuietHoursRelease(timeZone, now) : now;
    const expiresAt = new Date(releaseAt.getTime() + 8 * 60 * 60 * 1000).toISOString();
    const storage = new PostgresHarnessStorage(input.sql);
    return storage.withTransaction(async (transaction, tx) => {
        // Serialize competing asks to the same worker before checking the open relay cap.
        const [member] = await tx`
            SELECT id FROM members WHERE id = ${worker.id} AND company_id = ${scope.nodeId}
                AND status = 'active' AND member_kind IS DISTINCT FROM 'foreman' FOR UPDATE
        `;
        if (!member || (await findBlockingOpenRelays(tx, scope.nodeId, worker.id, question, now, transaction)).length > 0) return null;

        const [ids] = await tx<{ jobId: number; deliveryId: number }[]>`
            SELECT nextval('coordination_job_ids')::int AS "jobId",
                nextval('coordination_delivery_ids')::int AS "deliveryId"
        `;
        const effectKey = `job:${ids.jobId}:delivery:${ids.deliveryId}`;
        const source: SourceRef = input.messageSid
            ? { provider: input.surface === 'web_chat' ? 'web_chat' : 'twilio', accountId: input.accountId ?? `node-${scope.nodeId}`, eventId: input.messageSid }
            : { provider: 'harness', accountId: `node-${scope.nodeId}`, eventId: effectKey };
        const job: CoordinationJob = {
            ...scope, id: ids.jobId, workflow: { template: 'relay', revision: 1 },
            idempotencyKey: JSON.stringify([source.provider, source.accountId, source.eventId, worker.id, ...(groupId ? [input.foreman.id, groupId] : [])]),
            goal: null, status: 'OPEN', expiresAt, slaAt: null,
            relay: { kind, question, ...(project ? { project } : {}) },
        };
        if (!await transaction.createJob(job)) return null;
        if (!await transaction.createDelivery({
            ...scope, id: ids.deliveryId, jobId: ids.jobId, recipientId: worker.id, channel: 'whatsapp',
            status: 'HELD', releaseAt: releaseAt.toISOString(), providerMessageId: null,
        })) throw new Error('Relay delivery could not be created');
        const outbound: OutboundIntent = {
            ...scope, effectKey, source, version: 1, goal: null, recipientId: worker.id, purpose: 'relay',
            channel: 'whatsapp', body, releaseAt: releaseAt.toISOString(), expiresAt,
        };
        await transaction.enqueue(outbound);
        return outbound;
    });
}

export async function sendQueuedRelay(input: ForemanTurnInput, timeZone: string, effectKey: string) {
    const scope = relayScope(input.foreman.company_id, input.foreman.id);
    const storage = new PostgresHarnessStorage(input.sql);
    const clock = input.now ? () => input.now! : () => new Date();
    const adapters = createDefaultChannelAdapters();
    const resolveParticipant = (tenant: Tenant, memberId: number) =>
        resolveMemberParticipant(input.sql, tenant, memberId);
    const [outcome] = await dispatchDueIntents(scope, {
        storage, clock,
        dispatcher: input.dispatcher ?? createHarnessDispatcher({ adapters, clock, resolveParticipant }),
        policy: createConstructionDispatchPolicy({
            storage,
            timeZone,
            scopes: [scope],
            adapters,
            resolveParticipant,
            // Transaction-level findBlockingOpenRelays already enforced per-ticket / general relay cap.
            countOpenRelaysToday: async () => 0,
        }),
        onOutcome: (queued, result) => syncDeliveryAfterOutcome(storage, [scope], queued, result),
    }, { limit: 1, effectKey: effectKey });
    if (!outcome) return null;
    if (outcome.status === 'claim_lost' || outcome.status === 'reconciliation_required') return 'unconfirmed';
    if (outcome.status === 'accepted') return 'sent';
    if (outcome?.status === 'skipped') return 'skipped';
    if (outcome?.status === 'rejected') return 'failed';
    return 'queued';
}

async function dispatchWorkerRelay(
    input: ForemanTurnInput,
    worker: CrewMemberDay,
    question: string,
    body: string,
    timeZone: string,
    now: Date,
    kind: 'relay_one' | 'fan_out',
    project?: string,
): Promise<'sent' | 'held' | 'queued' | 'skipped' | 'failed'> {
    const intent = await enqueueWorkerRelay(input, worker, question, body, timeZone, now, kind, project);
    if (!intent) return 'skipped';
    if (Date.parse(intent.releaseAt) > now.getTime()) return 'held';
    const result = await sendQueuedRelay(input, timeZone, intent.effectKey);
    return result === 'unconfirmed' || !result ? 'queued' : result;
}

async function collectProjectStatus(
    input: ForemanTurnInput,
    intent: Extract<ForemanIntent, { kind: 'collect_project_status' }>,
    crew: CrewMemberDay[],
    timeZone: string,
    now: Date,
    lang: 'en' | 'es',
): Promise<string> {
    const isAllCrew = /^(?:all|everyone|team|crew|the team|the crew|all crew|todos|equipo|cuadrilla)$/i.test(
        intent.projectName.trim(),
    );
    const matchedMembers = isAllCrew
        ? crew
        : crew.filter(member => matchesCrewJob(member, intent.projectName));
    const targetLabel = isAllCrew
        ? (lang === 'es' ? 'la cuadrilla' : 'the team')
        : intent.projectName;

    if (matchedMembers.length === 0) {
        if (isAllCrew) {
            return lang === 'es'
                ? 'No tengo miembros activos en la cuadrilla para enviar este mensaje.'
                : 'No active crew members found to message.';
        }
        return lang === 'es'
            ? `No encuentro a nadie trabajando en "${intent.projectName}" hoy.`
            : `No one is currently logged on "${intent.projectName}" today.`;
    }

    const question = intent.question || (lang === 'es' ? '¿Cómo va el avance del proyecto?' : 'How is progress going on the project?');
    const sentNames: string[] = [];
    const heldNames: string[] = [];
    const queuedNames: string[] = [];
    const skippedNames: string[] = [];

    for (const worker of matchedMembers) {
        const body = workerQuestion(worker, input.foreman.full_name || 'Your foreman', question);
        const status = await dispatchWorkerRelay(
            input, worker, question, body, timeZone, now, 'fan_out', isAllCrew ? undefined : intent.projectName,
        );
        if (status === 'sent') sentNames.push(worker.fullName);
        else if (status === 'held') heldNames.push(worker.fullName);
        else if (status === 'queued') queuedNames.push(worker.fullName);
        else skippedNames.push(worker.fullName);
    }

    if (sentNames.length === 0 && heldNames.length === 0 && queuedNames.length === 0) {
        const skippedList = skippedNames.join(', ');
        return lang === 'es'
            ? `No pude enviar el mensaje a ${targetLabel}. Todos están fuera de la ventana de 24h o ya fueron consultados hoy (${skippedList}).`
            : `Could not text ${targetLabel}. All workers are outside the 24h window or were already pinged today (${skippedList}).`;
    }

    if (heldNames.length > 0 && sentNames.length === 0 && queuedNames.length === 0) {
        return lang === 'es'
            ? `Horas tranquilas para ${targetLabel}. Dejé el mensaje en cola para ${heldNames.join(' y ')} hasta las 6:30 AM.`
            : `Quiet hours for ${targetLabel}. Queued the message for ${heldNames.join(' & ')} until 6:30 AM.`;
    }

    const skippedNote = skippedNames.length > 0
        ? (lang === 'es' ? ` (Omitidos: ${skippedNames.join(', ')})` : ` (Skipped: ${skippedNames.join(', ')})`)
        : '';
    const heldNote = heldNames.length > 0
        ? (lang === 'es' ? ` En cola hasta las 6:30: ${heldNames.join(', ')}.` : ` Queued until 6:30 AM: ${heldNames.join(', ')}.`)
        : '';

    const sentNote = sentNames.length > 0
        ? (lang === 'es'
            ? (isAllCrew
                ? `Le escribí al equipo (${sentNames.join(' y ')}): "${question}".`
                : `Le pregunté a ${sentNames.join(' y ')} en ${targetLabel}: "${question}".`)
            : (isAllCrew
                ? `Texted the team (${sentNames.join(' & ')}): "${question}".`
                : `Asked ${sentNames.join(' & ')} on ${targetLabel}: "${question}".`))
        : '';
    const queuedNote = queuedNames.length > 0
        ? (lang === 'es' ? ` En cola para ${queuedNames.join(', ')}.` : ` Queued for ${queuedNames.join(', ')}.`)
        : '';
    return `${sentNote}${heldNote}${queuedNote}${skippedNote}`.trim();
}

async function askWorker(
    input: ForemanTurnInput,
    intent: Extract<ForemanIntent, { kind: 'ask_worker' }>,
    crew: CrewMemberDay[],
    timeZone: string,
    now: Date,
    lang: 'en' | 'es',
): Promise<string> {
    const matches = matchCrewMember(crew, intent.workerName);
    if (matches.length === 0) {
        const names = crew.map((m) => m.fullName).join(', ') || (lang === 'es' ? 'nadie' : 'no one');
        return lang === 'es'
            ? `No encuentro a "${intent.workerName}" en la cuadrilla. Tengo: ${names}.`
            : `I can't find "${intent.workerName}" on the crew. I have: ${names}.`;
    }
    if (matches.length > 1) {
        return lang === 'es'
            ? `Hay varios con ese nombre: ${matches.map((m) => m.fullName).join(', ')}. ¿A cuál le pregunto?`
            : `More than one match: ${matches.map((m) => m.fullName).join(', ')}. Which one?`;
    }

    const worker = matches[0];
    const blockingRelays = await findBlockingOpenRelays(
        input.sql,
        input.foreman.company_id,
        worker.id,
        intent.question,
        now,
        new PostgresHarnessStorage(input.sql),
    );
    if (blockingRelays.length >= 1) {
        return lang === 'es'
            ? `Ya le escribí a ${worker.fullName} hoy sobre esto y no ha contestado. No lo vuelvo a buscar en este turno.`
            : `I already texted ${worker.fullName} today about this and they haven't answered. I won't ping them again this shift.`;
    }

    const body = workerQuestion(worker, input.foreman.full_name || 'Your foreman', intent.question);
    const status = await dispatchWorkerRelay(
        input, worker, intent.question, body, timeZone, now, 'relay_one',
    );

    if (status === 'held') {
        return lang === 'es'
            ? `Horas tranquilas para ${worker.fullName}. Dejé la pregunta en cola hasta las 6:30 AM.`
            : `Quiet hours for ${worker.fullName}. Queued the question until 6:30 AM.`;
    }
    if (status === 'queued') {
        return lang === 'es'
            ? `Dejé la pregunta en cola para ${worker.fullName}.`
            : `Queued the question for ${worker.fullName}.`;
    }
    if (status === 'skipped') {
        return lang === 'es'
            ? `${worker.fullName} no ha escrito en las últimas 24 horas o ya fue consultado hoy. WhatsApp no deja un mensaje libre fuera de ventana.`
            : `${worker.fullName} hasn't texted in the last 24 hours or was already pinged today, so WhatsApp won't take a freeform message.`;
    }
    if (status === 'failed') {
        return lang === 'es'
            ? `No pude enviarle el mensaje a ${worker.fullName}. Inténtalo otra vez.`
            : `I couldn't send that to ${worker.fullName}. Try again.`;
    }

    return lang === 'es'
        ? `Le escribí a ${worker.fullName}: "${intent.question}". Te paso la respuesta.`
        : `Texted ${worker.fullName}: "${intent.question}". I'll pass you the reply.`;
}

export async function loadCrewDay(
    sql: Sql,
    foreman: ForemanActor,
    now: Date,
): Promise<{ crew: CrewMemberDay[]; label: string; timeZone: string }> {
    const nodes = await sql`
        SELECT timezone FROM nodes WHERE id = ${foreman.company_id}
    `;
    const timeZone = (nodes[0]?.timezone as string) || 'UTC';
    const bounds = zonedDayBounds(timeZone, now);

    const people = await sql`
        SELECT m.id, m.full_name, m.phone_number, m.language_preference, m.last_inbound_at, m.member_kind,
            a.site_name AS assigned_job
        FROM members m
        LEFT JOIN worker_site_activity a ON a.member_id = m.id AND a.company_id = m.company_id
            AND a.at_time >= ${bounds.start} AND a.at_time < ${bounds.end}
        WHERE m.company_id = ${foreman.company_id}
          AND m.status = 'active'
          AND m.id <> ${foreman.id}
    ` as MemberRow[];

    const roster = people.filter(p => p.member_kind !== 'foreman');

    const txns = await sql`
        SELECT t.user_id, t.time, p.name AS project_name
        FROM txns t
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.company_id = ${foreman.company_id}
          AND t.created_at >= ${bounds.start}
          AND t.created_at < ${bounds.end}
    ` as TxnRow[];

    const drafts = await sql`
        SELECT b.member_id, b.summary, p.name AS project_name
        FROM buckets b
        LEFT JOIN projects p ON p.id = b.project_id
        WHERE b.node_id = ${foreman.company_id}
          AND b.status = 'draft_hours_pending'
          AND b.created_at >= ${bounds.start}
          AND b.created_at < ${bounds.end}
    ` as DraftRow[];

    const crew = roster.map((person) => {
        const mine = txns.filter((t) => t.user_id === person.id);
        const pending = drafts.filter((d) => d.member_id === person.id);
        const projects = [...new Set(mine.map((t) => t.project_name).filter((n): n is string => !!n))];
        return {
            id: person.id,
            fullName: person.full_name || person.phone_number,
            phoneNumber: person.phone_number,
            language: langOf(person.language_preference),
            lastInboundAt: person.last_inbound_at,
            hours: mine.reduce((sum, t) => sum + (Number(t.time) || 0), 0),
            ticketCount: mine.length,
            projects,
            assignedJob: person.assigned_job,
            missingHoursTasks: pending.map((d) => d.summary || d.project_name || '').filter(Boolean),
        };
    });

    return { crew, label: bounds.label, timeZone };
}

export interface WorkerRelayInput {
    sql: Sql | TransactionSql;
    worker: {
        id: number;
        company_id: number;
        full_name: string | null;
        language_preference: string | null;
    };
    text: string;
    hasMedia: boolean;
    mediaCount?: number;
    /** Allow forwarding even when the worker replied with photo(s) (e.g. quote-reply or #ticket update). */
    allowMedia?: boolean;
    /** Ticket ID updated by this worker turn, if any, used to match open relays mentioning #ticketId. */
    ticketId?: number;
    /** Optional pre-formatted summary note (e.g. details + photo count + locked hours request). */
    summaryNote?: string;
    now?: Date;
    replyToProviderId?: string | null;
    source?: SourceRef;
    channel?: OutboundIntent['channel'];
}

/**
 * Find an active open SENT relay for this worker that explicitly asks about a #ticket
 * (e.g. "add details to #4"), so a natural photo/detail reply without repeating "#4"
 * correlates directly to #4 instead of creating a new draft ticket.
 */
export async function findActiveTicketRelay(
    sql: Sql | TransactionSql,
    nodeId: number,
    workerId: number,
    now: Date,
): Promise<{ ticketId: number; question: string } | null> {
    const open = await listOpenRelayDeliveries(sql, nodeId, workerId, now, {});
    if (open.length === 0) return null;

    const matching = open
        .map(row => ({
            row,
            ticketId: row.question ? ticketIdFromText(row.question) : null,
        }))
        .filter((entry): entry is { row: RelayDeliveryRow; ticketId: number } => entry.ticketId !== null);

    if (matching.length === 0) return null;

    // Prefer the most recent ticket relay sent within the last 2 hours (or the sole open ticket relay).
    const recentWindowMs = 2 * 60 * 60_000;
    const latest = matching[0];
    const sentMs = latest.row.sent_at ? Date.parse(String(latest.row.sent_at)) : null;
    if (matching.length === 1 || (sentMs !== null && Number.isFinite(sentMs) && now.getTime() - sentMs <= recentWindowMs)) {
        return { ticketId: latest.ticketId, question: latest.row.question ?? '' };
    }
    return null;
}

/** Store the answer and enqueue its delivery to the foreman together. */
export async function maybeForwardWorkerRelay(
    input: WorkerRelayInput,
): Promise<{ reply: string; effectKey: string; foremanName: string } | null> {
    const cleanText = input.text.trim();
    const allowWithMedia = Boolean(input.allowMedia || input.replyToProviderId);
    if (input.hasMedia && !allowWithMedia) return null;
    if (!cleanText && !(allowWithMedia && input.hasMedia) && !input.summaryNote) return null;

    const now = input.now ?? new Date();
    const nodeId = input.worker.company_id;
    return new PostgresHarnessStorage(input.sql).withTransaction(async (storage, tx) => {
        const open = await listOpenRelayDeliveries(tx, nodeId, input.worker.id, now, { providerMessageId: input.replyToProviderId });
        if (open.length === 0) return null;

        let target: RelayDeliveryRow | undefined;
        if (input.ticketId != null) {
            const ticketRe = new RegExp(`(?:#${input.ticketId}\\b|\\bticket\\s*#?\\s*${input.ticketId}\\b)`, 'i');
            target = open.find(row => row.question && ticketRe.test(row.question));
            // Only fall back to a general (non-ticket-specific) relay — NEVER close a relay
            // that explicitly asked about a different ticket (e.g. #4 when worker updated #14).
            if (!target && open.length === 1) {
                const openTicketRef = open[0].question ? ticketIdFromText(open[0].question) : null;
                if (openTicketRef === null) {
                    target = open[0];
                }
            }
        } else if (open.length === 1) {
            target = open[0];
        }
        if (!target) return null;

        const scope = relayScope(nodeId, target.coordinator_id);
        if (!await storage.updateDelivery(scope, target.delivery_id, 'SENT', {
            status: 'ANSWERED', releaseAt: target.release_at?.toISOString() ?? null,
            providerMessageId: target.provider_message_id,
        })) throw new Error('Relay delivery changed during answer processing');
        if (!await storage.updateJobStatus(scope, target.job_id, target.job_status, 'COMPLETED')) {
            throw new Error('Relay job changed during answer processing');
        }

        const workerName = input.worker.full_name || 'A worker';
        const mediaSuffix = input.hasMedia
            ? ` (+${input.mediaCount ?? 1} ${(input.mediaCount ?? 1) === 1 ? 'photo' : 'photos'})`
            : '';
        let note: string;
        if (input.summaryNote) {
            note = target.question
                ? `${workerName} responded to "${target.question}": ${input.summaryNote}`
                : `${workerName} updated: ${input.summaryNote}`;
        } else if (cleanText) {
            note = target.question
                ? `${workerName} replied to "${target.question}": "${cleanText}"${mediaSuffix}`
                : `${workerName} replied: "${cleanText}"${mediaSuffix}`;
        } else {
            note = target.question
                ? `${workerName} replied to "${target.question}" with a photo${mediaSuffix}`
                : `${workerName} sent a photo reply${mediaSuffix}`;
        }

        const effectKey = `relay-reply:${target.job_id}:${target.delivery_id}`;
        await storage.enqueue({
            ...scope, effectKey, version: 1, goal: null,
            source: input.source ?? { provider: 'harness', accountId: `node-${nodeId}`, eventId: effectKey },
            recipientId: target.coordinator_id, purpose: 'relay_reply', channel: input.channel ?? 'whatsapp',
            body: note, releaseAt: now.toISOString(), expiresAt: new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString(),
        });

        const boss = (target.foreman_name || 'your foreman').split(' ')[0];
        const reply = langOf(input.worker.language_preference) === 'es'
            ? `Listo — dejé tu respuesta en cola para ${boss}.`
            : `Got it — I queued your reply for ${boss}.`;
        return { reply, effectKey, foremanName: boss };
    });
}

export function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}
