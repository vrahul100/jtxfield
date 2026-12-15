import { LOCATION_CONSENT_VERSION, parseLocationConsentCommand } from '../../locationCheck.js';
import { actorLang } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export type LocationConsentMatch = 'opt_in' | 'opt_out';

export const locationConsentTool: ChatTool<LocationConsentMatch> = {
    id: 'chat.location_consent',
    name: 'Location Consent',
    description: 'Enables or revokes optional GPS site checks (LOCATION ON / LOCATION OFF / UBICACION ON / OFF).',
    riskTier: 'effect_auto',
    allowedRoles: ['worker', 'foreman'],
    priority: 15,

    match(ctx: ChatToolContext): LocationConsentMatch | null {
        if (ctx.hasMedia) return null;
        return parseLocationConsentCommand(ctx.text);
    },

    async execute(ctx: ChatToolContext, matched: LocationConsentMatch) {
        const es = actorLang(ctx.actor) === 'es';
        if (matched === 'opt_in') {
            await ctx.sql`
                UPDATE members
                SET location_consent_at = NOW(),
                    location_consent_version = ${LOCATION_CONSENT_VERSION}
                WHERE id = ${ctx.actor.id} AND company_id = ${ctx.actor.company_id}
            `;
            return {
                handled: true,
                toolId: this.id,
                kind: 'location_opt_in',
                reply: es
                    ? '📍 Verificación de obra activada. Jentyx revisa la ubicación de tu dispositivo solo cuando tocas un enlace al iniciar o cambiar de obra — nunca en segundo plano. Responde UBICACION OFF cuando quieras desactivarla.'
                    : '📍 Location site checks enabled. Jentyx checks your device location only when you tap a link at job start or site switch — never in the background. Reply LOCATION OFF anytime to opt out.',
            };
        }

        await ctx.sql`
            UPDATE members
            SET location_consent_at = NULL,
                location_consent_version = 'revoked',
                last_site_check_project_id = NULL,
                last_site_check_bucket_id = NULL,
                last_site_check_at = NULL,
                last_site_check_date = NULL,
                last_site_check_prompted_project_id = NULL,
                last_site_check_prompted_date = NULL
            WHERE id = ${ctx.actor.id} AND company_id = ${ctx.actor.company_id}
        `;
        return {
            handled: true,
            toolId: this.id,
            kind: 'location_opt_out',
            reply: es
                ? 'Verificación de obra desactivada. Tus horas y tickets se siguen guardando normalmente. Responde UBICACION ON si quieres volver a activarla.'
                : 'Location site checks turned off. Your hours and tickets still save normally. Reply LOCATION ON anytime to re-enable.',
        };
    },
};
