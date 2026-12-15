import type { Sql, TransactionSql } from 'postgres';
import { zonedDayBounds } from '../foremanAgent/time.js';
import {
    actorLang,
    actorRole,
    getPendingForemanAction,
    listActiveProjects,
} from './shared.js';
import type { ChatActorRole, ChatLanguage, ChatSurface, ChatToolActor } from './types.js';

export const DEFAULT_CHAT_CONTEXT_MESSAGES = 8;
export const MIN_CHAT_CONTEXT_MESSAGES = 0;
export const MAX_CHAT_CONTEXT_MESSAGES = 30;
const MAX_STORED_TURNS_PER_ACTOR = 60;

export interface ConversationTurn {
    role: 'user' | 'assistant';
    surface: ChatSurface;
    text: string;
    at: string;
}

export interface WorkingMemoryTicket {
    id: number;
    projectName: string | null;
    hours: number | null;
    summary: string | null;
    rawText: string | null;
    status: string | null;
    lifecycleState: string | null;
    isFlagged: boolean;
    flagReason: string | null;
    locationStatus: string | null;
}

export interface WorkingMemoryPacket {
    contextLimit: number;
    role: ChatActorRole;
    language: ChatLanguage;
    todayLabel: string;
    mruSiteName: string | null;
    activeSites: Array<{ id: number; name: string; address: string | null }>;
    recentTickets: WorkingMemoryTicket[];
    recentTurns: ConversationTurn[];
    pendingActionType: string | null;
}

export function clampChatContextMessages(raw: unknown, fallback = DEFAULT_CHAT_CONTEXT_MESSAGES): number {
    if (raw === null || raw === undefined || raw === '') return fallback;
    const n = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(MIN_CHAT_CONTEXT_MESSAGES, Math.min(MAX_CHAT_CONTEXT_MESSAGES, Math.round(n)));
}

/**
 * Resolves the configured conversation memory dial (0..30 messages) for a node:
 * 1. `nodes.chat_context_messages` if migration 0014 is applied
 * 2. `process.env.CHAT_CONTEXT_MESSAGES`
 * 3. Default `8`
 */
export async function resolveChatContextLimit(sql: Sql, nodeId: number): Promise<number> {
    const envDefault = clampChatContextMessages(process.env.CHAT_CONTEXT_MESSAGES, DEFAULT_CHAT_CONTEXT_MESSAGES);
    try {
        const [row] = await sql<{ chat_context_messages: number | null }[]>`
            SELECT chat_context_messages
            FROM nodes
            WHERE id = ${nodeId}
            LIMIT 1
        `;
        if (row && row.chat_context_messages !== null && row.chat_context_messages !== undefined) {
            return clampChatContextMessages(row.chat_context_messages, envDefault);
        }
    } catch {
        // Column may not exist yet before migration 0014 or in lightweight unit mocks
    }
    return envDefault;
}

async function hasConversationTurnsTable(sql: Sql | TransactionSql): Promise<boolean> {
    try {
        const [row] = await sql<{ available: boolean }[]>`
            SELECT to_regclass('public.chat_conversation_turns') IS NOT NULL AS available
        `;
        return Boolean(row?.available);
    } catch {
        return false;
    }
}

/**
 * Best-effort append of a single conversation message (user or assistant) to the
 * rolling per-actor conversation log. Never throws and never blocks a webhook turn.
 */
export async function recordConversationTurn(
    sql: Sql | TransactionSql,
    params: {
        nodeId: number;
        memberId: number;
        role: 'user' | 'assistant';
        surface?: ChatSurface;
        text: string;
        meta?: Record<string, unknown>;
    },
): Promise<void> {
    const clean = params.text.trim();
    if (!clean || params.memberId <= 0) return;
    try {
        if (!(await hasConversationTurnsTable(sql))) return;
        const truncated = clean.length > 1000 ? `${clean.slice(0, 997)}...` : clean;
        await sql`
            INSERT INTO chat_conversation_turns (node_id, member_id, role, surface, text, meta)
            VALUES (
                ${params.nodeId},
                ${params.memberId},
                ${params.role},
                ${params.surface ?? 'whatsapp'},
                ${truncated},
                ${JSON.stringify(params.meta ?? {})}::jsonb
            )
        `;
        // Lightweight rolling cap so table stays tiny per actor
        await sql`
            DELETE FROM chat_conversation_turns
            WHERE id IN (
                SELECT id FROM chat_conversation_turns
                WHERE node_id = ${params.nodeId} AND member_id = ${params.memberId}
                ORDER BY created_at DESC, id DESC
                OFFSET ${MAX_STORED_TURNS_PER_ACTOR}
            )
        `;
    } catch (err) {
        console.warn('[ChatMemory] Failed to record conversation turn:', err instanceof Error ? err.message : err);
    }
}

/**
 * Loads the most recent `limit` conversation turns in chronological order (oldest -> newest).
 * When `limit === 0`, returns `[]` immediately (stateless mode).
 */
export async function loadRecentConversationTurns(
    sql: Sql,
    nodeId: number,
    memberId: number,
    limit: number,
): Promise<ConversationTurn[]> {
    const effective = clampChatContextMessages(limit, 0);
    if (effective <= 0) return [];
    try {
        if (!(await hasConversationTurnsTable(sql))) return [];
        const rows = await sql<{
            role: 'user' | 'assistant';
            surface: string;
            text: string;
            created_at: Date | string;
        }[]>`
            SELECT role, surface, text, created_at
            FROM chat_conversation_turns
            WHERE node_id = ${nodeId}
              AND member_id = ${memberId}
              AND created_at >= NOW() - INTERVAL '24 hours'
            ORDER BY created_at DESC, id DESC
            LIMIT ${effective}
        `;
        return rows.reverse().map((r) => ({
            role: r.role === 'assistant' ? 'assistant' : 'user',
            surface: (r.surface === 'web_chat' || r.surface === 'sms' ? r.surface : 'whatsapp') as ChatSurface,
            text: r.text,
            at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        }));
    } catch {
        return [];
    }
}

