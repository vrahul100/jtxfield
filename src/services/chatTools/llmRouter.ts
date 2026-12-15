import Groq from 'groq-sdk';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'groq-sdk/resources/chat/completions.mjs';
import { handleCrewWebhookTurn } from '../../harness/crew.js';
import { recordUsageEvent } from '../costTracker.js';
import {
    buildWorkingMemoryPacket,
    formatWorkingMemoryState,
} from './memory.js';
import { actorLang, actorRole } from './shared.js';
import { crewOnboardingTool } from './tools/crewOnboarding.js';
import { crewRosterTool } from './tools/crewRoster.js';
import { languagePreferenceTool } from './tools/languagePreference.js';
import { siteDirectoryTool } from './tools/siteDirectory.js';
import { siteManagementTool } from './tools/siteManagement.js';
import { translateTextWithGroq, translateTool } from './tools/translate.js';
import { workerSelfServiceTool } from './tools/workerSelfService.js';
import type { ChatActorRole, ChatLanguage, ChatToolContext, ChatToolOutcome } from './types.js';

export interface SmartRouterToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface SmartRouterCompletionResult {
    content: string | null;
    toolCalls: SmartRouterToolCall[];
}

export type SmartRouterCompletionFn = (params: {
    messages: ChatCompletionMessageParam[];
    tools: ChatCompletionTool[];
    timeoutMs: number;
}) => Promise<SmartRouterCompletionResult>;

export interface SmartChatRouterOptions {
    complete?: SmartRouterCompletionFn;
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    maxRounds?: number;
    contextLimitOverride?: number;
}

const DEFAULT_TIMEOUT_MS = 7000;
const DEFAULT_MAX_ROUNDS = 2;

