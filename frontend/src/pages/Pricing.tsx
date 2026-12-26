import { useCallback, useEffect, useState } from 'react';
import { Building2, Check, CreditCard, Info, Loader2, Sparkles, Users } from 'lucide-react';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { PRICING_PLANS, type PricingPlan, type PricingPlanId } from '../lib/pricingPlans';

interface PricingSettingsResponse {
    nodeId: number;
    companyName: string;
    pricingPlan: PricingPlanId;
    pricingPlanSelectedAt?: string | null;
    activeCrew30d: number;
    totalMembers: number;
    enforced: boolean;
    plans: PricingPlan[];
}

interface NodeOption {
    id: number;
    name: string;
}

export function Pricing() {
    const { user } = useAuth();
    const { toast } = useToast();
    const [nodes, setNodes] = useState<NodeOption[]>([]);
    const [selectedNodeId, setSelectedNodeId] = useState<string>('');
    const [settings, setSettings] = useState<PricingSettingsResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [savingPlan, setSavingPlan] = useState<PricingPlanId | null>(null);

    useEffect(() => {
        if (user?.role === 'SU') {
            api<{ nodes?: NodeOption[] }>('/api/nodes')
                .then((res) => {
                    const list = res.nodes ?? [];
                    setNodes(list);
                    if (!selectedNodeId && list.length > 0) {
                        const defaultId = user.nodeId && list.some((n) => n.id === user.nodeId)
                            ? user.nodeId
                            : list[0].id;
                        setSelectedNodeId(String(defaultId));
                    }
                })
                .catch(() => {
                    // Leave nodes empty; error will surface on settings fetch if needed
                });
        }
    }, [user?.role, user?.nodeId, selectedNodeId]);

    const loadSettings = useCallback(async () => {
        if (user?.role === 'SU' && !selectedNodeId) return;
        setLoading(true);
        try {
            const qs = user?.role === 'SU' && selectedNodeId ? `?nodeId=${selectedNodeId}` : '';
            const res = await api<PricingSettingsResponse>(`/api/settings/pricing${qs}`);
            setSettings(res);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to load pricing plan');
        } finally {
            setLoading(false);
        }
    }, [user?.role, selectedNodeId, toast]);

    useEffect(() => {
        void loadSettings();
    }, [loadSettings]);

    const handleSelectPlan = async (planId: PricingPlanId) => {
        if (!settings || settings.pricingPlan === planId) return;
        setSavingPlan(planId);
        try {
            const res = await api<{
                pricingPlan: PricingPlanId;
                pricingPlanSelectedAt: string;
            }>('/api/settings/pricing', {
                method: 'PUT',
                body: JSON.stringify({
                    pricingPlan: planId,
                    ...(user?.role === 'SU' && selectedNodeId ? { nodeId: Number(selectedNodeId) } : {}),
                }),
            });
            setSettings((prev) =>
                prev
                    ? {
                          ...prev,
                          pricingPlan: res.pricingPlan,
                          pricingPlanSelectedAt: res.pricingPlanSelectedAt,
                      }
                    : prev,
            );
            const planName = PRICING_PLANS.find((p) => p.id === planId)?.name ?? planId;
            toast.success(`Associated ${planName} plan with ${settings.companyName}`);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to update pricing plan');
        } finally {
            setSavingPlan(null);
        }
    };

    const plans = settings?.plans?.length ? settings.plans : PRICING_PLANS;

    return (
        <Layout>
            <div className="w-full max-w-6xl space-y-6">
                <PageHeader
                    icon={CreditCard}
                    title="Pricing Plans"
                    subtitle="Choose the package that fits your crew size. Predictable monthly pricing with zero message metering."
                    badge={
                        <span className="rounded-full bg-primary-100 px-2.5 py-0.5 text-xs font-semibold text-primary-800">
                            Early Access · Not Enforced
                        </span>
                    }
                    actions={
                        user?.role === 'SU' && nodes.length > 0 ? (
                            <select
                                aria-label="Select company"
                                value={selectedNodeId}
                                onChange={(e) => setSelectedNodeId(e.target.value)}
                                className="rounded-lg border border-primary-200 bg-white px-3 py-1.5 text-sm font-semibold text-primary-950"
                            >
                                {nodes.map((n) => (
                                    <option key={n.id} value={String(n.id)}>
                                        {n.name}
                                    </option>
                                ))}
                            </select>
                        ) : undefined
                    }
                />

                {/* Info banner: plan association only */}
                <div className="rounded-xl border border-primary-200 bg-white p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex items-start gap-3">
                        <Info className="w-5 h-5 text-primary-600 shrink-0 mt-0.5" />
                        <div className="text-sm text-slate-700">
                            <span className="font-semibold text-slate-900">Plan limits are not enforced yet.</span>{' '}
                            Selecting a plan simply associates it with{' '}
                            <span className="font-semibold text-slate-900">
                                {settings?.companyName || user?.nodeName || 'your company'}
                            </span>{' '}
                            so we can track unit economics and margins while onboarding early customers.
                        </div>
                    </div>
                    {settings && (
                        <div className="flex items-center gap-3 shrink-0 text-xs font-semibold text-slate-600">
                            <span className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1.5">
                                <Building2 className="w-3.5 h-3.5 text-slate-500" />
                                {settings.companyName}
                            </span>
                            <span className="inline-flex items-center gap-1.5 rounded-lg bg-primary-50 px-2.5 py-1.5 text-primary-800">
                                <Users className="w-3.5 h-3.5" />
                                {settings.activeCrew30d} active / 30d
                            </span>
                        </div>
                    )}
                </div>

                {/* Package Cards */}
                {loading ? (
                    <div className="flex items-center justify-center py-16 text-slate-500 gap-2">
                        <Loader2 className="w-5 h-5 animate-spin text-primary-600" />
                        Loading plans...
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                        {plans.map((plan) => {
                            const isCurrent = settings?.pricingPlan === plan.id;
                            const isSaving = savingPlan === plan.id;

                            return (
                                <div
                                    key={plan.id}
                                    className={`relative rounded-2xl bg-white p-6 flex flex-col transition-all ${
                                        isCurrent
                                            ? 'border-2 border-primary-500 shadow-md ring-1 ring-primary-100'
                                            : plan.recommended
                                              ? 'border-2 border-accent-400 shadow-sm'
                                              : 'border border-slate-200 shadow-sm hover:border-slate-300'
                                    }`}
                                >
                                    <div className="flex items-center justify-between gap-2 mb-3">
                                        <h2 className="text-xl font-bold text-slate-900">{plan.name}</h2>
                                        {isCurrent ? (
                                            <span className="rounded-full bg-primary-100 px-2.5 py-0.5 text-xs font-bold text-primary-800">
                                                Current Plan
                                            </span>
                                        ) : plan.recommended ? (
                                            <span className="inline-flex items-center gap-1 rounded-full bg-accent-100 px-2.5 py-0.5 text-xs font-bold text-accent-900">
                                                <Sparkles className="w-3 h-3" />
                                                Recommended
                                            </span>
                                        ) : null}
                                    </div>

                                    <p className="text-sm text-slate-600 min-h-[40px]">{plan.tagline}</p>

                                    <div className="mt-5 pb-5 border-b border-slate-100">
                                        <div className="flex items-baseline gap-1">
                                            <span className="text-4xl font-extrabold text-slate-900 tracking-tight">
                                                ${plan.monthlyPriceUsd}
                                            </span>
                                            <span className="text-sm font-medium text-slate-500">/ month</span>
                                        </div>
                                        <p className="mt-1 text-xs font-semibold text-primary-700">
                                            Up to {plan.maxActiveCrew} active crew members
                                        </p>
                                    </div>

                                    <ul className="mt-5 space-y-3 flex-1">
                                        {plan.features.map((feat) => (
                                            <li key={feat} className="flex items-start gap-2.5 text-sm text-slate-700">
                                                <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                                                <span>{feat}</span>
                                            </li>
                                        ))}
                                    </ul>

                                    <button
                                        type="button"
                                        disabled={isCurrent || savingPlan !== null}
                                        onClick={() => handleSelectPlan(plan.id)}
                                        className={`mt-6 w-full py-2.5 px-4 rounded-xl text-sm font-bold transition-colors flex items-center justify-center gap-2 ${
                                            isCurrent
                                                ? 'bg-primary-50 text-primary-700 border border-primary-200 cursor-default'
                                                : plan.recommended
                                                  ? 'bg-accent-500 hover:bg-accent-600 text-primary-950 shadow-sm'
                                                  : 'bg-primary-600 hover:bg-primary-700 text-white shadow-sm'
                                        } disabled:opacity-70`}
                                    >
                                        {isSaving && <Loader2 className="w-4 h-4 animate-spin" />}
                                        {isCurrent ? 'Selected for this company' : `Select ${plan.name}`}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                )}

                {/* Footnote: seasonal alternative & fair-use */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 text-xs text-slate-600 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                    <div>
                        <span className="font-semibold text-slate-800">Why active-crew bands?</span> No per-message
                        metering means crew never hesitate to send photos, voice notes, or change-order proof.
                    </div>
                    <div className="shrink-0 text-slate-500">
                        Alternative seasonal model: <span className="font-semibold text-slate-700">$79/mo base + $12–$15/active worker</span>
                    </div>
                </div>
            </div>
        </Layout>
    );
}
