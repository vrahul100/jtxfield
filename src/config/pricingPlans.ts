export type PricingPlanId = 'starter' | 'growth' | 'pro';

export interface PricingPlan {
    id: PricingPlanId;
    name: string;
    monthlyPriceUsd: number;
    maxActiveCrew: number;
    tagline: string;
    recommended?: boolean;
    features: string[];
}

export const PRICING_PLANS: PricingPlan[] = [
    {
        id: 'starter',
        name: 'Starter',
        monthlyPriceUsd: 149,
        maxActiveCrew: 10,
        tagline: 'For small crews getting off paper & group texts.',
        features: [
            'Up to 10 active crew + foreman & office manager',
            'WhatsApp voice, photo & Spanglish logging',
            'Daily end-of-day recaps & live site goals',
            'Soft fair-use: 500 msgs / active worker / mo',
        ],
    },
    {
        id: 'growth',
        name: 'Growth',
        monthlyPriceUsd: 299,
        maxActiveCrew: 25,
        tagline: 'For multi-site teams protecting hours & scope.',
        recommended: true,
        features: [
            'Up to 25 active crew + foreman & office manager',
            'Everything in Starter',
            'GPS site checks & photo/text mismatch alerts',
            'Multi-site operational memory & smart follow-ups',
        ],
    },
    {
        id: 'pro',
        name: 'Pro',
        monthlyPriceUsd: 499,
        maxActiveCrew: 50,
        tagline: 'For established contractors capturing every CO.',
        features: [
            'Up to 50 active crew + unlimited office seats',
            'Everything in Growth',
            'Change Order (CO) packets & client-ready PDFs',
            'Payroll-ready CSV/ERP exports & priority support',
        ],
    },
];

const PLAN_MAP = new Map<PricingPlanId, PricingPlan>(PRICING_PLANS.map((p) => [p.id, p]));

export function isValidPricingPlan(value: unknown): value is PricingPlanId {
    return typeof value === 'string' && PLAN_MAP.has(value as PricingPlanId);
}

export function getPricingPlan(value: unknown): PricingPlan {
    if (isValidPricingPlan(value)) {
        return PLAN_MAP.get(value)!;
    }
    return PLAN_MAP.get('starter')!;
}
