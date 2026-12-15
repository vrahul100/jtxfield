import {
    actorLang,
    geocodeAddressNominatim,
    listActiveProjects,
    parseAliases,
    resolveProjectByQuery,
    upsertPendingForemanAction,
} from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

const CONFIRM_TTL_MINUTES = 5;
const PIN_DRAFT_TTL_MINUTES = 10;

export type SiteManagementMatch =
    | { kind: 'create_site'; name: string; address?: string }
    | { kind: 'update_site_address'; siteQuery: string; address: string }
    | { kind: 'update_site_radius'; siteQuery: string; radiusMeters: number }
    | { kind: 'add_site_aliases'; siteQuery: string; aliases: string[] }
    | { kind: 'arm_site_pin'; siteQuery: string }
    | { kind: 'close_site'; siteQuery: string };

export function parseSiteManagementCommand(text: string): SiteManagementMatch | null {
    const raw = text.trim();
    if (!raw) return null;
    if (/#\d+\b|\bticket\s*#?\s*\d+/i.test(raw)) return null;

    // 1. Create new site: "New site: Oakridge Plaza, 1200 Main St, Austin TX"
    const createSite = raw.match(
        /^(?:new|create|add|setup|set\s+up|nueva|crear|agrega|agregar)\s+(?:site|job\s*site|project|obra|proyecto)\s*[:\-]?\s+(.+)$/i,
    );
    if (createSite) {
        const rest = createSite[1].trim();
        if (rest) {
            const atMatch = rest.match(/^(.+?)\s+(?:at|en)\s+(\d+.+)$/i);
            if (atMatch) {
                return { kind: 'create_site', name: atMatch[1].trim(), address: atMatch[2].trim() };
            }
            const commaIdx = rest.indexOf(',');
            if (commaIdx > 0) {
                const name = rest.slice(0, commaIdx).trim();
                const address = rest.slice(commaIdx + 1).trim();
                if (name) return { kind: 'create_site', name, address: address || undefined };
            }
            return { kind: 'create_site', name: rest };
        }
    }

    // 2. Update site address: "Update address for Oakridge: 1200 Main St, Austin TX"
    const updateAddr = raw.match(
        /^(?:update|change|set|actualiza|actualizar|cambia|cambiar)\s+(?:the\s+)?(?:address|direcci[oó]n)\s+(?:for|of|on|de|para)\s+(.+?)\s*(?::|to|a)\s+(.+)$/i,
    );
    if (updateAddr) {
        return { kind: 'update_site_address', siteQuery: updateAddr[1].trim(), address: updateAddr[2].trim() };
    }

    // 3. Update site geofence radius: "Set Oakridge radius 400m" / "Radio de Oakridge 300m"
    const updateRadius = raw.match(
        /^(?:set|update|change|cambia|actualiza)?\s*(?:geofence\s+)?(?:radius|radio)\s+(?:for|of|on|de|para)\s+(.+?)\s+(?:to\s+|a\s+)?(\d+)\s*(?:m|meters|metros)?[.!?]*$/i,
    ) ?? raw.match(
        /^(?:set|update|change)\s+(.+?)\s+(?:geofence\s+)?radius\s+(?:to\s+)?(\d+)\s*(?:m|meters)?[.!?]*$/i,
    );
    if (updateRadius) {
        const radiusMeters = parseInt(updateRadius[2], 10);
        if (Number.isFinite(radiusMeters) && radiusMeters >= 50 && radiusMeters <= 5000) {
            return { kind: 'update_site_radius', siteQuery: updateRadius[1].trim(), radiusMeters };
        }
    }

    // 4. Add site aliases: "Add alias for Oakridge: oak, plaza"
    const addAlias = raw.match(
        /^(?:add|set|agrega|agregar)\s+alias(?:es)?\s+(?:for|to|of|para|de)\s+(.+?)\s*[:\-]\s*(.+)$/i,
    );
    if (addAlias) {
        const aliases = addAlias[2].split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
        if (aliases.length > 0) {
            return { kind: 'add_site_aliases', siteQuery: addAlias[1].trim(), aliases };
        }
    }

    // 5. Arm WhatsApp location pin for a site: "Set pin for Oakridge" / "Pin para Oakridge"
    const armPin = raw.match(
        /^(?:set|update|save|drop|fija|fijar|guarda|guardar)?\s*(?:gps\s+|location\s+|geofence\s+)?pin\s+(?:for|on|at|para|de)\s+(.+?)[.!?]*$/i,
    );
    if (armPin && armPin[1]?.trim()) {
        return { kind: 'arm_site_pin', siteQuery: armPin[1].trim() };
    }

    // 6. Close / archive site (destructive — arms 5-min YES confirmation)
    const closeSite = raw.match(
        /^(?:close|archive|deactivate|cierra|cerrar|archiva|archivar)\s+(?:site|project|job|obra|proyecto)\s+(.+?)[.!?]*$/i,
    );
    if (closeSite && closeSite[1]?.trim()) {
        return { kind: 'close_site', siteQuery: closeSite[1].trim() };
    }

    return null;
}

export const siteManagementTool: ChatTool<SiteManagementMatch> = {
    id: 'foreman.site_management',
    name: 'Site Management',
    description: 'Foreman-only site creation (with auto-geocoding), address/radius/alias updates, geofence pin arming, and YES-confirmed site closure.',
    riskTier: 'effect_confirm',
    allowedRoles: ['foreman'],
    priority: 55,

    match(ctx: ChatToolContext): SiteManagementMatch | null {
        if (ctx.hasMedia) return null;
        return parseSiteManagementCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: SiteManagementMatch) {
        const { sql, actor } = ctx;
        const nodeId = actor.company_id;
        const lang = actorLang(actor);
        const es = lang === 'es';
        const geocode = ctx.geocodeFn ?? geocodeAddressNominatim;

        if (matched.kind === 'create_site') {
            const existing = await listActiveProjects(sql, nodeId);
            const dup = existing.find((p) => p.name.trim().toLowerCase() === matched.name.toLowerCase());
            if (dup) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'create_site_duplicate',
                    reply: es
                        ? `Ya existe una obra activa llamada *${dup.name}*.`
                        : `An active site named *${dup.name}* already exists.`,
                };
            }

            const [node] = await sql<{ default_geofence_radius_m: number | null }[]>`
                SELECT default_geofence_radius_m FROM nodes WHERE id = ${nodeId} LIMIT 1
            `;
            const radius = node?.default_geofence_radius_m ?? 250;
            const coords = matched.address ? await geocode(matched.address) : null;

            const optionalSiteLeadId = actor.id > 0 ? actor.id : null;
            const [created] = await sql<{ id: number; name: string }[]>`
                INSERT INTO projects (node_id, name, address, latitude, longitude, radius, is_active, is_inbox, foreman_id)
                VALUES (
                    ${nodeId},
                    ${matched.name},
                    ${matched.address ?? null},
                    ${coords ? coords.latitude : null},
                    ${coords ? coords.longitude : null},
                    ${radius},
                    true,
                    false, ${optionalSiteLeadId}
                )
                RETURNING id, name
            `;

            if (coords) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'create_site',
                    reply: es
                        ? `✅ Obra creada: *${created.name}* (#${created.id})\n📍 ${matched.address} (${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)} · radio ${radius}m).`
                        : `✅ Created site *${created.name}* (#${created.id})\n📍 ${matched.address} (${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)} · ${radius}m radius).`,
                };
            }
            return {
                handled: true,
                toolId: this.id,
                kind: 'create_site',
                reply: es
                    ? `✅ Obra creada: *${created.name}* (#${created.id})${matched.address ? `\nDirección: ${matched.address}` : ''}.\n💡 Envía un pin de Ubicación en WhatsApp o escribe "Pin para ${created.name}" para configurar su geocerca GPS.`
                    : `✅ Created site *${created.name}* (#${created.id})${matched.address ? `\nAddress: ${matched.address}` : ''}.\n💡 Drop a WhatsApp Location pin or send "Set pin for ${created.name}" to configure its GPS geofence.`,
            };
        }

        if (matched.kind === 'update_site_address') {
            const proj = await resolveProjectByQuery(sql, nodeId, matched.siteQuery, lang, await listActiveProjects(sql, nodeId));
            if (!proj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra "${matched.siteQuery}".` : `I couldn’t find site "${matched.siteQuery}".`,
                };
            }
            const coords = await geocode(matched.address);
            await sql`
                UPDATE projects
                SET address = ${matched.address},
                    latitude = COALESCE(${coords ? coords.latitude : null}, latitude),
                    longitude = COALESCE(${coords ? coords.longitude : null}, longitude)
                WHERE id = ${proj.id} AND node_id = ${nodeId}
            `;
            const geoNote = coords
                ? ` (${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)})`
                : (es ? ' (sin coordenadas GPS todavía — puedes enviar un pin 📍)' : ' (no GPS pin yet — drop a 📍 Location pin anytime)');
            return {
                handled: true,
                toolId: this.id,
                kind: 'update_site_address',
                reply: es
                    ? `✅ Dirección actualizada para *${proj.name}*: ${matched.address}${geoNote}`
                    : `✅ Updated address for *${proj.name}*: ${matched.address}${geoNote}`,
            };
        }

        if (matched.kind === 'update_site_radius') {
            const proj = await resolveProjectByQuery(sql, nodeId, matched.siteQuery, lang, await listActiveProjects(sql, nodeId));
            if (!proj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra "${matched.siteQuery}".` : `I couldn’t find site "${matched.siteQuery}".`,
                };
            }
            const radius = Math.max(50, Math.min(5000, Math.round(matched.radiusMeters)));
            await sql`UPDATE projects SET radius = ${radius} WHERE id = ${proj.id} AND node_id = ${nodeId}`;
            return {
                handled: true,
                toolId: this.id,
                kind: 'update_site_radius',
                reply: es
                    ? `✅ Radio de geocerca de *${proj.name}* actualizado a ${radius}m.`
                    : `✅ Updated geofence radius for *${proj.name}* to ${radius}m.`,
            };
        }

        if (matched.kind === 'add_site_aliases') {
            const proj = await resolveProjectByQuery(sql, nodeId, matched.siteQuery, lang, await listActiveProjects(sql, nodeId));
            if (!proj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra "${matched.siteQuery}".` : `I couldn’t find site "${matched.siteQuery}".`,
                };
            }
            const merged = Array.from(new Set([...parseAliases(proj.aliases), ...matched.aliases]));
            await sql`UPDATE projects SET aliases = ${JSON.stringify(merged)} WHERE id = ${proj.id} AND node_id = ${nodeId}`;
            return {
                handled: true,
                toolId: this.id,
                kind: 'add_site_aliases',
                reply: es
                    ? `✅ Alias actualizados para *${proj.name}*: ${merged.join(', ')}.`
                    : `✅ Updated aliases for *${proj.name}*: ${merged.join(', ')}.`,
            };
        }

        if (matched.kind === 'arm_site_pin') {
            const proj = await resolveProjectByQuery(sql, nodeId, matched.siteQuery, lang, await listActiveProjects(sql, nodeId));
            if (!proj) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'site_not_found',
                    reply: es ? `No encontré la obra "${matched.siteQuery}".` : `I couldn’t find site "${matched.siteQuery}".`,
                };
            }
            await upsertPendingForemanAction(
                sql,
                nodeId,
                actor.id,
                'await_site_pin',
                { projectId: Number(proj.id), projectName: proj.name },
                PIN_DRAFT_TTL_MINUTES,
            );
            return {
                handled: true,
                toolId: this.id,
                kind: 'arm_site_pin',
                reply: es
                    ? `📍 Envía ahora un pin de Ubicación en WhatsApp (📎 → Ubicación) para fijar la geocerca de *${proj.name}*.`
                    : `📍 Drop a WhatsApp Location pin now (📎 → Location) to set the geofence center for *${proj.name}*.`,
            };
        }

        // close_site (destructive — 1-step YES confirmation)
        const proj = await resolveProjectByQuery(sql, nodeId, matched.siteQuery, lang, await listActiveProjects(sql, nodeId));
        if (!proj) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'site_not_found',
                reply: es ? `No encontré la obra "${matched.siteQuery}".` : `I couldn’t find site "${matched.siteQuery}".`,
            };
        }
        await upsertPendingForemanAction(
            sql,
            nodeId,
            actor.id,
            'confirm_close_site',
            { targetId: Number(proj.id), targetName: proj.name },
            CONFIRM_TTL_MINUTES,
        );
        return {
            handled: true,
            toolId: this.id,
            kind: 'confirm_close_site',
            reply: es
                ? `⚠️ ¿Cerrar la obra *${proj.name}*? (Ya no aparecerá en obras activas, pero se conservan todos los tickets y reportes.)\nResponde *YES* para confirmar o *NO* para cancelar.`
                : `⚠️ Close site *${proj.name}*? (It will be removed from active sites, while all past tickets and reports are preserved.)\nReply *YES* to confirm or *NO* to cancel.`,
        };
    },
};
