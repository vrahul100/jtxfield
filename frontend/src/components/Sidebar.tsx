import { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { BadgeDollarSign, Building2, ChartBar, Clock, Coins, CreditCard, FileText, Settings2, Shield } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { fieldLinks } from './FieldNav';

interface SidebarProps {
    open: boolean;
    onClose: () => void;
}

const officeLinks = [
    { to: '/timesheets', label: 'Timesheets', icon: Clock },
    { to: '/copackets', label: 'Change orders', icon: FileText },
    { to: '/rate-card', label: 'Rate card', icon: BadgeDollarSign },
    { to: '/reports', label: 'Reports', icon: ChartBar },
    { to: '/pricing', label: 'Pricing', icon: CreditCard },
    { to: '/integrations', label: 'Integrations', icon: Settings2 },
];

const adminLinks = [
    { to: '/nodes', label: 'Nodes', icon: Building2 },
    { to: '/users', label: 'Users', icon: Shield },
    { to: '/costs', label: 'Usage & Costs', icon: Coins },
];

function CountBadge({ count }: { count: number }) {
    if (count <= 0) return null;
    return <span className="ml-auto rounded-full bg-accent-100 px-2 py-0.5 text-xs font-bold text-accent-950">
        {count > 99 ? '99+' : count}
    </span>;
}

export function Sidebar({ open, onClose }: SidebarProps) {
    const { user } = useAuth();
    const [attention, setAttention] = useState<Record<string, number>>({});

    useEffect(() => {
        if (!user) return;
        const controller = new AbortController();
        api<{ unapprovedTickets?: number; pendingMembers?: number; blockedGoals?: number }>(
            '/api/reports/header-stats', { signal: controller.signal },
        ).then(stats => {
            if (controller.signal.aborted) return;
            setAttention({
                '/tickets': stats.unapprovedTickets ?? 0,
                '/members': stats.pendingMembers ?? 0,
                '/projects': stats.blockedGoals ?? 0,
            });
        }).catch(() => {
            // Navigation remains available while the counts are unavailable.
        });
        return () => controller.abort();
    }, [user]);

    const groups = [
        { label: 'Field', links: fieldLinks },
        { label: 'Office', links: officeLinks },
        ...(user?.role === 'SU' ? [{ label: 'Admin', links: adminLinks }] : []),
    ];

    return (
        <>
            {open && <div className="fixed inset-0 top-14 z-30 bg-primary-950/50 md:hidden print:hidden" onClick={onClose} />}
            <aside id="app-sidebar" onKeyDown={event => { if (event.key === 'Escape') onClose(); }}
                className={`fixed bottom-0 left-0 top-14 z-40 w-64 flex flex-col overflow-y-auto bg-gradient-to-b from-primary-950 via-primary-800 to-primary-900 transition-transform duration-300 md:visible md:translate-x-0 print:hidden
                    ${open ? 'visible translate-x-0' : 'invisible -translate-x-full'}`}>
                <nav aria-label="Main navigation" className="flex-1 space-y-6 p-4 pt-5">
                    {groups.map(group => (
                        <div key={group.label}>
                            <p className="mb-2 px-3 text-lg font-bold uppercase tracking-wider text-primary-100">{group.label}</p>
                            <ul className="space-y-1">
                                {group.links.map(({ to, label, icon: Icon }) => (
                                    <li key={to}>
                                        <NavLink to={to} onClick={onClose}
                                            className={({ isActive }) => `flex min-h-11 items-center gap-3 rounded-lg px-3 py-2.5 text-base font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white
                                                ${isActive ? 'bg-accent-500 text-primary-950 shadow-sm hover:bg-accent-400' : 'text-white hover:bg-white/10'}`}>
                                            <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
                                            {label}
                                            <CountBadge count={attention[to] ?? 0} />
                                        </NavLink>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ))}
                </nav>
                <div className="border-t border-white/10 px-4 py-3 text-xs text-primary-200 flex items-center justify-center gap-2">
                    <a
                        href="/legal/terms"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-primary-200 hover:text-white underline-offset-2 hover:underline"
                    >
                        Terms
                    </a>
                    <span aria-hidden="true">·</span>
                    <a
                        href="/legal/privacy"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-primary-200 hover:text-white underline-offset-2 hover:underline"
                    >
                        Privacy
                    </a>
                    <span aria-hidden="true">·</span>
                    <a
                        href="/legal/license"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-primary-200 hover:text-white underline-offset-2 hover:underline"
                    >
                        License
                    </a>
                </div>
            </aside>
        </>
    );
}