/**
 * Builds the compact Working-Memory Packet (rolling turns sized by the node's dial
 * + live sites, MRU site, recent tickets, and pending state).
 */
export async function buildWorkingMemoryPacket(
    sql: Sql,
    actor: ChatToolActor,
    options?: { now?: Date; contextLimitOverride?: number },
): Promise<WorkingMemoryPacket> {
    const now = options?.now ?? new Date();
    const nodeId = actor.company_id;
    const role = actorRole(actor);
    const language = actorLang(actor);

    const contextLimit = options?.contextLimitOverride !== undefined
        ? clampChatContextMessages(options.contextLimitOverride)
        : await resolveChatContextLimit(sql, nodeId);

    const [nodeInfo] = await sql<{ timezone: string | null }[]>`
        SELECT timezone FROM nodes WHERE id = ${nodeId} LIMIT 1
    `.catch(() => [] as { timezone: string | null }[]);
    const tz = nodeInfo?.timezone || 'UTC';
    const day = zonedDayBounds(tz, now);

    const [activeProjects, recentTurns, pending] = await Promise.all([
        listActiveProjects(sql, nodeId).catch(() => []),
        loadRecentConversationTurns(sql, nodeId, actor.id, contextLimit),
        role === 'foreman' ? getPendingForemanAction(sql, nodeId, actor.id).catch(() => null) : Promise.resolve(null),
    ]);

    // Check fresh 3-hour MRU site
    let mruSiteName: string | null = null;
    try {
        const [mruRow] = await sql<{ project_name: string | null }[]>`
            SELECT p.name AS project_name
            FROM members m
            JOIN projects p ON p.id = m.last_confirmed_project_id
            WHERE m.id = ${actor.id}
              AND m.company_id = ${nodeId}
              AND m.project_confirmed_at IS NOT NULL
              AND m.project_confirmed_at >= NOW() - INTERVAL '3 hours'
              AND p.is_active IS TRUE
            LIMIT 1
        `;
        mruSiteName = mruRow?.project_name ?? null;
    } catch {
        // non-fatal
    }

    // Load last 4 tickets touched recently (own tickets for workers, recent company/own tickets for foremen)
    let recentTickets: WorkingMemoryTicket[] = [];
    try {
        const rows = await sql<{
            id: number;
            project_name: string | null;
            hours: string | number | null;
            summary: string | null;
            raw_text: string | null;
            status: string | null;
            lifecycle_state: string | null;
            is_flagged: boolean | null;
            flag_reason: string | null;
            location_status: string | null;
        }[]>`
            SELECT b.id, p.name AS project_name, b.hours, b.summary, b.raw_text,
                   b.status, b.lifecycle_state, b.is_flagged, b.flag_reason, b.location_status
            FROM buckets b
            LEFT JOIN projects p ON p.id = b.project_id
            WHERE b.node_id = ${nodeId}
              AND b.member_id = ${actor.id}
              AND b.created_at >= NOW() - INTERVAL '24 hours'
            ORDER BY b.updated_at DESC NULLS LAST, b.id DESC
            LIMIT 4
        `;
        recentTickets = rows.map((r) => ({
            id: Number(r.id),
            projectName: r.project_name,
            hours: r.hours != null ? Number(r.hours) : null,
            summary: r.summary,
            rawText: r.raw_text,
            status: r.status,
            lifecycleState: r.lifecycle_state,
            isFlagged: Boolean(r.is_flagged),
            flagReason: r.flag_reason,
            locationStatus: r.location_status,
        }));
    } catch {
        // non-fatal
    }

    return {
        contextLimit,
        role,
        language,
        todayLabel: day.label,
        mruSiteName,
        activeSites: activeProjects.slice(0, 12).map((p) => ({
            id: Number(p.id),
            name: p.name,
            address: p.address,
        })),
        recentTickets,
        recentTurns,
        pendingActionType: pending?.action_type ?? null,
    };
}

/**
 * Formats the live state portion of Working-Memory into a concise system block (~150-300 tokens).
 */
export function formatWorkingMemoryState(packet: WorkingMemoryPacket): string {
    const lines: string[] = [
        `Role: ${packet.role} | Language: ${packet.language} | Date: ${packet.todayLabel} | History window: ${packet.contextLimit} messages`,
    ];
    if (packet.mruSiteName) {
        lines.push(`Current default site (3h cache): ${packet.mruSiteName}`);
    }
    if (packet.activeSites.length > 0) {
        lines.push(`Active sites: ${packet.activeSites.map((s) => s.name).join(', ')}`);
    }
    if (packet.pendingActionType) {
        lines.push(`Pending confirmation/action: ${packet.pendingActionType}`);
    }
    if (packet.recentTickets.length > 0) {
        lines.push('Recent tickets by this user (newest first):');
        for (const t of packet.recentTickets) {
            const hrs = t.hours != null ? `${t.hours}h` : 'no hours';
            const proj = t.projectName || 'Unassigned';
            const rawSnippet = (t.rawText || t.summary || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            const flag = t.isFlagged ? ` [FLAGGED: ${(t.flagReason || 'review').slice(0, 80)}]` : '';
            const loc = t.locationStatus ? ` [GPS: ${t.locationStatus}]` : '';
            lines.push(`  • #${t.id} (${proj}, ${hrs}, ${t.status || t.lifecycleState || 'open'}${flag}${loc}): "${rawSnippet}"`);
        }
    }
    return lines.join('\n');
}
