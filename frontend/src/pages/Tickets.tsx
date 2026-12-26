import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { EditModal, EditField } from '../components/EditModal';
import { TicketDrawer, Bucket } from '../components/TicketDrawer';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';
import {
    ClipboardList,
    SquareChevronLeft,
    SquareChevronRight,
    Search,
    RotateCw,
    PlusCircle,
    CheckSquare,
    Image as ImageIcon,
    Mic,
    Building2,
    ChevronRight,
    SlidersHorizontal
} from 'lucide-react';

interface Project {
    id: number;
    name: string;
}

interface SiteGoalOption {
    id: number;
    project_id: number;
    title: string;
    status: string;
}

interface WorklogResponse {
    buckets?: Bucket[];
    totalPages?: number;
    total?: number;
}

interface ProjectsResponse {
    projects?: Project[];
}

interface PacketResponse {
    packet: { id: number };
}

interface SeamTriangle {
    clipTop: number;
    clipHeight: number;
    offsetY: number;
    width: number;
    height: number;
}

const SEARCH_DEBOUNCE_MS = 280;

const formatTicketCode = (nodeName?: string, id?: number) => {
    if (!id) return '#-';
    const prefix = (nodeName ? nodeName.substring(0, 3).toUpperCase() : 'ACE');
    return `${prefix}-${10000 + id}`;
};

function countMediaItems(raw: string | null | undefined): number {
    if (!raw) return 0;
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(Boolean).length : 0;
    } catch {
        return 0;
    }
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

