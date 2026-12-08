import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Layout } from '../components/Layout';

interface Goal {
    id: number;
    objective: string;
    status: string;
    deadline_at: string | null;
    revision: number;
    owner: string | null;
}

interface CrewReport {
    id: number;
    created_at: string;
    summary: string | null;
    hours: number | string | null;
    worker: string | null;
    status: string;
    flag_reason: string | null;
}

interface ProjectData {
    project: { id: number; name: string };
    goals: Goal[] | null;
    reports: CrewReport[];
}

export function ProjectCoordination() {
    const { id } = useParams();
    const [data, setData] = useState<ProjectData | null>(null);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        setData(null);
        setError('');
        async function load() {
            try {
                const res = await fetch(`/api/projects/${id}/coordination`, { signal: controller.signal });
                if (!res.ok) throw new Error(res.status === 404 ? 'Project unavailable.' : 'Could not load project activity.');
                const result = await res.json();
                if (!controller.signal.aborted) setData(result);
            } catch (err) {
                if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load project activity.');
            }
        }
        void load();
        return () => controller.abort();
    }, [id, refresh]);

    return <Layout><div className="mx-auto w-full max-w-6xl space-y-5 pb-12">
        <Link to="/projects" className="text-sm font-semibold text-sky-800 hover:underline">← Projects</Link>
        <header className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-3xl font-bold text-slate-900">{data?.project.name ?? 'Project activity'}</h1>
            <button className="btn-secondary btn-sm" onClick={() => setRefresh(n => n + 1)}>Refresh</button>
        </header>
        {error && <p role="alert" className="card p-4 text-red-700">{error}</p>}
        {!error && !data && <p role="status">Loading project…</p>}
        {data && <div className="grid items-start gap-5 lg:grid-cols-[2fr_3fr]">
            <section className="card p-5">
                <h2 className="mb-4 text-xl font-semibold">Project plan</h2>
                {data.goals === null ? <p>Project plan tracking is unavailable for this workspace.</p>
                    : data.goals.length === 0 ? <p>No plan items recorded for this project.</p>
                    : <ul className="divide-y">{data.goals.map(goal => <li key={goal.id} className="space-y-1 py-3">
                        <h3 className="font-semibold">{goal.objective}</h3>
                        <p className="text-sm text-slate-600">{goal.status} · Revision {goal.revision}</p>
                        <p className="text-sm">{goal.owner ?? 'Owner unassigned'}{goal.deadline_at && ` · Due ${new Date(goal.deadline_at).toLocaleString()}`}</p>
                    </li>)}</ul>}
            </section>
            <section className="card p-5">
                <h2 className="text-xl font-semibold">Recent crew updates</h2>
                {data.reports.length === 0 ? <p className="mt-4">No crew updates recorded for this project.</p>
                    : <ul className="divide-y">{data.reports.map(report => <li key={report.id} className="space-y-1 py-4">
                        <div className="flex flex-wrap justify-between gap-2">
                            <strong>{report.worker ?? 'Crew member'}</strong>
                            <Link className="text-sky-800 hover:underline" to={`/tickets/${report.id}`}>Ticket #{report.id}</Link>
                        </div>
                        <p>{report.summary || 'Update with no text summary'}</p>
                        <p className="text-sm text-slate-600">{new Date(report.created_at).toLocaleString()} · {report.hours == null ? 'Hours unreported' : `${Number(report.hours)} h`} · {report.status.replace(/_/g, ' ')}</p>
                        {report.flag_reason && <p className="text-sm text-amber-800">Review requested · {report.flag_reason}</p>}
                    </li>)}</ul>}
            </section>
        </div>}
    </div></Layout>;
}
