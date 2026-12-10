import { ClipboardList, FolderKanban, LayoutDashboard, Users } from 'lucide-react';
import { NavLink } from 'react-router-dom';

export const fieldLinks = [
    { to: '/crew', label: 'Crew desk', icon: LayoutDashboard },
    { to: '/members', label: 'Crew directory', mobileLabel: 'Directory', icon: Users },
    { to: '/projects', label: 'Sites', icon: FolderKanban },
    { to: '/tickets', label: 'Work logs', icon: ClipboardList },
];

export function MobileFieldNav() {
    return (
        <nav aria-label="Field" className="grid shrink-0 grid-cols-4 gap-1 border-b border-primary-200 bg-primary-600 px-2 py-1.5 md:hidden print:hidden">
            {fieldLinks.map(({ to, label, mobileLabel, icon: Icon }) => (
                <NavLink key={to} to={to} className={({ isActive }) => `flex min-h-11 flex-col items-center justify-center gap-1 rounded-md px-1 text-center text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white
                    ${isActive ? 'bg-accent-500 text-primary-950' : 'text-white hover:bg-white/10'}`}>
                    <Icon className="h-4 w-4" aria-hidden="true" />
                    {mobileLabel ?? label}
                </NavLink>
            ))}
        </nav>
    );
}
