import { useCallback, useEffect, useState } from 'react';
import {
    Activity,
    ArrowUpDown,
    ChevronRight,
    Coins,
    Cpu,
    DollarSign,
    MessageSquare,
    RefreshCw,
    SlidersHorizontal,
    X,
} from 'lucide-react';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface CostSummaryResponse {
    summary: {
        totalCostUsd: number;
        estimatedCostUsd: number;
        messagingCostUsd: number;
        smsCostUsd?: number;
        aiCostUsd: number;
        totalEvents: number;
        reconciledEvents: number;
        conversationCount: number;
        interactionCount: number;
        ticketCount: number;
        activeWorkers: number;
        periodDays?: number;
        avgCostPerConversationUsd: number;
        avgCostPerInteractionUsd: number;
        avgCostPerTicketUsd: number;
        p50CostPerTicketUsd?: number;
        p95CostPerTicketUsd?: number;
        avgCostPerWorkerUsd: number;
        estimatedCostPerWorkerMonthUsd?: number;
        estimatedMonthlyMrrUsd?: number;
        estimatedGrossMarginPct?: number | null;
        zeroLlmTurnRate: number;
    };
    byCategory: Array<{
        category: string;
        provider: string;
        eventCount: number;
        inputUnits: number;
        outputUnits: number;
        totalCostUsd: number;
        avgLatencyMs: number | null;
    }>;
    byDay: Array<{
        day: string;
        totalCostUsd: number;
        messagingCostUsd: number;
        aiCostUsd: number;
        interactionCount: number;
    }>;
    byCompany: Array<{
        nodeId: number;
        nodeName: string;
        pricingPlan?: string;
        planMonthlyUsd?: number;
        conversationCount: number;
        interactionCount: number;
        totalCostUsd: number;
    }>;
}

interface ConversationCostRow {
    conversationId: string;
    nodeId: number;
    nodeName: string;
    memberId: number | null;
    memberName: string;
    memberKind: string;
    surfaces: string[];
    interactionCount: number;
    eventCount: number;
    messageCount: number;
    aiCallCount: number;
    ticketIds: number[];
    totalCostUsd: number;
    messagingCostUsd: number;
    aiCostUsd: number;
    reconciledCount: number;
    firstAt: string;
    lastAt: string;
}

interface ConversationDetailResponse {
    conversationId: string;
    nodeId: number;
    nodeName: string;
    memberId: number | null;
    memberName: string;
    totalCostUsd: number;
    interactionCount: number;
    interactions: Array<{
        interactionId: string;
        surface: string;
        startedAt: string;
        bucketId: number | null;
        projectName: string | null;
        totalCostUsd: number;
        events: Array<{
            id: number;
            category: string;
            provider: string;
            modelOrChannel: string;
            providerRef: string | null;
            inputUnits: number;
            outputUnits: number;
            estimatedCostUsd: number;
            actualCostUsd: number | null;
            effectiveCostUsd: number;
            costSource: string;
            latencyMs: number | null;
            createdAt: string;
        }>;
    }>;
}

interface ProviderRateRow {
    id: number;
    provider: string;
    modelOrChannel: string;
    unitType: string;
    inputRateUsd: number;
    outputRateUsd: number;
    flatRateUsd: number;
    notes: string | null;
}

interface NodeOption {
    id: number;
    name: string;
}

const CATEGORY_LABELS: Record<string, string> = {
    messaging_in: 'Inbound Messages',
    messaging_out: 'Outbound Messages',
    llm_qa: 'Foreman AI Q&A',
    vision: 'Vision Extraction',
    transcription: 'Voice Transcription',
    tts: 'Text-to-Speech',
    translation: 'Auto-Translation',
    jev_routing: 'Jev Routing',
    rollup: 'Daily Rollup AI',
};

function fmtUsd(value: number): string {
    if (!Number.isFinite(value) || value === 0) return '$0.0000';
    if (value >= 1) return `$${value.toFixed(2)}`;
    if (value >= 0.01) return `$${value.toFixed(4)}`;
    return `$${value.toFixed(5)}`;
}

