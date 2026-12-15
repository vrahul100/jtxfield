import React, { useState, useEffect, useMemo } from 'react';
import { Layout } from '../components/Layout';
import { Calendar, ChevronDown, ChevronRight, Lock, Download, Loader2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';

type WeekFilter = 'this' | 'last' | 'all';

function mondayKey(input: string | Date): string {
    const d = new Date(input);
    if (Number.isNaN(d.getTime())) return '';
    const day = d.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff);
    const y = monday.getFullYear();
    const m = String(monday.getMonth() + 1).padStart(2, '0');
    const dayNum = String(monday.getDate()).padStart(2, '0');
    return `${y}-${m}-${dayNum}`;
}

export function Timesheets() {
    const [timesheets, setTimesheets] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
    const [details, setDetails] = useState<Record<string, any[]>>({});
    const [loadingDetails, setLoadingDetails] = useState<Record<string, boolean>>({});
    const [weekFilter, setWeekFilter] = useState<WeekFilter>('this');
    const [bulkApproving, setBulkApproving] = useState(false);
    const navigate = useNavigate();
    const { toast } = useToast();
    const confirm = useConfirm();

    useEffect(() => {
        fetchTimesheets();
    }, []);

    const fetchTimesheets = async () => {
        try {
            const data = await api<{ timesheets: any[] }>('/api/timesheets');
            setTimesheets(data.timesheets);
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to load timesheets');
        } finally {
            setLoading(false);
        }
    };

    const thisWeek = mondayKey(new Date());
    const lastWeekDate = new Date();
    lastWeekDate.setDate(lastWeekDate.getDate() - 7);
    const lastWeek = mondayKey(lastWeekDate);

    const visibleTimesheets = useMemo(() => {
        if (weekFilter === 'all') return timesheets;
        const target = weekFilter === 'this' ? thisWeek : lastWeek;
        return timesheets.filter((ts) => mondayKey(ts.week_start) === target);
    }, [timesheets, weekFilter, thisWeek, lastWeek]);

    const toggleRow = async (id: string, memberId: number, weekStart: string) => {
        const newExpanded = new Set(expandedRows);
        if (newExpanded.has(id)) {
            newExpanded.delete(id);
            setExpandedRows(newExpanded);
        } else {
            newExpanded.add(id);
            setExpandedRows(newExpanded);

            if (!details[id]) {
                setLoadingDetails((prev) => ({ ...prev, [id]: true }));
                try {
                    const data = await api<{ tickets: any[] }>(
                        `/api/timesheets/${memberId}/details?weekStart=${encodeURIComponent(weekStart)}`
                    );
                    setDetails((prev) => ({ ...prev, [id]: data.tickets }));
                } catch (e) {
                    console.error(e);
                    toast.error(e instanceof Error ? e.message : 'Failed to load ticket details');
                } finally {
                    setLoadingDetails((prev) => ({ ...prev, [id]: false }));
                }
            }
        }
    };

    const approveOne = async (ts: any) => {
        await api('/api/timesheets/approve', {
            method: 'POST',
            body: JSON.stringify({
                memberId: ts.member_id,
                weekStart: ts.week_start,
                totalHours: ts.total_hours,
                billableHours: ts.billable_hours,
                nonScopeHours: ts.non_scope_hours,
            }),
        });
    };

    const markApproved = (ids: Set<string>) => {
        setTimesheets((prev) =>
            prev.map((t) => {
                if (ids.has(`${t.member_id}-${t.week_start}`)) {
                    return { ...t, status: 'approved' };
                }
                return t;
            })
        );
    };

    const handleApprove = async (ts: any, id: string) => {
        const ok = await confirm({
            title: 'Lock week',
            message: `Are you sure you want to lock this week for ${ts.member_name}?`,
            confirmLabel: 'Approve',
        });
        if (!ok) return;

        try {
            await approveOne(ts);
            markApproved(new Set([id]));
            toast.success(`Approved ${ts.member_name}`);
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to approve');
        }
    };

    const handleBulkApprove = async () => {
        const pending = visibleTimesheets.filter((ts) => ts.status !== 'approved');
        if (pending.length === 0) {
            toast.info('No unapproved rows in this view');
            return;
        }
        const ok = await confirm({
            title: 'Bulk approve',
            message: `Approve ${pending.length} unapproved timesheet${pending.length === 1 ? '' : 's'} in this view?`,
            confirmLabel: 'Approve all',
        });
        if (!ok) return;

        setBulkApproving(true);
        const approved = new Set<string>();
        const failures: string[] = [];
        for (const ts of pending) {
            const id = `${ts.member_id}-${ts.week_start}`;
            try {
                await approveOne(ts);
                approved.add(id);
            } catch (e) {
                failures.push(ts.member_name || id);
                console.error(e);
            }
        }
        if (approved.size > 0) markApproved(approved);
        setBulkApproving(false);
        if (failures.length === 0) {
            toast.success(`Approved ${approved.size} timesheet${approved.size === 1 ? '' : 's'}`);
        } else {
            toast.error(`Approved ${approved.size}. Failed: ${failures.join(', ')}`);
        }
    };

    const handleExportCSV = () => {
        window.location.href = '/api/timesheets/export/csv';
    };

    const renderDailyBreakdown = (rowId: string, tickets: any[] | undefined) => {
        if (loadingDetails[rowId]) {
            return (
                <p className="text-slate-500 flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-primary-600" /> Loading tickets…
                </p>
            );
        }
        if (!tickets || tickets.length === 0) return <p className="text-slate-500">No tickets found.</p>;

        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const grouped: Record<string, any[]> = {};

        tickets.forEach((t) => {
            const dayName = days[new Date(t.created_at).getDay()];
            if (!grouped[dayName]) grouped[dayName] = [];
            grouped[dayName].push(t);
        });

        return (
            <div className="grid grid-cols-1 md:grid-cols-7 gap-4">
                {days.map((day) => (
                    <div key={day} className="bg-white p-3 rounded-md shadow-sm border border-slate-200 min-h-[100px]">
                        <h5 className="font-semibold text-xs text-slate-500 uppercase mb-2 border-b border-slate-100 pb-1">{day}</h5>
                        {grouped[day] ? (
                            <div className="space-y-2">
                                {grouped[day].map((t) => (
                                    <div key={t.id} onClick={() => navigate(`/tickets/${t.id}`)} className="text-xs bg-slate-50 p-2 rounded border border-slate-200 cursor-pointer hover:bg-primary-50 hover:border-primary-200 transition-colors">
                                        <div className="flex justify-between font-bold mb-1">
                                            <span className="text-primary-600">#{t.id}</span>
                                            <span>{t.hours}h</span>
                                        </div>
                                        <div className="text-slate-500 truncate">{t.project_name || 'Unassigned'}</div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div className="text-xs text-slate-400 text-center mt-4">-</div>
                        )}
                    </div>
                ))}
            </div>
        );
    };

    const weekOptions: { id: WeekFilter; label: string }[] = [
        { id: 'this', label: 'This Week' },
        { id: 'last', label: 'Last Week' },
        { id: 'all', label: 'All' },
    ];

    return (
        <Layout>
            <div className="relative">
                <div className="sticky top-0 z-10 bg-primary-50 pt-2 pb-3 mb-4">
                    <div className="flex justify-between items-end gap-3 flex-wrap">
                        <div>
                            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 flex items-center gap-2">
                                <Calendar className="w-7 h-7 text-primary-600" />
                                Timesheets
                            </h1>
                            <p className="text-xs sm:text-sm text-slate-500 mt-1">Aggregate verified buckets into payroll-ready weekly timesheets.</p>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5">
                                {weekOptions.map((option) => (
                                    <button
                                        key={option.id}
                                        type="button"
                                        onClick={() => setWeekFilter(option.id)}
                                        className={`px-3 py-1.5 text-sm font-semibold rounded-md transition-colors ${
                                            weekFilter === option.id
                                                ? 'bg-primary-600 text-white'
                                                : 'text-slate-600 hover:bg-slate-100'
                                        }`}
                                    >
                                        {option.label}
                                    </button>
                                ))}
                            </div>
                            <button
                                type="button"
                                onClick={handleBulkApprove}
                                disabled={bulkApproving}
                                className="btn-primary btn-sm disabled:opacity-60"
                            >
                                {bulkApproving && <Loader2 className="w-4 h-4 animate-spin" />}
                                Bulk Approve
                            </button>
                            <button onClick={handleExportCSV} className="btn-secondary btn-sm">
                                <Download className="w-4 h-4" /> Export Approved (CSV)
                            </button>
                        </div>
                    </div>
                </div>

            <div className="card overflow-hidden overflow-x-auto">
                <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200">
                        <tr>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500 w-8"></th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Worker</th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Week Start</th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Tickets</th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Total Hours</th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Billable</th>
                            <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">Status</th>
                            <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-slate-500">Action</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 bg-white">
                        {loading ? (
                            <tr><td colSpan={8} className="p-8 text-center text-slate-500">Loading timesheets...</td></tr>
                        ) : visibleTimesheets.length === 0 ? (
                            <tr><td colSpan={8} className="p-8 text-center text-slate-500">No timesheets available.</td></tr>
                        ) : visibleTimesheets.map((ts, i) => {
                            const rowId = `${ts.member_id}-${ts.week_start}`;
                            const isExpanded = expandedRows.has(rowId);
                            const isApproved = ts.status === 'approved';

                            return (
                                <React.Fragment key={i}>
                                    <tr className={`cursor-pointer transition-colors ${isExpanded ? 'bg-primary-50/80 hover:bg-primary-50' : 'hover:bg-slate-50/80'}`} onClick={() => toggleRow(rowId, ts.member_id, ts.week_start)}>
                                        <td className="p-4">
                                            {isExpanded ? <ChevronDown className="w-5 h-5 text-slate-800" /> : <ChevronRight className="w-5 h-5 text-slate-400" />}
                                        </td>
                                        <td className="p-4 font-medium text-slate-900">{ts.member_name}</td>
                                        <td className="p-4 text-slate-700">{new Date(ts.week_start).toLocaleDateString()}</td>
                                        <td className="p-4 text-slate-700">{ts.ticket_count}</td>
                                        <td className="p-4 font-mono font-bold text-slate-900">{parseFloat(ts.total_hours).toFixed(2)}h</td>
                                        <td className="p-4 font-mono text-emerald-800">{parseFloat(ts.billable_hours).toFixed(2)}h</td>
                                        <td className="p-4">
                                            {isApproved ? (
                                                <span className="badge-primary">
                                                    <Lock className="w-3 h-3" /> Locked
                                                </span>
                                            ) : (
                                                <span className="badge-neutral">
                                                    Pending
                                                </span>
                                            )}
                                        </td>
                                        <td className="p-4 text-right">
                                            {!isApproved && (
                                                <button className="btn-primary btn-sm" onClick={(e) => { e.stopPropagation(); handleApprove(ts, rowId); }}>
                                                    Approve Week
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                    {isExpanded && (
                                        <tr>
                                            <td colSpan={8} className="p-0 border-b border-slate-200 bg-slate-50">
                                                <div className="p-6">
                                                    <h4 className="font-bold text-slate-700 mb-4 flex items-center gap-2">
                                                        Daily Breakdown
                                                    </h4>
                                                    {renderDailyBreakdown(rowId, details[rowId])}
                                                </div>
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            </div>
        </Layout>
    );
}