export function Tickets() {
    const { toast } = useToast();
    const confirm = useConfirm();
    const [searchParams, setSearchParams] = useSearchParams();

    const statusFilter = searchParams.get('status') || 'all';
    const nodeId = searchParams.get('nodeId');
    const projectFilter = searchParams.get('project') || 'all';
    const goalFilter = searchParams.get('goalId') || 'all';
    const changeFilter = searchParams.get('change') || 'all';
    const locationFilter = searchParams.get('location') || searchParams.get('locationStatus') || 'all';
    const sortCombined = searchParams.get('sort') || 'created_at:desc';
    const urlSearch = searchParams.get('q') || searchParams.get('search') || '';
    const pageRaw = Number(searchParams.get('page'));
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;

    const [searchInput, setSearchInput] = useState(urlSearch);
    const [buckets, setBuckets] = useState<Bucket[]>([]);
    const [projects, setProjects] = useState<Project[]>([]);
    const [siteGoals, setSiteGoals] = useState<SiteGoalOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');

    const [editingBucket, setEditingBucket] = useState<Bucket | null>(null);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);
    const [refreshing, setRefreshing] = useState(false);

    const [selectionMode, setSelectionMode] = useState(false);
    const [selectedTickets, setSelectedTickets] = useState<number[]>([]);
    const [creatingPacket, setCreatingPacket] = useState(false);
    const [showPacketModal, setShowPacketModal] = useState(false);
    const [packetTitle, setPacketTitle] = useState('');
    const [selectedBucketId, setSelectedBucketId] = useState<number | null>(null);
    const [showMoreFilters, setShowMoreFilters] = useState(false);
    const listAbortRef = useRef<AbortController | null>(null);
    const splitContainerRef = useRef<HTMLDivElement | null>(null);
    const listScrollRef = useRef<HTMLDivElement | null>(null);
    const rightPaneRef = useRef<HTMLDivElement | null>(null);
    const selectedCardRef = useRef<HTMLElement | null>(null);
    const [seamTriangle, setSeamTriangle] = useState<SeamTriangle | null>(null);

    useEffect(() => {
        setSearchInput(urlSearch);
    }, [urlSearch]);

    useEffect(() => {
        const handle = window.setTimeout(() => {
            const next = searchInput.trim();
            if (next === urlSearch) return;
            setSearchParams(prev => {
                const params = new URLSearchParams(prev);
                params.delete('search');
                if (next) params.set('q', next);
                else params.delete('q');
                params.delete('page');
                return params;
            }, { replace: true });
        }, SEARCH_DEBOUNCE_MS);
        return () => window.clearTimeout(handle);
    }, [searchInput, urlSearch, setSearchParams]);

    const updateListParam = (key: string, value: string, defaultValue: string) => {
        setSearchParams(prev => {
            const params = new URLSearchParams(prev);
            if (key === 'location') params.delete('locationStatus');
            if (!value || value === defaultValue) params.delete(key);
            else params.set(key, value);
            params.delete('page');
            return params;
        }, { replace: true });
    };

    const setPageParam = (next: number) => {
        setSearchParams(prev => {
            const params = new URLSearchParams(prev);
            if (next <= 1) params.delete('page');
            else params.set('page', String(next));
            return params;
        }, { replace: true });
    };

    useEffect(() => {
        const controller = new AbortController();
        (async () => {
            try {
                const params = new URLSearchParams({ limit: '100' });
                if (nodeId) params.set('nodeId', nodeId);
                const data = await api<ProjectsResponse>(`/api/projects?${params}`, { signal: controller.signal });
                if (data.projects) setProjects(data.projects);
            } catch (error) {
                if (!isAbortError(error)) console.error('Failed to fetch projects:', error);
            }
        })();
        return () => controller.abort();
    }, [nodeId]);

    const fetchBuckets = useCallback(async () => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        setRefreshing(true);
        setLoadError('');
        try {
            const [sortBy, sortOrder] = sortCombined.split(':');
            const params = new URLSearchParams();
            if (nodeId) params.set('nodeId', nodeId);
            if (statusFilter !== 'all') params.append('status', statusFilter);
            if (projectFilter !== 'all') params.append('projectId', projectFilter);
            if (goalFilter !== 'all') params.append('goalId', goalFilter);
            if (changeFilter !== 'all') params.append('potentialChange', changeFilter);
            if (locationFilter !== 'all') params.append('locationStatus', locationFilter);
            params.append('sortBy', sortBy || 'created_at');
            params.append('order', sortOrder || 'desc');
            params.append('page', page.toString());
            params.append('limit', '12');
            if (urlSearch.trim()) params.append('search', urlSearch.trim());

            const data = await api<WorklogResponse>(`/api/worklog?${params.toString()}`, {
                signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (data.buckets && Array.isArray(data.buckets)) {
                setBuckets(data.buckets);
                setTotalPages(data.totalPages || 1);
                setTotal(data.total || 0);
                if (data.buckets.length > 0 && window.innerWidth >= 1024) {
                    setSelectedBucketId(prev => prev === null ? data.buckets![0].id : prev);
                }
            } else {
                setBuckets([]);
            }
        } catch (error) {
            if (isAbortError(error) || controller.signal.aborted) return;
            console.error('Failed to fetch worklog:', error);
            setBuckets([]);
            setTotalPages(1);
            setTotal(0);
            setLoadError('Could not load work logs. Try refreshing.');
        } finally {
            if (!controller.signal.aborted) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [nodeId, statusFilter, projectFilter, goalFilter, sortCombined, urlSearch, changeFilter, locationFilter, page]);

    useEffect(() => {
        const q = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : '';
        api<{ goals?: SiteGoalOption[] }>(`/api/site-goals${q}`)
            .then((res) => setSiteGoals(res.goals ?? []))
            .catch(() => setSiteGoals([]));
    }, [nodeId]);

    useEffect(() => {
        fetchBuckets();
        return () => listAbortRef.current?.abort();
    }, [fetchBuckets]);

    const handleEdit = (bucket: Bucket) => {
        setEditingBucket(bucket);
    };

    const handleSave = async (values: Record<string, any>) => {
        if (!editingBucket) return;

        const payload: Record<string, any> = {
            projectId: values.projectId ? Number(values.projectId) : null,
            summary: typeof values.summary === 'string' ? values.summary.trim() : undefined,
            hours: values.hours === '' || values.hours === null || values.hours === undefined
                ? null
                : Number(values.hours),
            goalId: values.goalId === '' || values.goalId === null || values.goalId === undefined
                ? null
                : Number(values.goalId),
        };
        if (values.status && values.status !== editingBucket.status) {
            payload.status = values.status;
        }

        await api(`/api/worklog/${editingBucket.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });

        await fetchBuckets();
        toast.success(`Ticket #${editingBucket.id} updated.`);
    };

    const handleSubmit = async (id: number) => {
        const ok = await confirm({
            title: 'Submit ticket',
            message: 'Are you sure you want to submit this ticket? This will create a transaction.',
            confirmLabel: 'Submit',
        });
        if (!ok) return;
        try {
            await api(`/api/worklog/${id}/approve`, { method: 'POST' });
            await fetchBuckets();
            toast.success(`Ticket #${id} approved and submitted.`);
        } catch (error) {
            console.error('Error submitting ticket:', error);
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to submit ticket');
        }
    };

    const handleReject = async (id: number) => {
        const ok = await confirm({
            title: 'Reject ticket',
            message: 'Are you sure you want to reject this ticket?',
            confirmLabel: 'Reject',
            danger: true,
        });
        if (!ok) return;
        try {
            await api(`/api/worklog/${id}/reject`, { method: 'POST' });
            await fetchBuckets();
            toast.success(`Ticket #${id} rejected.`);
        } catch (error) {
            console.error('Error rejecting ticket:', error);
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to reject ticket');
        }
    };

    const handleTogglePotentialChange = async (id: number, currentValue: boolean | null) => {
        try {
            await api(`/api/worklog/${id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    potential_change: !currentValue,
                }),
            });
            setBuckets(prev => prev.map(b =>
                b.id === id ? { ...b, potential_change: !currentValue } : b
            ));
            toast.success(!currentValue ? `Ticket #${id} flagged as potential CO.` : `CO flag removed from ticket #${id}.`);
        } catch (error) {
            console.error('Error toggling potential change:', error);
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to update CO flag');
        }
    };

    const handleUpdateHours = async (id: number, hours: number | null) => {
        try {
            await api(`/api/worklog/${id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ hours }),
            });
            setBuckets(prev => prev.map(b =>
                b.id === id ? { ...b, hours } : b
            ));
        } catch (error) {
            console.error('Error updating hours:', error);
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to update hours');
        }
    };

    const handleOverrideLocation = async (
        id: number,
        status: 'confirmed' | 'off_site' | 'not_confirmed',
        note?: string,
    ) => {
        try {
            const res = await api<{ bucket: Partial<Bucket> }>(`/api/worklog/${id}/location-override`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status, note }),
            });
            setBuckets((prev) => prev.map((b) => (b.id === id ? { ...b, ...res.bucket } : b)));
            toast.success(
                status === 'confirmed'
                    ? `Ticket #${id} manually verified on-site.`
                    : status === 'not_confirmed'
                        ? `Manual site verification reverted on ticket #${id}.`
                        : `Ticket #${id} marked off-site.`
            );
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to update site verification');
        }
    };

    const handleRequestLocationCheck = async (id: number) => {
        try {
            const res = await api<{ sent: boolean; message: string }>(`/api/worklog/${id}/request-location-check`, {
                method: 'POST',
            });
            if (res.sent) {
                toast.success(res.message);
            } else {
                toast.info(res.message);
            }
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : 'Failed to request GPS check');
        }
    };

    const getEditFields = (): EditField[] => {
        if (!editingBucket) return [];

        const matchingGoals = siteGoals.filter(
            (g) => !editingBucket.project_id || g.project_id === editingBucket.project_id,
        );

        return [
            {
                name: 'projectId',
                label: 'Project',
                type: 'select',
                value: editingBucket.project_id,
                options: projects.map(p => ({ value: p.id, label: p.name })),
            },
            {
                name: 'goalId',
                label: 'Site Ask (Goal)',
                type: 'select',
                value: editingBucket.goal_id ?? '',
                options: [
                    { value: '', label: 'None (General / Unplanned Work)' },
                    ...matchingGoals.map((g) => ({ value: g.id, label: g.title })),
                ],
            },
            {
                name: 'summary',
                label: 'Work Summary',
                type: 'text',
                value: editingBucket.summary ?? editingBucket.raw_text ?? '',
            },
            {
                name: 'hours',
                label: 'Logged Hours',
                type: 'number',
                value: editingBucket.hours ?? '',
            },
            {
                name: 'status',
                label: 'Status Override',
                type: 'select',
                value: editingBucket.status,
                options: [
                    { value: 'submitted', label: 'Submitted (Approve & Sync Timesheet)' },
                    { value: 'pending_review', label: 'Pending Review' },
                    { value: 'pending_processing', label: 'Pending Processing' },
                    { value: 'draft_hours_pending', label: 'Draft — Awaiting Hours' },
                    { value: 'draft_project', label: 'Draft — Awaiting Project' },
                    { value: 'rejected', label: 'Rejected (Discard)' },
                ],
            },
        ];
    };

    const openCreatePacketModal = () => {
        if (!selectedTickets.length) return;
        setPacketTitle(`CO Packet - ${new Date().toLocaleDateString()}`);
        setShowPacketModal(true);
    };

    const handleCreatePacket = async (e: React.FormEvent) => {
        e.preventDefault();
        const title = packetTitle.trim();
        if (!selectedTickets.length || !title) return;
        setCreatingPacket(true);

        try {
            const data = await api<PacketResponse>('/api/copackets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title,
                    bucketIds: selectedTickets
                })
            });
            try {
                await api(`/api/copackets/${data.packet.id}/generate`, { method: 'POST' });
            } catch (e) {
                console.error('PDF gen failed');
            }
            toast.success('Packet created successfully.');
            setShowPacketModal(false);
            setPacketTitle('');
            setSelectionMode(false);
            setSelectedTickets([]);
            fetchBuckets();
        } catch (e) {
            console.error('Error creating CO Packet', e);
            toast.error(e instanceof Error && e.message ? e.message : 'Failed to create CO Packet');
        } finally {
            setCreatingPacket(false);
        }
    };

    const getStatusColors = (status: string) => {
        switch (status?.toLowerCase()) {
            case 'open':
                return 'bg-primary-600 text-white font-bold border-primary-700';
            case 'submitted':
                return 'bg-emerald-100 text-emerald-900 font-bold border-emerald-200';
            case 'pending_review':
            case 'pending_processing':
            case 'processing':
            case 'draft_hours_pending':
            case 'draft_project':
                return 'bg-accent-100 text-accent-950 font-bold border-accent-300';
            case 'rejected':
                return 'bg-rose-600 text-white font-bold border-rose-700 shadow-sm';
            default:
                return 'bg-slate-700 text-white font-bold border-slate-800 shadow-sm';
        }
    };

    const formatDate = (dateString: string) => {
        if (!dateString) return 'N/A';
        const date = new Date(dateString);
        if (isNaN(date.getTime())) return 'N/A';
        return date.toLocaleString('en-US', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    };

    const selectedBucket = buckets.find(b => b.id === selectedBucketId) || null;
    const selectedIndex = selectedBucket ? buckets.findIndex(b => b.id === selectedBucket.id) : -1;
    const hasPrevBucket = selectedIndex > 0;
    const hasNextBucket = selectedIndex >= 0 && selectedIndex < buckets.length - 1;

    const [isDesktop, setIsDesktop] = useState<boolean>(() =>
        typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true
    );

    useEffect(() => {
        if (typeof window === 'undefined') return;
        const mq = window.matchMedia('(min-width: 1024px)');
        const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
        setIsDesktop(mq.matches);
        mq.addEventListener('change', onChange);
        return () => mq.removeEventListener('change', onChange);
    }, []);

    const updateSeamArrow = useCallback(() => {
        if (!selectedBucketId || !isDesktop) {
            setSeamTriangle(null);
            return;
        }
        const container = splitContainerRef.current;
        const scrollEl = listScrollRef.current;
        const rightPane = rightPaneRef.current;
        const cardEl = selectedCardRef.current;
        if (!container || !scrollEl || !rightPane || !cardEl) {
            setSeamTriangle(null);
            return;
        }
        const containerRect = container.getBoundingClientRect();
        const scrollRect = scrollEl.getBoundingClientRect();
        const rightPaneRect = rightPane.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();
        const gapWidth = Math.round(rightPaneRect.left - cardRect.right);
        if (gapWidth < 6) {
            setSeamTriangle(null);
            return;
        }
        if (cardRect.bottom <= scrollRect.top || cardRect.top >= scrollRect.bottom) {
            setSeamTriangle(null);
            return;
        }
        setSeamTriangle({
            clipTop: Math.round(scrollRect.top - containerRect.top),
            clipHeight: Math.round(scrollRect.height),
            offsetY: Math.round(cardRect.top - scrollRect.top),
            width: gapWidth + 2,
            height: Math.round(cardRect.height),
        });
    }, [selectedBucketId]);

    useLayoutEffect(() => {
        updateSeamArrow();
        const raf = window.requestAnimationFrame(updateSeamArrow);
        window.addEventListener('resize', updateSeamArrow);
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSeamArrow) : null;
        if (observer) {
            if (splitContainerRef.current) observer.observe(splitContainerRef.current);
            if (listScrollRef.current) observer.observe(listScrollRef.current);
            if (rightPaneRef.current) observer.observe(rightPaneRef.current);
            if (selectedCardRef.current) observer.observe(selectedCardRef.current);
        }
        return () => {
            window.cancelAnimationFrame(raf);
            window.removeEventListener('resize', updateSeamArrow);
            observer?.disconnect();
        };
    }, [buckets, selectedBucketId, isDesktop, updateSeamArrow]);

    if (loading) {
        return (
            <Layout>
                <div className="flex items-center justify-center h-64">
                    <div role="status" className="text-slate-600 font-medium flex items-center gap-2">
                        <RotateCw className="w-5 h-5 animate-spin text-primary-600" />
                        Loading work entries...
                    </div>
                </div>
            </Layout>
        );
    }

    return (
        <Layout>
            <div className="flex flex-1 flex-col w-full space-y-4 xl:min-h-0 xl:overflow-hidden">
                {/* 1. Page Header & Actions */}
                <PageHeader
                    className="flex-shrink-0"
                    icon={ClipboardList}
                    title="Work logs"
                    subtitle="Capture, verify, and classify inbound field tickets."
                    actions={
                        <>
                            <button
                                type="button"
                                onClick={fetchBuckets}
                                disabled={refreshing}
                                className="btn-secondary btn-sm"
                                style={refreshing ? { cursor: 'wait' } : {}}
                                title="Refresh work logs"
                            >
                                <RotateCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                                <span>{refreshing ? 'Loading...' : 'Refresh'}</span>
                            </button>

                            {selectionMode ? (
                                <>
                                    <button 
                                        type="button"
                                        className="btn-secondary btn-sm" 
                                        onClick={() => { setSelectionMode(false); setSelectedTickets([]); }}
                                    >
                                        Cancel
                                    </button>
                                    <button 
                                        type="button"
                                        className="btn-primary btn-sm" 
                                        disabled={selectedTickets.length === 0 || creatingPacket} 
                                        onClick={openCreatePacketModal}
                                    >
                                        <CheckSquare className="w-3.5 h-3.5" />
                                        {creatingPacket ? 'Creating...' : `Create CO Packet (${selectedTickets.length})`}
                                    </button>
                                </>
                            ) : (
                                <button 
                                    type="button"
                                    className="btn-primary btn-sm" 
                                    onClick={() => setSelectionMode(true)}
                                >
                                    <PlusCircle className="w-3.5 h-3.5" />
                                    Select for CO Packet
                                </button>
                            )}
                        </>
                    }
                />

                {/* Compact 1-Row Search & Filters */}
                <div className="bg-white rounded-xl p-2 px-3 flex-shrink-0 shadow-sm border border-slate-200">
                    <div className="flex w-full flex-wrap items-center gap-2">
                        {/* Search field */}
                        <div className="relative flex-1 min-w-[200px]">
                            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                            <input
                                type="text"
                                aria-label="Search work logs"
                                placeholder="Search worker, project, notes..."
                                value={searchInput}
                                onChange={(e) => setSearchInput(e.target.value)}
                                className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm outline-none focus:border-primary-500 focus:bg-white focus:ring-1 focus:ring-primary-500"
                            />
                        </div>

                        {/* Primary filters: Status & Project */}
                        <select
                            aria-label="Work log status"
                            value={statusFilter}
                            onChange={(e) => updateListParam('status', e.target.value, 'all')}
                            className="input-field w-auto min-w-[135px] px-2.5 text-sm h-9 py-1"
                        >
                            <option value="all">All Statuses</option>
                            <option value="flagged">Needs Review</option>
                            <option value="pending_processing">Pending Processing</option>
                            <option value="draft_hours_pending">Draft (Missing Hours)</option>
                            <option value="draft_project">Draft (Missing Project)</option>
                            <option value="open">Open</option>
                            <option value="pending_review">Pending Review</option>
                            <option value="submitted">Submitted</option>
                            <option value="rejected">Rejected</option>
                        </select>

                        <select
                            aria-label="Site"
                            value={projectFilter}
                            onChange={(e) => updateListParam('project', e.target.value, 'all')}
                            className="input-field w-auto max-w-[190px] truncate px-2.5 text-sm h-9 py-1"
                        >
                            <option value="all">All Projects</option>
                            {projects.map(p => (
                                <option key={p.id} value={p.id}>{p.name}</option>
                            ))}
                        </select>

                        {/* More Filters Toggle */}
                        {(() => {
                            const extraCount = [
                                sortCombined !== 'created_at:desc',
                                changeFilter !== 'all',
                                locationFilter !== 'all',
                                goalFilter !== 'all',
                            ].filter(Boolean).length;
                            return (
                                <button
                                    type="button"
                                    onClick={() => setShowMoreFilters((v) => !v)}
                                    className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-md border text-sm font-medium transition-colors cursor-pointer ${
                                        showMoreFilters || extraCount > 0
                                            ? 'bg-primary-50 border-primary-300 text-primary-800'
                                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                    }`}
                                >
                                    <SlidersHorizontal className="w-3.5 h-3.5" />
                                    <span>Filters</span>
                                    {extraCount > 0 && (
                                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-primary-600 text-white text-[11px] font-bold">
                                            {extraCount}
                                        </span>
                                    )}
                                </button>
                            );
                        })()}

                        <span className="text-xs font-medium text-slate-500 ml-auto hidden sm:inline whitespace-nowrap">
                            {total} {total === 1 ? 'log' : 'logs'}
                        </span>
                    </div>

                    {showMoreFilters && (
                        <div className="mt-2 pt-2 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-4 gap-2">
                            <select
                                aria-label="Sort work logs"
                                value={sortCombined}
                                onChange={(e) => updateListParam('sort', e.target.value, 'created_at:desc')}
                                className="input-field min-w-0 px-2.5 text-sm h-9 py-1"
                            >
                                <option value="created_at:desc">Sort: Newest First</option>
                                <option value="created_at:asc">Sort: Oldest First</option>
                                <option value="updated_at:desc">Sort: Recently Updated</option>
                                <option value="hours:desc">Sort: Highest Hours</option>
                            </select>

                            <select
                                aria-label="Extra work flag"
                                value={changeFilter}
                                onChange={(e) => updateListParam('change', e.target.value, 'all')}
                                className="input-field min-w-0 px-2.5 text-sm h-9 py-1"
                            >
                                <option value="all">All Flags</option>
                                <option value="true">Possible extra work</option>
                                <option value="false">No extra work flag</option>
                            </select>

                            <select
                                aria-label="Site check status"
                                value={locationFilter}
                                onChange={(e) => updateListParam('location', e.target.value, 'all')}
                                className="input-field min-w-0 px-2.5 text-sm h-9 py-1"
                            >
                                <option value="all">All Site Checks</option>
                                <option value="confirmed">Site Confirmed</option>
                                <option value="off_site">Off-Site</option>
                                <option value="not_confirmed">Not Confirmed</option>
                            </select>

                            <select
                                aria-label="Site ask"
                                value={goalFilter}
                                onChange={(e) => updateListParam('goalId', e.target.value, 'all')}
                                className="input-field min-w-0 truncate px-2.5 text-sm h-9 py-1"
                            >
                                <option value="all">All Site Asks</option>
                                <option value="linked">Linked to Ask</option>
                                <option value="unlinked">Other / Unplanned</option>
                                {siteGoals.map((g) => (
                                    <option key={g.id} value={String(g.id)}>
                                        🎯 {g.title}
                                    </option>
                                ))}
                            </select>
                        </div>
                    )}
                </div>

                {loadError && <p role="alert" className="mb-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-900">{loadError}</p>}
                <div
                    ref={splitContainerRef}
                    className="flex-1 min-h-0 flex flex-col lg:flex-row items-stretch overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"
                >
                    
                    {/* Left Pane: Dynamic Responsive Card List (zero horizontal scroll) */}
                    <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-slate-100/70 overflow-hidden">
                        <div
                            ref={listScrollRef}
                            onScroll={updateSeamArrow}
                            className={`flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-2.5 sm:p-3 ${selectedBucket ? 'lg:pr-6' : ''}`}
                        >
                            {buckets.length > 0 ? (
                                <div
                                    className={
                                        selectedBucket
                                            ? 'flex flex-col gap-2'
                                            : 'grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,420px),1fr))]'
                                    }
                                >
                                    {buckets.map((bucket) => {
                                        const isSelected = selectedBucketId === bucket.id;
                                        const isDimmed = Boolean(selectedBucket) && !isSelected;
                                        const isChecked = selectedTickets.includes(bucket.id);
                                        const dateStr = formatDate(bucket.created_at);
                                        const ticketCode = formatTicketCode(bucket.node_name, bucket.id);
                                        const imageCount = countMediaItems(bucket.image_urls);
                                        const audioCount = countMediaItems(bucket.audio_urls);
                                        const goalBadgeColors =
                                            bucket.goal_signal === 'completed'
                                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                                : bucket.goal_signal === 'blocked'
                                                ? 'bg-amber-50 text-amber-900 border-amber-200'
                                                : 'bg-slate-100 text-slate-700 border-slate-200';

                                        return (
                                            <div key={bucket.id} className="min-w-0 flex flex-col">
                                                <article
                                                    ref={isSelected ? (el) => { selectedCardRef.current = el; } : undefined}
                                                    role="button"
                                                    tabIndex={0}
                                                    aria-pressed={isSelected}
                                                    onClick={() => setSelectedBucketId(bucket.id)}
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter' || e.key === ' ') {
                                                            e.preventDefault();
                                                            setSelectedBucketId(bucket.id);
                                                        }
                                                    }}
                                                    className={`group rounded-xl border p-3 sm:px-3.5 sm:py-3 transition-all cursor-pointer flex flex-col justify-between gap-1.5 min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${
                                                        isSelected
                                                            ? `bg-primary-100 border-2 border-primary-500 border-l-4 border-l-primary-600 shadow-sm ${
                                                                  isDesktop
                                                                      ? 'lg:rounded-r-none lg:border-r-0'
                                                                      : 'rounded-b-none border-b-0'
                                                              }`
                                                            : `${isDimmed ? 'opacity-65 hover:opacity-100 bg-white/80 hover:bg-white' : 'bg-white'} ${
                                                                bucket.is_flagged
                                                                    ? 'border-slate-200 border-l-4 border-l-rose-400 hover:border-slate-300'
                                                                    : 'border-slate-200/90 hover:border-slate-300 hover:shadow-xs'
                                                            }`
                                                    }`}
                                                >
                                                {/* Top Row: Worker + Ticket Code | Hours + Status */}
                                                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                                                    <div className="flex items-center gap-2 min-w-0 flex-1">
                                                        {selectionMode && (
                                                            <div
                                                                onClick={(e) => e.stopPropagation()}
                                                                onKeyDown={(e) => e.stopPropagation()}
                                                                className="flex items-center flex-shrink-0"
                                                            >
                                                                <input
                                                                    type="checkbox"
                                                                    aria-label={`Select ${ticketCode}`}
                                                                    checked={isChecked}
                                                                    onChange={() =>
                                                                        setSelectedTickets(prev =>
                                                                            prev.includes(bucket.id)
                                                                                ? prev.filter(id => id !== bucket.id)
                                                                                : [...prev, bucket.id]
                                                                        )
                                                                    }
                                                                    className="w-4 h-4 text-primary-600 rounded border-slate-300 focus:ring-primary-500 cursor-pointer"
                                                                />
                                                            </div>
                                                        )}

                                                        <span className="truncate text-base font-bold text-slate-900 min-w-0">
                                                            {bucket.member_name || 'Unknown'}
                                                        </span>

                                                        <span
                                                            className={`font-mono text-xs font-semibold flex-shrink-0 ${
                                                                isSelected ? 'text-primary-700' : 'text-slate-400'
                                                            }`}
                                                        >
                                                            {ticketCode}
                                                        </span>
                                                    </div>

                                                    <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
                                                        <span
                                                            className={`text-sm font-extrabold whitespace-nowrap tabular-nums ${
                                                                bucket.hours !== null ? 'text-slate-900' : 'text-amber-700'
                                                            }`}
                                                        >
                                                            {bucket.hours !== null ? `${Number(bucket.hours).toFixed(bucket.hours % 1 === 0 ? 1 : 2)} h` : 'No hrs'}
                                                        </span>

                                                        <span className={`px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide border whitespace-nowrap ${getStatusColors(bucket.status)}`}>
                                                            {bucket.status.replace(/_/g, ' ')}
                                                        </span>

                                                        {!isSelected && (
                                                            <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-slate-500 transition-colors flex-shrink-0" aria-hidden="true" />
                                                        )}
                                                    </div>
                                                </div>

                                                {/* Middle Row: Work Summary / Raw Task */}
                                                <div className="min-w-0">
                                                    <p
                                                        className="text-[15px] font-medium text-slate-800 leading-snug line-clamp-2 break-words"
                                                        title={bucket.summary || bucket.raw_text || ''}
                                                    >
                                                        {bucket.summary || bucket.raw_text || 'No work description provided'}
                                                    </p>
                                                </div>

                                                {/* Bottom Row: Site + Timestamp + Exception/Signal Chips Only */}
                                                <div className="pt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-w-0">
                                                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 text-xs text-slate-500">
                                                        <span className="inline-flex items-center gap-1 font-semibold text-slate-700 min-w-0 max-w-full">
                                                            <Building2 className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                                                            <span className="truncate">{bucket.project_name || 'No Project'}</span>
                                                        </span>
                                                        <span className="text-slate-300 select-none" aria-hidden="true">·</span>
                                                        <span className="whitespace-nowrap">{dateStr}</span>
                                                    </div>

                                                    <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                                                        {bucket.goal_title && (
                                                            <span
                                                                className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border max-w-full truncate ${goalBadgeColors}`}
                                                                title={bucket.goal_title}
                                                            >
                                                                <span className="flex-shrink-0">
                                                                    {bucket.goal_signal === 'completed' ? '✅' : bucket.goal_signal === 'blocked' ? '⚠️' : '🎯'}
                                                                </span>
                                                                <span className="truncate max-w-[200px]">{bucket.goal_title}</span>
                                                            </span>
                                                        )}

                                                        {bucket.location_status === 'confirmed' && bucket.location_source === 'direct' && (
                                                            <span className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-semibold rounded bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap">
                                                                On-site
                                                            </span>
                                                        )}
                                                        {bucket.location_status === 'confirmed' && bucket.location_source === 'manual_override' && (
                                                            <span
                                                                className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-semibold rounded bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap"
                                                                title={bucket.location_override_note || 'Manually verified by manager'}
                                                            >
                                                                Verified
                                                            </span>
                                                        )}
                                                        {bucket.location_status === 'off_site' && (
                                                            <span className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-bold rounded bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap">
                                                                Off-site
                                                            </span>
                                                        )}

                                                        {bucket.is_flagged && (
                                                            <span
                                                                className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-rose-50 text-rose-800 text-[11px] font-bold border border-rose-200 whitespace-nowrap"
                                                                title={bucket.flag_reason || 'Photo/text mismatch flagged for review'}
                                                            >
                                                                ⚠️ {bucket.flag_type === 'media_mismatch' ? 'Photo' : 'Flag'}
                                                            </span>
                                                        )}
                                                        {bucket.potential_change && (
                                                            <span
                                                                className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-amber-50 text-amber-900 text-[11px] font-bold border border-amber-300 whitespace-nowrap"
                                                                title="Flagged Potential Change"
                                                            >
                                                                CO
                                                            </span>
                                                        )}

                                                        {imageCount > 0 && (
                                                            <span
                                                                className="inline-flex items-center gap-0.5 text-slate-400 text-xs font-medium whitespace-nowrap"
                                                                title={`${imageCount} photo${imageCount === 1 ? '' : 's'} attached`}
                                                            >
                                                                <ImageIcon className="w-3.5 h-3.5" />
                                                                {imageCount}
                                                            </span>
                                                        )}
                                                        {audioCount > 0 && (
                                                            <span
                                                                className="inline-flex items-center gap-0.5 text-slate-400 text-xs font-medium whitespace-nowrap"
                                                                title={`${audioCount} voice note${audioCount === 1 ? '' : 's'} attached`}
                                                            >
                                                                <Mic className="w-3.5 h-3.5" />
                                                                {audioCount}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            </article>

                                            {/* Mobile Inline Detail Panel directly under the selected row */}
                                            {isSelected && !isDesktop && (
                                                <div className="rounded-b-xl border-2 border-t border-primary-500 border-t-primary-200 bg-white overflow-hidden shadow-sm">
                                                    <TicketDrawer
                                                        bucket={bucket}
                                                        isOpen={true}
                                                        inline={true}
                                                        onClose={() => setSelectedBucketId(null)}
                                                        onEdit={() => handleEdit(bucket)}
                                                        onSubmit={() => handleSubmit(bucket.id)}
                                                        onReject={() => handleReject(bucket.id)}
                                                        onToggleChange={() => handleTogglePotentialChange(bucket.id, bucket.potential_change)}
                                                        onUpdateHours={(hours) => handleUpdateHours(bucket.id, hours)}
                                                        onOverrideLocation={(status, note) => handleOverrideLocation(bucket.id, status, note)}
                                                        onRequestLocationCheck={() => handleRequestLocationCheck(bucket.id)}
                                                        hasPrev={hasPrevBucket}
                                                        hasNext={hasNextBucket}
                                                        onPrev={hasPrevBucket ? () => setSelectedBucketId(buckets[selectedIndex - 1].id) : undefined}
                                                        onNext={hasNextBucket ? () => setSelectedBucketId(buckets[selectedIndex + 1].id) : undefined}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                !loadError && (
                                    <div className="p-10 text-center text-slate-500 bg-white rounded-xl border border-slate-200">
                                        <p className="text-base font-semibold text-slate-700">No work entries found.</p>
                                        <p className="text-sm text-slate-500 mt-1">Try adjusting your filters or search query.</p>
                                    </div>
                                )
                            )}
                        </div>

                        {/* Pagination Bar */}
                        {totalPages > 1 && (
                            <div className="flex-shrink-0 border-t border-slate-200 bg-white px-3.5 py-2.5 flex flex-wrap justify-between items-center gap-2 z-10 text-sm">
                                <span className="text-slate-600 font-medium">
                                    Showing {buckets.length} of {total} entries
                                </span>
                                <div className="flex items-center gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => setPageParam(Math.max(1, page - 1))}
                                        disabled={page === 1}
                                        className="btn-secondary btn-sm"
                                    >
                                        <SquareChevronLeft className="w-4 h-4" />
                                        Prev
                                    </button>
                                    <span className="px-2 py-1 text-sm font-bold text-slate-700">
                                        {page} / {totalPages}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => setPageParam(Math.min(totalPages, page + 1))}
                                        disabled={page === totalPages}
                                        className="btn-secondary btn-sm"
                                    >
                                        Next
                                        <SquareChevronRight className="w-4 h-4" />
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Desktop Right Pane (45% width): Docked Detail Panel with Full-Height Triangular Seam Pointer */}
                    {selectedBucket && isDesktop && (
                        <div
                            ref={rightPaneRef}
                            className="relative hidden lg:flex lg:w-[45%] lg:min-w-[360px] flex-shrink-0 flex-col min-h-0 lg:h-full"
                        >
                            {seamTriangle && (
                                <div
                                    aria-hidden="true"
                                    style={{
                                        top: `${seamTriangle.clipTop}px`,
                                        height: `${seamTriangle.clipHeight}px`,
                                        left: `${-(seamTriangle.width - 1)}px`,
                                        width: `${seamTriangle.width}px`,
                                    }}
                                    className="hidden lg:block absolute z-30 pointer-events-none overflow-hidden"
                                >
                                    <svg
                                        width={seamTriangle.width}
                                        height={seamTriangle.height}
                                        viewBox={`0 0 ${seamTriangle.width} ${seamTriangle.height}`}
                                        style={{ top: `${seamTriangle.offsetY}px` }}
                                        className="absolute left-0 block overflow-visible"
                                    >
                                        <polygon
                                            points={`0,1 ${seamTriangle.width - 1},${seamTriangle.height / 2} 0,${seamTriangle.height - 1}`}
                                            fill="#E0EDFF"
                                        />
                                        <polyline
                                            points={`0,1 ${seamTriangle.width - 1},${seamTriangle.height / 2} 0,${seamTriangle.height - 1}`}
                                            fill="none"
                                            stroke="#3478F6"
                                            strokeWidth="2"
                                            strokeLinejoin="round"
                                        />
                                    </svg>
                                </div>
                            )}
                            <TicketDrawer
                                bucket={selectedBucket}
                                isOpen={true}
                                onClose={() => setSelectedBucketId(null)}
                                onEdit={() => handleEdit(selectedBucket)}
                                onSubmit={() => handleSubmit(selectedBucket.id)}
                                onReject={() => handleReject(selectedBucket.id)}
                                onToggleChange={() => handleTogglePotentialChange(selectedBucket.id, selectedBucket.potential_change)}
                                onUpdateHours={(hours) => handleUpdateHours(selectedBucket.id, hours)}
                                onOverrideLocation={(status, note) => handleOverrideLocation(selectedBucket.id, status, note)}
                                onRequestLocationCheck={() => handleRequestLocationCheck(selectedBucket.id)}
                                hasPrev={hasPrevBucket}
                                hasNext={hasNextBucket}
                                onPrev={hasPrevBucket ? () => setSelectedBucketId(buckets[selectedIndex - 1].id) : undefined}
                                onNext={hasNextBucket ? () => setSelectedBucketId(buckets[selectedIndex + 1].id) : undefined}
                            />
                        </div>
                    )}
                </div>
            </div>

            <EditModal
                isOpen={!!editingBucket}
                title={`Edit Ticket #${editingBucket?.id}`}
                fields={getEditFields()}
                onSave={handleSave}
                onClose={() => setEditingBucket(null)}
            />

            {showPacketModal && (
                <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="packet-modal-title">
                    <form onSubmit={handleCreatePacket} className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-6 space-y-4">
                        <h2 id="packet-modal-title" className="text-lg font-semibold text-primary-950">Create CO Packet</h2>
                        <div>
                            <label htmlFor="co-packet-title" className="block text-sm font-medium text-slate-700 mb-1">
                                Packet title ({selectedTickets.length} {selectedTickets.length === 1 ? 'ticket' : 'tickets'} selected)
                            </label>
                            <input
                                id="co-packet-title"
                                type="text"
                                className="input-field"
                                value={packetTitle}
                                onChange={(e) => setPacketTitle(e.target.value)}
                                required
                                autoFocus
                            />
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <button
                                type="button"
                                className="btn-secondary btn-sm"
                                disabled={creatingPacket}
                                onClick={() => setShowPacketModal(false)}
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                className="btn-primary btn-sm"
                                disabled={creatingPacket || !packetTitle.trim()}
                            >
                                {creatingPacket ? 'Creating...' : 'Create Packet'}
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </Layout>
    );
}
