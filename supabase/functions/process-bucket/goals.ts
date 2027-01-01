import type { Sql } from 'postgres';
import { sendWhatsAppMessage } from './twilio.ts';
import { recordUsage } from './groq.ts';

type GoalSignal = 'progress' | 'completed' | 'blocked';

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
    ['gate', 'door', 'latch', 'puerta', 'porton', 'cerrojo'],
    ['fence', 'fencing', 'post', 'posts', 'cerca', 'valla'],
    ['trench', 'trenching', 'dig', 'digging', 'dug', 'zanja', 'excavar'],
    ['wire', 'wiring', 'electrical', 'electric', 'conduit', 'panel', 'breaker', 'rough', 'roughin', 'cable', 'electrico', 'electrica'],
    ['drywall', 'sheetrock', 'hang', 'patch', 'tablaroca', 'yeso'],
    ['paint', 'painting', 'painted', 'primer', 'trim', 'pintar', 'pintando', 'pintura'],
    ['pipe', 'piping', 'plumbing', 'water', 'drain', 'valve', 'leak', 'plomeria', 'agua', 'fuga'],
    ['concrete', 'pour', 'pouring', 'poured', 'pad', 'slab', 'rebar', 'form', 'forms', 'concreto', 'cemento', 'losa', 'varilla'],
    ['frame', 'framing', 'framed', 'stud', 'wall', 'walls', 'estructura', 'pared', 'muro'],
    ['roof', 'roofing', 'shingle', 'gutter', 'techo', 'tejado'],
    ['clean', 'cleaning', 'cleaned', 'cleanup', 'clear', 'sweep', 'debris', 'trash', 'limpiar', 'limpieza', 'escombros'],
    ['north', 'norte'],
    ['south', 'sur'],
    ['east', 'este'],
    ['west', 'oeste'],
];

const TOKEN_MAP = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
    for (const word of group) TOKEN_MAP.set(word, group[0]);
}

const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'this', 'that', 'at', 'on', 'in', 'to', 'of',
    'el', 'la', 'los', 'las', 'de', 'del', 'en', 'con', 'para', 'por', 'un', 'una',
    'hour', 'hours', 'hr', 'hrs', 'hora', 'horas', 'work', 'worked', 'working', 'today', 'hoy',
    'finish', 'finished', 'done', 'termina', 'terminamos', 'building', 'project', 'site', 'obra',
]);

function normalizeTokens(text: string): Set<string> {
    const clean = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const raw = clean.match(/[a-z0-9]+/g) ?? [];
    const tokens = new Set<string>();
    for (const w of raw) {
        if (w.length < 2 || STOP_WORDS.has(w)) continue;
        tokens.add(TOKEN_MAP.get(w) ?? w);
    }
    return tokens;
}

function detectSignal(text: string): GoalSignal {
    const t = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (/\b(blocked|waiting|wait|stuck|delay|delayed|missing|no material|esperando|bloqueado|atorado|falta)\b/.test(t)) {
        return 'blocked';
    }
    if (/\b(done|finished|completed|wrapped up|all set|terminamos|termine|listo|completado|finalizado)\b/.test(t)) {
        return 'completed';
    }
    return 'progress';
}

/**
 * Lightweight bilingual goal linker executed inside Supabase right next to Postgres.
 * Links a bucket to the best matching open/in_progress/blocked goal on the same project
 * and sends a foreman WhatsApp alert when a goal transitions to blocked.
 */
export async function linkBucketToGoals(
    sql: Sql,
    input: {
        nodeId: number;
        bucketId: number;
        projectId: number | null;
        memberId: number;
        workerName: string;
        projectName: string;
        ticketText: string;
        conversationId: string;
        interactionId: string;
    },
): Promise<{ matched: boolean; goalId: number | null; signal: GoalSignal | null }> {
    if (!input.projectId || !input.ticketText.trim()) {
        return { matched: false, goalId: null, signal: null };
    }

    const goals = await sql<{ id: number; title: string; status: string; created_by_member_id: number | null }[]>`
        SELECT id, title, status, created_by_member_id
        FROM site_goals
        WHERE node_id = ${input.nodeId}
          AND project_id = ${input.projectId}
          AND status IN ('open', 'in_progress', 'blocked')
        ORDER BY id DESC
        LIMIT 25
    `;
    if (goals.length === 0) return { matched: false, goalId: null, signal: null };

    const ticketTokens = normalizeTokens(input.ticketText);
    if (ticketTokens.size === 0) return { matched: false, goalId: null, signal: null };

    let best: { goal: typeof goals[number]; score: number } | null = null;
    for (const goal of goals) {
        const gTokens = normalizeTokens(goal.title);
        if (gTokens.size === 0) continue;
        let overlap = 0;
        for (const tok of gTokens) {
            if (ticketTokens.has(tok)) overlap++;
        }
        const score = overlap / Math.min(gTokens.size, ticketTokens.size);
        if (overlap >= 1 && score >= 0.45 && (!best || score > best.score)) {
            best = { goal, score };
        }
    }

    if (!best) return { matched: false, goalId: null, signal: null };

    const signal = detectSignal(input.ticketText);
    const nextStatus = signal === 'completed' ? 'completed' : signal === 'blocked' ? 'blocked' : 'in_progress';
    const nextRisk = signal === 'blocked' ? 'blocked' : 'none';

    await sql`
        UPDATE buckets
        SET goal_id = ${best.goal.id},
            goal_signal = ${signal},
            goal_match_source = 'edge_lexical',
            updated_at = now()
        WHERE id = ${input.bucketId} AND node_id = ${input.nodeId}
    `;

    await sql`
        UPDATE site_goals
        SET status = ${nextStatus},
            risk_level = ${nextRisk},
            last_activity_at = now()
        WHERE id = ${best.goal.id} AND node_id = ${input.nodeId}
    `;

    // Alert the foreman immediately on a blocker transition.
    if (signal === 'blocked' && best.goal.status !== 'blocked') {
        const foremen = await sql<{ id: number; phone_number: string | null }[]>`
            SELECT id, phone_number
            FROM members
            WHERE company_id = ${input.nodeId}
              AND status = 'active'
              AND (id = ${best.goal.created_by_member_id ?? -1} OR member_kind = 'foreman')
              AND phone_number IS NOT NULL
            ORDER BY CASE WHEN id = ${best.goal.created_by_member_id ?? -1} THEN 0 ELSE 1 END
            LIMIT 1
        `;
        const foreman = foremen[0];
        if (foreman?.phone_number) {
            const alertBody = `⚠️ Goal blocked at ${input.projectName} — "${best.goal.title}" (${input.workerName}, ticket #${input.bucketId}): "${input.ticketText.slice(0, 180)}"`;
            const sid = await sendWhatsAppMessage(foreman.phone_number, alertBody);
            await recordUsage(sql, {
                nodeId: input.nodeId,
                memberId: foreman.id,
                bucketId: input.bucketId,
                projectId: input.projectId,
                conversationId: input.conversationId,
                interactionId: input.interactionId,
                category: 'messaging_out',
                provider: 'twilio',
                modelOrChannel: 'whatsapp_session',
                inputUnits: 1,
                estimatedCostUsd: 0.005,
                providerRef: sid,
            });
        }
    }

    return { matched: true, goalId: best.goal.id, signal };
}
