import {
    actorLang,
    listActiveProjects,
    findActiveMembersByName,
    resolveProjectByQuery,
    upsertPendingForemanAction,
} from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

const CONFIRM_TTL_MINUTES = 5;

const RESERVED_WORKER_WORDS = new Set([
    'ticket', 'it', 'that', 'this', 'photo', 'details', 'hours', 'site', 'project', 'job',
    'obra', 'proyecto', 'esto', 'eso', 'la', 'el', 'me', 'my', 'all', 'everyone', 'crew', 'team',
]);

export type CrewRosterMatch =
    | { kind: 'move_all_crew'; fromSite: string; toSite: string }
    | { kind: 'move_worker'; workerName: string; toSite: string }
    | { kind: 'deactivate_worker'; workerName: string };

export function parseCrewRosterCommand(text: string): CrewRosterMatch | null {
    const raw = text.trim();
    if (!raw) return null;
    // Never intercept ticket-level commands like "move #21 to Westside"
    if (/#\d+\b|\bticket\s*#?\s*\d+/i.test(raw)) return null;

    // 1. Move all crew from site A to site B
    const moveAll = raw.match(
        /^(?:move|reassign|transfer|mueve|mover|cambia|pasa)\s+(?:everyone|all(?:\s+(?:crew|workers|members|team))?|the\s+(?:whole\s+)?crew|a\s+todos|toda\s+la\s+cuadrilla)\s+(?:from|on|at|de|en)\s+(.+?)\s+(?:to|a)\s+(.+?)[.!?]*$/i,
    );
    if (moveAll) {
        return { kind: 'move_all_crew', fromSite: moveAll[1].trim(), toSite: moveAll[2].trim() };
    }

    // 2. Move single worker to site
    const moveWorker = raw.match(
        /^(?:move|reassign|assign|transfer|put|mueve|mover|asigna|asignar|cambia|pasa)\s+(?:a\s+)?([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*){0,2})\s+(?:to|onto|on|a|al)\s+(.+?)[.!?]*$/i,
    );
    if (moveWorker) {
        const workerName = moveWorker[1].trim();
        const firstWord = workerName.split(/\s+/)[0].toLowerCase();
        if (!RESERVED_WORKER_WORDS.has(firstWord)) {
            return { kind: 'move_worker', workerName, toSite: moveWorker[2].trim() };
        }
    }

    // 3. Deactivate / remove worker (destructive — arms 5-min YES confirm)
    const deactivateWorker = raw.match(
        /^(?:remove|deactivate|drop|offboard|quita|quitar|desactiva|desactivar|elimina|eliminar)\s+(?:worker\s+|crew\s+member\s+|trabajador\s+|a\s+)?([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*){0,2})(?:\s+from\s+(?:crew|team|roster|company|la\s+cuadrilla))?[.!?]*$/i,
    );
    if (deactivateWorker) {
        const workerName = deactivateWorker[1].trim();
        const firstWord = workerName.split(/\s+/)[0].toLowerCase();
        if (!RESERVED_WORKER_WORDS.has(firstWord)) {
            return { kind: 'deactivate_worker', workerName };
        }
    }

    return null;
}

export const crewRosterTool: ChatTool<CrewRosterMatch> = {
    id: 'foreman.crew_roster',
    name: 'Crew Roster Ops',
    description: 'Foreman-only crew moves (single worker or bulk site transfer) and YES-confirmed worker deactivation.',
    riskTier: 'effect_confirm',
    allowedRoles: ['foreman'],
    priority: 50,

    match(ctx: ChatToolContext): CrewRosterMatch | null {
        if (ctx.hasMedia) return null;
        return parseCrewRosterCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: CrewRosterMatch) {
        const { sql, actor } = ctx;
        const nodeId = actor.company_id;
        const lang = actorLang(actor);
        const es = lang === 'es';
        const sites = await listActiveProjects(sql, nodeId);

        if (matched.kind === 'move_worker') {
            const matches = (await findActiveMembersByName(sql, nodeId, matched.workerName)).filter(m => m.member_kind !== 'foreman');
            if (matches.length === 0) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'worker_not_found',
                    reply: es
                        ? `No encontré a ningún trabajador activo llamado "${matched.workerName}".`
                        : `I couldn’t find an active crew member matching "${matched.workerName}".`,
                };
            }
            if (matches.length > 1) {
                const names = matches.map((m) => m.full_name || m.phone_number).join(', ');
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'worker_ambiguous',
                    reply: es
                        ? `Encontré varios trabajadores que coinciden: ${names}. Indica el nombre completo.`
                        : `Multiple crew members match "${matched.workerName}": ${names}. Please use their full name.`,
                };
            }
            const worker = matches[0];
            const site = await resolveProjectByQuery(sql, nodeId, matched.toSite, lang, sites);
            if (!site) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es
                        ? `No encontré la obra "${matched.toSite}". Envía "Mis obras" para ver la lista.`
                        : `I couldn’t find site "${matched.toSite}". Send "My sites" to see active sites.`,
                };
            }
            await sql`
                UPDATE members
                SET last_confirmed_project_id = ${site.id},
                    project_confirmed_at = NOW(),
                    last_site_check_project_id = NULL,
                    last_site_check_date = NULL
                WHERE id = ${worker.id} AND company_id = ${nodeId}
            `;
            const displayName = worker.full_name || worker.phone_number;
            return {
                handled: true,
                toolId: this.id,
                kind: 'move_worker',
                reply: es
                    ? `✅ *${displayName}* movido a *${site.name}*. Sus próximos registros irán a esta obra.`
                    : `✅ Moved *${displayName}* to *${site.name}*. Their next work logs will default to this site.`,
            };
        }

        if (matched.kind === 'move_all_crew') {
            const fromProj = await resolveProjectByQuery(sql, nodeId, matched.fromSite, lang, sites);
            if (!fromProj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra de origen "${matched.fromSite}".` : `I couldn’t find source site "${matched.fromSite}".`,
                };
            }
            const toProj = await resolveProjectByQuery(sql, nodeId, matched.toSite, lang, sites);
            if (!toProj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra de destino "${matched.toSite}".` : `I couldn’t find destination site "${matched.toSite}".`,
                };
            }
            if (fromProj.id === toProj.id) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'move_all_noop',
                    reply: es ? `La cuadrilla ya está en *${toProj.name}*.` : `Crew is already assigned to *${toProj.name}*.`,
                };
            }

            const moved = await sql<{ id: number; full_name: string | null }[]>`
                UPDATE members
                SET last_confirmed_project_id = ${toProj.id},
                    project_confirmed_at = NOW(),
                    last_site_check_project_id = NULL,
                    last_site_check_date = NULL
                WHERE company_id = ${nodeId}
                  AND status = 'active'
                  AND COALESCE(member_kind, 'worker') <> 'foreman'
                  AND (
                      last_confirmed_project_id = ${fromProj.id}
                      OR id IN (SELECT member_id FROM worker_site_activity WHERE today AND site_id = ${fromProj.id})
                  )
                RETURNING id, full_name
            `;
            if (moved.length === 0) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'move_all_empty',
                    reply: es
                        ? `No había trabajadores activos asignados a *${fromProj.name}*.`
                        : `No active workers were assigned to *${fromProj.name}*.`,
                };
            }
            const names = moved.map((m) => m.full_name).filter(Boolean).slice(0, 6).join(', ');
            const suffix = moved.length > 6 ? ` (+${moved.length - 6})` : '';
            return {
                handled: true,
                toolId: this.id,
                kind: 'move_all_crew',
                reply: es
                    ? `✅ Moví a *${moved.length}* trabajador(es) de *${fromProj.name}* a *${toProj.name}* (${names}${suffix}).`
                    : `✅ Moved *${moved.length}* worker(s) from *${fromProj.name}* to *${toProj.name}* (${names}${suffix}).`,
            };
        }

        // deactivate_worker (destructive — 1-step YES confirmation)
        const matches = (await findActiveMembersByName(sql, nodeId, matched.workerName)).filter(m => m.member_kind !== 'foreman');
        if (matches.length === 0) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'worker_not_found',
                reply: es
                    ? `No encontré a ningún trabajador activo llamado "${matched.workerName}".`
                    : `I couldn’t find an active crew member matching "${matched.workerName}".`,
            };
        }
        if (matches.length > 1) {
            const names = matches.map((m) => m.full_name || m.phone_number).join(', ');
            return {
                handled: true,
                toolId: this.id,
                kind: 'worker_ambiguous',
                reply: es
                    ? `Varios trabajadores coinciden: ${names}. Indica el nombre completo.`
                    : `Multiple crew members match "${matched.workerName}": ${names}. Please specify the full name.`,
            };
        }
        const worker = matches[0];
        if (Number(worker.id) === actor.id) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'cannot_self_deactivate',
                reply: es
                    ? 'No puedes desactivarte a ti mismo desde el chat.'
                    : 'You can’t deactivate yourself from chat.',
            };
        }
        const displayName = worker.full_name || worker.phone_number;
        await upsertPendingForemanAction(
            sql,
            nodeId,
            actor.id,
            'confirm_deactivate_worker',
            { targetId: Number(worker.id), targetName: displayName },
            CONFIRM_TTL_MINUTES,
        );
        return {
            handled: true,
            toolId: this.id,
            kind: 'confirm_deactivate_worker',
            reply: es
                ? `⚠️ ¿Desactivar a *${displayName}* de la cuadrilla activa? (Sus tickets y horas anteriores se conservan.)\nResponde *YES* para confirmar o *NO* para cancelar.`
                : `⚠️ Deactivate *${displayName}* from the active crew? (Past tickets and hours are preserved.)\nReply *YES* to confirm or *NO* to cancel.`,
        };
    },
};
