import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { PostgresHarnessStorage } from '../../harness/postgres.js';
import { handleCrewWebhookTurn } from '../../harness/crew.js';
import type { SourceRef } from '../../harness/types.js';
import { recordTurnCommitment } from '../../harness/turnLog.js';
import { createSiteGoals, normalizeGoalTitleKey, updateSiteGoalStatus } from '../siteGoals.js';
import { ticketIdFromText } from '../ticketLifecycle.js';
import { enqueueWorkerRelay, loadCrewDay, sendQueuedRelay, type ForemanTurnInput } from './handle.js';
import { workerQuestion, type CrewMemberDay } from './snapshot.js';
import { zonedPlanningPeriod } from './time.js';
import type { PlannedAction, TellPlan } from './tellPlan.js';

type Result = 'queued' | 'held' | 'sent' | 'failed' | 'skipped' | 'unconfirmed' | 'oversized';
type Group = { workerId: number; actions: number[]; result: Result; effectKey?: string };
type Batch = {
    plan: TellPlan;
    zone: string;
    groups: Group[];
    lines: Record<number, string>;
    effects: string[];
};
type Project = { id: number; name: string; aliases: string | string[] | null };

function siteFor(site: string, projects: Project[]) {
    const key = site.toLowerCase();
    const matches = projects.filter(p => {
        const aliases = Array.isArray(p.aliases) ? p.aliases : (p.aliases ?? '').split(',');
        return [p.name, ...aliases].some(n => n.trim().toLowerCase() === key);
    });
    if (matches.length === 1) return matches[0];
    if (matches.length) return;
    const prefixes = projects.filter(p => p.name.toLowerCase().startsWith(key + ' '));
    return prefixes.length === 1 ? prefixes[0] : undefined;
}

export function groupMessages(plan: TellPlan, crew: CrewMemberDay[], projects: Project[], es: boolean) {
    const members = [...new Map(crew.map(m => [m.id, m])).values()];
    const lines: Record<number, string> = {};
    const groups = new Map<string, Group>();
    for (const a of plan.actions) {
        if (a.kind !== 'direct' && a.kind !== 'broadcast') continue;
        const direct = a.kind === 'direct';
        const target = a.target.toLowerCase();
        const site = siteFor(target, projects);
        const recipients = direct
            ? members.filter(m => [m.fullName, m.fullName.split(/\s+/)[0]].some(n => n.toLowerCase() === target))
            : target === 'all' ? members : members.filter(m => site &&
                (m.assignedJob ? [m.assignedJob] : m.projects).some(p => p.toLowerCase() === site.name.toLowerCase()));
        if (!recipients.length || (direct && recipients.length !== 1)) {
            lines[a.id] = a.target + (es ? ' · Sin enviar. ¿A quién?' : ' · Not sent. Which worker or site?');
            continue;
        }
        const question = /[?¿]|\b(?:if|whether|how|si|cómo|update|status)\b/i.test(a.body)
            || /^(?:ask|pregunta)/i.test(a.span);
        const key = ticketIdFromText(a.body) || question ? 'action-' + a.id : 'notice';
        for (const m of recipients) {
            const id = m.id + ':' + key;
            const group: Group = groups.get(id) ?? { workerId: m.id, actions: [], result: 'queued' };
            group.actions.push(a.id);
            groups.set(id, group);
        }
    }
    // Lock members in the same order across competing notes.
    return { groups: [...groups.values()].sort((a, b) => a.workerId - b.workerId), lines };
}

