import type { Sql, TransactionSql } from 'postgres';
import { matchProjectInText, type CrewProjectInfo } from '../../harness/crew.js';
import { matchProjectWithJev } from '../../harness/jevOpenRouter.js';
import type { MessageLocationPin } from '../../types/messaging.js';
import type { ChatActorRole, ChatLanguage, ChatToolActor } from './types.js';

export interface ActiveProjectRow {
    id: number;
    name: string;
    aliases: string | null;
    address: string | null;
    latitude: string | number | null;
    longitude: string | number | null;
    radius: number | null;
}

export interface ActiveMemberRow {
    id: number;
    full_name: string | null;
    phone_number: string;
    member_kind: string | null;
    status: string;
}

export interface PendingForemanActionRow {
    action_type: string;
    payload: Record<string, unknown>;
}

export function actorLang(actor: Pick<ChatToolActor, 'language_preference'>): ChatLanguage {
    return actor.language_preference === 'es' ? 'es' : 'en';
}

export function actorRole(actor: Pick<ChatToolActor, 'member_kind'>): ChatActorRole {
    return actor.member_kind === 'foreman' ? 'foreman' : 'worker';
}

export function parseAliases(raw: string | null): string[] {
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.map((a) => String(a).trim()).filter(Boolean);
        } catch {
            // fall through
        }
    }
    return trimmed.split(',').map((a) => a.trim()).filter(Boolean);
}

/**
 * Best-effort outbound message logger so quote-reply "Translate to Spanish"
 * can look up both async Twilio sends (photo mismatch alerts, GPS requests, relays)
 * and synchronous TwiML replies.
 */
export async function recordOutboundMessage(
    sql: Sql | TransactionSql,
    params: {
        nodeId: number;
        memberId: number;
        providerMessageId?: string | null;
        channel?: 'whatsapp' | 'sms';
        body: string;
    },
): Promise<void> {
    const cleanBody = params.body.trim();
    if (!cleanBody) return;
    try {
        const [tbl] = await sql<{ available: boolean }[]>`
            SELECT to_regclass('public.outbound_message_log') IS NOT NULL AS available
        `;
        if (!tbl?.available) return;
        await sql`
            INSERT INTO outbound_message_log (node_id, member_id, provider_message_id, channel, body)
            VALUES (
                ${params.nodeId},
                ${params.memberId},
                ${params.providerMessageId ?? null},
                ${params.channel ?? 'whatsapp'},
                ${cleanBody}
            )
        `;
    } catch (err) {
        console.warn('[ChatTools] Failed to record outbound message:', err instanceof Error ? err.message : err);
    }
}

export async function lookupOutboundMessage(
    sql: Sql,
    nodeId: number,
    memberId: number,
    replyToProviderId?: string | null,
): Promise<string | null> {
    const [tbl] = await sql<{ available: boolean }[]>`
        SELECT to_regclass('public.outbound_message_log') IS NOT NULL AS available
    `;
    if (tbl?.available) {
        if (replyToProviderId) {
            const [exact] = await sql<{ body: string }[]>`
                SELECT body
                FROM outbound_message_log
                WHERE node_id = ${nodeId}
                  AND member_id = ${memberId}
                  AND provider_message_id = ${replyToProviderId}
                ORDER BY created_at DESC
                LIMIT 1
            `;
            if (exact?.body) return exact.body;
        }
        const [latest] = await sql<{ body: string }[]>`
            SELECT body
            FROM outbound_message_log
            WHERE node_id = ${nodeId}
              AND member_id = ${memberId}
            ORDER BY created_at DESC
            LIMIT 1
        `;
        if (latest?.body) return latest.body;
    }

    // Fallback to inbound_receipts.acknowledgement if outbound_message_log is empty/not migrated
    try {
        const [receipt] = await sql<{ acknowledgement: string | null }[]>`
            SELECT acknowledgement
            FROM inbound_receipts
            WHERE node_id = ${nodeId}
              AND actor_id = ${memberId}
              AND acknowledgement IS NOT NULL
              AND acknowledgement <> ''
            ORDER BY received_at DESC
            LIMIT 1
        `;
        if (receipt?.acknowledgement) return receipt.acknowledgement;
    } catch {
        // Table may not exist in lightweight unit mocks
    }
    return null;
}

export async function listActiveProjects(sql: Sql, nodeId: number, foremanId?: number): Promise<ActiveProjectRow[]> {
    const rows = await sql<ActiveProjectRow[]>`
        SELECT id, name, aliases, address, latitude, longitude, radius
        FROM projects
        WHERE node_id = ${nodeId} AND is_active IS TRUE AND is_inbox IS NOT TRUE
          AND (${foremanId ?? null}::int IS NULL OR foreman_id = ${foremanId ?? null})
        ORDER BY name ASC, id ASC
    `;
    return rows.map((r) => ({
        ...r,
        id: Number(r.id),
        radius: r.radius != null ? Number(r.radius) : null,
    }));
}

