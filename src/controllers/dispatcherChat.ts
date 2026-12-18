import { executePlan } from '../services/foremanAgent/tellExecutor.js';
import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { handleCrewWebhookTurn, isSilentFillerMessage } from '../harness/crew.js';
import { PostgresHarnessStorage } from '../harness/postgres.js';
import { isHarnessNodeEnabled } from '../harness/rollout.js';
import { recordTurnCommitment } from '../harness/turnLog.js';
import type { InboundReceipt, OutboundIntent } from '../harness/types.js';
import type { User } from '../services/auth.js';
import { handleForemanTurn, maybeForwardWorkerRelay } from '../services/foremanAgent/index.js';
import {
    recordConversationTurn,
    runChatTools,
    runSmartChatRouter,
} from '../services/chatTools/index.js';
import { getLang } from '../services/i18n.js';
import {
    buildWebConversationId,
    getInteractionCostUsd,
    linkInteractionToTicket,
    runWithCostContext,
} from '../services/costTracker.js';
import { evaluateSystem0AndJev, greetingReply, wordsToDigits } from './webhook.js';

interface ForemanMemberRow {
    id: number;
    company_id: number;
    company_name: string | null;
    status: string;
    phone_number: string;
    full_name: string | null;
    domain: string | null;
    language_preference: string | null;
    last_confirmed_project_id: number | null;
    project_confirmed_at: Date | null;
    member_kind: string | null;
}

interface CompanySummary {
    id: number;
    name: string;
}

interface ReceiptHistoryRow {
    node_id: number;
    provider: string;
    event_id: string;
    payload: InboundReceipt;
    acknowledgement: string | null;
}

interface OutboundHistoryRow {
    node_id: number;
    effect_key: string;
    due_at: Date | string;
    payload: OutboundIntent;
}

export interface DispatcherMessageItem {
    id: string;
    role: 'user' | 'assistant';
    surface: 'web_chat' | 'whatsapp' | 'system';
    text: string;
    timestamp: string;
    purpose?: OutboundIntent['purpose'];
}

function toForemanSummary(row: ForemanMemberRow) {
    return {
        id: row.id,
        nodeId: row.company_id,
        companyName: row.company_name || `Company #${row.company_id}`,
        name: row.full_name || `Foreman #${row.id}`,
        language: getLang(row),
    };
}

async function queryActiveForemen(sql: Sql, companyId: number | null): Promise<ForemanMemberRow[]> {
    return sql<ForemanMemberRow[]>`
        SELECT m.id, m.company_id, n.name AS company_name, m.status, m.phone_number, m.full_name, m.domain,
               m.language_preference, m.last_confirmed_project_id, m.project_confirmed_at, m.member_kind
        FROM members m
        JOIN nodes n ON n.id = m.company_id
        WHERE m.member_kind = 'foreman'
          AND m.status = 'active'
          ${companyId !== null ? sql`AND m.company_id = ${companyId}` : sql``}
        ORDER BY m.company_id, m.id
    `;
}

type ResolveCompanyResult =
    | { ok: false; status: 403 | 404; error: string }
    | {
        ok: true;
        company: CompanySummary | null;
        companies: CompanySummary[];
        foreman: ForemanMemberRow | null;
        foremen: ForemanMemberRow[];
    };

