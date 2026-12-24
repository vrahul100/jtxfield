import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
    AlertTriangle,
    ArrowUpRight,
    Camera,
    Check,
    CheckCircle2,
    ChevronRight,
    ClipboardCheck,
    CircleDot,
    History,
    LayoutDashboard,
    MessageCircle,
    Mic,
    Plus,
    RefreshCw,
    RotateCcw,
    Target,
    UserPlus,
    X,
} from 'lucide-react';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';

interface Workspace {
    id: number;
    name: string;
    timezone: string | null;
}

interface SiteGoalSummary {
    id: number;
    node_id: number;
    project_id: number;
    project_name: string;
    title: string;
    status: 'open' | 'in_progress' | 'completed' | 'blocked' | 'cancelled';
    horizon: 'today' | 'week' | 'custom';
    blocker_note: string | null;
    total_hours: number;
    ticket_count: number;
    photo_count: number;
    latest_summary: string | null;
    latest_worker_name: string | null;
    completed_by_worker_name: string | null;
    parent_goal_id?: number | null;
    commitment_state?: 'thought' | 'planned' | 'committed' | 'provisional';
    scope_kind?: 'planned' | 'change_order_candidate' | 'approved_change';
    risk_level?: 'none' | 'at_risk' | 'blocked';
    risk_reason?: string | null;
    target_label?: string | null;
    is_provisional?: boolean;
    assigned_member_name?: string | null;
    revision_count?: number;
}

interface GoalRevisionItem {
    id: number;
    field_changed: string;
    old_value: unknown;
    new_value: unknown;
    reason: string | null;
    created_at: string;
}

function orderGoalsAsTree(goals: SiteGoalSummary[]): Array<{ goal: SiteGoalSummary; depth: number }> {
    const byId = new Map(goals.map((g) => [g.id, g]));
    const childrenByParent = new Map<number, SiteGoalSummary[]>();
    const roots: SiteGoalSummary[] = [];

    for (const g of goals) {
        if (g.parent_goal_id && byId.has(g.parent_goal_id)) {
            const list = childrenByParent.get(g.parent_goal_id) ?? [];
            list.push(g);
            childrenByParent.set(g.parent_goal_id, list);
        } else {
            roots.push(g);
        }
    }

    const ordered: Array<{ goal: SiteGoalSummary; depth: number }> = [];
    const seen = new Set<number>();
    const visit = (goal: SiteGoalSummary, depth: number) => {
        if (seen.has(goal.id) || depth > 3) return;
        seen.add(goal.id);
        ordered.push({ goal, depth });
        for (const child of childrenByParent.get(goal.id) ?? []) {
            visit(child, depth + 1);
        }
    };
    for (const root of roots) visit(root, 0);
    for (const g of goals) if (!seen.has(g.id)) visit(g, 0);
    return ordered;
}

interface UnlinkedWorkSummary {
    project_id: number;
    project_name: string;
    total_hours: number;
    ticket_count: number;
}

interface ProjectOption {
    id: number;
    name: string;
}

interface WorkLog {
    id: number;
    worker: string | null;
    summary: string | null;
    source: 'whatsapp' | 'sms';
    createdAt: string | null;
    hours: number | string | null;
    status: string;
    flagged: boolean | null;
    extraWork: boolean | null;
    hasPhotos: boolean;
    hasVoice: boolean;
    goalId?: number | null;
    goalSignal?: string | null;
    goalTitle?: string | null;
}

interface CrewOverview {
    workspace: Workspace | null;
    workspaces: Workspace[];
    projects?: ProjectOption[];
    siteGoals?: SiteGoalSummary[];
    unlinkedSiteWork?: UnlinkedWorkSummary[];
    whatsappUrl: string | null;
    activityWindowDays: number;
    activity: {
        pendingInvites: number;
        recentlyMessaged: number;
        quiet: number;
        neverMessaged: number;
        needsReview: number;
        recentLogs: WorkLog[];
    } | null;
}

