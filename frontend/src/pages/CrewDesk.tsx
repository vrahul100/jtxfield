import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ArrowUpRight, Camera, ChevronRight, ClipboardCheck, MessageCircle, Mic, RefreshCw, UserPlus } from 'lucide-react';
import { Layout } from '../components/Layout';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';

interface Workspace {
    id: number;
    name: string;
    timezone: string | null;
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
}

interface CrewOverview {
    workspace: Workspace | null;
    workspaces: Workspace[];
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
                    <span className="font-semibold text-slate-900">{log.worker || 'Crew member'}</span>
                    {log.summary && <p className="mt-1 line-clamp-2 text-sm text-slate-700">{log.summary}</p>}
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                        <span>{log.source === 'sms' ? 'SMS' : 'WhatsApp'}</span>
                        {log.createdAt && <time dateTime={log.createdAt}>{formatter.format(new Date(log.createdAt))}</time>}
                        {log.hours !== null && <span>{Number(log.hours)} h</span>}
                        {log.hasPhotos && <span className="inline-flex items-center gap-1"><Camera className="h-3.5 w-3.5" aria-hidden="true" /> Photos</span>}
                        {log.hasVoice && <span className="inline-flex items-center gap-1"><Mic className="h-3.5 w-3.5" aria-hidden="true" /> Voice</span>}
                        {log.status === 'draft_hours_pending' && <span className="font-semibold text-amber-800">Hours needed</span>}
                        {needsReview && <span className="font-semibold text-amber-800">Needs review</span>}
                        {log.extraWork && <span className="font-semibold text-slate-700">Possible extra work</span>}
                    </div>
                </div>
                <ChevronRight className="h-5 w-5 shrink-0 text-slate-400 group-hover:text-slate-700" aria-hidden="true" />
            </Link>
        </li>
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
        <Layout showBilling={false}>
            <div className="mx-auto w-full max-w-6xl space-y-5 pb-8 pt-4 sm:space-y-6 sm:pt-7">
                <header className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h1 className="text-3xl font-bold tracking-tight text-primary-950">Crew desk</h1>
                        {workspace && <p className="mt-1 text-sm text-slate-600">{workspace.name}</p>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {current?.whatsappUrl && (
                            <a href={current.whatsappUrl} target="_blank" rel="noopener noreferrer"
                                className="btn-secondary btn-md min-h-11 border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100">
                                <MessageCircle className="h-4 w-4" aria-hidden="true" /> Open WhatsApp <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                        )}
                        <button type="button" className="btn-secondary btn-md min-h-11" disabled={loading} onClick={reload}>
                            <RefreshCw className={`h-4 w-4 ${loading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
                            Refresh
                        </button>
                    </div>
                </header>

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
                                    <h2 id="invite-worker" className="text-lg font-bold text-primary-950">Invite a worker</h2>
                                    <p className="mt-1 text-sm text-slate-600">They reply in WhatsApp and can start sending hours, photos, or voice notes.</p>
                                </div>
                                <InviteWorker key={workspace.id} workspaceId={workspace.id} onSaved={reload} />
                            </section>
                            <section className="card p-4 sm:p-5" aria-labelledby="crew-activity">
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                    <h2 id="crew-activity" className="text-lg font-bold text-primary-950">Crew activity</h2>
                                    <div className="flex items-center gap-3">
                                        <Link to="/projects" className="text-sm font-semibold text-primary-700 hover:underline">Sites</Link>
                                        <Link to={workspaceQuery ? `/members?${workspaceQuery}` : '/members'} className="text-sm font-semibold text-primary-700 hover:underline">Crew directory</Link>
                                    </div>
                                </div>
                                <dl className="mt-3 divide-y divide-slate-100 text-sm text-slate-700">
                                    <div className="flex justify-between gap-3 py-2"><dt>Messaged in the last {current.activityWindowDays} days</dt><dd className="font-bold tabular-nums text-emerald-800">{activity.recentlyMessaged}</dd></div>
                                    <div className="flex justify-between gap-3 py-2"><dt>Quiet for {current.activityWindowDays}+ days</dt><dd className="font-bold tabular-nums">{activity.quiet}</dd></div>
                                    <div className="flex justify-between gap-3 py-2"><dt>Confirmed, no messages yet</dt><dd className="font-bold tabular-nums">{activity.neverMessaged}</dd></div>
                                </dl>
                            </section>
                        </div>
                        <div className="min-w-0 space-y-5">
                            <section className="card overflow-hidden" aria-labelledby="crew-attention">
                                <h2 id="crew-attention" className="px-4 pt-4 text-lg font-bold text-primary-950 sm:px-5 sm:pt-5">Needs attention</h2>
                                <div className="mt-2 divide-y divide-primary-100">
                                    <Link to={`/members?${pendingQuery}`} className="flex min-h-12 items-center gap-3 px-4 py-3 hover:bg-primary-50 sm:px-5">
                                        <UserPlus className="h-5 w-5 text-primary-600" aria-hidden="true" />
                                        <span className="flex-1 text-sm font-semibold text-slate-800">Invitations awaiting a reply</span>
                                        <span className="inline-flex min-w-7 justify-center rounded-full bg-accent-100 px-2 py-0.5 text-sm font-bold tabular-nums text-accent-950">{activity.pendingInvites}</span>
                                        <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />
                                    </Link>
                                    <Link to={`/tickets?${reviewQuery}`} className="flex min-h-12 items-center gap-3 px-4 py-3 hover:bg-primary-50 sm:px-5">
                                        <ClipboardCheck className="h-5 w-5 text-primary-600" aria-hidden="true" />
                                        <span className="flex-1 text-sm font-semibold text-slate-800">Work logs to review</span>
                                        <span className="inline-flex min-w-7 justify-center rounded-full bg-accent-100 px-2 py-0.5 text-sm font-bold tabular-nums text-accent-950">{activity.needsReview}</span>
                                        <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />
                                    </Link>
                                </div>
                            </section>
                            <section className="card overflow-hidden" aria-labelledby="recent-work">
                                <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pb-3 pt-4 sm:px-5">
                                    <h2 id="recent-work" className="text-lg font-bold text-primary-950">Recent work from the crew</h2>
                                    <Link to={workspaceQuery ? `/tickets?${workspaceQuery}` : '/tickets'} className="text-sm font-semibold text-primary-700 hover:underline">All work logs</Link>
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