async function resolveCompanyAndForeman(
    sql: Sql,
    user: User,
    requestedNodeId: number | null,
    requestedMemberId: number | null,
): Promise<ResolveCompanyResult> {
    if (user.role === 'OM') {
        if (!user.nodeId) {
            return { ok: false, status: 403, error: 'Forbidden: no company assigned' };
        }
        if (requestedNodeId !== null && requestedNodeId !== user.nodeId) {
            return { ok: false, status: 403, error: 'Forbidden: cross-company access denied' };
        }

        const companyForemen = await queryActiveForemen(sql, user.nodeId);
        let companyName = companyForemen[0]?.company_name ?? null;
        if (!companyName) {
            const [node] = await sql<{ id: number; name: string }[]>`
                SELECT id, name FROM nodes WHERE id = ${user.nodeId}
            `;
            companyName = node?.name ?? `Company #${user.nodeId}`;
        }
        const company: CompanySummary = { id: user.nodeId, name: companyName };

        let foreman: ForemanMemberRow | null = null;
        if (requestedMemberId !== null) {
            foreman = companyForemen.find(f => f.id === requestedMemberId) ?? null;
            if (!foreman) {
                return { ok: false, status: 403, error: 'Forbidden: foreman does not belong to your company' };
            }
        } else {
            // Flat SMB model: if no Field Lead has been promoted yet, let the logged-in
            // Boss / delegated Office Manager use the Web Chat Bar immediately as Office Lead.
            foreman = companyForemen[0] ?? {
                id: -user.id,
                company_id: user.nodeId,
                company_name: companyName,
                status: 'active',
                phone_number: '',
                full_name: user.email.split('@')[0] || 'Office',
                domain: 'construction',
                language_preference: 'en',
                last_confirmed_project_id: null,
                project_confirmed_at: null,
                member_kind: 'foreman',
            };
        }

        return {
            ok: true,
            company,
            companies: [company],
            foreman,
            foremen: companyForemen,
        };
    }

    // Super User (SU): one active company at a time; never mix foremen from different companies.
    const allForemen = await queryActiveForemen(sql, null);
    const companyMap = new Map<number, CompanySummary>();
    for (const row of allForemen) {
        if (!companyMap.has(row.company_id)) {
            companyMap.set(row.company_id, {
                id: row.company_id,
                name: row.company_name || `Company #${row.company_id}`,
            });
        }
    }
    const companies = [...companyMap.values()];

    let activeCompanyId: number | null = requestedNodeId;
    if (activeCompanyId === null) {
        if (requestedMemberId !== null) {
            const target = allForemen.find(f => f.id === requestedMemberId);
            if (!target) {
                return { ok: false, status: 404, error: 'Foreman not found' };
            }
            activeCompanyId = target.company_id;
        } else {
            activeCompanyId = companies[0]?.id ?? null;
        }
    }

    if (activeCompanyId === null) {
        return { ok: true, company: null, companies: [], foreman: null, foremen: [] };
    }

    const companyForemen = allForemen.filter(f => f.company_id === activeCompanyId);
    let foreman: ForemanMemberRow | null = null;
    if (requestedMemberId !== null) {
        foreman = companyForemen.find(f => f.id === requestedMemberId) ?? null;
        if (!foreman) {
            return { ok: false, status: 403, error: 'Forbidden: foreman does not belong to selected company' };
        }
    } else {
        foreman = companyForemen[0] ?? null;
    }

    const company = companyMap.get(activeCompanyId) ?? null;
    return {
        ok: true,
        company,
        companies,
        foreman,
        foremen: companyForemen,
    };
}