function fmtShortDate(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function daysAgoIso(days: number): string {
    const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
}

export function Costs() {
    const { toast } = useToast();
    const [nodes, setNodes] = useState<NodeOption[]>([]);
    const [selectedNodeId, setSelectedNodeId] = useState<string>('all');
    const [rangeDays, setRangeDays] = useState<number>(30);
    const [sortBy, setSortBy] = useState<'cost' | 'recent'>('cost');

    const [summaryData, setSummaryData] = useState<CostSummaryResponse | null>(null);
    const [conversations, setConversations] = useState<ConversationCostRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [reconciling, setReconciling] = useState(false);

    const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
    const [convDetail, setConvDetail] = useState<ConversationDetailResponse | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);

    const [showRates, setShowRates] = useState(false);
    const [rates, setRates] = useState<ProviderRateRow[]>([]);
    const [savingRateId, setSavingRateId] = useState<number | null>(null);

    const loadData = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams();
            if (selectedNodeId !== 'all') params.set('nodeId', selectedNodeId);
            if (rangeDays > 0) {
                params.set('startDate', daysAgoIso(rangeDays));
                params.set('endDate', new Date().toISOString().slice(0, 10));
            }
            const qs = params.toString();

            const convParams = new URLSearchParams(params);
            convParams.set('sort', sortBy);
            convParams.set('limit', '50');

            const [sumRes, convRes, nodesRes] = await Promise.all([
                api<CostSummaryResponse>(`/api/costs/summary${qs ? `?${qs}` : ''}`),
                api<{ conversations: ConversationCostRow[] }>(`/api/costs/conversations?${convParams.toString()}`),
                nodes.length === 0 ? api<{ nodes: NodeOption[] }>('/api/nodes') : Promise.resolve({ nodes }),
            ]);

            setSummaryData(sumRes);
            setConversations(convRes.conversations);
            if (nodes.length === 0 && nodesRes.nodes) {
                setNodes(nodesRes.nodes);
            }
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to load cost metrics');
        } finally {
            setLoading(false);
        }
    }, [selectedNodeId, rangeDays, sortBy, nodes, toast]);

    useEffect(() => {
        void loadData();
    }, [loadData]);

    const openConversation = async (conversationId: string) => {
        setSelectedConvId(conversationId);
        setDetailLoading(true);
        setConvDetail(null);
        try {
            const detail = await api<ConversationDetailResponse>(
                `/api/costs/conversations/${encodeURIComponent(conversationId)}`,
            );
            setConvDetail(detail);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to load conversation details');
        } finally {
            setDetailLoading(false);
        }
    };

    const handleReconcileTwilio = async () => {
        setReconciling(true);
        try {
            const res = await api<{ checked: number; reconciled: number; pending: number; errors: number }>(
                '/api/costs/reconcile-twilio',
                { method: 'POST', body: JSON.stringify({ limit: 50, minAgeMinutes: 0 }) },
            );
            toast.success(`Twilio reconcile: ${res.reconciled} updated, ${res.pending} pending (${res.checked} checked)`);
            await loadData();
            if (selectedConvId) {
                await openConversation(selectedConvId);
            }
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Twilio reconciliation failed');
        } finally {
            setReconciling(false);
        }
    };

    const toggleRates = async () => {
        const next = !showRates;
        setShowRates(next);
        if (next && rates.length === 0) {
            try {
                const res = await api<{ rates: ProviderRateRow[] }>('/api/costs/rates');
                setRates(res.rates);
            } catch (err) {
                toast.error(err instanceof Error ? err.message : 'Failed to load provider rates');
            }
        }
    };

    const handleSaveRate = async (rate: ProviderRateRow) => {
        setSavingRateId(rate.id);
        try {
            await api(`/api/costs/rates/${rate.id}`, {
                method: 'PUT',
                body: JSON.stringify({
                    inputRateUsd: rate.inputRateUsd,
                    outputRateUsd: rate.outputRateUsd,
                    flatRateUsd: rate.flatRateUsd,
                }),
            });
            toast.success(`Updated rate for ${rate.modelOrChannel}`);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to update rate');
        } finally {
            setSavingRateId(null);
        }
    };

    const s = summaryData?.summary;

    return (
        <Layout>
            <div className="w-full space-y-5">
                <PageHeader
                    icon={Coins}
                    title="Usage & Costs"
                    badge={
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                            Admin COGS
                        </span>
                    }
                    subtitle="Per-conversation and per-interaction spend across Twilio, Groq, and OpenRouter."
                    actions={
                        <>
                            <select
                                aria-label="Filter by company"
                                value={selectedNodeId}
                                onChange={e => setSelectedNodeId(e.target.value)}
                                className="rounded-lg border border-primary-200 bg-white px-3 py-1.5 text-xs font-semibold text-primary-950"
                            >
                                <option value="all">All companies</option>
                                {nodes.map(n => (
                                    <option key={n.id} value={String(n.id)}>
                                        {n.name}
                                    </option>
                                ))}
                            </select>

                        <div className="inline-flex rounded-lg border border-primary-200 bg-white p-0.5">
                            {[
                                { label: '7d', days: 7 },
                                { label: '30d', days: 30 },
                                { label: 'All', days: 0 },
                            ].map(opt => (
                                <button
                                    key={opt.label}
                                    type="button"
                                    onClick={() => setRangeDays(opt.days)}
                                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                                        rangeDays === opt.days
                                            ? 'bg-primary-700 text-white'
                                            : 'text-slate-600 hover:text-primary-950'
                                    }`}
                                >
                                    {opt.label}
                                </button>
                            ))}
                        </div>

                        <button
                            type="button"
                            onClick={toggleRates}
                            className="btn-secondary btn-sm"
                        >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                            Rates
                        </button>

                        <button
                            type="button"
                            onClick={handleReconcileTwilio}
                            disabled={reconciling}
                            className="btn-primary btn-sm"
                        >
                            <RefreshCw className={`w-3.5 h-3.5 ${reconciling ? 'animate-spin' : ''}`} />
                            Reconcile Twilio
                        </button>
                        </>
                    }
                />

                {/* KPI Strip */}
                <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                            <span>Total Spend</span>
                            <DollarSign className="w-4 h-4 text-primary-600" />
                        </div>
                        <div className="mt-2 text-2xl font-bold text-primary-950">{fmtUsd(s?.totalCostUsd ?? 0)}</div>
                        <div className="mt-1 text-xs text-slate-500">
                            Twilio {fmtUsd(s?.messagingCostUsd ?? 0)} · AI {fmtUsd(s?.aiCostUsd ?? 0)}
                        </div>
                    </div>

                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                            <span>Avg / Conversation</span>
                            <MessageSquare className="w-4 h-4 text-primary-600" />
                        </div>
                        <div className="mt-2 text-2xl font-bold text-primary-950">
                            {fmtUsd(s?.avgCostPerConversationUsd ?? 0)}
                        </div>
                        <div className="mt-1 text-xs text-slate-500">{s?.conversationCount ?? 0} conversations</div>
                    </div>

                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                            <span>Avg / Interaction</span>
                            <Activity className="w-4 h-4 text-accent-600" />
                        </div>
                        <div className="mt-2 text-2xl font-bold text-primary-950">
                            {fmtUsd(s?.avgCostPerInteractionUsd ?? 0)}
                        </div>
                        <div className="mt-1 text-xs text-slate-500">{s?.interactionCount ?? 0} turns</div>
                    </div>

                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                            <span>Avg / Ticket</span>
                            <Coins className="w-4 h-4 text-amber-600" />
                        </div>
                        <div className="mt-2 text-2xl font-bold text-primary-950">
                            {fmtUsd(s?.avgCostPerTicketUsd ?? 0)}
                        </div>
                        <div className="mt-1 text-xs text-slate-500">
                            {s?.ticketCount ?? 0} tickets · {fmtUsd(s?.avgCostPerWorkerUsd ?? 0)}/worker
                        </div>
                    </div>

                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                            <span>$0-LLM Turn Rate</span>
                            <Cpu className="w-4 h-4 text-emerald-600" />
                        </div>
                        <div className="mt-2 text-2xl font-bold text-emerald-700">{s?.zeroLlmTurnRate ?? 100}%</div>
                        <div className="mt-1 text-xs text-slate-500">
                            {s?.reconciledEvents ?? 0}/{s?.totalEvents ?? 0} exact/reconciled
                        </div>
                    </div>
                </div>

                {/* Unit Economics & Margin Card */}
                <div className="rounded-xl border border-primary-200 bg-white p-4 sm:p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                        <div>
                            <h2 className="text-sm font-bold text-primary-950">Unit Economics &amp; Estimated Margin</h2>
                            <p className="text-xs text-slate-500">
                                Normalized to 30 days ({s?.periodDays ?? rangeDays}d window). Plans are associated per company (not enforced yet).
                            </p>
                        </div>
                        {(s?.smsCostUsd ?? 0) > 0 && (
                            <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                                SMS spend: {fmtUsd(s?.smsCostUsd ?? 0)}
                            </span>
                        )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                        <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3">
                            <div className="text-xs font-semibold text-slate-500">Cost / Active Worker-Month</div>
                            <div className="mt-1 text-xl font-bold text-slate-900">
                                {fmtUsd(s?.estimatedCostPerWorkerMonthUsd ?? s?.avgCostPerWorkerUsd ?? 0)}
                            </div>
                            <div className="mt-0.5 text-xs text-slate-500">
                                {s?.activeWorkers ?? 0} active worker{(s?.activeWorkers ?? 0) === 1 ? '' : 's'}
                            </div>
                        </div>

                        <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3">
                            <div className="text-xs font-semibold text-slate-500">Cost / Ticket (P50 · P95)</div>
                            <div className="mt-1 text-xl font-bold text-slate-900">
                                {fmtUsd(s?.p50CostPerTicketUsd ?? 0)}
                                <span className="text-sm font-medium text-slate-500"> · {fmtUsd(s?.p95CostPerTicketUsd ?? 0)}</span>
                            </div>
                            <div className="mt-0.5 text-xs text-slate-500">
                                Avg {fmtUsd(s?.avgCostPerTicketUsd ?? 0)} across {s?.ticketCount ?? 0} tickets
                            </div>
                        </div>

                        <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3">
                            <div className="text-xs font-semibold text-slate-500">Associated Plan MRR</div>
                            <div className="mt-1 text-xl font-bold text-slate-900">
                                ${(s?.estimatedMonthlyMrrUsd ?? 0).toLocaleString()}
                                <span className="text-xs font-medium text-slate-500"> / mo</span>
                            </div>
                            <div className="mt-0.5 text-xs text-slate-500">
                                {summaryData?.byCompany.length ?? 0} active compan{(summaryData?.byCompany.length ?? 0) === 1 ? 'y' : 'ies'}
                            </div>
                        </div>

                        <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3">
                            <div className="text-xs font-semibold text-slate-500">Est. Gross Margin</div>
                            <div
                                className={`mt-1 text-xl font-bold ${
                                    (s?.estimatedGrossMarginPct ?? 0) >= 75
                                        ? 'text-emerald-700'
                                        : (s?.estimatedGrossMarginPct ?? 0) >= 50
                                          ? 'text-amber-700'
                                          : 'text-rose-700'
                                }`}
                            >
                                {s?.estimatedGrossMarginPct !== null && s?.estimatedGrossMarginPct !== undefined
                                    ? `${s.estimatedGrossMarginPct}%`
                                    : '—'}
                            </div>
                            <div className="mt-0.5 text-xs text-slate-500">
                                Twilio {s?.totalCostUsd ? Math.round(((s.messagingCostUsd ?? 0) / s.totalCostUsd) * 100) : 0}% · AI{' '}
                                {s?.totalCostUsd ? Math.round(((s.aiCostUsd ?? 0) / s.totalCostUsd) * 100) : 0}%
                            </div>
                        </div>
                    </div>
                </div>

                {/* Provider Rate Card Editor (collapsible) */}
                {showRates && (
                    <div className="rounded-xl border border-primary-200 bg-white p-4 space-y-3">
                        <div className="flex items-center justify-between">
                            <h2 className="text-sm font-bold text-primary-950">Provider Rate Cards (USD)</h2>
                            <button
                                type="button"
                                onClick={() => setShowRates(false)}
                                className="text-slate-500 hover:text-primary-950"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                                <thead>
                                    <tr className="border-b border-primary-100 text-left text-slate-500">
                                        <th className="py-2 pr-3">Provider</th>
                                        <th className="py-2 pr-3">Model / Channel</th>
                                        <th className="py-2 pr-3">Unit</th>
                                        <th className="py-2 pr-3">Input USD</th>
                                        <th className="py-2 pr-3">Output USD</th>
                                        <th className="py-2 pr-3">Flat USD</th>
                                        <th className="py-2 text-right">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-primary-50">
                                    {rates.map(r => (
                                        <tr key={r.id}>
                                            <td className="py-2 pr-3 font-medium capitalize">{r.provider}</td>
                                            <td className="py-2 pr-3 font-mono text-[11px]">{r.modelOrChannel}</td>
                                            <td className="py-2 pr-3 text-slate-500">{r.unitType}</td>
                                            <td className="py-2 pr-3">
                                                <input
                                                    type="number"
                                                    step="0.0001"
                                                    value={r.inputRateUsd}
                                                    onChange={e =>
                                                        setRates(prev =>
                                                            prev.map(x =>
                                                                x.id === r.id ? { ...x, inputRateUsd: Number(e.target.value) } : x,
                                                            ),
                                                        )
                                                    }
                                                    className="w-24 rounded border border-primary-200 px-2 py-1 text-xs"
                                                />
                                            </td>
                                            <td className="py-2 pr-3">
                                                <input
                                                    type="number"
                                                    step="0.0001"
                                                    value={r.outputRateUsd}
                                                    onChange={e =>
                                                        setRates(prev =>
                                                            prev.map(x =>
                                                                x.id === r.id ? { ...x, outputRateUsd: Number(e.target.value) } : x,
                                                            ),
                                                        )
                                                    }
                                                    className="w-24 rounded border border-primary-200 px-2 py-1 text-xs"
                                                />
                                            </td>
                                            <td className="py-2 pr-3">
                                                <input
                                                    type="number"
                                                    step="0.0001"
                                                    value={r.flatRateUsd}
                                                    onChange={e =>
                                                        setRates(prev =>
                                                            prev.map(x =>
                                                                x.id === r.id ? { ...x, flatRateUsd: Number(e.target.value) } : x,
                                                            ),
                                                        )
                                                    }
                                                    className="w-24 rounded border border-primary-200 px-2 py-1 text-xs"
                                                />
                                            </td>
                                            <td className="py-2 text-right">
                                                <button
                                                    type="button"
                                                    disabled={savingRateId === r.id}
                                                    onClick={() => handleSaveRate(r)}
                                                    className="btn-primary btn-xs"
                                                >
                                                    {savingRateId === r.id ? 'Saving…' : 'Save'}
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {/* Breakdown Grid */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* Spend by Category */}
                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <h2 className="text-sm font-bold text-primary-950 mb-3">Spend by Category</h2>
                        {!summaryData || summaryData.byCategory.length === 0 ? (
                            <p className="text-xs text-slate-500">No metered usage events in this window yet.</p>
                        ) : (
                            <div className="space-y-2.5">
                                {summaryData.byCategory.map(row => {
                                    const pct = s && s.totalCostUsd > 0 ? Math.min(100, (row.totalCostUsd / s.totalCostUsd) * 100) : 0;
                                    return (
                                        <div key={`${row.provider}:${row.category}`} className="space-y-1">
                                            <div className="flex items-center justify-between text-xs">
                                                <span className="font-medium text-primary-950">
                                                    {CATEGORY_LABELS[row.category] ?? row.category}
                                                    <span className="ml-1.5 text-slate-500">({row.provider} · {row.eventCount})</span>
                                                </span>
                                                <span className="font-mono font-semibold text-primary-950">
                                                    {fmtUsd(row.totalCostUsd)}
                                                </span>
                                            </div>
                                            <div className="h-2 rounded-full bg-primary-100 overflow-hidden">
                                                <div
                                                    className={`h-full rounded-full ${row.provider === 'twilio' ? 'bg-primary-600' : 'bg-emerald-500'}`}
                                                    style={{ width: `${Math.max(2, pct)}%` }}
                                                />
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    {/* Spend by Company */}
                    <div className="rounded-xl border border-primary-200 bg-white p-4">
                        <h2 className="text-sm font-bold text-primary-950 mb-3">Spend by Company</h2>
                        {!summaryData || summaryData.byCompany.length === 0 ? (
                            <p className="text-xs text-slate-500">No company spend recorded yet.</p>
                        ) : (
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead>
                                        <tr className="border-b border-primary-100 text-left text-slate-500">
                                            <th className="py-1.5 pr-3">Company</th>
                                            <th className="py-1.5 pr-3 text-right">Conversations</th>
                                            <th className="py-1.5 pr-3 text-right">Turns</th>
                                            <th className="py-1.5 text-right">Spend</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-primary-50">
                                        {summaryData.byCompany.map(co => (
                                            <tr key={co.nodeId}>
                                                <td className="py-2 pr-3 font-medium text-primary-950">{co.nodeName}</td>
                                                <td className="py-2 pr-3 text-right text-slate-600">{co.conversationCount}</td>
                                                <td className="py-2 pr-3 text-right text-slate-600">{co.interactionCount}</td>
                                                <td className="py-2 text-right font-mono font-semibold text-primary-950">
                                                    {fmtUsd(co.totalCostUsd)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </div>

                {/* Conversations Table + Interaction Drilldown */}
                <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
                    <div className={`${selectedConvId ? 'xl:col-span-2' : 'xl:col-span-3'} rounded-xl border border-primary-200 bg-white p-4`}>
                        <div className="flex items-center justify-between mb-3">
                            <h2 className="text-sm font-bold text-primary-950">Conversations</h2>
                            <button
                                type="button"
                                onClick={() => setSortBy(prev => (prev === 'cost' ? 'recent' : 'cost'))}
                                className="btn-secondary btn-xs"
                            >
                                <ArrowUpDown className="w-3.5 h-3.5" />
                                Sort: {sortBy === 'cost' ? 'Highest Cost' : 'Most Recent'}
                            </button>
                        </div>

                        {loading ? (
                            <p className="text-xs text-slate-500 py-6 text-center">Loading usage ledger…</p>
                        ) : conversations.length === 0 ? (
                            <p className="text-xs text-slate-500 py-6 text-center">
                                No conversations metered yet. Send a WhatsApp or AI Dispatcher message to see real-time costs.
                            </p>
                        ) : (
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead>
                                        <tr className="border-b border-primary-100 text-left text-slate-500">
                                            <th className="py-2 pr-3">Actor / Thread</th>
                                            <th className="py-2 pr-3">Company</th>
                                            <th className="py-2 pr-3 text-right">Turns</th>
                                            <th className="py-2 pr-3 text-right">Msgs / AI</th>
                                            <th className="py-2 pr-3 text-right">Tickets</th>
                                            <th className="py-2 pr-3 text-right">Total Cost</th>
                                            <th className="py-2" />
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-primary-50">
                                        {conversations.map(conv => {
                                            const active = selectedConvId === conv.conversationId;
                                            return (
                                                <tr
                                                    key={conv.conversationId}
                                                    onClick={() => openConversation(conv.conversationId)}
                                                    className={`cursor-pointer transition-colors ${
                                                        active ? 'bg-accent-500 hover:bg-accent-400' : 'hover:bg-primary-50'
                                                    }`}
                                                >
                                                    <td className="py-2.5 pr-3">
                                                        <div className="font-semibold text-primary-950">{conv.memberName}</div>
                                                        <div className="font-mono text-[10px] text-slate-700 truncate max-w-[220px]">
                                                            {conv.conversationId}
                                                        </div>
                                                    </td>
                                                    <td className="py-2.5 pr-3 text-slate-600">{conv.nodeName}</td>
                                                    <td className="py-2.5 pr-3 text-right text-slate-700">{conv.interactionCount}</td>
                                                    <td className="py-2.5 pr-3 text-right text-slate-600">
                                                        {conv.messageCount} / {conv.aiCallCount}
                                                    </td>
                                                    <td className="py-2.5 pr-3 text-right text-slate-600">
                                                        {conv.ticketIds.length > 0
                                                            ? conv.ticketIds.map(id => `#${id}`).join(', ')
                                                            : '—'}
                                                    </td>
                                                    <td className="py-2.5 pr-3 text-right">
                                                        <div className="font-mono font-semibold text-primary-950">
                                                            {fmtUsd(conv.totalCostUsd)}
                                                        </div>
                                                        <div className="text-[10px] text-slate-700">{fmtShortDate(conv.lastAt)}</div>
                                                    </td>
                                                    <td className="py-2.5 text-right text-slate-700">
                                                        <ChevronRight className="w-4 h-4 inline" />
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>

                    {/* Interaction Drilldown Panel */}
                    {selectedConvId && (
                        <div className="rounded-xl border border-primary-200 bg-white p-4 space-y-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <h3 className="text-sm font-bold text-primary-950 truncate">
                                        {convDetail?.memberName ?? 'Conversation Drilldown'}
                                    </h3>
                                    <p className="font-mono text-[10px] text-slate-500 truncate">{selectedConvId}</p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSelectedConvId(null);
                                        setConvDetail(null);
                                    }}
                                    className="text-slate-400 hover:text-primary-950"
                                    aria-label="Close drilldown"
                                >
                                    <X className="w-4 h-4" />
                                </button>
                            </div>

                            {detailLoading ? (
                                <p className="text-xs text-slate-500 py-4 text-center">Loading interactions…</p>
                            ) : !convDetail ? (
                                <p className="text-xs text-slate-500 py-4 text-center">No events found.</p>
                            ) : (
                                <div className="space-y-3 max-h-[540px] overflow-y-auto pr-1">
                                    <div className="flex items-center justify-between rounded-lg bg-primary-50 px-3 py-2 text-xs">
                                        <span className="font-medium text-slate-700">
                                            {convDetail.interactionCount} interaction(s)
                                        </span>
                                        <span className="font-mono font-bold text-primary-950">
                                            {fmtUsd(convDetail.totalCostUsd)}
                                        </span>
                                    </div>

                                    {convDetail.interactions.map(turn => (
                                        <div
                                            key={turn.interactionId}
                                            className="rounded-lg border border-primary-100 p-2.5 space-y-2"
                                        >
                                            <div className="flex items-center justify-between text-xs">
                                                <div className="min-w-0">
                                                    <span className="font-mono text-[10px] text-slate-500 block truncate max-w-[180px]">
                                                        {turn.interactionId}
                                                    </span>
                                                    <span className="text-[10px] text-slate-500">
                                                        {turn.surface}
                                                        {turn.bucketId ? ` · Ticket #${turn.bucketId}` : ''}
                                                        {' · '}
                                                        {fmtShortDate(turn.startedAt)}
                                                    </span>
                                                </div>
                                                <span className="font-mono font-bold text-primary-950">
                                                    {fmtUsd(turn.totalCostUsd)}
                                                </span>
                                            </div>
                                            <div className="space-y-1 border-t border-primary-50 pt-1.5">
                                                {turn.events.map(ev => (
                                                    <div key={ev.id} className="flex items-center justify-between text-[11px] gap-2">
                                                        <div className="min-w-0">
                                                            <span className="font-medium text-primary-900">
                                                                {CATEGORY_LABELS[ev.category] ?? ev.category}
                                                            </span>
                                                            <span className="ml-1 text-slate-500">
                                                                ({ev.modelOrChannel})
                                                            </span>
                                                            {ev.costSource !== 'estimated' && (
                                                                <span className="ml-1 rounded bg-emerald-100 px-1 py-0.5 text-[9px] font-semibold text-emerald-800">
                                                                    {ev.costSource === 'reconciled' ? 'billed' : 'exact'}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <span className="font-mono text-slate-700 shrink-0">
                                                            {fmtUsd(ev.effectiveCostUsd)}
                                                        </span>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </Layout>
    );
}