function InviteWorker({ workspaceId, onSaved }: { workspaceId: number; onSaved: () => void }) {
    const [name, setName] = useState('');
    const [phone, setPhone] = useState('');
    const [language, setLanguage] = useState('en');
    const [sending, setSending] = useState(false);
    const [feedback, setFeedback] = useState<{ sent: boolean; message: string } | null>(null);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setSending(true);
        setFeedback(null);
        try {
            const result = await api<{ sent: boolean; message: string }>('/api/members', {
                method: 'POST',
                body: JSON.stringify({ nodeId: workspaceId, phoneNumber: phone.trim(), fullName: name.trim(), language }),
            });
            setName('');
            setPhone('');
            setFeedback(result);
            onSaved();
        } catch (error) {
            setFeedback({ sent: false, message: error instanceof Error ? error.message : 'Could not save the invitation.' });
        } finally {
            setSending(false);
        }
    }

    return (
        <form onSubmit={submit} className="space-y-4">
            <fieldset disabled={sending} className="space-y-4">
                <label className="block text-sm font-semibold text-slate-700">
                    WhatsApp number
                    <input className="input-field mt-1.5 min-h-11" type="tel" autoComplete="off"
                        value={phone} onChange={(event) => setPhone(event.target.value)}
                        placeholder="+1 555 010 0123" required />
                </label>
                <div className="grid grid-cols-2 gap-3">
                    <label className="block min-w-0 text-sm font-semibold text-slate-700">
                        Name <span className="font-normal text-slate-500">(optional)</span>
                        <input className="input-field mt-1.5 min-h-11" value={name} maxLength={100}
                            onChange={(event) => setName(event.target.value)} />
                    </label>
                    <label className="block min-w-0 text-sm font-semibold text-slate-700">
                        Invite language
                        <select className="input-field mt-1.5 min-h-11" value={language}
                            onChange={(event) => setLanguage(event.target.value)}>
                            <option value="en">English</option>
                            <option value="es">Español</option>
                        </select>
                    </label>
                </div>
                <button className="btn-accent btn-md min-h-11 w-full" type="submit">
                    <UserPlus className="h-4 w-4" aria-hidden="true" />
                    {sending ? 'Sending…' : 'Send WhatsApp invite'}
                </button>
            </fieldset>
            {feedback && (
                <p role={feedback.sent ? 'status' : 'alert'} className={`rounded-lg px-3 py-2 text-sm ${feedback.sent
                    ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
                    {feedback.message}
                </p>
            )}
        </form>
    );
}

function WorkLogRow({ log, formatter, from }: { log: WorkLog; formatter: Intl.DateTimeFormat; from: string }) {
    const needsReview = log.flagged || log.status === 'flagged' || log.status === 'pending_review';
    return (
        <li>
            <Link to={`/tickets/${log.id}`} state={{ from }} className="group flex items-center gap-3 px-4 py-4 hover:bg-slate-50/80 sm:px-5 transition-colors">
                <div className="min-w-0 flex-1">
                    <span className="text-base font-bold text-slate-900">{log.worker || 'Crew member'}</span>
                    {log.summary && <p className="mt-1 line-clamp-2 text-base text-slate-700">{log.summary}</p>}
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-slate-600">
                        <span>{log.source === 'sms' ? 'SMS' : 'WhatsApp'}</span>
                        {log.createdAt && <time dateTime={log.createdAt}>{formatter.format(new Date(log.createdAt))}</time>}
                        {log.hours !== null && <span className="font-semibold text-slate-900">{Number(log.hours)} h</span>}
                        {log.hasPhotos && <span className="inline-flex items-center gap-1"><Camera className="h-4 w-4" aria-hidden="true" /> Photos</span>}
                        {log.hasVoice && <span className="inline-flex items-center gap-1"><Mic className="h-4 w-4" aria-hidden="true" /> Voice</span>}
                        {log.status === 'draft_hours_pending' && <span className="font-semibold text-amber-800">Hours needed</span>}
                        {needsReview && <span className="font-semibold text-amber-800">Needs review</span>}
                        {log.extraWork && <span className="font-semibold text-slate-700">Possible extra work</span>}
                        {log.goalTitle && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-2.5 py-0.5 text-xs font-semibold text-primary-800 border border-primary-200">
                                <Target className="h-3.5 w-3.5" aria-hidden="true" /> {log.goalTitle}
                            </span>
                        )}
                    </div>
                </div>
                <ChevronRight className="h-5 w-5 shrink-0 text-slate-400 group-hover:text-slate-700" aria-hidden="true" />
            </Link>
        </li>
    );
}

function SiteAsksPanel({
    projects,
    goals,
    unlinkedWork,
    workspaceQuery,
    onChanged,
}: {
    projects: ProjectOption[];
    goals: SiteGoalSummary[];
    unlinkedWork: UnlinkedWorkSummary[];
    workspaceQuery: string;
    onChanged: () => void;
}) {
    const [projectId, setProjectId] = useState<string>(() => (projects[0] ? String(projects[0].id) : ''));
    const [askTitle, setAskTitle] = useState('');
    const [saving, setSaving] = useState(false);
    const [updatingId, setUpdatingId] = useState<number | null>(null);
    const [errorMsg, setErrorMsg] = useState('');
    const [expandedHistoryId, setExpandedHistoryId] = useState<number | null>(null);
    const [revisionsByGoal, setRevisionsByGoal] = useState<Record<number, GoalRevisionItem[]>>({});

    async function toggleHistory(goalId: number) {
        if (expandedHistoryId === goalId) {
            setExpandedHistoryId(null);
            return;
        }
        setExpandedHistoryId(goalId);
        if (!revisionsByGoal[goalId]) {
            try {
                const res = await api<{ revisions: GoalRevisionItem[] }>(`/api/site-goals/${goalId}/revisions`);
                setRevisionsByGoal((prev) => ({ ...prev, [goalId]: res.revisions ?? [] }));
            } catch {
                setRevisionsByGoal((prev) => ({ ...prev, [goalId]: [] }));
            }
        }
    }

    useEffect(() => {
        if (!projectId && projects.length > 0) {
            setProjectId(String(projects[0].id));
        }
    }, [projects, projectId]);

    async function handleAddAsk(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const pid = Number(projectId || projects[0]?.id);
        if (!pid || !askTitle.trim()) return;
        setSaving(true);
        setErrorMsg('');
        try {
            await api('/api/site-goals', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectId: pid, title: askTitle.trim(), horizon: 'today' }),
            });
            setAskTitle('');
            onChanged();
        } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : 'Could not save site ask.');
        } finally {
            setSaving(false);
        }
    }

    async function handleStatusChange(goalId: number, status: 'completed' | 'open' | 'cancelled') {
        setUpdatingId(goalId);
        try {
            await api(`/api/site-goals/${goalId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status }),
            });
            onChanged();
        } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : 'Could not update ask.');
        } finally {
            setUpdatingId(null);
        }
    }

    const totalUnlinkedHours = unlinkedWork.reduce((sum, u) => sum + u.total_hours, 0);
    const totalUnlinkedCount = unlinkedWork.reduce((sum, u) => sum + u.ticket_count, 0);

    return (
        <section className="card overflow-hidden" aria-labelledby="site-asks-heading">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4 pb-3.5 sm:px-5 border-b border-primary-100">
                <div className="flex items-center gap-2.5">
                    <Target className="h-6 w-6 text-primary-600" aria-hidden="true" />
                    <div>
                        <h2 id="site-asks-heading" className="text-xl font-bold text-primary-950">Active site asks</h2>
                        <p className="text-sm text-slate-600">Boss &amp; Office asks — crew updates tie in automatically.</p>
                    </div>
                </div>
                {totalUnlinkedCount > 0 && (
                    <Link
                        to={`/tickets?${[workspaceQuery, 'goalId=unlinked'].filter(Boolean).join('&')}`}
                        className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold text-slate-800 hover:bg-slate-200 border border-slate-200"
                    >
                        +{totalUnlinkedHours.toFixed(1).replace(/\.0$/, '')}h general / unplanned ({totalUnlinkedCount})
                    </Link>
                )}
            </div>

            {projects.length > 0 && (
                <form onSubmit={handleAddAsk} className="flex flex-col sm:flex-row gap-2.5 p-4 sm:px-5 bg-primary-50/50 border-b border-primary-100">
                    <select
                        aria-label="Site for new ask"
                        value={projectId}
                        onChange={(e) => setProjectId(e.target.value)}
                        className="input-field sm:w-52 text-base"
                    >
                        {projects.map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                    </select>
                    <input
                        type="text"
                        value={askTitle}
                        onChange={(e) => setAskTitle(e.target.value)}
                        placeholder="What needs to get done? (e.g. Dig north trench and fix back gate)"
                        className="input-field flex-1 text-base"
                        disabled={saving}
                    />
                    <button type="submit" disabled={saving || !askTitle.trim()} className="btn-primary btn-md shrink-0">
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        {saving ? 'Adding...' : 'Add ask'}
                    </button>
                </form>
            )}

            {errorMsg && (
                <p role="alert" className="px-4 py-2 text-sm font-semibold text-rose-700 bg-rose-50 border-b border-rose-100 sm:px-5">
                    {errorMsg}
                </p>
            )}

            {goals.length > 0 ? (
                <ul className="divide-y divide-primary-100">
                    {orderGoalsAsTree(goals).map(({ goal: g, depth }) => {
                        const ticketsUrl = `/tickets?${[workspaceQuery, `goalId=${g.id}`].filter(Boolean).join('&')}`;
                        const isHistoryOpen = expandedHistoryId === g.id;
                        const revs = revisionsByGoal[g.id];
                        return (
                            <li
                                key={g.id}
                                className={`px-4 py-4 sm:px-5 flex flex-col gap-2 hover:bg-slate-50/60 ${depth > 0 ? 'bg-slate-50/40' : ''}`}
                                style={depth > 0 ? { paddingLeft: `${Math.min(depth * 24 + 20, 92)}px` } : undefined}
                            >
                                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                                <div className="min-w-0 flex-1 space-y-1.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                        {g.status === 'completed' ? (
                                            <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" aria-hidden="true" />
                                        ) : g.status === 'blocked' ? (
                                            <AlertTriangle className="h-5 w-5 text-rose-600 shrink-0" aria-hidden="true" />
                                        ) : (
                                            <CircleDot className={`h-5 w-5 shrink-0 ${g.status === 'in_progress' ? 'text-primary-600' : 'text-slate-400'}`} aria-hidden="true" />
                                        )}
                                        <span className={`text-base font-bold ${g.status === 'completed' ? 'text-slate-500 line-through' : 'text-slate-900'}`}>
                                            {g.title}
                                        </span>
                                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700 border border-slate-200">
                                            {g.project_name}
                                        </span>
                                        {g.target_label && (
                                            <span className="rounded-full bg-primary-50 px-2.5 py-0.5 text-xs font-semibold text-primary-800 border border-primary-200">
                                                {g.target_label}
                                            </span>
                                        )}
                                        {g.assigned_member_name && (
                                            <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-semibold text-slate-700 border border-slate-300">
                                                {g.assigned_member_name.split(/\s+/)[0]}
                                            </span>
                                        )}
                                        {g.risk_level === 'at_risk' && g.status !== 'completed' && (
                                            <span
                                                className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-900 border border-amber-300"
                                                title={g.risk_reason || 'Milestone at risk'}
                                            >
                                                At risk
                                            </span>
                                        )}
                                        {g.scope_kind === 'change_order_candidate' && (
                                            <span className="rounded-full bg-accent-100 px-2.5 py-0.5 text-xs font-bold text-accent-950 border border-accent-300">
                                                Potential CO
                                            </span>
                                        )}
                                        {(g.is_provisional || g.commitment_state === 'provisional') && (
                                            <span className="rounded-full border border-dashed border-slate-400 bg-white px-2.5 py-0.5 text-xs font-semibold text-slate-600">
                                                Provisional
                                            </span>
                                        )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-700 pl-7">
                                        <Link to={ticketsUrl} className="font-bold text-primary-700 hover:underline">
                                            {g.total_hours.toFixed(1).replace(/\.0$/, '')}h · {g.ticket_count} {g.ticket_count === 1 ? 'log' : 'logs'}
                                        </Link>
                                        {g.photo_count > 0 && (
                                            <span className="inline-flex items-center gap-1">
                                                <Camera className="h-4 w-4" aria-hidden="true" /> {g.photo_count}
                                            </span>
                                        )}
                                        {g.status === 'blocked' && g.blocker_note && (
                                            <span className="text-rose-700 font-semibold">Blocked: &ldquo;{g.blocker_note}&rdquo;</span>
                                        )}
                                        {g.status !== 'blocked' && g.risk_level === 'at_risk' && g.risk_reason && (
                                            <span className="text-amber-800 font-medium">{g.risk_reason}</span>
                                        )}
                                        {g.status !== 'blocked' && !g.risk_reason && g.latest_summary && (
                                            <span className="truncate max-w-lg text-slate-600">
                                                {g.latest_worker_name ? `${g.latest_worker_name}: ` : ''}{g.latest_summary}
                                            </span>
                                        )}
                                        {(g.revision_count ?? 0) > 0 && (
                                            <button
                                                type="button"
                                                onClick={() => toggleHistory(g.id)}
                                                className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 hover:text-primary-700 cursor-pointer"
                                            >
                                                <History className="h-3.5 w-3.5" aria-hidden="true" />
                                                History ({g.revision_count})
                                            </button>
                                        )}
                                    </div>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0 pl-7 sm:pl-0">
                                    {g.status !== 'completed' ? (
                                        <button
                                            type="button"
                                            disabled={updatingId === g.id}
                                            onClick={() => handleStatusChange(g.id, 'completed')}
                                            className="btn-secondary btn-sm text-emerald-800 border-emerald-200 hover:bg-emerald-50"
                                            title="Mark ask done"
                                        >
                                            <Check className="h-4 w-4" aria-hidden="true" /> Done
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            disabled={updatingId === g.id}
                                            onClick={() => handleStatusChange(g.id, 'open')}
                                            className="btn-secondary btn-sm"
                                            title="Reopen ask"
                                        >
                                            <RotateCcw className="h-4 w-4" aria-hidden="true" /> Reopen
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        disabled={updatingId === g.id}
                                        onClick={() => handleStatusChange(g.id, 'cancelled')}
                                        className="btn-ghost px-2 py-1.5 text-slate-400 hover:text-rose-700"
                                        title="Dismiss ask"
                                        aria-label={`Dismiss ${g.title}`}
                                    >
                                        <X className="h-4 w-4" aria-hidden="true" />
                                    </button>
                                </div>
                                </div>
                                {isHistoryOpen && (
                                    <div className="ml-7 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700 space-y-1">
                                        {!revs ? (
                                            <p className="text-slate-500">Loading history...</p>
                                        ) : revs.length === 0 ? (
                                            <p className="text-slate-500">No revisions recorded yet.</p>
                                        ) : (
                                            revs.map((r) => (
                                                <div key={r.id} className="flex flex-wrap items-center justify-between gap-2">
                                                    <span>
                                                        <strong className="capitalize">{r.field_changed.replace(/_/g, ' ')}</strong>
                                                        {r.reason ? ` — ${r.reason}` : ''}
                                                    </span>
                                                    <span className="text-slate-400">
                                                        {new Date(r.created_at).toLocaleString()}
                                                    </span>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            ) : (
                <p className="p-4 sm:px-5 text-base text-slate-600">
                    No active site asks yet. Add one above or text e.g. &ldquo;At Westside, fix back gate&rdquo; in WhatsApp or AI Dispatcher.
                </p>
            )}
        </section>
    );
}

export function CrewDesk() {
    const { user } = useAuth();
    const location = useLocation();
    const [params, setParams] = useSearchParams();
    const nodeId = user?.role === 'SU' ? params.get('nodeId') ?? '' : '';
    const [refresh, setRefresh] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [result, setResult] = useState<{ nodeId: string; data: CrewOverview } | null>(null);
    const current = result?.nodeId === nodeId ? result.data : null;
    const workspace = current?.workspace;
    const activity = current?.activity;
    const workspaceQuery = user?.role === 'SU' && workspace ? `nodeId=${workspace.id}` : '';
    const pendingQuery = new URLSearchParams(workspaceQuery);
    pendingQuery.set('status', 'pending');
    const reviewQuery = new URLSearchParams(workspaceQuery);
    reviewQuery.set('status', 'flagged');

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError('');
        const query = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : '';
        api<CrewOverview>(`/api/crew/overview${query}`, { signal: controller.signal })
            .then(data => {
                if (!controller.signal.aborted) setResult({ nodeId, data });
            })
            .catch(err => {
                if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load crew activity.');
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [nodeId, refresh]);

    function dateFormatter(timeZone: string | null | undefined) {
        const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
        try {
            return new Intl.DateTimeFormat(undefined, { ...options, timeZone: timeZone || 'UTC' });
        } catch {
            return new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
        }
    }

    const formatter = dateFormatter(workspace?.timezone);
    const reload = () => setRefresh(value => value + 1);

    return (
        <Layout>
            <div className="w-full space-y-5">
                <PageHeader
                    icon={LayoutDashboard}
                    title="Crew desk"
                    subtitle={workspace ? `Live field activity and daily overview for ${workspace.name}.` : 'Live field activity and daily overview.'}
                    actions={
                        <>
                            {current?.whatsappUrl && (
                                <a href={current.whatsappUrl} target="_blank" rel="noopener noreferrer"
                                    className="btn-secondary btn-sm border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100">
                                    <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" /> Open WhatsApp <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                                </a>
                            )}
                            <button type="button" className="btn-secondary btn-sm" disabled={loading} onClick={reload}>
                                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
                                {loading ? 'Loading...' : 'Refresh'}
                            </button>
                        </>
                    }
                />

                {user?.role === 'SU' && (
                    <label className="block max-w-sm text-sm font-semibold text-slate-700">
                        Workspace
                        <select className="input-field mt-1.5 min-h-11" value={nodeId || String(workspace?.id ?? '')}
                            onChange={event => setParams(event.target.value ? { nodeId: event.target.value } : {})}>
                            <option value="" disabled>Choose a workspace</option>
                            {result?.data.workspaces.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                        </select>
                    </label>
                )}

                {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm font-semibold text-rose-900">
                    {activity ? 'Refresh failed. Showing the last loaded activity.' : error}
                </p>}
                {!current && loading && (
                    <div role="status" className="card flex items-center gap-2 p-5 text-sm text-slate-600">
                        <RefreshCw className="h-4 w-4 motion-safe:animate-spin text-primary-600" aria-hidden="true" />
                        Loading crew activity…
                    </div>
                )}
                {current && !workspace && <p className="card p-5 text-sm text-slate-600">Choose a workspace to see its crew and work logs.</p>}

                {workspace && activity && (
                    <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.55fr)]">
                        <div className="min-w-0 space-y-5">
                            <section className="card space-y-4 border-t-4 border-t-accent-500 p-4 sm:p-5" aria-labelledby="invite-worker">
                                <div>
                                    <h2 id="invite-worker" className="text-xl font-bold text-primary-950">Invite a worker</h2>
                                    <p className="mt-1 text-base text-slate-600">They reply in WhatsApp and can start sending hours, photos, or voice notes.</p>
                                </div>
                                <InviteWorker key={workspace.id} workspaceId={workspace.id} onSaved={reload} />
                            </section>
                            <section className="card p-4 sm:p-5" aria-labelledby="crew-activity">
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                    <h2 id="crew-activity" className="text-xl font-bold text-primary-950">Crew activity</h2>
                                    <div className="flex items-center gap-3">
                                        <Link to="/projects" className="text-base font-semibold text-primary-700 hover:underline">Sites</Link>
                                        <Link to={workspaceQuery ? `/members?${workspaceQuery}` : '/members'} className="text-base font-semibold text-primary-700 hover:underline">Crew directory</Link>
                                    </div>
                                </div>
                                <dl className="mt-3 divide-y divide-slate-100 text-base text-slate-700">
                                    <div className="flex justify-between gap-3 py-2.5"><dt>Messaged in the last {current.activityWindowDays} days</dt><dd className="font-bold tabular-nums text-emerald-800">{activity.recentlyMessaged}</dd></div>
                                    <div className="flex justify-between gap-3 py-2.5"><dt>Quiet for {current.activityWindowDays}+ days</dt><dd className="font-bold tabular-nums">{activity.quiet}</dd></div>
                                    <div className="flex justify-between gap-3 py-2.5"><dt>Confirmed, no messages yet</dt><dd className="font-bold tabular-nums">{activity.neverMessaged}</dd></div>
                                </dl>
                            </section>
                        </div>
                        <div className="min-w-0 space-y-5">
                            <SiteAsksPanel
                                projects={current?.projects ?? []}
                                goals={current?.siteGoals ?? []}
                                unlinkedWork={current?.unlinkedSiteWork ?? []}
                                workspaceQuery={workspaceQuery}
                                onChanged={reload}
                            />
                            <section className="card overflow-hidden" aria-labelledby="crew-attention">
                                <h2 id="crew-attention" className="px-4 pt-4 text-xl font-bold text-primary-950 sm:px-5 sm:pt-5">Needs attention</h2>
                                <div className="mt-2 divide-y divide-primary-100">
                                    <Link to={`/members?${pendingQuery}`} className="flex min-h-12 items-center gap-3 px-4 py-3.5 hover:bg-primary-50 sm:px-5">
                                        <UserPlus className="h-5 w-5 text-primary-600" aria-hidden="true" />
                                        <span className="flex-1 text-base font-semibold text-slate-800">Invitations awaiting a reply</span>
                                        <span className="inline-flex min-w-8 justify-center rounded-full bg-accent-100 px-2.5 py-0.5 text-base font-bold tabular-nums text-accent-950">{activity.pendingInvites}</span>
                                        <ChevronRight className="h-5 w-5 text-slate-400" aria-hidden="true" />
                                    </Link>
                                    <Link to={`/tickets?${reviewQuery}`} className="flex min-h-12 items-center gap-3 px-4 py-3.5 hover:bg-primary-50 sm:px-5">
                                        <ClipboardCheck className="h-5 w-5 text-primary-600" aria-hidden="true" />
                                        <span className="flex-1 text-base font-semibold text-slate-800">Work logs to review</span>
                                        <span className="inline-flex min-w-8 justify-center rounded-full bg-accent-100 px-2.5 py-0.5 text-base font-bold tabular-nums text-accent-950">{activity.needsReview}</span>
                                        <ChevronRight className="h-5 w-5 text-slate-400" aria-hidden="true" />
                                    </Link>
                                </div>
                            </section>
                            <section className="card overflow-hidden" aria-labelledby="recent-work">
                                <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pb-3 pt-4 sm:px-5">
                                    <h2 id="recent-work" className="text-xl font-bold text-primary-950">Recent work from the crew</h2>
                                    <Link to={workspaceQuery ? `/tickets?${workspaceQuery}` : '/tickets'} className="text-base font-semibold text-primary-700 hover:underline">All work logs</Link>
                                </div>
                                {activity.recentLogs.length ? (
                                    <ul className="divide-y divide-primary-100 border-t border-primary-100">
                                        {activity.recentLogs.map(log => (
                                            <WorkLogRow
                                                key={log.id}
                                                log={log}
                                                formatter={formatter}
                                                from={`${location.pathname}${location.search}`}
                                            />
                                        ))}
                                    </ul>
                                ) : <p className="px-4 pb-4 text-sm text-slate-600 sm:px-5">Work logged through WhatsApp or SMS will appear here.</p>}
                            </section>
                        </div>
                    </div>
                )}
            </div>
        </Layout>
    );
}