async function applyGoal(sql: Sql, input: ForemanTurnInput, batch: Batch, projects: Project[],
    a: PlannedAction, now: Date, es: boolean) {
    const { company_id: nodeId, id } = input.foreman;
    const actor = { actorMemberId: id > 0 ? id : null, actorUserId: id < 0 ? -id : null };
    if (a.kind === 'save') {
        const site = a.site ? siteFor(a.site, projects) : projects.length === 1 ? projects[0] : undefined;
        if (!site) return (a.site || a.title) + (es ? ' · Sin guardar. ¿Qué obra?' : ' · Not saved. Which site?');
        const period = zonedPlanningPeriod(batch.zone, now, a.weekly);
        const result = await createSiteGoals(sql, {
            nodeId, projectId: site.id, titles: [a.title], horizon: a.weekly ? 'week' : 'today',
            dueDate: period.endsOn, source: input.surface ?? 'whatsapp', sourceMessageId: input.messageSid,
            createdByMemberId: actor.actorMemberId, createdByUserId: actor.actorUserId,
        });
        const goal = result.all[0];
        const verb = result.created.length ? (es ? 'Guardada' : 'Saved') : (es ? 'Ya registrada' : 'Already tracking');
        batch.effects.push('goal:' + goal.id);
        return site.name + ' · ' + verb + ' #' + goal.id + ' — ' + goal.title;
    }
    if (a.kind === 'status') {
        const rows = await sql<{ id: number; title: string }[]>`
            SELECT id, title FROM site_goals WHERE node_id = ${nodeId}
            AND (status IN ('open','in_progress','blocked') OR ${a.status === 'open'})
            ORDER BY id FOR UPDATE
        `;
        const query = normalizeGoalTitleKey(a.query);
        const num = a.query.match(/^#?(\d+)$/);
        const matches = rows.filter(r => num ? r.id === Number(num[1]) : query && normalizeGoalTitleKey(r.title).includes(query));
        if (matches.length !== 1) return es ? '¿Qué meta? Indica el número.' : 'Which goal? Specify its number.';
        const goal = await updateSiteGoalStatus(sql, { nodeId, goalId: matches[0].id, status: a.status, ...actor });
        if (!goal) throw new Error('Goal missing');
        batch.effects.push('goal:' + goal.id);
        return '#' + goal.id + ' · ' + (es ? { completed: 'Completada', open: 'Abierta', cancelled: 'Cancelada' }[a.status] : a.status);
    }
    if (a.kind === 'oversized') return es ? 'Sin enviar. Acorta el mensaje.' : 'Not sent. Please shorten the message.';
    if (a.kind === 'refuse') return es ? 'No cambio horas ajenas.' : 'Refused to change someone else’s hours.';
    return es ? 'Instrucción sin ejecutar. Aclárala por separado.' : 'Instruction not run. Please clarify it separately.';
}

async function stage(tx: TransactionSql, input: ForemanTurnInput, plan: TellPlan, now: Date, es: boolean) {
    const sql = tx as unknown as Sql;
    const { crew, timeZone: zone } = await loadCrewDay(sql, input.foreman, now);
    const projects = await sql<Project[]>`
        SELECT id, name, aliases FROM projects WHERE node_id = ${input.foreman.company_id}
        AND is_active AND NOT is_inbox ORDER BY id
    `;
    // Lock affected sites in stable order before checking active titles. Two
    // concurrent notes may name the same sites in opposite order.
    const siteIds = plan.actions.flatMap(a => {
        if (a.kind !== 'save') return [];
        const site = a.site ? siteFor(a.site, projects) : projects.length === 1 ? projects[0] : undefined;
        return site ? [site.id] : [];
    });
    if (siteIds.length) {
        const active = await sql`SELECT id FROM projects WHERE node_id = ${input.foreman.company_id}
            AND id = ANY(${siteIds}::int[]) AND is_active AND NOT is_inbox ORDER BY id FOR UPDATE`;
        if (active.length !== new Set(siteIds).size) throw new Error('Site changed while planning');
    }
    const batch: Batch = { plan, zone, ...groupMessages(plan, crew, projects, es), effects: [] };
    for (const a of plan.actions) {
        if (a.kind === 'labor' || a.kind === 'direct' || a.kind === 'broadcast') continue;
        try {
            batch.lines[a.id] = await tx.savepoint(t => applyGoal(t as unknown as Sql, input, batch, projects, a, now, es));
        } catch (err) {
            console.error('[Tell] goal failed', err);
            batch.lines[a.id] = es ? 'No se guardó la meta.' : 'Goal not saved.';
        }
    }
    const byId = new Map(crew.map(m => [m.id, m]));
    for (const group of batch.groups) {
        const worker = byId.get(group.workerId)!;
        const parts = group.actions.map(i => plan.actions[i]);
        const question = parts.map(a => 'body' in a ? a.body : '').join('\n');
        const body = workerQuestion(worker, input.foreman.full_name || 'Your foreman', question);
        if (body.length > 500) {
            group.result = 'oversized';
            continue;
        }
        try {
            const intent = await enqueueWorkerRelay({ ...input, sql }, worker, question, body, zone, now,
                parts.some(a => a.kind === 'direct') ? 'relay_one' : 'fan_out',
                undefined, group.actions.join('-'));
            if (!intent) group.result = 'skipped';
            else {
                group.effectKey = intent.effectKey;
                batch.effects.push(intent.effectKey);
                if (Date.parse(intent.releaseAt) > now.getTime()) group.result = 'held';
            }
        } catch (err) {
            console.error('[Tell] enqueue failed', err);
            group.result = 'failed';
        }
    }
    return batch;
}

export function formatReceipt(batch: Batch, es: boolean) {
    const labels: Record<Result, string> = es
        ? { sent: 'enviados', held: 'retenidos', queued: 'en cola', skipped: 'omitidos', failed: 'fallidos', unconfirmed: 'sin confirmar', oversized: 'sin enviar, acorta el mensaje' }
        : { sent: 'sent', held: 'held', queued: 'queued', skipped: 'skipped', failed: 'failed', unconfirmed: 'delivery unconfirmed', oversized: 'unsent, shorten message' };
    const lines = batch.plan.actions.map(a => {
        if (a.kind !== 'broadcast' && a.kind !== 'direct') return batch.lines[a.id];
        if (batch.lines[a.id]) return batch.lines[a.id];
        const counts = new Map<Result, number>();
        for (const g of batch.groups) if (g.actions.includes(a.id)) counts.set(g.result, (counts.get(g.result) ?? 0) + 1);
        const target = a.target === 'all' ? (es ? 'Equipo' : 'Team') : a.target;
        return target + ' · ' + [...counts].map(([key, n]) => n + ' ' + labels[key]).join(', ');
    });
    if (batch.plan.omitted) lines.push(batch.plan.omitted + (es ? ' instrucciones omitidas. Reenvía solo esas.' : ' instructions omitted. Resend only those.'));
    return lines.map(s => s.length > 175 ? s.slice(0, 170) + '…' : s).join('\n');
}

// The inbound row is both the per-event lock and the durable plan. The first commit
// atomically saves all local writes and jobs. No provider I/O occurs under that lock.
export async function executePlan(input: ForemanTurnInput, plan: TellPlan | null): Promise<string> {
    const { sql, foreman } = input;
    const es = foreman.language_preference === 'es';
    const received = input.receivedAt ?? input.now ?? new Date();
    const tenant = { nodeId: foreman.company_id, packId: 'construction' as const };
    const source: SourceRef = {
        provider: input.surface === 'web_chat' ? 'web_chat' : 'twilio',
        accountId: input.accountId ?? 'node-' + tenant.nodeId,
        eventId: input.messageSid || randomUUID(),
    };
    const storage = new PostgresHarnessStorage(sql);
    const stored = await storage.recordReceipt({
        ...tenant, source, version: 1, receivedAt: received.toISOString(), actorId: foreman.id,
        text: input.text, mediaRefs: [],
    });
    if (stored.receipt.actorId !== foreman.id) throw new Error('Receipt actor mismatch');
    if (stored.state === 'processed') return stored.acknowledgement!;
    const now = new Date(stored.receipt.receivedAt);
    const scope = sql`node_id = ${tenant.nodeId} AND pack_id = 'construction' AND provider = ${source.provider}
        AND account_id = ${source.accountId} AND event_id = ${source.eventId}`;
    const batch = await sql.begin(async tx => {
        const [row] = await tx<{ batch: Batch | null; state: string }[]>`
            SELECT state, payload->'tellTrack' AS batch FROM inbound_receipts WHERE ${scope} FOR UPDATE
        `;
        if (row.state === 'processed') return null;
        if (row.batch) return row.batch;
        if (!plan) throw new Error('Missing dispatch plan');
        const result = await stage(tx, { ...input, messageSid: source.eventId }, plan, now, es);
        await tx`UPDATE inbound_receipts SET payload = payload || ${JSON.stringify({
            tellTrack: result, text: stored.receipt.text || input.text,
        })}::text::jsonb WHERE ${scope} AND state = 'pending'`;
        return result;
    });

    if (!batch) {
        const replay = await storage.recordReceipt(stored.receipt);
        return replay.acknowledgement!;
    }

    // The harness claims each effect before contacting the provider. Leave large
    // fan-outs on the scheduler and never resubmit an uncertain provider attempt.
    const due = batch.groups.filter(g => g.effectKey && g.result === 'queued').slice(0, 4);
    // Different workers can proceed in parallel. Keep ticket deliveries for
    // the same person in spoken order even if provider latencies differ.
    const workers = new Set(due.map(g => g.workerId));
    await Promise.all([...workers].map(async workerId => {
        for (const g of due.filter(group => group.workerId === workerId)) {
            try {
                const outcome = await sendQueuedRelay(input, batch.zone, g.effectKey!);
                if (outcome) g.result = outcome;
            } catch {
                g.result = 'unconfirmed';
            }
        }
    }));

    const labor = batch.plan.actions.find(a => a.kind === 'labor');
    if (labor && labor.kind === 'labor') {
        if (foreman.id < 1) {
            batch.lines[labor.id] = es ? 'Para registrar horas elige un capataz.' : 'Select a Field Lead to log hours.';
        } else {
            const child = JSON.stringify([source.provider, source.accountId, source.eventId, foreman.id, labor.id]);
            const work = await handleCrewWebhookTurn({
                sql, member: foreman, text: labor.text, now,
                sourceProvider: 'harness', accountId: 'tell-labor-' + tenant.nodeId,
                messageSid: child, source: input.surface === 'sms' ? 'sms' : 'whatsapp',
            });
            if (!batch.effects.includes('labor:' + child)) batch.effects.push('labor:' + child);
            batch.lines[labor.id] = work.reply || (es ? 'Verifica el registro de horas.' : 'Check your work log.');
        }
    }
    const finished = await storage.processReceipt(tenant, source, async (_, txStorage, tx) => {
        const states = await tx<{ effect_key: string; state: string }[]>`
            SELECT effect_key, state FROM outbound_intents WHERE node_id = ${tenant.nodeId}
            AND pack_id = 'construction' AND effect_key = ANY(${batch.effects}::text[])
        `;
        const byKey = new Map(states.map(row => [row.effect_key, row.state]));
        for (const group of batch.groups) {
            if (!group.effectKey) continue;
            const state = byKey.get(group.effectKey);
            if (state === 'accepted') group.result = 'sent';
            if (state === 'sending' || state === 'reconcile') group.result = 'unconfirmed';
            if (state === 'expired' || (state === 'rejected' && group.result !== 'skipped')) group.result = 'failed';
        }
        const reply = formatReceipt(batch, es);
        await tx`UPDATE inbound_receipts SET payload = jsonb_set(payload,'{tellTrack}',${JSON.stringify(batch)}::text::jsonb)
            WHERE ${scope}`;
        await recordTurnCommitment(txStorage, {
            ...tenant, source, version: 1, actorId: foreman.id, decidedBy: 'pack_handler',
            command: 'tell_and_track', status: 'handled', reply, effectKeys: batch.effects, createdAt: now.toISOString(),
        });
        return reply;
    });
    if (!finished) throw new Error('Missing parent receipt');
    return finished.acknowledgement!;
}
