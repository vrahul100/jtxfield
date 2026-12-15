import { CURRENT_TERMS_VERSION, getLegalUrls } from '../../legal.js';
import { actorLang } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export type LegalTopic = 'terms' | 'privacy' | 'license' | 'all';

export interface LegalInfoMatch {
    topic: LegalTopic;
}

/**
 * Parses standalone legal documentation lookup commands (EN & ES, accent-insensitive).
 * Leaves work-log sentences (e.g. "#12 terms agreed with client") untouched.
 */
export function parseLegalInfoCommand(text: string): LegalInfoMatch | null {
    const clean = text
        .trim()
        .replace(/^[¡¿]+|[.!?¡¿]+$/g, '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ');

    if (!clean) return null;

    if (/^(?:terms|terms of service|tos|terminos|condiciones)$/.test(clean)) {
        return { topic: 'terms' };
    }
    if (/^(?:privacy|privacy policy|privacidad|politica de privacidad)$/.test(clean)) {
        return { topic: 'privacy' };
    }
    if (/^(?:license|eula|licencia)$/.test(clean)) {
        return { topic: 'license' };
    }
    if (/^(?:legal|legal info)$/.test(clean)) {
        return { topic: 'all' };
    }
    return null;
}

function formatAcceptedDate(value: Date | string | null | undefined): string {
    if (!value) return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toISOString().slice(0, 10);
}

export const legalInfoTool: ChatTool<LegalInfoMatch> = {
    id: 'chat.legal_info',
    name: 'Legal Info',
    description: 'Returns Terms of Service, Privacy Policy, and License links along with acceptance status.',
    riskTier: 'read',
    allowedRoles: ['worker', 'foreman'],
    priority: 16,

    match(ctx: ChatToolContext): LegalInfoMatch | null {
        if (ctx.hasMedia) return null;
        return parseLegalInfoCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: LegalInfoMatch) {
        const es = actorLang(ctx.actor) === 'es';
        const urls = getLegalUrls();

        let termsAcceptedAt: Date | string | null = (ctx.actor as any).terms_accepted_at ?? null;
        let termsVersion: string | null = (ctx.actor as any).terms_version ?? null;
        let termsChannel: string | null = (ctx.actor as any).terms_accepted_channel ?? null;

        try {
            const rows = await ctx.sql<{
                terms_accepted_at: Date | string | null;
                terms_version: string | null;
                terms_accepted_channel: string | null;
            }[]>`
                SELECT terms_accepted_at, terms_version, terms_accepted_channel
                FROM members
                WHERE id = ${ctx.actor.id}
                LIMIT 1
            `;
            if (rows.length > 0) {
                termsAcceptedAt = rows[0].terms_accepted_at ?? null;
                termsVersion = rows[0].terms_version ?? null;
                termsChannel = rows[0].terms_accepted_channel ?? null;
            }
        } catch {
            // Mock SQL or pre-migration schema fallback uses actor properties already read above.
        }

        const dateLabel = formatAcceptedDate(termsAcceptedAt);
        const isCurrent = termsVersion === CURRENT_TERMS_VERSION;

        const statusLine = es
            ? isCurrent
                ? `• Estado: Aceptado (${termsVersion}${dateLabel ? ` el ${dateLabel}` : ''}${termsChannel ? ` vía ${termsChannel}` : ''})`
                : termsVersion
                    ? `• Estado: Versión previa aceptada (${termsVersion}${dateLabel ? ` el ${dateLabel}` : ''}); versión actual ${CURRENT_TERMS_VERSION} pendiente`
                    : `• Estado: Pendiente de aceptación (versión actual ${CURRENT_TERMS_VERSION})`
            : isCurrent
                ? `• Status: Accepted (${termsVersion}${dateLabel ? ` on ${dateLabel}` : ''}${termsChannel ? ` via ${termsChannel}` : ''})`
                : termsVersion
                    ? `• Status: Previous version accepted (${termsVersion}${dateLabel ? ` on ${dateLabel}` : ''}); current ${CURRENT_TERMS_VERSION} pending`
                    : `• Status: Pending acceptance (current version ${CURRENT_TERMS_VERSION})`;

        const header = es
            ? `📄 *Información Legal de Jentyx Field* (v${CURRENT_TERMS_VERSION})`
            : `📄 *Jentyx Field Legal Info* (v${CURRENT_TERMS_VERSION})`;

        const links: string[] = [];
        if (matched.topic === 'terms' || matched.topic === 'all') {
            links.push(es ? `• Términos de Servicio: ${urls.termsUrl}` : `• Terms of Service: ${urls.termsUrl}`);
        }
        if (matched.topic === 'privacy' || matched.topic === 'all') {
            links.push(es ? `• Política de Privacidad: ${urls.privacyUrl}` : `• Privacy Policy: ${urls.privacyUrl}`);
        }
        if (matched.topic === 'license' || matched.topic === 'all') {
            links.push(es ? `• Licencia (EULA): ${urls.licenseUrl}` : `• Software License (EULA): ${urls.licenseUrl}`);
        }
        if (matched.topic !== 'all') {
            if (matched.topic !== 'terms') links.push(es ? `• Términos: ${urls.termsUrl}` : `• Terms: ${urls.termsUrl}`);
            if (matched.topic !== 'privacy') links.push(es ? `• Privacidad: ${urls.privacyUrl}` : `• Privacy: ${urls.privacyUrl}`);
            if (matched.topic !== 'license') links.push(es ? `• Licencia: ${urls.licenseUrl}` : `• License: ${urls.licenseUrl}`);
        }

        return {
            handled: true,
            toolId: this.id,
            kind: 'legal_info',
            reply: [header, ...links, statusLine].join('\n'),
        };
    },
};
