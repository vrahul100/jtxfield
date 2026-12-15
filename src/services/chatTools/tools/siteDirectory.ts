import { actorLang, listActiveProjects, resolveProjectByQuery } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export type SiteDirectoryMatch =
    | { kind: 'list_sites' }
    | { kind: 'site_address'; query: string };

export function parseSiteDirectoryCommand(text: string): SiteDirectoryMatch | null {
    const raw = text.trim();
    if (!raw) return null;

    if (/^(?:my\s+sites|my\s+jobs|list\s+sites|list\s+projects|active\s+sites|what\s+sites(?:\s+are\s+active)?|mis\s+obras|mis\s+proyectos|lista\s+de\s+obras)[.!?]*$/i.test(raw)) {
        return { kind: 'list_sites' };
    }

    const addrMatch = raw.match(
        /^(?:address|directions|location|where\s+is|direcci[oó]n|ubicaci[oó]n|d[oó]nde\s+(?:queda|est[aá]))(?:\s+(?:for|to|of|de|para))?\s+(.+?)[.!?]*$/i,
    );
    if (addrMatch && addrMatch[1]?.trim()) {
        const query = addrMatch[1].trim();
        if (!/^(?:on|off|enabled|disabled|activa|activada|desactivada)$/i.test(query)) {
            return { kind: 'site_address', query };
        }
    }

    return null;
}

export const siteDirectoryTool: ChatTool<SiteDirectoryMatch> = {
    id: 'chat.site_directory',
    name: 'Site Directory',
    description: 'Read-only active job sites list and site address / Google Maps directions lookup.',
    riskTier: 'read',
    allowedRoles: ['worker', 'foreman'],
    priority: 35,

    match(ctx: ChatToolContext): SiteDirectoryMatch | null {
        if (ctx.hasMedia) return null;
        return parseSiteDirectoryCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: SiteDirectoryMatch) {
        const { sql, actor } = ctx;
        const lang = actorLang(actor);
        const es = lang === 'es';
        const sites = await listActiveProjects(sql, actor.company_id, actor.member_kind === 'foreman' ? actor.id : undefined);

        if (matched.kind === 'list_sites') {
            if (sites.length === 0) {
                return {
                    handled: true,
                    toolId: this.id,
                    kind: 'list_sites',
                    reply: es ? 'No hay obras activas todavía.' : 'No active sites yet.',
                };
            }
            const lines = sites.map((s, idx) => {
                const pin = s.latitude != null && s.longitude != null ? ' 📍' : '';
                const addr = s.address ? ` — ${s.address}` : '';
                return `${idx + 1}. *${s.name}*${pin}${addr}`;
            });
            return {
                handled: true,
                toolId: this.id,
                kind: 'list_sites',
                reply: es
                    ? `🏗️ Obras activas:\n${lines.join('\n')}`
                    : `🏗️ Active sites:\n${lines.join('\n')}`,
            };
        }

        // site_address
        if (sites.length === 0) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'site_address',
                reply: es ? 'No hay obras activas.' : 'There are no active sites yet.',
            };
        }

        const chosen = await resolveProjectByQuery(sql, actor.company_id, matched.query, lang, sites);
        if (!chosen) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'site_address',
                reply: es
                    ? `No encontré una obra que coincida con "${matched.query}". Envía "Mis obras" para ver la lista.`
                    : `I couldn’t find a site matching "${matched.query}". Send "My sites" to see active sites.`,
            };
        }

        const lat = chosen.latitude != null ? Number(chosen.latitude) : null;
        const lng = chosen.longitude != null ? Number(chosen.longitude) : null;
        const hasCoords = lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng);
        const mapsUrl = hasCoords
            ? `https://maps.google.com/?q=${lat},${lng}`
            : chosen.address
                ? `https://maps.google.com/?q=${encodeURIComponent(chosen.address)}`
                : null;

        if (!chosen.address && !hasCoords) {
            return {
                handled: true,
                toolId: this.id,
                kind: 'site_address',
                reply: es
                    ? `*${chosen.name}* todavía no tiene dirección ni pin GPS guardado.`
                    : `*${chosen.name}* doesn’t have an address or GPS pin set yet.`,
            };
        }

        const lines = [`📍 *${chosen.name}*`];
        if (chosen.address) lines.push(chosen.address);
        if (mapsUrl) lines.push(mapsUrl);
        return { handled: true, toolId: this.id, kind: 'site_address', reply: lines.join('\n') };
    },
};
