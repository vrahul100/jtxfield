import { useEffect, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import {
    Users,
    FolderKanban,
    Building2,
    Shield,
    ChartBar,
    Settings2,
    BadgeDollarSign
} from 'lucide-react';

interface SidebarProps {
    open: boolean;
    onClose: () => void;
}

function CountBadge({ count }: { count: number }) {
    if (count <= 0) return null;
    return (
        <span className="ml-auto inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
            {count > 99 ? '99+' : count}
        </span>
    );
}

export function Sidebar({ open, onClose }: SidebarProps) {
    const { user } = useAuth();
    const location = useLocation();
    const path = location.pathname;
    const [attention, setAttention] = useState({ tickets: 0, members: 0, projects: 0 });

    useEffect(() => {
        if (!user) return;
        let cancelled = false;
        api<{ unapprovedTickets?: number; pendingMembers?: number; blockedGoals?: number }>('/api/reports/header-stats')
            .then((stats) => {
                if (cancelled) return;
                setAttention({
                    tickets: stats.unapprovedTickets || 0,
                    members: stats.pendingMembers || 0,
                    projects: stats.blockedGoals || 0,
                });
            })
            .catch(() => {
                /* badges stay hidden when the summary request fails */
            });
        return () => {
            cancelled = true;
        };
    }, [user]);

    const pipelineSteps = [
        { path: '/tickets', stepNum: 1, label: 'Daily Logs', sub: 'Review & Classify' },
        { path: '/timesheets', stepNum: 2, label: 'Timesheets', sub: 'Verify Payroll' },
        { path: '/copackets', stepNum: 3, label: 'Change Orders', sub: 'GC Billing' },
    ];

    const getStepState = (targetPath: string) => {
        const order = ['/tickets', '/timesheets', '/copackets'];
        const currentIdx = order.indexOf(path);
        const targetIdx = order.indexOf(targetPath);
        if (targetPath === path) return 'active';
        if (currentIdx !== -1 && targetIdx < currentIdx) return 'passed';
        return 'pending';
    };

    const navLinkClass = ({ isActive }: { isActive: boolean }) =>
        `flex items-center gap-3 px-4 py-3 rounded-lg transition-all ${isActive
            ? 'sidebar-link-active shadow-lg shadow-sky-950/20'
            : 'text-slate-400 hover:bg-slate-800 hover:text-white'
        }`;



    return (
        <>
            {open && (
                <div
                    className="fixed inset-0 bg-black/50 z-30 top-14 md:hidden print:hidden"
                    onClick={onClose}
                />
            )}

            <aside
                className={`${
                    open ? 'translate-x-0' : '-translate-x-full'
                } md:translate-x-0 w-64 bg-slate-900 h-[calc(100vh-3.5rem)] fixed left-0 top-14 overflow-y-auto transition-transform duration-300 ease-in-out z-40 print:hidden`}
            >
                <nav className="p-4 pt-6 space-y-4">
                    {/* Pipeline Section */}
                    <div className="px-3">
                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block">
                            Field Pipeline
                        </span>
                    </div>

                    <div className="bg-slate-800/80 rounded-xl p-2.5 border border-slate-700/60 shadow-lg relative space-y-2">
                        {pipelineSteps.map((step) => {
                            const state = getStepState(step.path);
                            const isActive = state === 'active';
                            const isPassed = state === 'passed';

                            return (
                                <NavLink
                                    key={step.path}
                                    to={step.path}
                                    title={step.label}
                                    onClick={onClose}
                                    className={`flex items-center gap-3 p-3 rounded-lg border transition-all relative z-10 ${
                                        isActive
                                            ? 'bg-gradient-to-r from-primary-600 to-primary-700 border-primary-400/80 text-white shadow-lg shadow-primary-950/50'
                                            : isPassed
                                            ? 'bg-emerald-600/90 border-emerald-500/80 text-white shadow-md shadow-emerald-900/40'
                                            : 'bg-slate-900/60 border-slate-700/60 text-slate-300 hover:bg-slate-700/60 hover:text-white hover:border-slate-600'
                                    }`}
                                >
                                    <div className={`w-8 h-8 rounded-full flex items-center justify-center border text-xs font-extrabold transition-all flex-shrink-0 ${
                                        isActive
                                            ? 'bg-white text-primary-700 border-white shadow-sm'
                                            : isPassed
                                            ? 'bg-white text-emerald-700 border-white shadow-sm'
                                            : 'bg-slate-800 border-slate-600 text-slate-300'
                                    }`}>
                                        {step.stepNum}
                                    </div>
                                    <div className="flex flex-col min-w-0 flex-1">
                                        <span className={`text-sm font-bold tracking-tight truncate flex items-center gap-2 ${
                                            isActive || isPassed ? 'text-white' : 'text-slate-100'
                                        }`}>
                                            {step.label}
                                            {step.path === '/tickets' && <CountBadge count={attention.tickets} />}
                                        </span>
                                        <span className={`text-[11px] truncate ${
                                            isActive ? 'text-primary-200 font-medium' : isPassed ? 'text-emerald-100 font-medium' : 'text-slate-400'
                                        }`}>
                                            {step.sub}
                                        </span>
                                    </div>
                                </NavLink>
                            );
                        })}
                    </div>

                    {/* Management Section */}
                    <div className="pt-4 px-3">
                        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block">
                            Setup & Config
                        </span>
                    </div>

                    <div className="space-y-1">
                        <NavLink to="/projects" className={navLinkClass} title="Projects" onClick={onClose}>
                            <FolderKanban className="w-5 h-5 flex-shrink-0" />
                            <span className="text-base flex-1">Projects</span>
                            <CountBadge count={attention.projects} />
                        </NavLink>

                        <NavLink to="/members" className={navLinkClass} title="Members" onClick={onClose}>
                            <Users className="w-5 h-5 flex-shrink-0" />
                            <span className="text-base flex-1">Members</span>
                            <CountBadge count={attention.members} />
                        </NavLink>

                        <NavLink to="/rate-card" className={navLinkClass} title="Rate Card" onClick={onClose}>
                            <BadgeDollarSign className="w-5 h-5 flex-shrink-0" />
                            <span className="text-base">Rate Card</span>
                        </NavLink>

                        <NavLink to="/reports" className={navLinkClass} title="Reports" onClick={onClose}>
                            <ChartBar className="w-5 h-5 flex-shrink-0" />
                            <span className="text-base">Reports</span>
                        </NavLink>

                        <NavLink to="/integrations" className={navLinkClass} title="Integrations" onClick={onClose}>
                            <Settings2 className="w-5 h-5 flex-shrink-0" />
                            <span className="text-base">Integrations</span>
                        </NavLink>
                    </div>


                    {/* SU Only Links */}
                    {user?.role === 'SU' && (
                        <>
                            <div className="pt-6 pb-2">
                                <div className="px-4 text-xs font-semibold text-slate-500 uppercase tracking-wider">
                                    Admin
                                </div>
                            </div>

                            <NavLink to="/nodes" className={navLinkClass} title="Nodes" onClick={onClose}>
                                <Building2 className="w-5 h-5 flex-shrink-0" />
                                <span className="text-base">Nodes</span>
                            </NavLink>

                            <NavLink to="/users" className={navLinkClass} title="Users" onClick={onClose}>
                                <Shield className="w-5 h-5 flex-shrink-0" />
                                <span className="text-base">Users</span>
                            </NavLink>
                        </>
                    )}
                </nav>
            </aside>
        </>
    );
}
