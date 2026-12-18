import Groq from 'groq-sdk';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'groq-sdk/resources/chat/completions.mjs';
import type { Sql } from 'postgres';
import type { HarnessStorage, JsonValue } from '../../harness/storage.js';
import { recordUsageEvent } from '../costTracker.js';
import { goalTurn } from './goals.js';
import type { ForemanActor } from './handle.js';
import { loadCrewDay } from './handle.js';
import { zonedDayBounds } from './time.js';

export interface ForemanMemoryTurn {
    role: 'user' | 'assistant';
    text: string;
    at: string;
}

export interface ForemanActionHandlers {
    executeBatch?: (calls: ForemanQAToolCall[]) => Promise<string>;
    askWorker: (workerName: string, question: string) => Promise<string>;
    collectProjectStatus: (projectName: string, question: string) => Promise<string>;
    createGoal: (weekly: boolean, objective: string) => Promise<string>;
    updateGoalStatus?: (status: 'completed' | 'open' | 'cancelled', goalQuery: string) => Promise<string>;
}

export interface ForemanQAToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface ForemanQACompletionResult {
    content: string | null;
    toolCalls: ForemanQAToolCall[];
}

export type ForemanQACompletionFn = (params: {
    messages: ChatCompletionMessageParam[];
    tools: ChatCompletionTool[];
    timeoutMs: number;
}) => Promise<ForemanQACompletionResult>;

export interface ForemanQAOptions {
    complete?: ForemanQACompletionFn;
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    maxRounds?: number;
}

export type ForemanQAResult =
    | { handled: true; reply: string; toolsUsed: string[] }
    | { handled: false; reason: 'disabled' | 'not_eligible' | 'work_log_handoff' | 'error' };

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_ROUNDS = 3;
const MAX_HISTORY_MESSAGES = 8;