function parseOptionalInt(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * GET /api/dispatcher/messages
 * Returns active foremen strictly within one company and chronological web + WhatsApp thread messages.
 */
export async function getDispatcherMessages(c: Context, sql: Sql) {
    c.header('Cache-Control', 'no-store');
    const user: User = c.get('user');
    const requestedMemberId = parseOptionalInt(c.req.query('memberId'));
    const requestedNodeId = parseOptionalInt(c.req.query('nodeId'));
    const rawLimit = Number(c.req.query('limit') ?? '40');
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 40;

    const resolved = await resolveCompanyAndForeman(sql, user, requestedNodeId, requestedMemberId);
    if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status);
    }

    const { company, companies, foreman, foremen } = resolved;

    if (!foreman) {
        return c.json({
            company,
            companies,
            foreman: null,
            foremen: foremen.map(toForemanSummary),
            messages: [],
        });
    }

    const [receipts, outbound] = await Promise.all([
        sql<ReceiptHistoryRow[]>`
            SELECT node_id, provider, event_id, payload, acknowledgement
            FROM inbound_receipts
            WHERE node_id = ${foreman.company_id}
              AND pack_id = 'construction'
              AND NOT (provider = 'harness' AND account_id LIKE 'tell-labor-%')
              AND (payload->>'actorId')::int = ${foreman.id}
            ORDER BY (payload->>'receivedAt') DESC NULLS LAST, event_id DESC
            LIMIT ${limit}
        `,
        sql<OutboundHistoryRow[]>`
            SELECT node_id, effect_key, due_at, payload
            FROM outbound_intents
            WHERE node_id = ${foreman.company_id}
              AND pack_id = 'construction'
              AND (payload->>'recipientId')::int = ${foreman.id}
              AND (payload->>'purpose') IN ('blocker', 'digest', 'relay_reply', 'planning')
            ORDER BY due_at DESC, effect_key DESC
            LIMIT 20
        `,
    ]);

    const items: Array<DispatcherMessageItem & { sortOrder: number }> = [];

    for (const row of receipts) {
        if (row.node_id !== foreman.company_id) continue;
        if (row.payload?.nodeId !== undefined && row.payload.nodeId !== foreman.company_id) continue;

        const ts = row.payload?.receivedAt || new Date().toISOString();
        const surface: 'web_chat' | 'whatsapp' = row.provider === 'web_chat' ? 'web_chat' : 'whatsapp';
        const userText = typeof row.payload?.text === 'string' ? row.payload.text.trim() : '';

        if (userText) {
            items.push({
                id: `${row.provider}:${row.event_id}:in`,
                role: 'user',
                surface,
                text: userText,
                timestamp: ts,
                sortOrder: 0,
            });
        }
        if (row.acknowledgement && row.acknowledgement.trim()) {
            items.push({
                id: `${row.provider}:${row.event_id}:out`,
                role: 'assistant',
                surface,
                text: row.acknowledgement,
                timestamp: ts,
                sortOrder: 1,
            });
        }
    }

    for (const row of outbound) {
        if (row.node_id !== foreman.company_id) continue;
        if (row.payload?.nodeId !== undefined && row.payload.nodeId !== foreman.company_id) continue;

        const body = row.payload?.body?.trim();
        if (!body) continue;
        const ts = row.payload?.releaseAt || new Date(row.due_at).toISOString();
        items.push({
            id: `intent:${row.effect_key}`,
            role: 'assistant',
            surface: 'system',
            text: body,
            timestamp: ts,
            purpose: row.payload?.purpose,
            sortOrder: 2,
        });
    }

    items.sort((a, b) => {
        const diff = Date.parse(a.timestamp) - Date.parse(b.timestamp);
        if (diff !== 0) return diff;
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
        return a.id.localeCompare(b.id);
    });

    const messages: DispatcherMessageItem[] = items.map(({ sortOrder: _sortOrder, ...msg }) => msg);

    return c.json({
        company,
        companies,
        foreman: toForemanSummary(foreman),
        foremen: foremen.map(toForemanSummary),
        messages,
    });
}

/**
 * POST /api/dispatcher/chat
 * Runs an authenticated foreman/manager message directly through the harness (no Twilio),
 * strictly scoped to the user's authorized company.
 */
