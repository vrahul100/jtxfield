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
import { getLang } from '../services/i18n.js';
import { evaluateSystem0AndJev, greetingReply, wordsToDigits } from './webhook.js';

interface ForemanMemberRow {
    id: number;
    company_id: number;
    status: string;
    phone_number: string;
    full_name: string | null;
    domain: string | null;
    language_preference: string | null;
    last_confirmed_project_id: number | null;
    project_confirmed_at: Date | null;
    member_kind: string | null;
}

interface ReceiptHistoryRow {
    provider: string;
    event_id: string;
    payload: InboundReceipt;
    acknowledgement: string | null;
}

interface OutboundHistoryRow {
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
        name: row.full_name || `Foreman #${row.id}`,
        language: getLang(row),
    };
}

async function listAllowedForemen(sql: Sql, user: User, nodeIdParam?: number | null): Promise<ForemanMemberRow[]> {
    const scopedNodeId = user.role === 'OM' ? user.nodeId : (nodeIdParam ?? null);
    if (user.role === 'OM' && !scopedNodeId) return [];

    return sql<ForemanMemberRow[]>`
        SELECT id, company_id, status, phone_number, full_name, domain,
               language_preference, last_confirmed_project_id, project_confirmed_at, member_kind
        FROM members
        WHERE member_kind = 'foreman'
          AND status = 'active'
          ${scopedNodeId ? sql`AND company_id = ${scopedNodeId}` : sql``}
        ORDER BY company_id, id
    `;
}

function selectForeman(foremen: ForemanMemberRow[], requestedId?: number | null): ForemanMemberRow | null {
    if (foremen.length === 0) return null;
    if (requestedId && Number.isSafeInteger(requestedId)) {
        return foremen.find(f => f.id === requestedId) ?? null;
    }
    return foremen[0];
}

function parseOptionalInt(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * GET /api/dispatcher/messages
 * Returns active foremen in the user's scope and chronological web + WhatsApp thread messages.
 */
export async function getDispatcherMessages(c: Context, sql: Sql) {
    const user: User = c.get('user');
    const requestedMemberId = parseOptionalInt(c.req.query('memberId'));
    const requestedNodeId = parseOptionalInt(c.req.query('nodeId'));
    const rawLimit = Number(c.req.query('limit') ?? '40');
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 40;

    const foremen = await listAllowedForemen(sql, user, requestedNodeId);
    const foreman = selectForeman(foremen, requestedMemberId);

    if (!foreman) {
        return c.json({
            foreman: null,
            foremen: foremen.map(toForemanSummary),
            messages: [],
        });
    }

    const [receipts, outbound] = await Promise.all([
        sql<ReceiptHistoryRow[]>`
            SELECT provider, event_id, payload, acknowledgement
            FROM inbound_receipts
            WHERE node_id = ${foreman.company_id}
              AND pack_id = 'construction'
              AND (payload->>'actorId')::int = ${foreman.id}
            ORDER BY (payload->>'receivedAt') DESC NULLS LAST, event_id DESC
            LIMIT ${limit}
        `,
        sql<OutboundHistoryRow[]>`
            SELECT effect_key, due_at, payload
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
        foreman: toForemanSummary(foreman),
        foremen: foremen.map(toForemanSummary),
        messages,
    });
}

/**
 * POST /api/dispatcher/chat
 * Runs an authenticated foreman/manager message directly through the harness (no Twilio).
 */
export async function postDispatcherChat(c: Context, sql: Sql) {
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
    const foremen = await listAllowedForemen(sql, user, requestedNodeId);
    const foreman = selectForeman(foremen, requestedMemberId);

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
        return c.json({
            ok: true,
            id: eventId,
            reply: preRoute.terminalReply,
            decidedBy: preRoute.decidedBy ?? 'system_0',
            foreman: toForemanSummary(foreman),
        });
    }

    // 2. Foreman planning, Q&A, goals, blocker mediation, and crew relays
    const foremanTurn = await handleForemanTurn({
        sql,
        foreman,
        messageSid: eventId,
        accountId: source.accountId,
        text: intentText,
        hasMedia: false,
        harnessStorage: storage,
    });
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
        return c.json({
            ok: true,
            id: eventId,
            reply: foremanTurn.reply,
            decidedBy: 'pack_handler',
            foreman: toForemanSummary(foreman),
        });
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
    if (crewTurn.handled) {
        const replyText = crewTurn.reply
            || (crewTurn.ticketId ? `Logged ticket #${crewTurn.ticketId}.` : 'Got it.');
        return c.json({
            ok: true,
            id: eventId,
            reply: replyText,
            silent: !crewTurn.reply,
            ticketId: crewTurn.ticketId ?? null,
            decidedBy: 'crew_handler',
            foreman: toForemanSummary(foreman),
        });
    }

    // 4. Filler or greeting
    if (isSilentFillerMessage(intentText)) {
        await storage.completeReceipt(tenant, source, '');
        return c.json({
            ok: true,
            id: eventId,
            reply: 'Got it.',
            silent: true,
            decidedBy: 'filler',
            foreman: toForemanSummary(foreman),
        });
    }

    const greeting = greetingReply(rawText);
    await storage.completeReceipt(tenant, source, greeting);
    return c.json({
        ok: true,
        id: eventId,
        reply: greeting,
        decidedBy: 'greeting',
        foreman: toForemanSummary(foreman),
    });
}