const QUESTION_START_RE = /^(?:who|what|where|when|which|how|why|did|does|do|is|are|was|were|has|have|can|could|show|list|tell me|give me|qui[eé]n(?:es)?|qu[eé]|d[oó]nde|cu[aá]ndo|cu[aá]l(?:es)?|c[oó]mo|cu[aá]nt[oa]s?|mu[eé]strame|dime)\b/i;
const SHORT_CONTROL_RE = /^(?:yes|no|yep|nope|ok|okay|undo|stop|busy|driving|s[ií]|claro|ocupado|manejando|#?\d+\.?|\d+(?:\.\d+)?\s*(?:h|hr|hrs|hour|hours|horas)?)[.!?]*$/i;

/**
 * Parse stored ActorSession.recentTurns JSON entries into validated memory turns.
 */
export function parseRecentMemoryTurns(
    raw: readonly JsonValue[] | null | undefined,
    limit: number = MAX_HISTORY_MESSAGES,
): ForemanMemoryTurn[] {
    if (!Array.isArray(raw) || limit <= 0) return [];
    const parsed: ForemanMemoryTurn[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        if ((obj.role === 'user' || obj.role === 'assistant') && typeof obj.text === 'string' && obj.text.trim()) {
            parsed.push({
                role: obj.role,
                text: obj.text.trim(),
                at: typeof obj.at === 'string' ? obj.at : '',
            });
        }
    }
    return parsed.slice(-limit);
}

/**
 * True when text looks like a question or lookup rather than a bare work log.
 * Used as a safety guard when System 2 fails/times out so questions don't create bogus work-log drafts.
 */
export function looksLikeQuestion(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    return trimmed.includes('?') || QUESTION_START_RE.test(trimmed);
}

/**
 * Filter out turns that must stay on the deterministic crew logger (media, ticket edits,
 * explicit own hours, bare numeric/control replies).
 */
export function isEligibleForForemanQA(text: string, hasMedia: boolean): boolean {
    const trimmed = text.trim();
    if (hasMedia || !trimmed) return false;
    if (SHORT_CONTROL_RE.test(trimmed)) return false;

    const hasHours = /\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(trimmed);
    const hasTicketRef = /#\d+\b|\bticket\s*#?\s*\d+/i.test(trimmed);
    if (hasTicketRef) {
        // Direct own-ticket edits ("#11 change to 5 hours", "#11 4h", "change ticket 11 to 6")
        // stay on the deterministic crew logger, while foreman questions or worker relays
        // referencing a ticket ("rv add more details to #12", "what is #12?") go to QA/dispatch.
        const isDirectTicketEdit =
            hasHours
            || /^#\d+\b/i.test(trimmed)
            || /^(?:change|set|update|correct|edit|cambia|pon|actualiza)\s+(?:ticket\s*)?#?\d+/i.test(trimmed);
        if (isDirectTicketEdit && !looksLikeQuestion(trimmed)) {
            return false;
        }
    }

    if (hasHours && !looksLikeQuestion(trimmed)
        && !/\b(?:tell|ask|dile|message|notify|let the team know)\b/i.test(trimmed)) return false;

    return true;
}

export const FOREMAN_QA_TOOLS: ChatCompletionTool[] = [
    {
        type: 'function',
        function: {
            name: 'list_crew',
            description: 'List all active crew members assigned to this foreman (name, language, today logged hours, projects).',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_crew_status',
            description: 'Get today’s crew hours, ticket counts, projects, and missing-hours drafts. Optionally filter by project_name or worker_name.',
            parameters: {
                type: 'object',
                properties: {
                    project_name: { type: 'string', description: 'Optional project name substring to filter by.' },
                    worker_name: { type: 'string', description: 'Optional worker name substring to filter by.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_projects',
            description: 'List active construction projects for this company.',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_goals',
            description: 'Get active daily/weekly goals and progress across the foreman’s supervised projects.',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_recent_tickets',
            description: 'List today’s work log tickets/buckets with summary, hours, project, worker, and status. Optionally filter by project_name or worker_name.',
            parameters: {
                type: 'object',
                properties: {
                    project_name: { type: 'string', description: 'Optional project name substring to filter by.' },
                    worker_name: { type: 'string', description: 'Optional worker name substring to filter by.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'relay_to_worker',
            description: 'Send a policy-gated message, instruction, or question to a specific crew member (including asking them to update or add details to their own ticket like #12). Enforces quiet hours, 1-relay-per-shift cap, and 24h WhatsApp window.',
            parameters: {
                type: 'object',
                properties: {
                    worker_name: { type: 'string', description: 'First name or full name of the crew member.' },
                    question: { type: 'string', description: 'The question, note, or instruction to relay to the worker.' },
                },
                required: ['worker_name', 'question'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'relay_to_project_crew',
            description: 'Send a policy-gated message or status question to crew members on a specific project, or pass project_name="all" to notify the entire active team.',
            parameters: {
                type: 'object',
                properties: {
                    project_name: { type: 'string', description: 'Project name to fan out to, or "all" for the entire team.' },
                    question: { type: 'string', description: 'The message or status question to send to the crew.' },
                },
                required: ['project_name', 'question'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_goal',
            description: 'Create one or more tracked site asks / goals for a job site when the Boss or Field Lead states what needs to get done (e.g. "At Westside, dig north trench and fix back gate", "Need framing wrapped up on RV today"). Always include the site name in objective if mentioned.',
            parameters: {
                type: 'object',
                properties: {
                    timeframe: {
                        type: 'string',
                        enum: ['today', 'this_week'],
                        description: 'Whether the ask is for today or this week.',
                    },
                    objective: { type: 'string', description: 'Natural directive including site name and one or more deliverables (e.g. "At Westside: dig north trench and fix back gate").' },
                },
                required: ['timeframe', 'objective'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_goal_status',
            description: 'Mark a site ask / goal as completed, reopen it, or cancel it by goal ID or title substring (e.g. "back gate", "#3").',
            parameters: {
                type: 'object',
                properties: {
                    status: {
                        type: 'string',
                        enum: ['completed', 'open', 'cancelled'],
                        description: '"completed" to check off a goal, "open" to reopen it, "cancelled" to drop it.',
                    },
                    goal_query: {
                        type: 'string',
                        description: 'Goal title phrase (e.g. "back gate") or "#ID".',
                    },
                },
                required: ['status', 'goal_query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'handoff_to_work_log',
            description: 'Hand off the foreman’s own reported work only. Include alongside other requested actions when the report is separate.',
            parameters: {
                type: 'object',
                properties: {
                    reason: { type: 'string', description: 'Short reason why this is a work log rather than a question.' },
                },
                additionalProperties: false,
            },
        },
    },
];

function buildSystemPrompt(foremanName: string, lang: 'en' | 'es', todayLabel: string): string {
    const languageLine = lang === 'es'
        ? 'Reply in Spanish (concise WhatsApp style, plain text, no markdown tables).'
        : 'Reply in English (concise WhatsApp style, plain text, no markdown tables).';

    return [
        `You are the field dispatcher assistant for foreman ${foremanName}. Today is ${todayLabel}.`,
        languageLine,
        'Strict rules:',
        '1. Use the provided read tools to look up real crew, hours, tickets, projects, and goals. NEVER invent names, hours, projects, or statuses.',
        '2. Use recent conversation context to resolve follow-ups (e.g., "what about Westside?" or "ask him if framing is done").',
        '3. If the foreman wants to message, instruct, or check with a worker (including addressing them by name like "rv add more details to #12"), notify a project crew or the entire team (project_name="all"), or set a goal, call the policy-gated action tool (relay_to_worker, relay_to_project_crew, or create_goal). If unsure whether the first word is a crew member, call list_crew first.',
        '4. Return every requested action together in spoken order. Copy recipient names and instruction text from the request. Include handoff_to_work_log only for their own explicit labor, after dispatches.',
        '5. You CANNOT edit payroll or change anyone’s hours directly. If asked to change someone’s hours directly, refuse and say the worker must text the correction or edit it in the office app — however, relaying a request for the worker to update their own ticket is allowed via relay_to_worker.',
        '6. Keep replies short, scannable, and accurate (use simple "•" bullets for lists).',
        '7. NEVER mention internal function or tool names (such as handoff_to_work_log, list_crew, relay_to_worker) in replies. If asked what you can do, explain capabilities in plain language (crew status, goals, relaying messages, adding/moving crew, creating/updating sites, translating, and logging work).',
    ].join('\n');
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            onTimeout?.();
            reject(new Error(`Foreman QA timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

function createGroqQACompletion(options: ForemanQAOptions): ForemanQACompletionFn {
    let cachedClient: Groq | null = null;
    let cachedKey: string | null = null;

    return async ({ messages, tools, timeoutMs }) => {
        const apiKey = options.apiKey ?? process.env.GROQ_API_KEY ?? '';
        if (!apiKey.trim()) {
            throw new Error('Missing GROQ_API_KEY');
        }
        if (!cachedClient || cachedKey !== apiKey) {
            cachedClient = new Groq({ apiKey });
            cachedKey = apiKey;
        }
        const controller = new AbortController();
        const model = options.model || process.env.FOREMAN_QA_MODEL || process.env.GENERAL_MODEL || 'openai/gpt-oss-20b';
        const startedAt = Date.now();
        const call = cachedClient.chat.completions.create(
            {
                model,
                temperature: 0.1,
                max_tokens: 400,
                messages,
                tools,
                tool_choice: 'auto',
            },
            { signal: controller.signal },
        );

        const completion = await withTimeout(call, timeoutMs, () => controller.abort());
        await recordUsageEvent({
            category: 'llm_qa',
            provider: 'groq',
            modelOrChannel: model,
            providerRef: completion.id ?? null,
            inputUnits: completion.usage?.prompt_tokens ?? 0,
            outputUnits: completion.usage?.completion_tokens ?? 0,
            latencyMs: Date.now() - startedAt,
            metadata: { toolCalls: completion.choices[0]?.message?.tool_calls?.map(tc => tc.function?.name) ?? [] },
        });
        const message = completion.choices[0]?.message;
        const toolCalls: ForemanQAToolCall[] = (message?.tool_calls ?? []).map((tc) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
                const raw = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    parsedArgs = raw as Record<string, unknown>;
                }
            } catch {
                parsedArgs = {};
            }
            return {
                id: tc.id,
                name: tc.function?.name ?? '',
                arguments: parsedArgs,
            };
        });

        return {
            content: message?.content?.trim() || null,
            toolCalls,
        };
    };
}

interface TicketRow {
    id: number;
    summary: string | null;
    hours: string | number | null;
    status: string | null;
    lifecycle_state: string | null;
    worker_name: string | null;
    project_name: string | null;
    goal_id?: number | null;
    goal_signal?: string | null;
    goal_title?: string | null;
}

async function executeReadOnlyTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: {
        sql: Sql;
        foreman: ForemanActor;
        now: Date;
        harnessStorage?: HarnessStorage;
    },
): Promise<unknown> {
    const projectFilter = typeof args.project_name === 'string' ? args.project_name.trim().toLowerCase() : '';
    const workerFilter = typeof args.worker_name === 'string' ? args.worker_name.trim().toLowerCase() : '';

    if (toolName === 'list_crew') {
        const { crew, label, timeZone } = await loadCrewDay(ctx.sql, ctx.foreman, ctx.now);
        return {
            date: label,
            timeZone,
            count: crew.length,
            crew: crew.map((m) => ({
                name: m.fullName,
                language: m.language,
                hoursToday: m.hours,
                projectsToday: m.projects,
                missingHoursTasks: m.missingHoursTasks,
            })),
        };
    }

    if (toolName === 'get_crew_status') {
        const { crew, label, timeZone } = await loadCrewDay(ctx.sql, ctx.foreman, ctx.now);
        let filtered = crew;
        if (projectFilter) {
            filtered = filtered.filter((m) =>
                m.projects.some((p) => p.toLowerCase().includes(projectFilter))
                || m.missingHoursTasks.some((t) => t.toLowerCase().includes(projectFilter)),
            );
        }
        if (workerFilter) {
            filtered = filtered.filter((m) => m.fullName.toLowerCase().includes(workerFilter));
        }
        const totalHours = filtered.reduce((sum, m) => sum + m.hours, 0);
        const missingCount = filtered.filter((m) => m.missingHoursTasks.length > 0 || (m.hours === 0 && m.ticketCount === 0)).length;
        return {
            date: label,
            timeZone,
            totalHours,
            missingCount,
            crew: filtered.map((m) => ({
                name: m.fullName,
                hoursToday: m.hours,
                ticketCount: m.ticketCount,
                projects: m.projects,
                missingHoursTasks: m.missingHoursTasks,
            })),
        };
    }

    if (toolName === 'list_projects') {
        const rows = await ctx.sql<{ id: number; name: string }[]>`
            SELECT id, name
            FROM projects
            WHERE node_id = ${ctx.foreman.company_id}
              AND is_active = true
              AND NOT is_inbox
            ORDER BY id
        `;
        return {
            count: rows.length,
            projects: rows.map((r) => ({ id: r.id, name: r.name })),
        };
    }

    if (toolName === 'get_goals') {
        const summary = await goalTurn(
            ctx.sql,
            ctx.foreman,
            { kind: 'view' },
            ctx.now,
            undefined,
            { storage: ctx.harnessStorage },
        );
        return { goalsSummary: summary };
    }

    if (toolName === 'get_recent_tickets') {
        const nodes = await ctx.sql<{ timezone: string | null }[]>`
            SELECT timezone FROM nodes WHERE id = ${ctx.foreman.company_id}
        `;
        const timeZone = nodes[0]?.timezone || 'UTC';
        const bounds = zonedDayBounds(timeZone, ctx.now);
        let rows: TicketRow[] = [];
        try {
            rows = await ctx.sql<TicketRow[]>`
                SELECT b.id, b.summary, b.hours, b.status, b.lifecycle_state,
                       m.full_name AS worker_name, p.name AS project_name,
                       b.goal_id, b.goal_signal, sg.title AS goal_title
                FROM buckets b
                LEFT JOIN members m ON m.id = b.member_id
                LEFT JOIN projects p ON p.id = b.project_id
                LEFT JOIN site_goals sg ON sg.id = b.goal_id
                WHERE b.node_id = ${ctx.foreman.company_id}
                  AND b.created_at >= ${bounds.start}
                  AND b.created_at < ${bounds.end}
                ORDER BY b.id DESC
                LIMIT 30
            `;
        } catch {
            rows = await ctx.sql<TicketRow[]>`
                SELECT b.id, b.summary, b.hours, b.status, b.lifecycle_state,
                       m.full_name AS worker_name, p.name AS project_name
                FROM buckets b
                LEFT JOIN members m ON m.id = b.member_id
                LEFT JOIN projects p ON p.id = b.project_id
                WHERE b.node_id = ${ctx.foreman.company_id}
                  AND b.created_at >= ${bounds.start}
                  AND b.created_at < ${bounds.end}
                ORDER BY b.id DESC
                LIMIT 30
            `;
        }
        let filtered: TicketRow[] = rows;
        if (projectFilter) {
            filtered = filtered.filter((r) => (r.project_name ?? '').toLowerCase().includes(projectFilter));
        }
        if (workerFilter) {
            filtered = filtered.filter((r) => (r.worker_name ?? '').toLowerCase().includes(workerFilter));
        }
        return {
            date: bounds.label,
            count: filtered.length,
            tickets: filtered.map((r) => ({
                id: r.id,
                workerName: r.worker_name ?? 'Unknown',
                projectName: r.project_name ?? 'Unassigned',
                summary: r.summary ?? '',
                hours: r.hours !== null && r.hours !== undefined ? Number(r.hours) : null,
                status: r.lifecycle_state ?? r.status ?? 'unknown',
                linkedGoal: r.goal_title ? { id: r.goal_id, title: r.goal_title, signal: r.goal_signal } : null,
            })),
        };
    }

    return { error: `Unknown tool: ${toolName}` };
}

async function tryExecutePolicyGatedAction(
    tc: ForemanQAToolCall,
    actions: ForemanActionHandlers | undefined,
): Promise<string | null> {
    if (!actions) return null;

    if (tc.name === 'relay_to_worker') {
        const workerName = typeof tc.arguments.worker_name === 'string' ? tc.arguments.worker_name.trim() : '';
        const question = typeof tc.arguments.question === 'string' ? tc.arguments.question.trim() : '';
        if (workerName && question) {
            return actions.askWorker(workerName, question.slice(0, 500));
        }
    }

    if (tc.name === 'relay_to_project_crew') {
        const projectName = typeof tc.arguments.project_name === 'string' ? tc.arguments.project_name.trim() : '';
        const question = typeof tc.arguments.question === 'string' ? tc.arguments.question.trim() : '';
        if (projectName && question) {
            return actions.collectProjectStatus(projectName, question.slice(0, 500));
        }
    }

    if (tc.name === 'create_goal') {
        const timeframe = tc.arguments.timeframe === 'this_week' ? 'this_week' : 'today';
        const objective = typeof tc.arguments.objective === 'string' ? tc.arguments.objective.trim() : '';
        if (objective) {
            return actions.createGoal(timeframe === 'this_week', objective);
        }
    }

    if (tc.name === 'update_goal_status' && actions.updateGoalStatus) {
        const rawStatus = tc.arguments.status;
        const status = rawStatus === 'open' || rawStatus === 'cancelled' ? rawStatus : 'completed';
        const goalQuery = typeof tc.arguments.goal_query === 'string' ? tc.arguments.goal_query.trim() : '';
        if (goalQuery) {
            return actions.updateGoalStatus(status, goalQuery);
        }
    }

    return null;
}

export async function runForemanQA(input: {
    sql: Sql;
    foreman: ForemanActor;
    text: string;
    hasMedia: boolean;
    now: Date;
    harnessStorage?: HarnessStorage;
    recentTurns?: readonly ForemanMemoryTurn[];
    historyLimit?: number;
    actions?: ForemanActionHandlers;
    options?: ForemanQAOptions;
}): Promise<ForemanQAResult> {
    if (!isEligibleForForemanQA(input.text, input.hasMedia)) {
        return { handled: false, reason: 'not_eligible' };
    }

    const opts = input.options ?? {};
    const apiKey = opts.apiKey ?? process.env.GROQ_API_KEY ?? '';
    if (!opts.complete && !apiKey.trim()) {
        return { handled: false, reason: 'disabled' };
    }

    const lang: 'en' | 'es' = input.foreman.language_preference === 'es' ? 'es' : 'en';
    const foremanName = input.foreman.full_name || (lang === 'es' ? 'jefe' : 'Foreman');
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
    const complete = opts.complete ?? createGroqQACompletion(opts);

    let todayLabel = input.now.toISOString().slice(0, 10);
    try {
        const nodes = await input.sql<{ timezone: string | null }[]>`
            SELECT timezone FROM nodes WHERE id = ${input.foreman.company_id}
        `;
        const tz = nodes[0]?.timezone || 'UTC';
        todayLabel = zonedDayBounds(tz, input.now).label;
    } catch {
        // Fall back to UTC date label if timezone lookup fails.
    }

    const effectiveLimit = input.historyLimit !== undefined ? Math.max(0, input.historyLimit) : MAX_HISTORY_MESSAGES;
    const historyMessages: ChatCompletionMessageParam[] = effectiveLimit > 0
        ? (input.recentTurns ?? [])
            .slice(-effectiveLimit)
            .map((turn) => ({
                role: turn.role,
                content: turn.text,
            }))
        : [];

    const messages: ChatCompletionMessageParam[] = [
        { role: 'system', content: buildSystemPrompt(foremanName, lang, todayLabel) },
        ...historyMessages,
        { role: 'user', content: input.text.trim() },
    ];
    const toolsUsed: string[] = [];

    try {
        for (let round = 0; round < maxRounds; round += 1) {
            const response = await complete({
                messages,
                tools: FOREMAN_QA_TOOLS,
                timeoutMs,
            });

            if (response.toolCalls.length === 0) {
                if (response.content) {
                    return { handled: true, reply: response.content, toolsUsed };
                }
                break;
            }

            const actions = response.toolCalls.filter(tc => [
                'relay_to_worker', 'relay_to_project_crew', 'create_goal', 'update_goal_status', 'handoff_to_work_log',
            ].includes(tc.name));
            if (actions.length) {
                toolsUsed.push(...actions.map(tc => tc.name));
                if (actions.length === 1 && actions[0].name === 'handoff_to_work_log') {
                    return { handled: false, reason: 'work_log_handoff' };
                }
                // Stop the completion loop before any mutation. An execution error
                // must propagate to the controller, never fall through to payroll.
                if (input.actions?.executeBatch) {
                    return input.actions.executeBatch(actions).then(reply => ({ handled: true as const, reply, toolsUsed }));
                }
                const replies: string[] = [];
                for (const tc of actions.slice(0, 8)) {
                    const result = await tryExecutePolicyGatedAction(tc, input.actions).catch(() => null);
                    replies.push(result ?? (lang === 'es' ? 'Instrucción no ejecutada.' : 'Instruction not run.'));
                }
                return { handled: true, reply: replies.join('\n'), toolsUsed };
            }

            messages.push({
                role: 'assistant',
                content: response.content ?? '',
                tool_calls: response.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function' as const,
                    function: {
                        name: tc.name,
                        arguments: JSON.stringify(tc.arguments),
                    },
                })),
            });

            for (const tc of response.toolCalls) {
                toolsUsed.push(tc.name);
                let toolOutput: unknown;
                try {
                    toolOutput = await executeReadOnlyTool(tc.name, tc.arguments, {
                        sql: input.sql,
                        foreman: input.foreman,
                        now: input.now,
                        harnessStorage: input.harnessStorage,
                    });
                } catch (toolError) {
                    console.error(`[ForemanQA] tool ${tc.name} failed:`, toolError);
                    toolOutput = { error: 'Tool lookup failed' };
                }
                messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify(toolOutput),
                });
            }
        }
    } catch (error) {
        console.error('[ForemanQA] System 2 Q&A failed:', error);
        if (looksLikeQuestion(input.text)) {
            return {
                handled: true,
                reply: lang === 'es'
                    ? 'No pude consultar eso ahora mismo. Intenta con "cuadrilla", "resumen" o "proyectos".'
                    : 'I couldn’t look that up right now. Try "crew", "status", or "projects".',
                toolsUsed,
            };
        }
        return { handled: false, reason: 'error' };
    }

    if (looksLikeQuestion(input.text)) {
        return {
            handled: true,
            reply: lang === 'es'
                ? 'No pude responder eso. Intenta con "cuadrilla", "resumen" o "proyectos".'
                : 'I couldn’t answer that. Try "crew", "status", or "projects".',
            toolsUsed,
        };
    }

    return { handled: false, reason: 'error' };
}