export async function resolveProjectByQuery(
    sql: Sql,
    nodeId: number,
    query: string,
    lang: ChatLanguage,
    projects?: ActiveProjectRow[],
): Promise<ActiveProjectRow | null> {
    const list = projects ?? await listActiveProjects(sql, nodeId);
    if (list.length === 0) return null;

    const clean = query.trim();
    const numMatch = clean.match(/^#?(\d+)\.?$/);
    if (numMatch) {
        const n = parseInt(numMatch[1], 10);
        if (n >= 1 && n <= list.length) return list[n - 1];
        const byId = list.find((p) => Number(p.id) === n);
        if (byId) return byId;
    }

    const candidates: CrewProjectInfo[] = list.map((p) => ({
        scopeRef: String(p.id),
        projectId: Number(p.id),
        name: p.name,
        address: p.address,
        aliases: parseAliases(p.aliases),
    }));

    const det = matchProjectInText(clean, candidates);
    if (det) return list.find((p) => String(p.id) === det.scopeRef) ?? null;

    if (process.env.NODE_ENV !== 'test') {
        const jev = await matchProjectWithJev({
            nodeId,
            text: clean,
            language: lang,
            projects: candidates,
        });
        if (jev) return list.find((p) => String(p.id) === jev.scopeRef) ?? null;
    }
    return null;
}

export async function findActiveMembersByName(sql: Sql, nodeId: number, query: string): Promise<ActiveMemberRow[]> {
    const rows = await sql<ActiveMemberRow[]>`
        SELECT id, full_name, phone_number, member_kind, status
        FROM members
        WHERE company_id = ${nodeId} AND status = 'active'
        ORDER BY full_name ASC, id ASC
    `;
    const clean = query.trim().toLowerCase();
    if (!clean) return [];
    const exact = rows.filter((m) => (m.full_name || '').trim().toLowerCase() === clean);
    if (exact.length > 0) return exact;
    const firstWord = rows.filter((m) => {
        const parts = (m.full_name || '').trim().toLowerCase().split(/\s+/);
        return parts[0] === clean;
    });
    if (firstWord.length > 0) return firstWord;
    return rows.filter((m) => (m.full_name || '').trim().toLowerCase().includes(clean));
}

export async function hasPendingActionsTable(sql: Sql): Promise<boolean> {
    const [row] = await sql<{ available: boolean }[]>`
        SELECT to_regclass('public.foreman_pending_actions') IS NOT NULL AS available
    `;
    return Boolean(row?.available);
}

export async function getPendingForemanAction(
    sql: Sql,
    nodeId: number,
    foremanId: number,
): Promise<PendingForemanActionRow | null> {
    if (!(await hasPendingActionsTable(sql))) return null;
    const [row] = await sql<{ action_type: string; payload: Record<string, unknown> | string }[]>`
        SELECT action_type, payload
        FROM foreman_pending_actions
        WHERE node_id = ${nodeId} AND foreman_id = ${foremanId} AND expires_at > NOW()
        LIMIT 1
    `;
    if (!row) return null;
    const payload = (typeof row.payload === 'string'
        ? JSON.parse(row.payload)
        : row.payload) as Record<string, unknown>;
    return { action_type: row.action_type, payload };
}

export async function upsertPendingForemanAction(
    sql: Sql,
    nodeId: number,
    foremanId: number,
    actionType: string,
    payload: Record<string, unknown>,
    ttlMinutes: number,
): Promise<boolean> {
    if (!(await hasPendingActionsTable(sql))) return false;
    await sql`
        INSERT INTO foreman_pending_actions (node_id, foreman_id, action_type, payload, expires_at)
        VALUES (
            ${nodeId},
            ${foremanId},
            ${actionType},
            ${JSON.stringify(payload)}::jsonb,
            NOW() + make_interval(mins => ${ttlMinutes})
        )
        ON CONFLICT (node_id, foreman_id) DO UPDATE SET
            action_type = EXCLUDED.action_type,
            payload = EXCLUDED.payload,
            expires_at = EXCLUDED.expires_at,
            created_at = NOW()
    `;
    return true;
}

export async function clearPendingForemanAction(
    sql: Sql,
    nodeId: number,
    foremanId: number,
): Promise<void> {
    if (!(await hasPendingActionsTable(sql))) return;
    await sql`DELETE FROM foreman_pending_actions WHERE node_id = ${nodeId} AND foreman_id = ${foremanId}`;
}

export async function savePinToSite(
    sql: Sql,
    nodeId: number,
    project: ActiveProjectRow,
    pin: MessageLocationPin,
    es: boolean,
): Promise<string> {
    const [node] = await sql<{ default_geofence_radius_m: number | null }[]>`
        SELECT default_geofence_radius_m FROM nodes WHERE id = ${nodeId} LIMIT 1
    `;
    const radius = project.radius ?? node?.default_geofence_radius_m ?? 250;
    const nextAddress = pin.address || pin.label || project.address || null;
    await sql`
        UPDATE projects
        SET latitude = ${pin.latitude},
            longitude = ${pin.longitude},
            address = COALESCE(${nextAddress}, address),
            radius = ${radius}
        WHERE id = ${project.id} AND node_id = ${nodeId}
    `;
    const coords = `${pin.latitude.toFixed(5)}, ${pin.longitude.toFixed(5)}`;
    const addrLine = nextAddress ? ` · ${nextAddress}` : '';
    return es
        ? `✅ Pin GPS guardado para *${project.name}* (${coords}${addrLine} · radio ${radius}m).`
        : `✅ Geofence pin saved for *${project.name}* (${coords}${addrLine} · ${radius}m radius).`;
}

/**
 * Free OpenStreetMap Nominatim geocoder (3s timeout, non-fatal).
 * Skipped automatically in NODE_ENV === 'test' unless a test injects `geocodeFn`.
 */
export async function geocodeAddressNominatim(
    address: string,
): Promise<{ latitude: number; longitude: number } | null> {
    if (process.env.NODE_ENV === 'test') return null;
    const clean = address.trim();
    if (!clean) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(clean)}`,
            {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'JentyxField/1.0',
                },
                signal: controller.signal,
            },
        );
        if (!res.ok) return null;
        const data = (await res.json()) as Array<{ lat?: string; lon?: string }>;
        if (!Array.isArray(data) || data.length === 0 || !data[0].lat || !data[0].lon) return null;
        const latitude = Number(data[0].lat);
        const longitude = Number(data[0].lon);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
        return { latitude, longitude };
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}
