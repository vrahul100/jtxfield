import { useState, useEffect } from 'react';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { LogOut, Zap, Building, DollarSign, Menu, MessageSquare } from 'lucide-react';

interface HeaderProps {
    onToggleMenu?: () => void;
    menuOpen?: boolean;
    onToggleChat?: () => void;
    chatOpen?: boolean;
    showBilling?: boolean;
}

export function Header({ onToggleMenu, menuOpen, onToggleChat, chatOpen, showBilling = true }: HeaderProps) {
    const { user, logout } = useAuth();
    const [weeklyBillable, setWeeklyBillable] = useState<number | null>(null);

    useEffect(() => {
        if (!user || !showBilling) return;
        let cancelled = false;
        api<{ weeklyBillable?: number }>('/api/reports/header-stats')
            .then(d => {
                if (!cancelled && d.weeklyBillable !== undefined) setWeeklyBillable(d.weeklyBillable);
            })
            .catch(err => {
                if (!cancelled) console.error(err);
            });
        return () => {
            cancelled = true;
        };
    }, [user, showBilling]);

    const handleLogout = async () => {
        try {
            await logout();
            window.location.href = '/login';
        } catch (error) {
            console.error('Logout failed:', error);
        }
    };

    return (
        <header className="bg-white border-b border-slate-200 h-14 flex items-center px-3 sm:px-6 fixed top-0 left-0 right-0 z-20 shadow-xs print:hidden">
            <div className="flex items-center justify-between w-full">
                {/* Logo */}
                <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                        type="button"
                        onClick={onToggleMenu}
                        className="md:hidden p-2 -ml-1 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md print:hidden"
                        aria-label="Toggle menu"
                        aria-controls="app-sidebar"
                        aria-expanded={menuOpen}
                    >
                        <Menu className="w-5 h-5" />
                    </button>
                    <div className="w-40 h-40 rounded-lg flex items-center justify-center">
                        <img src="/logo.jpg" alt="" className="object-contain" />
                    </div>
                    <div className="hidden sm:flex items-baseline gap-1.5">
                        <h1 className="text-lg font-bold text-slate-900 tracking-tight">Jentyx</h1>
                        <span className="text-lg font-medium text-slate-500">Work</span>
                    </div>
                </div>

                {/* Right side - User info & logout */}
                {user && (
                    <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
                        {/* Weekly Billable */}
                        {showBilling && weeklyBillable !== null && (
                            <div className="flex items-center gap-1 px-2.5 py-1 bg-emerald-50 border border-emerald-200 rounded-md text-emerald-700 text-xs font-semibold">
                                <DollarSign className="w-3.5 h-3.5" />
                                <span>{weeklyBillable.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                <span className="text-[10px] text-emerald-600 font-medium ml-0.5 hidden md:inline">This Week</span>
                            </div>
                        )}
                        {/* AI Dispatcher side chat toggle */}
                        {onToggleChat && (
                            <button
                                type="button"
                                onClick={onToggleChat}
                                aria-expanded={chatOpen}
                                className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-md border transition-colors ${
                                    chatOpen
                                        ? 'bg-sky-600 text-white border-sky-600 shadow-xs'
                                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-sky-50 hover:text-sky-700 hover:border-sky-200'
                                }`}
                                title="Toggle AI Dispatcher chat"
                            >
                                <MessageSquare className="w-3.5 h-3.5" />
                                <span className="hidden sm:inline">AI Dispatcher</span>
                            </button>
                        )}
                        {/* User info */}
                        <div className="text-right hidden md:block">
                            <div className="text-xs font-semibold text-slate-900 leading-tight">{user.fullName || user.email}</div>
                            <div className="text-[11px] text-slate-500 flex items-center justify-end gap-1">
                                {user.role === 'SU' ? (
                                    <>
                                        <Zap className="w-3 h-3 text-amber-500" />
                                        <span>Super User</span>
                                    </>
                                ) : (
                                    <>
                                        <Building className="w-3 h-3 text-slate-400" />
                                        <span>Office Manager</span>
                                    </>
                                )}
                            </div>
                        </div>
                        {/* Avatar */}
                        <div className="w-8 h-8 bg-gradient-to-br from-sky-500 to-slate-700 rounded-full flex items-center justify-center text-white font-bold text-xs flex-shrink-0 shadow-xs">
                            {(user.fullName || user.email).charAt(0).toUpperCase()}
                        </div>
                        {/* Logout button */}
                        <button
                            onClick={handleLogout}
                            className="flex items-center gap-1.5 px-2.5 py-1 text-xs text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors"
                            title="Logout"
                        >
                            <LogOut className="w-4 h-4" />
                            <span className="hidden md:inline">Logout</span>
                        </button>
                    </div>
                )}
            </div>
        </header>
    );
}
