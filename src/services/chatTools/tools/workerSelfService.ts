import { zonedDayBounds } from '../../foremanAgent/time.js';
import { formatLocationAuditLabel } from '../../locationCheck.js';
import { actorLang } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export type WorkerSelfServiceMatch =
    | { kind: 'my_hours'; period: 'today' | 'week' }
    | { kind: 'my_tickets' }
    | { kind: 'show_ticket'; ticketId: number };

function formatHours(val: number): string {
    return val.toFixed(1).replace(/\.0$/, '');
}

export function parseWorkerSelfServiceCommand(text: string): WorkerSelfServiceMatch | null {
    const raw = text.trim();
    if (!raw) return null;

    // 1. Hours queries: "TOTAL", "TOTAL HOY", "my hours", "my hours this week", "mis horas", "how many hours did i log"
    if (/^(?:total\s+hoy|my[,\s]+hours(?:\s+today)?|hours\s+today|how\s+many\s+hours(?:\s+(?:did\s+i\s+log|do\s+i\s+have))?(?:\s+today)?|m[ie]s[,\s]+horas(?:\s+hoy)?|cu[aá]ntas\s+horas\s+(?:llevo|tengo)(?:\s+hoy)?)[.!?]*$/i.test(raw)) {
        return { kind: 'my_hours', period: 'today' };
    }
    if (/^(?:total|my[,\s]+hours\s+(?:this\s+week|for\s+the\s+week|weekly)|hours\s+this\s+week|how\s+many\s+hours\s+(?:did\s+i\s+log\s+)?this\s+week|m[ie]s[,\s]+horas\s+(?:esta\s+semana|de\s+la\s+semana)|cu[aá]ntas\s+horas\s+(?:llevo|tengo)\s+esta\s+semana)[.!?]*$/i.test(raw)) {
        return { kind: 'my_hours', period: 'week' };
    }

    // 2. My tickets: "my tickets", "mis tickets", "what did i log today"
    if (/^(?:my\s+tickets(?:\s+today)?|my\s+logs(?:\s+today)?|what\s+did\s+i\s+log(?:\s+today)?|mis\s+tickets(?:\s+hoy)?|mis\s+registros(?:\s+hoy)?|qu[eé]\s+registr[eé](?:\s+hoy)?)[.!?]*$/i.test(raw)) {
        return { kind: 'my_tickets' };
    }

    // 3. Show specific ticket: "show #37", "ticket #37", "ver #37", "status #37"
    const showMatch = raw.match(/^(?:show|view|status|details(?:\s+for|\s+on)?|ver|estado(?:\s+de)?|detalles(?:\s+de)?)\s+(?:ticket\s*)?#(\d+)[.!?]*$/i)
        ?? raw.match(/^ticket\s*#(\d+)[.!?]*$/i);
    if (showMatch) {
        const ticketId = parseInt(showMatch[1], 10);
        if (Number.isFinite(ticketId) && ticketId > 0) {
            return { kind: 'show_ticket', ticketId };
        }
    }

    return null;
}

export const workerSelfServiceTool: ChatTool<WorkerSelfServiceMatch> = {
    id: 'chat.worker_self_service',
    name: 'Worker Self-Service',
    description: 'Read-only personal hours, today’s tickets, and single-ticket detail lookups.',
    riskTier: 'read',
    allowedRoles: ['worker', 'foreman'],
    priority: 30,

    match(ctx: ChatToolContext): WorkerSelfServiceMatch | null {
        if (ctx.hasMedia) return null;
        return parseWorkerSelfServiceCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: WorkerSelfServiceMatch) {
        const { sql, actor } = ctx;
        const es = actorLang(actor) === 'es';
        const now = ctx.now ?? new Date();

        if (matched.kind === 'my_hours') {
            const [nodeRow] = await sql<{ timezone: string | null }[]>`
                SELECT timezone FROM nodes WHERE id = ${actor.company_id} LIMIT 1
            `;
            const tz = nodeRow?.timezone || 'UTC';
            const day = zonedDayBounds(tz, now);
            const isToday = matched.period === 'today';

            const timeFilter = isToday
                ? sql`created_at >= ${day.start} AND created_at < ${day.end}`
                : sql`created_at >= date_trunc('week', CURRENT_DATE)`;

            const rows = await sql<{ total: string | number | null }[]>`
                SELECT COALESCE(SUM(time), 0) AS total
                FROM txns
                WHERE user_id = ${actor.id}
                  AND company_id = ${actor.company_id}
                  AND ${timeFilter}
            `;
            const hours = formatHours(Number(rows[0]?.total || 0));
            const label = isToday ? (es ? 'hoy' : 'today') : (es ? 'esta semana' : 'this week');
            return {
                handled: true,
                toolId: this.id,
                kind: 'my_hours',
                reply: es
                    ? `⏱️ Has registrado *${hours} horas* ${label}.`
                    : `⏱️ You have logged *${hours} hours* ${label}.`,
            };
        }

        if (matched.kind === 'my_tickets') {
            const [nodeRow] = await sql<{ timezone: string | null }[]>`
                SELECT timezone FROM nodes WHERE id = ${actor.company_id} LIMIT 1
            `;
            const tz = nodeRow?.timezone || 'UTC';
            const day = zonedDayBounds(tz, now);

            const rows = await sql<{
                id: number;
                summary: string | null;
                hours: string | number | null;
                status: string | null;
                lifecycle_state: string | null;
                project_name: string | null;
                is_flagged: boolean | null;
                location_status: string | null;
            }[]>`
                SELECT b.id, b.summary, b.hours, b.status, b.lifecycle_state,
                       p.name AS project_name, b.is_flagged, b.location_status
                FROM buckets b
                LEFT JOIN projects p ON p.id = b.project_id
                WHERE b.member_id = ${actor.id}
                  AND b.node_id = ${actor.company_id}
                  AND b.created_at >= ${day.start}
                  AND b.created_at < ${day.end}
                ORDER BY b.id DESC
                LIMIT 10
            `;

            if (rows.length === 0) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'my_tickets',
                    reply: es
                        ? 'Todavía no tienes tickets registrados hoy.'
                        : 'You haven’t logged any tickets today yet.',
                };
            }

            const lines = rows.map((r) => {
                const hrs = r.hours != null ? `${formatHours(Number(r.hours))}h` : (es ? 'sin horas' : 'no hours');
                const proj = r.project_name || (es ? 'Sin proyecto' : 'Unassigned');
                const flag = r.is_flagged ? ' ⚠️' : '';
                const loc = r.location_status === 'confirmed'
                    ? ' 📍✓'
                    : r.location_status === 'off_site'
                        ? ' 📍⚠️'
                        : '';
                const summary = (r.summary || '').trim() || (es ? 'Registro de trabajo' : 'Work log');
                return `• #${r.id} · ${hrs} · ${proj} — ${summary}${flag}${loc}`;
            });

            return {
                handled: true,
                toolId: this.id,
                kind: 'my_tickets',
                reply: es
                    ? `📋 Tus tickets de hoy:\n${lines.join('\n')}`
                    : `📋 Your tickets today:\n${lines.join('\n')}`,
            };
        }

        // show_ticket
        const isForeman = actor.member_kind === 'foreman';
        const [ticket] = await sql<{
            id: number;
            member_id: number;
            member_name: string | null;
            summary: string | null;
            hours: string | number | null;
            status: string | null;
            lifecycle_state: string | null;
            project_name: string | null;
            is_flagged: boolean | null;
            flag_reason: string | null;
            location_status: string | null;
            location_source: string | null;
            location_distance_m: number | null;
            location_captured_at: Date | string | null;
            location_override_note: string | null;
        }[]>`
            SELECT b.id, b.member_id, m.full_name AS member_name, b.summary, b.hours, b.status,
                   b.lifecycle_state, p.name AS project_name, b.is_flagged, b.flag_reason,
                   b.location_status, b.location_source, b.location_distance_m,
                   b.location_captured_at, b.location_override_note
            FROM buckets b
            LEFT JOIN projects p ON p.id = b.project_id
            LEFT JOIN members m ON m.id = b.member_id
            WHERE b.id = ${matched.ticketId}
              AND b.node_id = ${actor.company_id}
            LIMIT 1
        `;

        if (!ticket || (!isForeman && Number(ticket.member_id) !== actor.id)) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'show_ticket',
                reply: es
                    ? `No encontré el ticket #${matched.ticketId}.`
                    : `I couldn’t find ticket #${matched.ticketId}.`,
            };
        }

        const hrs = ticket.hours != null ? `${formatHours(Number(ticket.hours))}h` : (es ? 'pendiente' : 'pending');
        const proj = ticket.project_name || (es ? 'Sin proyecto' : 'Unassigned');
        const locLabel = formatLocationAuditLabel({
            status: ticket.location_status,
            source: ticket.location_source,
            distanceMeters: ticket.location_distance_m,
            capturedAt: ticket.location_captured_at,
            overrideNote: ticket.location_override_note,
        });
        const parts: string[] = [
            `🎫 *Ticket #${ticket.id}* — ${proj}`,
            `${es ? 'Trabajo' : 'Work'}: ${(ticket.summary || '').trim() || (es ? 'Sin descripción' : 'No description')}`,
            `${es ? 'Horas' : 'Hours'}: ${hrs} · ${es ? 'Estado' : 'Status'}: ${ticket.status || ticket.lifecycle_state || 'open'}`,
            `📍 ${locLabel}`,
        ];
        if (isForeman && ticket.member_name && Number(ticket.member_id) !== actor.id) {
            parts.splice(1, 0, `${es ? 'Trabajador' : 'Worker'}: ${ticket.member_name}`);
        }
        if (ticket.is_flagged && ticket.flag_reason) {
            parts.push(`⚠️ ${ticket.flag_reason}`);
        }
        return { handled: true, toolId: this.id, kind: 'show_ticket', reply: parts.join('\n') };
    },
};
