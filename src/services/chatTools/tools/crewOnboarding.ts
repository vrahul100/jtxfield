import type { TransactionSql } from 'postgres';
import {
    applyCrewOnboarding,
    hasPendingCrewContactDraft,
    parseCrewOnboarding,
    type CrewOnboardingCommand,
} from '../../foremanAgent/crewOnboarding.js';
import { actorRole } from '../shared.js';
import type { ChatTool, ChatToolContext } from '../types.js';

export type CrewOnboardingMatch = CrewOnboardingCommand;

export const crewOnboardingTool: ChatTool<CrewOnboardingMatch> = {
    id: 'foreman.crew_onboarding',
    name: 'Crew Onboarding',
    description: 'Foreman-only text crew onboarding ("Add Juan Perez +1555... to Westside") and pending contact-draft site replies.',
    riskTier: 'effect_auto',
    allowedRoles: ['foreman'],
    priority: 45,

    async match(ctx: ChatToolContext): Promise<CrewOnboardingMatch | null> {
        if (ctx.hasMedia || ctx.location) return null;
        const clean = ctx.text.trim();
        if (!clean) return null;

        const parsed = parseCrewOnboarding(clean, []);
        if (parsed) return parsed;

        // If an active foreman has a pending contact/add draft waiting for a site reply ("1", "Westside")
        if (actorRole(ctx.actor) === 'foreman') {
            const hasDraft = await hasPendingCrewContactDraft(
                ctx.sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>,
                ctx.actor.company_id,
                ctx.actor.id,
            );
            if (hasDraft) {
                return { kind: 'job', job: clean };
            }
        }
        return null;
    },

    async execute(ctx: ChatToolContext, matched: CrewOnboardingMatch) {
        const foreman = {
            id: ctx.actor.id,
            company_id: ctx.actor.company_id,
            phone_number: ctx.actor.phone_number ?? '',
            language_preference: ctx.actor.language_preference,
            isWebOffice: ctx.surface === 'web_chat' && ctx.actor.id < 0,
        };
        const run = (tx: TransactionSql) => applyCrewOnboarding(tx, foreman, matched, null);
        const reply = typeof (ctx.sql as unknown as { begin?: unknown }).begin === 'function'
            ? await ctx.sql.begin((tx) => run(tx))
            : await run(ctx.sql as unknown as TransactionSql);

        return {
            handled: true,
            toolId: this.id,
            kind: matched.kind,
            reply,
        };
    },
};
