import { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

interface PageHeaderProps {
    icon?: LucideIcon;
    title: ReactNode;
    badge?: ReactNode;
    subtitle?: ReactNode;
    actions?: ReactNode;
    back?: ReactNode;
    sticky?: boolean;
    className?: string;
}

/**
 * Canonical top-of-page header used across all authenticated Jentyx screens.
 * Guarantees identical left/top alignment, icon treatment, title/subtitle
 * typography, and right-aligned action buttons on every route.
 */
export function PageHeader({
    icon: Icon,
    title,
    badge,
    subtitle,
    actions,
    back,
    sticky = false,
    className = '',
}: PageHeaderProps) {
    return (
        <header
            className={`${
                sticky ? 'sticky top-0 z-10 bg-primary-50/95 backdrop-blur-sm pt-5 pb-3 -mt-5 -mb-2' : 'pb-1'
            } print:hidden ${className}`}
        >
            {back && <div className="mb-3">{back}</div>}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                    <div className="flex items-center gap-2.5 flex-wrap">
                        {Icon && (
                            <Icon
                                className="w-7 h-7 text-primary-600 shrink-0"
                                aria-hidden="true"
                            />
                        )}
                        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-primary-950 leading-tight">
                            {title}
                        </h1>
                        {badge}
                    </div>
                    {subtitle && (
                        <p className="text-base text-slate-600 mt-1">
                            {subtitle}
                        </p>
                    )}
                </div>
                {actions && (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {actions}
                    </div>
                )}
            </div>
        </header>
    );
}