const WORKER_TOOL_SCHEMAS: readonly ChatCompletionTool[] = [
    {
        type: 'function',
        function: {
            name: 'get_ticket_details',
            description: 'Read full details (summary, raw text, hours, project, flags, GPS status) for a specific ticket ID.',
            parameters: {
                type: 'object',
                properties: {
                    ticket_id: { type: 'integer', description: 'Numeric ticket ID (e.g. 38).' },
                },
                required: ['ticket_id'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'translate_ticket',
            description: 'Translate a ticket’s work text/summary into English or Spanish. Set save_to_ticket=true ONLY if the user explicitly asked to update/overwrite the ticket with the translation.',
            parameters: {
                type: 'object',
                properties: {
                    ticket_id: { type: 'integer', description: 'Numeric ticket ID.' },
                    target_language: { type: 'string', enum: ['en', 'es'], description: 'Target language ("en" or "es").' },
                    save_to_ticket: { type: 'boolean', description: 'If true and ticket is editable, also update the ticket summary.' },
                },
                required: ['ticket_id', 'target_language'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'translate_text',
            description: 'Translate a piece of text (or the previous message) into English or Spanish.',
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'Exact text to translate.' },
                    target_language: { type: 'string', enum: ['en', 'es'] },
                },
                required: ['text', 'target_language'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_my_hours',
            description: 'Look up the sender’s logged hours for today or this week.',
            parameters: {
                type: 'object',
                properties: {
                    period: { type: 'string', enum: ['today', 'week'] },
                },
                required: ['period'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_my_tickets',
            description: 'List the sender’s work tickets logged today.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_sites',
            description: 'List active job sites for the company.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_site_address',
            description: 'Look up a job site’s street address and Google Maps link.',
            parameters: {
                type: 'object',
                properties: {
                    site_query: { type: 'string', description: 'Site name or partial name.' },
                },
                required: ['site_query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_own_ticket_hours',
            description: 'Change hours on one of the sender’s OWN editable tickets (never another worker’s ticket).',
            parameters: {
                type: 'object',
                properties: {
                    ticket_id: { type: 'integer' },
                    hours: { type: 'number', description: 'New hours value (e.g. 4 or 3.5).' },
                },
                required: ['ticket_id', 'hours'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'move_own_ticket_project',
            description: 'Move one of the sender’s OWN editable tickets to another active job site.',
            parameters: {
                type: 'object',
                properties: {
                    ticket_id: { type: 'integer' },
                    site_name: { type: 'string', description: 'Target active site name.' },
                },
                required: ['ticket_id', 'site_name'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'switch_language',
            description: 'Persistently switch the sender’s preferred chat language to English or Spanish.',
            parameters: {
                type: 'object',
                properties: {
                    language: { type: 'string', enum: ['en', 'es'] },
                },
                required: ['language'],
                additionalProperties: false,
            },
        },
    },
];

const FOREMAN_ONLY_TOOL_SCHEMAS: readonly ChatCompletionTool[] = [
    {
        type: 'function',
        function: {
            name: 'onboard_crew_member',
            description: 'Add/onboard a new worker by full name and E.164 phone number, optionally assigning a site.',
            parameters: {
                type: 'object',
                properties: {
                    worker_name: { type: 'string' },
                    phone_number: { type: 'string', description: 'Phone number with country code, e.g. +12025550199.' },
                    site_name: { type: 'string', description: 'Optional active site name.' },
                },
                required: ['worker_name', 'phone_number'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'move_crew_member',
            description: 'Move an active worker to another job site.',
            parameters: {
                type: 'object',
                properties: {
                    worker_name: { type: 'string' },
                    to_site: { type: 'string' },
                },
                required: ['worker_name', 'to_site'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_site',
            description: 'Create a new job site (optionally with a street address for automatic geocoding).',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    address: { type: 'string' },
                },
                required: ['name'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_site',
            description: 'Update an existing site’s street address, geofence radius (50-5000m), or aliases.',
            parameters: {
                type: 'object',
                properties: {
                    site_query: { type: 'string' },
                    address: { type: 'string' },
                    radius_meters: { type: 'integer' },
                    aliases: { type: 'array', items: { type: 'string' } },
                },
                required: ['site_query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'request_remove_worker',
            description: 'Start the 1-step YES/NO confirmation flow to deactivate a worker (never deletes past tickets).',
            parameters: {
                type: 'object',
                properties: {
                    worker_name: { type: 'string' },
                },
                required: ['worker_name'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'request_close_site',
            description: 'Start the 1-step YES/NO confirmation flow to close/archive an active job site.',
            parameters: {
                type: 'object',
                properties: {
                    site_query: { type: 'string' },
                },
                required: ['site_query'],
                additionalProperties: false,
            },
        },
    },
];

const FOREMAN_ONLY_TOOL_NAMES = new Set(FOREMAN_ONLY_TOOL_SCHEMAS.map((t) => t.function.name));

export function getExposedToolSchemasForRole(role: ChatActorRole): ChatCompletionTool[] {
    return role === 'foreman'
        ? [...WORKER_TOOL_SCHEMAS, ...FOREMAN_ONLY_TOOL_SCHEMAS]
        : [...WORKER_TOOL_SCHEMAS];
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Smart chat router timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

function createGroqRouterCompletion(options: SmartChatRouterOptions): SmartRouterCompletionFn {
    let cachedClient: Groq | null = null;
    let cachedKey: string | null = null;

    return async ({ messages, tools, timeoutMs }) => {
        const apiKey = options.apiKey ?? process.env.GROQ_API_KEY ?? '';
        if (!apiKey.trim()) throw new Error('Missing GROQ_API_KEY');
        if (!cachedClient || cachedKey !== apiKey) {
            cachedClient = new Groq({ apiKey });
            cachedKey = apiKey;
        }
        const model = options.model ?? process.env.GENERAL_MODEL ?? 'openai/gpt-oss-20b';
        const response = await withTimeout(
            cachedClient.chat.completions.create({
                model,
                messages,
                tools,
                tool_choice: 'auto',
                temperature: 0.1,
                max_tokens: 450,
            }),
            timeoutMs,
        );

        await recordUsageEvent({
            category: 'llm_general',
            provider: 'groq',
            modelOrChannel: model,
            inputUnits: response.usage?.prompt_tokens ?? 0,
            outputUnits: response.usage?.completion_tokens ?? 0,
            metadata: { purpose: 'smart_chat_router' },
        });

        const msg = response.choices[0]?.message;
        const toolCalls: SmartRouterToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
                const raw = JSON.parse(tc.function.arguments || '{}');
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    parsedArgs = raw as Record<string, unknown>;
                }
            } catch {
                parsedArgs = {};
            }
            return { id: tc.id, name: tc.function.name, arguments: parsedArgs };
        });

        return {
            content: msg?.content ? msg.content.trim() : null,
            toolCalls,
        };
    };
}

async function executeSmartToolCall(
    ctx: ChatToolContext,
    name: string,
    args: Record<string, unknown>,
): Promise<{ ok: boolean; reply: string; directReply?: boolean }> {
    const role = actorRole(ctx.actor);
    const es = actorLang(ctx.actor) === 'es';

    // Code-enforced RBAC guard (never trust LLM alone)
    if (FOREMAN_ONLY_TOOL_NAMES.has(name) && role !== 'foreman') {
        return {
            ok: false,
            reply: es ? 'Solo un capataz activo puede usar ese comando.' : 'Only an active foreman can perform that action.',
            directReply: true,
        };
    }

    switch (name) {
        case 'get_ticket_details': {
            const ticketId = Number(args.ticket_id);
            if (!Number.isInteger(ticketId) || ticketId <= 0) return { ok: false, reply: 'Invalid ticket_id.' };
            const res = await workerSelfServiceTool.execute(ctx, { kind: 'show_ticket', ticketId });
            return { ok: true, reply: res.reply };
        }

        case 'translate_ticket': {
            const ticketId = Number(args.ticket_id);
            const targetLanguage: ChatLanguage = args.target_language === 'es' ? 'es' : 'en';
            if (!Number.isInteger(ticketId) || ticketId <= 0) return { ok: false, reply: 'Invalid ticket_id.' };
            const res = await translateTool.execute(ctx, { ticketId, targetLanguage });

            if (args.save_to_ticket === true && res.reply.includes('\n')) {
                const translatedBody = res.reply.split('\n').slice(1).join('\n').trim();
                const isForeman = role === 'foreman';
                if (translatedBody) {
                    const updated = await ctx.sql<{ id: number }[]>`
                        UPDATE buckets
                        SET summary = ${translatedBody}
                        WHERE id = ${ticketId}
                          AND node_id = ${ctx.actor.company_id}
                          AND (${isForeman} OR member_id = ${ctx.actor.id})
                          AND status NOT IN ('approved', 'rejected', 'cancelled')
                        RETURNING id
                    `;
                    if (updated.length > 0) {
                        const savedNote = es
                            ? `\n(✅ Resumen del ticket #${ticketId} actualizado.)`
                            : `\n(✅ Updated ticket #${ticketId} summary.)`;
                        return { ok: true, reply: `${res.reply}${savedNote}`, directReply: true };
                    }
                }
            }
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'translate_text': {
            const text = typeof args.text === 'string' ? args.text.trim() : '';
            const targetLanguage: ChatLanguage = args.target_language === 'es' ? 'es' : 'en';
            if (!text) return { ok: false, reply: 'Missing text to translate.' };
            const translate = ctx.translateFn ?? translateTextWithGroq;
            const translated = await translate({ text, targetLanguage });
            return { ok: true, reply: translated, directReply: true };
        }

        case 'get_my_hours': {
            const period = args.period === 'week' ? 'week' : 'today';
            const res = await workerSelfServiceTool.execute(ctx, { kind: 'my_hours', period });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'list_my_tickets': {
            const res = await workerSelfServiceTool.execute(ctx, { kind: 'my_tickets' });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'list_sites': {
            const res = await siteDirectoryTool.execute(ctx, { kind: 'list_sites' });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'get_site_address': {
            const query = typeof args.site_query === 'string' ? args.site_query.trim() : '';
            if (!query) return { ok: false, reply: 'Missing site_query.' };
            const res = await siteDirectoryTool.execute(ctx, { kind: 'site_address', query });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'switch_language': {
            const language: ChatLanguage = args.language === 'es' ? 'es' : 'en';
            const res = await languagePreferenceTool.execute(ctx, { language });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'update_own_ticket_hours': {
            const ticketId = Number(args.ticket_id);
            const hours = Number(args.hours);
            if (!Number.isInteger(ticketId) || ticketId <= 0 || !Number.isFinite(hours) || hours <= 0 || hours > 24) {
                return { ok: false, reply: 'Invalid ticket_id or hours (must be > 0 and <= 24).' };
            }
            const res = await handleCrewWebhookTurn({
                sql: ctx.sql,
                member: {
                    id: ctx.actor.id,
                    company_id: ctx.actor.company_id,
                    full_name: ctx.actor.full_name,
                    phone_number: ctx.actor.phone_number ?? '',
                    language_preference: ctx.actor.language_preference,
                },
                text: `#${ticketId} ${hours} hours`,
                now: ctx.now,
                sourceProvider: ctx.surface === 'web_chat' ? 'web_chat' : 'twilio',
            });
            return { ok: res.handled, reply: res.reply || 'Updated.', directReply: true };
        }

        case 'move_own_ticket_project': {
            const ticketId = Number(args.ticket_id);
            const siteName = typeof args.site_name === 'string' ? args.site_name.trim() : '';
            if (!Number.isInteger(ticketId) || ticketId <= 0 || !siteName) {
                return { ok: false, reply: 'Invalid ticket_id or site_name.' };
            }
            const res = await handleCrewWebhookTurn({
                sql: ctx.sql,
                member: {
                    id: ctx.actor.id,
                    company_id: ctx.actor.company_id,
                    full_name: ctx.actor.full_name,
                    phone_number: ctx.actor.phone_number ?? '',
                    language_preference: ctx.actor.language_preference,
                },
                text: `move #${ticketId} to ${siteName}`,
                now: ctx.now,
                sourceProvider: ctx.surface === 'web_chat' ? 'web_chat' : 'twilio',
            });
            return { ok: res.handled, reply: res.reply || 'Moved.', directReply: true };
        }

        case 'onboard_crew_member': {
            const workerName = typeof args.worker_name === 'string' ? args.worker_name.trim() : '';
            const phone = typeof args.phone_number === 'string' ? args.phone_number.trim() : '';
            const site = typeof args.site_name === 'string' ? args.site_name.trim() : undefined;
            if (!workerName || !phone) return { ok: false, reply: 'Missing worker_name or phone_number.' };
            const res = await crewOnboardingTool.execute(ctx, {
                kind: 'add',
                worker: { name: workerName, phone },
                job: site || undefined,
            });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'move_crew_member': {
            const workerName = typeof args.worker_name === 'string' ? args.worker_name.trim() : '';
            const toSite = typeof args.to_site === 'string' ? args.to_site.trim() : '';
            if (!workerName || !toSite) return { ok: false, reply: 'Missing worker_name or to_site.' };
            const res = await crewRosterTool.execute(ctx, { kind: 'move_worker', workerName, toSite });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'create_site': {
            const siteName = typeof args.name === 'string' ? args.name.trim() : '';
            const address = typeof args.address === 'string' ? args.address.trim() : undefined;
            if (!siteName) return { ok: false, reply: 'Missing site name.' };
            const res = await siteManagementTool.execute(ctx, { kind: 'create_site', name: siteName, address });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'update_site': {
            const siteQuery = typeof args.site_query === 'string' ? args.site_query.trim() : '';
            if (!siteQuery) return { ok: false, reply: 'Missing site_query.' };
            const replies: string[] = [];
            if (typeof args.address === 'string' && args.address.trim()) {
                const r = await siteManagementTool.execute(ctx, { kind: 'update_site_address', siteQuery, address: args.address.trim() });
                replies.push(r.reply);
            }
            if (typeof args.radius_meters === 'number' && Number.isFinite(args.radius_meters)) {
                const r = await siteManagementTool.execute(ctx, { kind: 'update_site_radius', siteQuery, radiusMeters: args.radius_meters });
                replies.push(r.reply);
            }
            if (Array.isArray(args.aliases) && args.aliases.length > 0) {
                const aliases = args.aliases.map((a) => String(a).trim()).filter(Boolean);
                if (aliases.length > 0) {
                    const r = await siteManagementTool.execute(ctx, { kind: 'add_site_aliases', siteQuery, aliases });
                    replies.push(r.reply);
                }
            }
            if (replies.length === 0) return { ok: false, reply: 'Specify address, radius_meters, or aliases to update.' };
            return { ok: true, reply: replies.join('\n'), directReply: true };
        }

        case 'request_remove_worker': {
            const workerName = typeof args.worker_name === 'string' ? args.worker_name.trim() : '';
            if (!workerName) return { ok: false, reply: 'Missing worker_name.' };
            const res = await crewRosterTool.execute(ctx, { kind: 'deactivate_worker', workerName });
            return { ok: true, reply: res.reply, directReply: true };
        }

        case 'request_close_site': {
            const siteQuery = typeof args.site_query === 'string' ? args.site_query.trim() : '';
            if (!siteQuery) return { ok: false, reply: 'Missing site_query.' };
            const res = await siteManagementTool.execute(ctx, { kind: 'close_site', siteQuery });
            return { ok: true, reply: res.reply, directReply: true };
        }

        default:
            return { ok: false, reply: `Unknown tool: ${name}` };
    }
}

/**
 * Tier 2 Unified Context-Aware LLM Tool Router.
 * Invoked only for conversational/ambiguous turns that didn't match a high-precision Tier 1
 * fast path or valid work log. Uses the company's configurable `chat_context_messages` dial
 * (0..30 turns) + compact Working-Memory Packet + role-filtered tool schemas.
 */
export async function runSmartChatRouter(
    ctx: ChatToolContext,
    options: SmartChatRouterOptions = {},
): Promise<ChatToolOutcome> {
    const cleanText = ctx.text.trim();
    if (!cleanText || ctx.hasMedia) {
        return { handled: false, reply: '' };
    }

    // Never hit live Groq API in NODE_ENV === 'test' unless a test explicitly injects `complete`
    const hasCustomComplete = typeof options.complete === 'function';
    if (!hasCustomComplete && (process.env.NODE_ENV === 'test' || !(options.apiKey ?? process.env.GROQ_API_KEY)?.trim())) {
        return { handled: false, reply: '' };
    }

    const memory = await buildWorkingMemoryPacket(ctx.sql, ctx.actor, {
        now: ctx.now,
        contextLimitOverride: options.contextLimitOverride,
    });
    const tools = getExposedToolSchemasForRole(memory.role);
    const complete = options.complete ?? createGroqRouterCompletion(options);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;

    const langLine = memory.language === 'es'
        ? 'Reply in concise, natural Spanish (WhatsApp style, no markdown tables).'
        : 'Reply in concise, natural English (WhatsApp style, no markdown tables).';

    const systemPrompt = [
        `You are Jentyx, a smart bilingual field-crew assistant helping ${ctx.actor.full_name || 'the user'}.`,
        langLine,
        'Working memory:',
        formatWorkingMemoryState(memory),
        'Rules:',
        '1. Use the provided tools whenever the user asks to translate a ticket/message, check tickets/hours/sites/flags, edit their own ticket, switch language, or (if foreman) manage crew/sites.',
        '2. Use recent conversation turns and recent tickets above to resolve references like "that", "it", "the last one", or "#38".',
        '3. NEVER invent ticket IDs, hours, site names, or statuses that are not in working memory or returned by a tool.',
        '4. NEVER edit another worker’s hours or bypass YES/NO confirmations.',
        '5. NEVER mention internal function or tool names in your reply.',
        '6. If the user’s request is genuinely ambiguous (e.g., which ticket or which site), ask ONE short, specific clarifying question.',
    ].join('\n');

    const messages: ChatCompletionMessageParam[] = [
        { role: 'system', content: systemPrompt },
        ...memory.recentTurns.map((t) => ({ role: t.role, content: t.text })),
        { role: 'user', content: cleanText },
    ];

    try {
        for (let round = 0; round < maxRounds; round++) {
            const result = await complete({ messages, tools, timeoutMs });

            if (result.toolCalls.length === 0) {
                if (result.content) {
                    return {
                        handled: true,
                        toolId: 'chat.smart_router',
                        kind: 'conversational_reply',
                        reply: result.content,
                    };
                }
                return { handled: false, reply: '' };
            }

            messages.push({
                role: 'assistant',
                content: result.content ?? '',
                tool_calls: result.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function' as const,
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                })),
            });

            // If there's a single deterministic action/formatting tool whose reply is already user-ready,
            // return it directly to save an extra LLM round-trip and keep latency under ~350ms!
            if (result.toolCalls.length === 1) {
                const tc = result.toolCalls[0];
                const exec = await executeSmartToolCall(ctx, tc.name, tc.arguments);
                if (exec.directReply && exec.reply) {
                    return {
                        handled: true,
                        toolId: `chat.smart_router:${tc.name}`,
                        kind: tc.name,
                        reply: exec.reply,
                    };
                }
                messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify({ ok: exec.ok, result: exec.reply }),
                });
                continue;
            }

            for (const tc of result.toolCalls) {
                const exec = await executeSmartToolCall(ctx, tc.name, tc.arguments);
                messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify({ ok: exec.ok, result: exec.reply }),
                });
            }
        }

        // Final synthesis round if tool results were fed back to the model
        const finalResult = await complete({ messages, tools: [], timeoutMs });
        if (finalResult.content) {
            return {
                handled: true,
                toolId: 'chat.smart_router',
                kind: 'tool_synthesized_reply',
                reply: finalResult.content,
            };
        }
        return { handled: false, reply: '' };
    } catch (err) {
        console.warn('[SmartChatRouter] Failed, degrading gracefully:', err instanceof Error ? err.message : err);
        return { handled: false, reply: '' };
    }
}