export async function postDispatcherChat(c: Context, sql: Sql) {
    c.header('Cache-Control', 'no-store');
    const user: User = c.get('user');
    let body: { text?: unknown; memberId?: unknown; nodeId?: unknown; clientMessageId?: unknown };
    try {
        body = await c.req.json();
    } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    if (!rawText) {
        return c.json({ error: 'Message text is required' }, 400);
    }

    const requestedMemberId = parseOptionalInt(body.memberId);
    const requestedNodeId = parseOptionalInt(body.nodeId);
    const resolved = await resolveCompanyAndForeman(sql, user, requestedNodeId, requestedMemberId);
    if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status);
    }

    const { foreman } = resolved;
    if (!foreman) {
        return c.json({ error: 'No active foreman found for this workspace' }, 404);
    }

    const clientMessageId = typeof body.clientMessageId === 'string' ? body.clientMessageId.trim() : '';
    const eventId = clientMessageId || `web-${randomUUID()}`;
    let turnAt = new Date().toISOString();
    const tenant = { nodeId: foreman.company_id, packId: 'construction' as const };
    const source = {
        provider: 'web_chat' as const,
        accountId: `node-${foreman.company_id}`,
        eventId,
    };

    const storage = new PostgresHarnessStorage(sql);
    const stored = await storage.recordReceipt({
        ...tenant,
        version: 1,
        source,
        actorId: foreman.id,
        receivedAt: turnAt,
        text: rawText,
        mediaRefs: [],
    });

    if (stored.receipt.actorId !== foreman.id || stored.receipt.text !== rawText) {
        return c.json({ error: 'Message ID already used for another turn.' }, 409);
    }
    if (stored.state === 'processed') {
        return c.json({
            ok: true,
            id: eventId,
            reply: stored.acknowledgement ?? '',
            replayed: true,
            decidedBy: 'replay',
            foreman: toForemanSummary(foreman),
        });
    }
    turnAt = stored.receipt.receivedAt;

    if (!isHarnessNodeEnabled(foreman.company_id)) {
        const pausedMsg = getLang(foreman) === 'es'
            ? 'La coordinación por mensajes está pausada para tu equipo.'
            : 'Coordination by message is paused for your team.';
        await storage.completeReceipt(tenant, source, pausedMsg);
        return c.json({
            ok: true,
            id: eventId,
            reply: pausedMsg,
            decidedBy: 'rollout_gate',
            foreman: toForemanSummary(foreman),
        });
    }

    const intentText = wordsToDigits(rawText);
    const conversationId = buildWebConversationId(foreman.company_id, foreman.id, turnAt.slice(0, 10));
    const withSuCost = async (payload: Record<string, unknown>) => {
        if (typeof payload.reply === 'string' && payload.reply.trim() && !payload.silent) {
            await recordConversationTurn(sql, {
                nodeId: foreman.company_id,
                memberId: foreman.id,
                role: 'assistant',
                surface: 'web_chat',
                text: payload.reply,
            });
        }
        if (user.role !== 'SU') return payload;
        const interactionCostUsd = await getInteractionCostUsd(sql, foreman.company_id, eventId);
        return { ...payload, interactionCostUsd };
    };

    return runWithCostContext({
        sql,
        nodeId: foreman.company_id,
        memberId: foreman.id,
        conversationId,
        interactionId: eventId,
        surface: 'web_chat',
    }, async () => {
    if ('tellTrack' in stored.receipt) {
        const reply = await executePlan({
            sql, foreman, text: rawText, hasMedia: false, messageSid: eventId, accountId: source.accountId,
            receivedAt: new Date(turnAt), surface: 'web_chat', harnessStorage: storage,
        }, null);
        return c.json(await withSuCost({ ok: true, id: eventId, reply, decidedBy: 'pack_handler', foreman: toForemanSummary(foreman) }));
    }
    await recordConversationTurn(sql, {
        nodeId: foreman.company_id,
        memberId: foreman.id,
        role: 'user',
        surface: 'web_chat',
        text: rawText,
    });

    // 0. Registered Chat Tools (confirmations, translate, self-service, site directory, help,
    //    foreman crew roster & site management — shared with WhatsApp/SMS via single registry)
    const toolOutcome = await runChatTools({
        sql,
        actor: foreman,
        text: intentText,
        hasMedia: false,
        surface: 'web_chat',
        now: new Date(turnAt),
    });
    if (toolOutcome.handled) {
        await storage.completeReceipt(tenant, source, toolOutcome.reply);
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: toolOutcome.reply,
            decidedBy: toolOutcome.toolId ?? 'chat_tool',
            foreman: toForemanSummary(foreman),
        }));
    }

    // 1. System 0 + optional Jev System 1
    const preRoute = await evaluateSystem0AndJev({
        sql,
        storage,
        tenant,
        source,
        member: foreman,
        intentText,
        turnAt,
        completeReceipt: true,
    });
    if (preRoute.terminalReply !== null) {
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: preRoute.terminalReply,
            decidedBy: preRoute.decidedBy ?? 'system_0',
            foreman: toForemanSummary(foreman),
        }));
    }

    // 2. Foreman planning, Q&A, goals, blocker mediation, and crew relays
    const foremanTurn = await handleForemanTurn({
        sql,
        foreman,
        messageSid: eventId,
        accountId: source.accountId,
        text: intentText,
        hasMedia: false,
        receivedAt: new Date(turnAt),
        surface: 'web_chat',
        harnessStorage: storage,
    });
    if (foremanTurn.handled && foremanTurn.committed) {
        return c.json(await withSuCost({ ok: true, id: eventId, reply: foremanTurn.reply,
            decidedBy: 'pack_handler', foreman: toForemanSummary(foreman) }));
    }
    if (foremanTurn.handled) {
        await recordTurnCommitment(storage, {
            ...tenant,
            version: 1,
            source,
            actorId: foreman.id,
            decidedBy: 'pack_handler',
            command: 'foreman',
            status: 'handled',
            reply: foremanTurn.reply,
            effectKeys: [],
            createdAt: turnAt,
        });
        await storage.completeReceipt(tenant, source, foremanTurn.reply);
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: foremanTurn.reply,
            decidedBy: 'pack_handler',
            foreman: toForemanSummary(foreman),
        }));
    }

    // 3. Working-foreman own labor fallback (same CrewCoordinator path, provider='web_chat')
    const crewTurn = await handleCrewWebhookTurn({
        sql,
        member: foreman,
        text: intentText,
        messageSid: eventId,
        accountId: source.accountId,
        source: 'whatsapp',
        sourceProvider: 'web_chat',
        now: new Date(turnAt),
        workLogVerified: preRoute.jevWorkLogVerified,
        tryRelayReply: (tx, receipt) => maybeForwardWorkerRelay({
            sql: tx,
            worker: foreman,
            text: receipt.text,
            hasMedia: false,
            replyToProviderId: receipt.replyToProviderId,
            source: receipt.source,
            channel: 'whatsapp',
            now: new Date(receipt.receivedAt),
        }),
    });
    if (crewTurn.handled && !crewTurn.nonWorkChatter) {
        if (crewTurn.ticketId) {
            await linkInteractionToTicket(sql, foreman.company_id, eventId, crewTurn.ticketId);
        }
        const replyText = crewTurn.reply
            || (crewTurn.ticketId ? `Logged ticket #${crewTurn.ticketId}.` : 'Got it.');
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: replyText,
            silent: !crewTurn.reply,
            ticketId: crewTurn.ticketId ?? null,
            decidedBy: 'crew_handler',
            foreman: toForemanSummary(foreman),
        }));
    }

    // 4. Filler
    if (isSilentFillerMessage(intentText)) {
        await storage.completeReceipt(tenant, source, '');
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: 'Got it.',
            silent: true,
            decidedBy: 'filler',
            foreman: toForemanSummary(foreman),
        }));
    }

    // 5. Tier 2 Context-Aware LLM Tool Router (uses node's `chat_context_messages` dial)
    const smartOutcome = await runSmartChatRouter({
        sql,
        actor: foreman,
        text: intentText,
        hasMedia: false,
        surface: 'web_chat',
        now: new Date(turnAt),
    });
    if (smartOutcome.handled && smartOutcome.reply) {
        await storage.completeReceipt(tenant, source, smartOutcome.reply);
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: smartOutcome.reply,
            decidedBy: smartOutcome.toolId ?? 'chat.smart_router',
            foreman: toForemanSummary(foreman),
        }));
    }

    if (crewTurn.handled && crewTurn.reply) {
        return c.json(await withSuCost({
            ok: true,
            id: eventId,
            reply: crewTurn.reply,
            decidedBy: 'crew_handler',
            foreman: toForemanSummary(foreman),
        }));
    }

    const greeting = greetingReply(rawText);
    await storage.completeReceipt(tenant, source, greeting);
    return c.json(await withSuCost({
        ok: true,
        id: eventId,
        reply: greeting,
        decidedBy: 'greeting',
        foreman: toForemanSummary(foreman),
    }));
    });
}
