import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { api } from '../lib/api';
import { ArrowLeft, FolderKanban, RefreshCw } from 'lucide-react';

interface Goal {
    id: number;
    objective: string;
    status: string;
    deadline_at: string | null;
    revision: number;
    owner: string | null;
    total_hours?: number;
    ticket_count?: number;
    photo_count?: number;
    blocker_note?: string | null;
}

interface CrewReport {
    id: number;
    created_at: string;
    summary: string | null;
    hours: number | string | null;
    worker: string | null;
    status: string;
    is_flagged?: boolean;
    flag_reason: string | null;
}

interface ProjectData {
    project: { id: number; name: string };
    goals: Goal[] | null;
    reports: CrewReport[];
}

function statusPillClass(status: string): string {
    switch (status) {
        case 'blocked':
            return 'bg-rose-100 text-rose-800 border-rose-200';
        case 'overdue':
            return 'bg-amber-100 text-amber-900 border-amber-200';
        case 'active':
        case 'in_progress':
            return 'bg-primary-100 text-primary-800 border-primary-200';
        case 'completed':
            return 'bg-emerald-100 text-emerald-800 border-emerald-200';
        default:
            return 'bg-slate-100 text-slate-700 border-slate-200';
    }
}

function sortGoals(goals: Goal[]): Goal[] {
    const rank = (status: string) => (status === 'blocked' || status === 'overdue' ? 0 : 1);
    return [...goals].sort((a, b) => rank(a.status) - rank(b.status));
}

export function ProjectCoordination() {
    const { id } = useParams();
    const [data, setData] = useState<ProjectData | null>(null);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);
    const [refreshing, setRefreshing] = useState(false);

    useEffect(() => {
        setData(null);
        setError('');
    }, [id]);

    useEffect(() => {
        if (!id) return;
        const controller = new AbortController();
        let active = true;
        setRefreshing(true);
        async function load() {
            try {
                const result = await api<ProjectData>(`/api/projects/${id}/coordination`, { signal: controller.signal });
                if (active) {
                    setData(result);
                    setError('');
                }
            } catch (err) {
                if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
                if (active) setError(err instanceof Error ? err.message : 'Could not load project activity.');
            } finally {
                if (active) setRefreshing(false);
            }
        }
        void load();
        return () => {
            active = false;
            controller.abort();
        };
    }, [id, refresh]);

    const goals: Goal[] | null = data?.goals ? sortGoals(data.goals) : data ? data.goals : null;

    return <Layout><div className="w-full space-y-5">
        <PageHeader
            icon={FolderKanban}
            title={data?.project.name ?? 'Project activity'}
            subtitle="Active goals, watchlists, and recent crew coordination updates."
            back={
                <Link to="/projects" className="btn-secondary btn-sm">
                    <ArrowLeft className="w-3.5 h-3.5" /> Sites
                </Link>
            }
            actions={
                <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => setRefresh((n) => n + 1)}
                    disabled={refreshing}
                >
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                    {refreshing ? 'Loading...' : 'Refresh'}
                </button>
            }
        />
        {id && <ProjectViewTabs projectId={id} />}
        {error && <p role="alert" className="card p-4 text-rose-700 bg-rose-50 border-rose-200">{error}</p>}
        {!error && !data && <p role="status" className="text-slate-600">Loading project…</p>}
        {data && <div className="grid items-start gap-5 lg:grid-cols-[2fr_3fr]">
            <section className="card p-5">
                <h2 className="mb-4 text-xl font-semibold text-slate-900">Project plan</h2>
                {goals === null ? <p className="text-slate-600">Project plan tracking is unavailable for this workspace.</p>
                    : goals.length === 0 ? <p className="text-slate-500">No plan items recorded for this project.</p>
                    : <ul className="divide-y divide-slate-200">{goals.map(goal => <li key={goal.id} className="space-y-1 py-3">
                        <h3 className="font-semibold text-slate-900">{goal.objective}</h3>
                        <p className="text-sm text-slate-600 flex flex-wrap items-center gap-2">
                            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold capitalize ${statusPillClass(goal.status)}`}>
                                {goal.status}
                            </span>
                            <span>Revision {goal.revision}</span>
                        </p>
                        <p className="text-sm text-slate-700">{goal.owner ?? 'Owner unassigned'}{goal.deadline_at && ` · Due ${new Date(goal.deadline_at).toLocaleString()}`}</p>
                    </li>)}</ul>}
            </section>
            <section className="card p-5">
                <h2 className="text-xl font-semibold text-slate-900">Recent crew updates</h2>
                {data.reports.length === 0 ? <p className="mt-4 text-slate-500">No crew updates recorded for this project.</p>
                    : <ul className="divide-y divide-slate-200">{data.reports.map(report => <li key={report.id} className="space-y-1 py-4">
                        <div className="flex flex-wrap justify-between gap-2">
                            <strong className="text-slate-900">{report.worker ?? 'Crew member'}</strong>
                            <Link className="text-primary-700 hover:text-primary-800 hover:underline font-medium" to={`/tickets/${report.id}`}>Ticket #{report.id}</Link>
                        </div>
                        <p className="text-slate-800">{report.summary || 'Update with no text summary'}</p>
                        <p className="text-sm text-slate-600">{new Date(report.created_at).toLocaleString()} · {report.hours == null ? 'Hours unreported' : `${Number(report.hours)} h`} · {report.status.replace(/_/g, ' ')}</p>
                        {report.is_flagged && report.flag_reason && <p className="text-sm text-amber-800">Review requested · {report.flag_reason}</p>}
                    </li>)}</ul>}
            </section>
        </div>}
    </div></Layout>;
}
