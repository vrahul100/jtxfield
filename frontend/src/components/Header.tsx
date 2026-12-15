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
        <header className="bg-white border-b border-primary-200 h-14 flex items-center px-3 sm:px-6 fixed top-0 left-0 right-0 z-20 shadow-sm shadow-primary-950/5 print:hidden">
            <div className="flex items-center justify-between gap-2 w-full">
                {/* Logo */}
                <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                        type="button"
                        onClick={onToggleMenu}
                        className="md:hidden p-2 -ml-1 text-primary-800 hover:bg-primary-100 rounded-md print:hidden"
                        aria-label="Toggle menu"
                        aria-controls="app-sidebar"
                        aria-expanded={menuOpen}
                    >
                        <Menu className="w-5 h-5" />
                    </button>
                    <div className="brand-logo w-[88px] sm:w-[116px]">
                        <img src="/logo.jpg" alt="Jentyx" />
                    </div>
                    <div className="hidden sm:flex items-baseline gap-1.5">
                        <h1 className="text-lg font-bold text-primary-950 tracking-tight">Jentyx</h1>
                        <span className="text-lg font-medium text-primary-700">Work</span>
                    </div>
                    {user && (
                        <span
                            className={`hidden lg:inline-flex items-center gap-1.5 ml-2 px-2.5 py-0.5 rounded-full text-xs font-semibold border ${
                                user.role === 'SU'
                                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                                    : 'bg-slate-100 text-slate-800 border-slate-200'
                            }`}
                            title={user.role === 'SU' ? 'Viewing all companies (Super User)' : `Company: ${user.nodeName || `Node #${user.nodeId}`}`}
                        >
                            {user.role === 'SU' ? (
                                <>
                                    <Zap className="w-3 h-3 text-amber-600" />
                                    <span>All Companies</span>
                                </>
                            ) : (
                                <>
                                    <Building className="w-3 h-3 text-slate-500" />
                                    <span>{user.nodeName || `Company #${user.nodeId}`}</span>
                                </>
                            )}
                        </span>
                    )}
                </div>

                {/* Right side - User info & logout */}
                {user && (
                    <div className="flex items-center gap-1.5 sm:gap-4 flex-shrink-0">
                        {/* Weekly Billable */}
                        {showBilling && weeklyBillable !== null && (
                            <div className="hidden min-[360px]:flex items-center gap-1 px-2 py-1 bg-primary-50 border border-primary-200 rounded-md text-primary-800 text-xs font-semibold sm:px-2.5">
                                <DollarSign className="w-3.5 h-3.5" />
                                <span>{weeklyBillable.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                <span className="text-[10px] text-primary-700 font-medium ml-0.5 hidden md:inline">This Week</span>
                            </div>
                        )}
                        {/* AI Dispatcher side chat toggle */}
                        {onToggleChat && (
                            <button
                                type="button"
                                onClick={onToggleChat}
                                aria-expanded={chatOpen}
                                className={`btn-accent btn-sm min-h-8 ${chatOpen ? 'ring-2 ring-accent-200 ring-offset-1' : ''}`}
                                aria-label="AI Dispatcher"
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
                                        <span>All Companies · Super User</span>
                                    </>
                                ) : (
                                    <>
                                        <Building className="w-3 h-3 text-slate-400" />
                                        <span>{user.nodeName ? `${user.nodeName} · Office` : 'Office'}</span>
                                    </>
                                )}
                            </div>
                        </div>
                        {/* Avatar */}
                        <div className="w-8 h-8 bg-primary-600 rounded-full flex items-center justify-center text-white font-bold text-xs flex-shrink-0 shadow-sm">
                            {(user.fullName || user.email).charAt(0).toUpperCase()}
                        </div>
                        {/* Logout button */}
                        <button
                            onClick={handleLogout}
                            className="flex items-center gap-1.5 px-2 py-1 text-xs text-primary-800 hover:bg-primary-50 rounded-md transition-colors sm:px-2.5"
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
