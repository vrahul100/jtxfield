import type { MessageLocationPin } from '../../../types/messaging.js';
import {
    actorLang,
    actorRole,
    clearPendingForemanAction,
    getPendingForemanAction,
    listActiveProjects,
    resolveProjectByQuery,
    savePinToSite,
    upsertPendingForemanAction,
    type PendingForemanActionRow,
} from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

const PIN_DRAFT_TTL_MINUTES = 10;

const YES_RE = /^(?:yes|y|si|sí|confirm|confirmar|ok|do it)[.!?]*$/i;
const NO_RE = /^(?:no|n|cancel|cancelar|stop|abort)[.!?]*$/i;

export type PendingForemanMatch =
    | { kind: 'worker_location_pin_hint' }
    | { kind: 'confirm_response'; pending: PendingForemanActionRow; confirmed: boolean }
    | { kind: 'await_pin_cancel' }
    | { kind: 'await_pin_drop'; pending: PendingForemanActionRow; location: MessageLocationPin }
    | { kind: 'pick_site_cancel' }
    | { kind: 'pick_site_answer'; pending: PendingForemanActionRow; query: string }
    | { kind: 'standalone_pin'; location: MessageLocationPin };

export const pendingForemanActionTool: ChatTool<PendingForemanMatch> = {
    id: 'foreman.pending_action',
    name: 'Pending Confirmation & Location Pin',
    description: 'Resolves 1-step YES/NO destructive confirmations and native WhatsApp Location Pin geofence drops.',
    riskTier: 'effect_confirm',
    allowedRoles: ['worker', 'foreman'],
    priority: 10,

    async match(ctx: ChatToolContext): Promise<PendingForemanMatch | null> {
        const isForeman = actorRole(ctx.actor) === 'foreman';
        if (!isForeman) {
            if (ctx.location) return { kind: 'worker_location_pin_hint' };
            return null;
        }

        const pending = await getPendingForemanAction(ctx.sql, ctx.actor.company_id, ctx.actor.id);
        const clean = ctx.text.trim();
        const isYes = YES_RE.test(clean);
        const isNo = NO_RE.test(clean);

        if (pending && (pending.action_type === 'confirm_deactivate_worker' || pending.action_type === 'confirm_close_site')) {
            if (isYes) return { kind: 'confirm_response', pending, confirmed: true };
            if (isNo) return { kind: 'confirm_response', pending, confirmed: false };
        }

        if (pending && pending.action_type === 'await_site_pin') {
            if (isNo && !ctx.location) return { kind: 'await_pin_cancel' };
            if (ctx.location) return { kind: 'await_pin_drop', pending, location: ctx.location };
        }

        if (pending && pending.action_type === 'pick_site_for_pin' && clean && !ctx.location) {
            if (isNo) return { kind: 'pick_site_cancel' };
            return { kind: 'pick_site_answer', pending, query: clean };
        }

        if (ctx.location) {
            return { kind: 'standalone_pin', location: ctx.location };
        }

        return null;
    },

    async execute(ctx: ChatToolContext, matched: PendingForemanMatch) {
        const { sql, actor } = ctx;
        const nodeId = actor.company_id;
        const lang = actorLang(actor);
        const es = lang === 'es';

        if (matched.kind === 'worker_location_pin_hint') {
            return {
                handled: true,
                toolId: this.id,
                kind: 'worker_location_pin_hint',
                reply: es
                    ? 'Para confirmar que estás en obra, toca el enlace 📍 en tu recibo de trabajo (los pines de ubicación directos son solo para que el capataz configure obras).'
                    : 'To confirm you’re on site, tap the 📍 link in your work receipt (direct location pins are only for foremen setting up site geofences).',
            };
        }

        if (matched.kind === 'confirm_response') {
            await clearPendingForemanAction(sql, nodeId, actor.id);
            const { pending, confirmed } = matched;
            const targetName = String(pending.payload.targetName || 'item');
            if (!confirmed) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'confirm_cancelled',
                    reply: es ? `Cancelado — ${targetName} sigue activo.` : `Cancelled — ${targetName} remains active.`,
                };
            }

            if (pending.action_type === 'confirm_deactivate_worker') {
                const targetId = Number(pending.payload.targetId);
                const [removed] = await sql`
                    UPDATE members
                    SET status = 'inactive',
                        last_confirmed_project_id = NULL,
                        project_confirmed_at = NULL
                    WHERE id = ${targetId} AND company_id = ${nodeId}
                      AND id IN (SELECT member_id FROM worker_site_activity WHERE today AND foreman_id = ${actor.id})
                    RETURNING id
                `;
                if (!removed) return { handled: true, toolId: this.id, kind: 'worker_not_found',
                    reply: es ? 'Trabajador no disponible.' : 'Worker is no longer on your sites.' };
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'deactivate_worker_confirmed',
                    reply: es
                        ? `✅ Listo. ${targetName} fue desactivado (su historial de tickets y horas se conserva).`
                        : `✅ Done. ${targetName} has been deactivated (past tickets and hours are preserved).`,
                };
            }

            if (pending.action_type === 'confirm_close_site') {
                const targetId = Number(pending.payload.targetId);
                const [closed] = await sql`
                    UPDATE projects SET is_active = false
                    WHERE id = ${targetId} AND node_id = ${nodeId} AND foreman_id = ${actor.id}
                    RETURNING id
                `;
                if (!closed) return { handled: true, toolId: this.id, kind: 'site_not_found',
                    reply: es ? 'Obra no disponible.' : 'Site unavailable.' };
                await sql`
                    UPDATE members SET last_confirmed_project_id = NULL, project_confirmed_at = NULL
                    WHERE company_id = ${nodeId} AND last_confirmed_project_id = ${targetId}
                `;
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'close_site_confirmed',
                    reply: es
                        ? `✅ Listo. La obra "${targetName}" quedó cerrada (el historial y reportes se conservan).`
                        : `✅ Done. Site "${targetName}" is now closed (past tickets and reports are preserved).`,
                };
            }
            return { handled: true, toolId: this.id, kind: 'expired',
                reply: es ? 'Solicitud vencida.' : 'Request expired.' };
        }

        if (matched.kind === 'await_pin_cancel' || matched.kind === 'pick_site_cancel') {
            await clearPendingForemanAction(sql, nodeId, actor.id);
            return {
                handled: true,
                toolId: this.id,
                kind: 'pin_cancelled',
                reply: es ? 'Cancelado.' : 'Cancelled.',
            };
        }

        if (matched.kind === 'await_pin_drop') {
            await clearPendingForemanAction(sql, nodeId, actor.id);
            const siteId = Number(matched.pending.payload.projectId);
            const projects = await listActiveProjects(sql, nodeId, actor.id);
            const proj = projects.find((p) => Number(p.id) === siteId);
            if (!proj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'pin_site_missing',
                    reply: es ? 'Esa obra ya no está activa.' : 'That site is no longer active.',
                };
            }
            const reply = await savePinToSite(sql, nodeId, proj, matched.location, es);
            return { handled: true, toolId: this.id, kind: 'site_pin_saved', reply };
        }

        if (matched.kind === 'pick_site_answer') {
            const projects = await listActiveProjects(sql, nodeId, actor.id);
            const chosen = await resolveProjectByQuery(sql, nodeId, matched.query, lang, projects);
            if (!chosen) {
                return { handled: false, reply: '' };
            }
            await clearPendingForemanAction(sql, nodeId, actor.id);
            const pin: MessageLocationPin = {
                latitude: Number(matched.pending.payload.latitude),
                longitude: Number(matched.pending.payload.longitude),
                address: typeof matched.pending.payload.address === 'string' ? matched.pending.payload.address : undefined,
                label: typeof matched.pending.payload.label === 'string' ? matched.pending.payload.label : undefined,
            };
            const reply = await savePinToSite(sql, nodeId, chosen, pin, es);
            return { handled: true, toolId: this.id, kind: 'site_pin_saved', reply };
        }

        // standalone_pin
        const projects = await listActiveProjects(sql, nodeId, actor.id);
        if (projects.length === 0) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'pin_no_sites',
                reply: es
                    ? 'No hay obras activas todavía. Crea una primero: "Nueva obra: Nombre".'
                    : 'No active sites yet. Create one first: "New site: Site Name".',
            };
        }
        if (projects.length === 1) {
            const reply = await savePinToSite(sql, nodeId, projects[0], matched.location, es);
            return { handled: true, toolId: this.id, kind: 'site_pin_saved', reply };
        }
        await upsertPendingForemanAction(
            sql,
            nodeId,
            actor.id,
            'pick_site_for_pin',
            {
                latitude: matched.location.latitude,
                longitude: matched.location.longitude,
                address: matched.location.address ?? null,
                label: matched.location.label ?? null,
            },
            PIN_DRAFT_TTL_MINUTES,
        );
        const numbered = projects.slice(0, 8).map((p, idx) => `${idx + 1}. ${p.name}`).join('\n');
        return {
            handled: true,
            toolId: this.id,
            kind: 'pin_pick_site',
            reply: es
                ? `📍 Recibí tu pin de ubicación. ¿Para qué obra lo guardo?\n${numbered}\nResponde con el número o nombre.`
                : `📍 Got your location pin! Which site should I set this geofence for?\n${numbered}\nReply with the number or site name.`,
        };
    },
};
