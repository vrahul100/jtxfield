import { NavLink } from 'react-router-dom';

const tabClass = ({ isActive }: { isActive: boolean }) =>
    `px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors ${
        isActive
            ? 'border-sky-600 text-sky-800'
            : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'
    }`;

export function ProjectViewTabs({ projectId }: { projectId: string }) {
    return (
        <div className="flex gap-1 border-b border-slate-200 print:hidden">
            <NavLink to={`/projects/${projectId}/coordination`} className={tabClass}>
                Plan & Activity
            </NavLink>
            <NavLink to={`/projects/${projectId}/timeline`} className={tabClass}>
                Timeline
            </NavLink>
        </div>
    );
}
