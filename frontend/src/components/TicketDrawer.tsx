import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
    X,
    Check,
    AlertTriangle,
    Pencil,
    MessageSquare,
    Layers,
    User,
    Sparkles,
    FileText,
    Image as ImageIcon,
    Mic,
    Maximize2,
    ChevronLeft,
    ChevronRight,
    Volume2,
    Copy,
    MapPin,
    Clock,
    Send,
    ShieldCheck,
    RotateCcw,
    ArrowUpRight,
    Building2,
} from 'lucide-react';
import { AudioPlayerChip } from './AudioPlayerChip';
import { ImageLightbox } from './ImageLightbox';

export interface ConversationMessage {
    role: 'user' | 'assistant';
    content: string;
    media?: string[];
    timestamp?: string;
}

export interface Bucket {
    id: number;
    member_id: number;
    member_name: string;
    member_phone: string;
    project_id: number;
    project_name: string;
    node_name: string;
    status: string;
    raw_text: string;
    summary: string | null;
    image_urls: string | null;
    audio_urls: string | null;
    transcripts: string | null;
    conversation_history: ConversationMessage[] | null;
    clarity_score: number | null;
    notes: string | null;
    potential_change: boolean | null;
    hours: number | null;
    created_at: string;
    updated_at?: string;
    node_rate?: number;
    worker_rate?: number;
    worker_role?: string;
    base_rate?: number;
    is_flagged?: boolean;
    flag_type?: string | null;
    flag_reason?: string | null;
    reviewed_by?: number | null;
    reviewed_at?: string | null;
    type?: string;
    wa_sent_timestamp?: string;
    wa_received_timestamp?: string;
    latitude?: number | null;
    longitude?: number | null;
    location_status?: 'confirmed' | 'not_confirmed' | 'off_site' | string | null;
    location_source?: 'direct' | 'inherited' | string | null;
    location_accuracy_m?: number | null;
    location_distance_m?: number | null;
    location_captured_at?: string | null;
    location_inherited_from_bucket_id?: number | null;
    location_override_by?: number | null;
    location_override_by_name?: string | null;
    location_override_note?: string | null;
    goal_id?: number | null;
    goal_signal?: 'progress' | 'completed' | 'blocked' | string | null;
    goal_match_source?: string | null;
    goal_title?: string | null;
}

interface TicketDrawerProps {
    bucket: Bucket | null;
    isOpen: boolean;
    onClose: () => void;
    onEdit: () => void;
    onSubmit: () => void;
    onReject: () => void;
    onToggleChange: () => void;
    onUpdateHours?: (hours: number | null) => void;
    onOverrideLocation?: (status: 'confirmed' | 'off_site' | 'not_confirmed', note?: string) => Promise<void>;
    onRequestLocationCheck?: () => Promise<void>;
    hasPrev?: boolean;
    hasNext?: boolean;
    onPrev?: () => void;
    onNext?: () => void;
}

const formatTicketCode = (nodeName?: string, id?: number) => {
    if (!id) return '#-';
    const prefix = (nodeName ? nodeName.substring(0, 3).toUpperCase() : 'ACE');
    return `${prefix}-${10000 + id}`;
};

export function TicketDrawer({
    bucket,
    isOpen,
    onClose,
    onEdit,
    onSubmit,
    onReject,
    onToggleChange,
    onUpdateHours,
    onOverrideLocation,
    onRequestLocationCheck,
    hasPrev = false,
    hasNext = false,
    onPrev,
    onNext,
}: TicketDrawerProps) {
    const location = useLocation();
    const [activeTab, setActiveTab] = useState<'whatsapp' | 'data'>('whatsapp');
    const [lightboxOpen, setLightboxOpen] = useState(false);
    const [lightboxIndex, setLightboxIndex] = useState(0);
    const [mediaSliderIndex, setMediaSliderIndex] = useState(0);
    const [copiedTranscript, setCopiedTranscript] = useState(false);
    const [showManualForm, setShowManualForm] = useState(false);
    const [overrideNote, setOverrideNote] = useState('');
    const [locationBusy, setLocationBusy] = useState(false);

    useEffect(() => {
        setMediaSliderIndex(0);
        setLightboxOpen(false);
        setLightboxIndex(0);
        setShowManualForm(false);
        setOverrideNote('');
    }, [bucket?.id]);

    // Parse image URLs safely
    const parsedImages: string[] = useMemo(() => {
        if (!bucket?.image_urls) return [];
        try {
            const parsed = JSON.parse(bucket.image_urls);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }, [bucket?.image_urls]);

    // Parse audio URLs safely
    const parsedAudio: string[] = useMemo(() => {
        if (!bucket?.audio_urls) return [];
        try {
            const parsed = JSON.parse(bucket.audio_urls);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }, [bucket?.audio_urls]);

    // Parse transcripts safely
    const parsedTranscripts: string[] = useMemo(() => {
        if (!bucket?.transcripts) return [];
        try {
            const parsed = JSON.parse(bucket.transcripts);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }, [bucket?.transcripts]);

    // Aggregate all media (images and audio) for slider
    const allMedia = useMemo(() => {
        const items: Array<{ type: 'image' | 'audio'; url: string; imageIndex?: number; audioIndex?: number }> = [];
        parsedImages.forEach((url, i) => items.push({ type: 'image', url, imageIndex: i }));
        parsedAudio.forEach((url, i) => items.push({ type: 'audio', url, audioIndex: i }));
        return items;
    }, [parsedImages, parsedAudio]);

    if (!isOpen || !bucket) return null;

    const getStatusColor = (status: string) => {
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

    const formatDate = (dateString?: string) => {
        if (!dateString) return 'N/A';
        const date = new Date(dateString);
        if (isNaN(date.getTime())) return 'N/A';
        return date.toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    };

    const formatTimeOnly = (dateString?: string) => {
        if (!dateString) return '';
        const date = new Date(dateString);
        if (isNaN(date.getTime())) return '';
        return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    };

    const getTimeIntegrity = () => {
        if (!bucket.wa_sent_timestamp || !bucket.wa_received_timestamp) {
            return { label: 'Verified', color: 'text-emerald-800 bg-emerald-100 border-emerald-300 font-bold' };
        }
        const sent = new Date(bucket.wa_sent_timestamp).getTime();
        const received = new Date(bucket.wa_received_timestamp).getTime();
        const diffHours = Math.abs(received - sent) / (1000 * 60 * 60);

        if (diffHours > 24) return { label: 'Delayed (>24h)', color: 'text-rose-800 bg-rose-100 border-rose-300 font-bold' };
        if (diffHours > 4) return { label: 'Delayed (>4h)', color: 'text-amber-900 bg-amber-100 border-amber-300 font-bold' };
        return { label: 'Verified', color: 'text-emerald-800 bg-emerald-100 border-emerald-300 font-bold' };
    };

    const formatDistance = (meters?: number | null) => {
        if (meters === null || meters === undefined || !Number.isFinite(meters)) return '';
        if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
        return `${Math.round(meters)}m`;
    };

    const getLocationDisplay = () => {
        const status = bucket.location_status || 'not_confirmed';
        const captured = bucket.location_captured_at ? formatTimeOnly(bucket.location_captured_at) : '';
        const dist = formatDistance(bucket.location_distance_m);

        if (bucket.location_source === 'manual_override') {
            const by = bucket.location_override_by_name ? ` by ${bucket.location_override_by_name}` : '';
            const note = bucket.location_override_note ? ` — ${bucket.location_override_note}` : '';
            if (status === 'confirmed') {
                return {
                    badge: 'Manager verified',
                    detail: `Manually verified on-site${by}${captured ? ` at ${captured}` : ''}${note}`,
                    pillClass: 'bg-primary-100 text-primary-900 border-primary-300',
                };
            }
            if (status === 'off_site') {
                return {
                    badge: 'Off-site (Manual)',
                    detail: `Manually marked off-site${by}${captured ? ` at ${captured}` : ''}${note}`,
                    pillClass: 'bg-amber-100 text-amber-950 border-amber-300',
                };
            }
        }
        if (status === 'confirmed' && bucket.location_source === 'inherited') {
            const origin = bucket.location_inherited_from_bucket_id ? ` from #${bucket.location_inherited_from_bucket_id}` : '';
            return {
                badge: 'Prior job check',
                detail: `Prior job site check${captured ? ` at ${captured}` : ''}${origin}`,
                pillClass: 'bg-primary-50 text-primary-800 border-primary-200',
            };
        }
        if (status === 'confirmed') {
            return {
                badge: 'Site confirmed',
                detail: `Device location checked${captured ? ` at ${captured}` : ''}${dist ? ` (${dist} from site)` : ''}`,
                pillClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
            };
        }
        if (status === 'off_site') {
            return {
                badge: 'Off-site',
                detail: `Device reported off-site${captured ? ` at ${captured}` : ''}${dist ? ` (${dist} away)` : ''}`,
                pillClass: 'bg-amber-100 text-amber-950 border-amber-300',
            };
        }
        return {
            badge: 'Not confirmed',
            detail: 'Location not confirmed',
            pillClass: 'bg-slate-100 text-slate-700 border-slate-300',
        };
    };

    const handleManualVerify = async (status: 'confirmed' | 'off_site' | 'not_confirmed') => {
        if (!onOverrideLocation) return;
        setLocationBusy(true);
        try {
            await onOverrideLocation(status, status === 'not_confirmed' ? undefined : overrideNote);
            setShowManualForm(false);
            setOverrideNote('');
        } finally {
            setLocationBusy(false);
        }
    };

    const handleRequestCheck = async () => {
        if (!onRequestLocationCheck) return;
        setLocationBusy(true);
        try {
            await onRequestLocationCheck();
        } finally {
            setLocationBusy(false);
        }
    };

    const locationDisplay = getLocationDisplay();

    const openLightbox = (index: number) => {
        setLightboxIndex(index);
        setLightboxOpen(true);
    };

    const isStuckOrDraft = ['pending_processing', 'processing', 'draft_hours_pending', 'draft_project'].includes(bucket.status);
    const showReviewActions = ['pending_review', 'pending_processing', 'processing', 'draft_hours_pending', 'draft_project', 'open', 'flagged'].includes(bucket.status);
    const integrity = getTimeIntegrity();
    const rate = bucket.worker_rate || bucket.node_rate || 85;
    const hours = bucket.hours || 0;
    const laborCost = hours * rate;
    const billableTotal = laborCost * 1.2;

    return (
        <>
            {/* Drawer Container (Docked Right Pane) */}
            <div className="w-full flex-1 min-h-0 flex flex-col h-full bg-white border-t-2 lg:border-t-0 lg:border-l-2 border-accent-400 overflow-hidden transition-all z-10">
                
                {/* 1. Drawer Header */}
                <div className="px-4 py-3 bg-accent-50/85 border-b border-accent-200 flex-shrink-0 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono font-extrabold text-primary-950 bg-accent-500 border border-accent-600/30 px-2.5 py-0.5 rounded-md text-sm tracking-tight">
                                {formatTicketCode(bucket.node_name, bucket.id)}
                            </span>
                            <span className={`px-2.5 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide border whitespace-nowrap ${getStatusColor(bucket.status)}`}>
                                {bucket.status?.replace(/_/g, ' ')}
                            </span>
                        </div>

                        <div className="flex items-center gap-1 flex-shrink-0">
                            {(onPrev || onNext) && (
                                <div className="inline-flex items-center rounded-md border border-accent-300/80 bg-white overflow-hidden mr-1">
                                    <button
                                        type="button"
                                        onClick={onPrev}
                                        disabled={!hasPrev}
                                        className="p-1 text-slate-700 hover:bg-accent-100 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
                                        title="Previous work log"
                                        aria-label="Previous work log"
                                    >
                                        <ChevronLeft className="w-4 h-4" />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={onNext}
                                        disabled={!hasNext}
                                        className="p-1 border-l border-accent-200 text-slate-700 hover:bg-accent-100 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
                                        title="Next work log"
                                        aria-label="Next work log"
                                    >
                                        <ChevronRight className="w-4 h-4" />
                                    </button>
                                </div>
                            )}
                            <Link
                                to={`/tickets/${bucket.id}`}
                                state={{ from: `${location.pathname}${location.search}` }}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold text-primary-700 hover:bg-primary-100 transition-colors whitespace-nowrap"
                                title="Open full ticket detail page"
                            >
                                Full view
                                <ArrowUpRight className="w-3.5 h-3.5" />
                            </Link>
                            <button
                                type="button"
                                onClick={onClose}
                                className="p-1 rounded-md text-primary-800 hover:bg-primary-100 transition-colors cursor-pointer"
                                title="Close Drawer"
                                aria-label="Close Drawer"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                    </div>

                    {/* Worker · Site · Hours anchor row */}
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm min-w-0">
                        <span className="inline-flex items-center gap-1.5 font-bold text-slate-900 min-w-0">
                            <span className="w-6 h-6 rounded-full bg-primary-100 text-primary-900 text-xs font-bold inline-flex items-center justify-center flex-shrink-0">
                                {bucket.member_name
                                    ? bucket.member_name.split(' ').filter(Boolean).map(n => n[0]).join('').slice(0, 2).toUpperCase()
                                    : 'U'}
                            </span>
                            <span className="truncate">{bucket.member_name || 'Unknown'}</span>
                        </span>
                        <span className="text-accent-400 select-none" aria-hidden="true">•</span>
                        <span className="inline-flex items-center gap-1 font-semibold text-primary-900 min-w-0">
                            <Building2 className="w-3.5 h-3.5 text-primary-600 flex-shrink-0" />
                            <span className="truncate">{bucket.project_name || 'No Project'}</span>
                        </span>
                        <span className="ml-auto px-2 py-0.5 rounded-md text-xs font-extrabold whitespace-nowrap border bg-slate-900 text-white border-slate-900">
                            {bucket.hours !== null ? `${bucket.hours} h` : 'No hrs'}
                        </span>
                    </div>

                    {/* Quick Action Toolbar + Secondary Status Badges */}
                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-accent-200/80 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                            {showReviewActions && (
                                <>
                                    <button
                                        type="button"
                                        onClick={onSubmit}
                                        className="inline-flex items-center gap-1 px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md text-xs font-bold shadow-sm transition-colors cursor-pointer"
                                        title="Approve & Submit Ticket"
                                    >
                                        <Check className="w-3.5 h-3.5 stroke-[3]" />
                                        Approve & Submit
                                    </button>
                                    <button
                                        type="button"
                                        onClick={onReject}
                                        className="btn-danger-outline btn-xs"
                                        title="Reject Ticket"
                                    >
                                        <X className="w-3.5 h-3.5 stroke-[3]" />
                                        Reject
                                    </button>
                                </>
                            )}

                            <button
                                type="button"
                                onClick={onToggleChange}
                                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold border transition-colors cursor-pointer ${
                                    bucket.potential_change
                                        ? 'bg-accent-100 text-accent-950 border-accent-400 hover:bg-accent-200'
                                        : 'bg-white text-primary-900 border-primary-200 hover:bg-primary-50'
                                }`}
                                title={bucket.potential_change ? 'Remove Potential Change Flag' : 'Flag as Potential Change Order'}
                            >
                                <AlertTriangle className="w-3.5 h-3.5 text-accent-700" />
                                {bucket.potential_change ? 'Unflag' : 'Flag CO'}
                            </button>

                            <button
                                type="button"
                                onClick={onEdit}
                                className="btn-secondary btn-xs"
                                title="Edit Project & Classification"
                            >
                                <Pencil className="w-3.5 h-3.5" />
                                Edit
                            </button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                            {bucket.is_flagged && (
                                <span
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-extrabold bg-rose-100 text-rose-900 border border-rose-300 whitespace-nowrap"
                                    title={bucket.flag_reason || 'Flagged for review'}
                                >
                                    <AlertTriangle className="w-3 h-3 text-rose-700" />
                                    {bucket.flag_type === 'media_mismatch' ? 'Photo Mismatch' : 'Flagged'}
                                </span>
                            )}
                            {bucket.potential_change && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-extrabold bg-accent-100 text-accent-950 border border-accent-300 whitespace-nowrap">
                                    <AlertTriangle className="w-3 h-3 text-accent-800" />
                                    Flagged CO
                                </span>
                            )}
                            <button
                                type="button"
                                onClick={() => setActiveTab('data')}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold border cursor-pointer hover:opacity-85 transition-opacity whitespace-nowrap ${locationDisplay.pillClass}`}
                                title={`${locationDisplay.detail} — Click to view or override site check`}
                            >
                                <MapPin className="w-3 h-3" />
                                {locationDisplay.badge}
                            </button>
                            <span className="text-[11px] text-slate-600 font-semibold whitespace-nowrap">
                                {formatDate(bucket.created_at)}
                            </span>
                        </div>
                    </div>
                </div>

                {/* 2. Drawer Tab Switcher */}
                <div className="flex border-b border-accent-200/80 bg-accent-50/45 px-4 pt-1.5 flex-shrink-0">
                    <button
                        type="button"
                        onClick={() => setActiveTab('whatsapp')}
                        className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-extrabold border-b-2 transition-all cursor-pointer ${
                            activeTab === 'whatsapp'
                                ? 'border-accent-500 text-primary-950 bg-white rounded-t-md'
                                : 'border-transparent text-primary-800 hover:text-primary-950 font-semibold'
                        }`}
                    >
                        <MessageSquare className="w-3.5 h-3.5 text-primary-600" />
                        WhatsApp Context
                        {(parsedAudio.length > 0 || parsedImages.length > 0) && (
                            <span className="ml-1 px-1.5 py-0.5 bg-primary-100 text-primary-900 rounded-full text-[10px] font-bold">
                                {parsedAudio.length + parsedImages.length}
                            </span>
                        )}
                    </button>

                    <button
                        type="button"
                        onClick={() => setActiveTab('data')}
                        className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-extrabold border-b-2 transition-all cursor-pointer ${
                            activeTab === 'data'
                                ? 'border-accent-500 text-primary-950 bg-white rounded-t-md'
                                : 'border-transparent text-primary-800 hover:text-primary-950 font-semibold'
                        }`}
                    >
                        <Layers className="w-3.5 h-3.5 text-primary-600" />
                        Data & Evidence
                    </button>
                </div>

                {/* 3. Drawer Scrollable Body */}
                <div className="flex-1 min-h-0 overflow-y-auto p-3.5 bg-white space-y-3.5">

                    {/* Manual Override Banner for Pending Processing / Draft Tickets */}
                    {isStuckOrDraft && !bucket.is_flagged && (
                        <div className="p-3 bg-slate-50 border border-slate-300 rounded-xl space-y-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div>
                                    <span className="text-xs font-black uppercase tracking-wider text-slate-900 block">
                                        {bucket.status.replace(/_/g, ' ')} — Manual Override Available
                                    </span>
                                    <p className="text-xs text-slate-600 mt-0.5">
                                        Waiting on worker follow-up or processing. You can set hours/project/summary or override status now.
                                    </p>
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <button
                                        type="button"
                                        onClick={onEdit}
                                        className="btn-secondary btn-xs"
                                    >
                                        Edit / Override
                                    </button>
                                    <button
                                        type="button"
                                        onClick={onSubmit}
                                        className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer"
                                    >
                                        Approve & Submit
                                    </button>
                                    <button
                                        type="button"
                                        onClick={onReject}
                                        className="btn-danger-outline btn-xs"
                                    >
                                        Reject
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Inconsistency & Flagged Alert Card (Only while actively flagged) */}
                    {bucket.is_flagged && (
                        <div className="p-3.5 bg-amber-50/90 border-2 border-amber-300 rounded-xl shadow-sm space-y-2.5 animate-in fade-in slide-in-from-top-1 duration-150">
                            <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <div className="w-6 h-6 rounded-full bg-amber-200 flex items-center justify-center text-amber-900 flex-shrink-0">
                                        <AlertTriangle className="w-3.5 h-3.5" />
                                    </div>
                                    <div>
                                        <span className="text-xs font-black uppercase tracking-wider text-amber-950 block">
                                            Inconsistency Flagged
                                        </span>
                                        <span className="inline-block px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-200/70 text-amber-900 border border-amber-300 mt-0.5">
                                            {bucket.flag_type ? bucket.flag_type.replace(/_/g, ' ') : 'Review Required'}
                                        </span>
                                    </div>
                                </div>
                                {onSubmit && (
                                    <button
                                        type="button"
                                        onClick={onSubmit}
                                        className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded text-xs font-bold shadow-sm transition-colors flex items-center gap-1 cursor-pointer"
                                        title="Resolve Flag & Approve"
                                    >
                                        <Check className="w-3 h-3" />
                                        Resolve & Approve
                                    </button>
                                )}
                            </div>

                            <p className="text-xs text-amber-900 font-semibold leading-relaxed pl-8">
                                {bucket.flag_reason || 'AI analysis detected a discrepancy between media, voice transcript, or entered scope.'}
                            </p>

                            <div className="pt-2 border-t border-amber-200/80 flex items-center justify-between text-[11px] text-amber-800 pl-8">
                                <span>Manager Review: Verify whether to keep AI scope or adjust hours.</span>
                                <button
                                    type="button"
                                    onClick={onEdit}
                                    className="text-primary-700 font-bold hover:underline cursor-pointer"
                                >
                                    Adjust Details →
                                </button>
                            </div>
                        </div>
                    )}
                    
                    {/* TAB 1: WhatsApp Thread */}
                    {activeTab === 'whatsapp' && (
                        <div className="space-y-3">
                            {/* WhatsApp Chat Canvas */}
                            <div className="conversation-canvas rounded-xl border border-primary-200 p-3 sm:p-4 space-y-3 min-h-[320px] max-h-[500px] overflow-y-auto">
                                <div className="text-center">
                                    <span className="inline-block px-3.5 py-1 rounded-full bg-white text-xs font-bold text-primary-900 shadow-sm border border-primary-200">
                                        WhatsApp Conversation • {formatDate(bucket.created_at)}
                                    </span>
                                </div>

                                {bucket.conversation_history && Array.isArray(bucket.conversation_history) && bucket.conversation_history.length > 0 ? (
                                    bucket.conversation_history.map((msg, i) => {
                                        const isUser = msg.role === 'user';
                                        return (
                                            <div
                                                key={i}
                                                className={`flex flex-col ${isUser ? 'items-start' : 'items-end'}`}
                                            >
                                                <div
                                                    className={`max-w-[88%] rounded-2xl px-4 py-2.5 shadow-sm space-y-1.5 ${
                                                        isUser
                                                            ? 'bg-white text-slate-950 rounded-tl-sm border border-primary-200'
                                                            : 'bg-accent-100 text-slate-950 rounded-tr-sm border border-accent-300'
                                                    }`}
                                                >
                                                    {/* Sender tag */}
                                                    <div className="flex items-center justify-between gap-2 text-xs font-bold">
                                                        <span className={isUser ? 'text-primary-900' : 'text-accent-950 font-black'}>
                                                            {isUser ? (bucket.member_name || bucket.member_phone || 'Worker') : 'Jentyx Assistant'}
                                                        </span>
                                                    </div>

                                                    <p className="whitespace-pre-wrap leading-relaxed text-sm font-normal text-slate-950">
                                                        {msg.content}
                                                    </p>

                                                    {/* If first user message, attach audio and image chips inside bubble */}
                                                    {isUser && i === 0 && (
                                                        <>
                                                            {parsedAudio.length > 0 && (
                                                                <div className="pt-1.5 space-y-1.5">
                                                                    {parsedAudio.map((audioUrl, aIdx) => (
                                                                        <AudioPlayerChip key={aIdx} src={audioUrl} label={`Voice Note ${aIdx + 1}`} />
                                                                    ))}
                                                                </div>
                                                            )}

                                                            {parsedImages.length > 0 && (
                                                                <div className="grid grid-cols-2 gap-2 pt-1.5">
                                                                    {parsedImages.map((imgUrl, imgIdx) => (
                                                                        <button
                                                                            key={imgIdx}
                                                                            type="button"
                                                                            onClick={() => openLightbox(imgIdx)}
                                                                            className="relative group overflow-hidden rounded-lg border border-slate-300 aspect-[4/3] cursor-pointer shadow-sm"
                                                                        >
                                                                            <img
                                                                                src={imgUrl}
                                                                                alt="Chat attachment"
                                                                                className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                                                                            />
                                                                            <div className="absolute inset-0 bg-black/20 group-hover:bg-black/0 transition-colors" />
                                                                        </button>
                                                                    ))}
                                                                </div>
                                                            )}
                                                        </>
                                                    )}

                                                    {msg.timestamp && (
                                                        <div className="text-[11px] text-slate-600 font-medium text-right leading-none pt-0.5">
                                                            {formatTimeOnly(msg.timestamp)}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })
                                ) : (
                                    /* Fallback when conversation_history is not structured */
                                    <div className="space-y-3">
                                        <div className="flex flex-col items-start">
                                            <div className="max-w-[88%] rounded-2xl rounded-tl-sm px-4 py-2.5 shadow-sm bg-white text-slate-950 border border-primary-200 space-y-1.5">
                                                <div className="flex items-center justify-between gap-2 text-xs font-bold text-primary-900">
                                                    <span>{bucket.member_name || bucket.member_phone || 'Worker'}</span>
                                                </div>

                                                <p className="whitespace-pre-wrap leading-relaxed text-sm font-normal text-slate-950">
                                                    {bucket.raw_text || '(No text content)'}
                                                </p>

                                                {parsedAudio.length > 0 && (
                                                    <div className="pt-1.5 space-y-1.5">
                                                        {parsedAudio.map((audioUrl, aIdx) => (
                                                            <AudioPlayerChip key={aIdx} src={audioUrl} label={`Voice Note ${aIdx + 1}`} />
                                                        ))}
                                                    </div>
                                                )}

                                                {parsedImages.length > 0 && (
                                                    <div className="grid grid-cols-2 gap-2 pt-1.5">
                                                        {parsedImages.map((imgUrl, imgIdx) => (
                                                            <button
                                                                key={imgIdx}
                                                                type="button"
                                                                onClick={() => openLightbox(imgIdx)}
                                                                className="relative group overflow-hidden rounded-lg border border-slate-300 aspect-[4/3] cursor-pointer shadow-sm"
                                                            >
                                                                <img
                                                                    src={imgUrl}
                                                                    alt="Chat attachment"
                                                                    className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                                                                />
                                                                <div className="absolute inset-0 bg-black/20 group-hover:bg-black/0 transition-colors" />
                                                            </button>
                                                        ))}
                                                    </div>
                                                )}

                                                <div className="text-[11px] text-slate-600 font-medium text-right leading-none pt-0.5">
                                                    {formatTimeOnly(bucket.created_at)}
                                                </div>
                                            </div>
                                        </div>

                                        {bucket.summary && (
                                            <div className="flex flex-col items-end">
                                                <div className="max-w-[88%] rounded-2xl rounded-tr-sm px-4 py-2.5 shadow-sm bg-accent-100 text-slate-950 border border-accent-300 space-y-1">
                                                    <div className="text-xs text-accent-950 font-black">
                                                        Jentyx Confirmation
                                                    </div>
                                                    <p className="text-sm leading-relaxed font-normal text-slate-950">
                                                        {bucket.summary}
                                                    </p>
                                                    <div className="text-[11px] text-slate-600 font-medium text-right leading-none pt-0.5">
                                                        {formatTimeOnly(bucket.updated_at || bucket.created_at)}
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Voice Transcriptions Card */}
                            {parsedTranscripts.length > 0 && (
                                <div className="p-4 bg-primary-50/70 rounded-xl border border-primary-200 shadow-sm space-y-2.5">
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2 text-primary-950 text-xs font-bold uppercase tracking-wider">
                                            <div className="w-5 h-5 rounded-full bg-primary-100 flex items-center justify-center">
                                                <Mic className="w-3 h-3 text-primary-700" />
                                            </div>
                                            <span>Voice Transcription</span>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                navigator.clipboard.writeText(parsedTranscripts.join('\n\n'));
                                                setCopiedTranscript(true);
                                                setTimeout(() => setCopiedTranscript(false), 2000);
                                            }}
                                            className="inline-flex items-center gap-1 text-xs font-semibold text-primary-700 hover:text-primary-950 bg-primary-100 hover:bg-primary-200 px-2 py-1 rounded-md transition-colors cursor-pointer"
                                            title="Copy full transcript"
                                        >
                                            {copiedTranscript ? (
                                                <>
                                                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                                                    <span className="text-emerald-700 font-bold">Copied!</span>
                                                </>
                                            ) : (
                                                <>
                                                    <Copy className="w-3.5 h-3.5" />
                                                    <span>Copy</span>
                                                </>
                                            )}
                                        </button>
                                    </div>
                                    <div className="space-y-2">
                                        {parsedTranscripts.map((t, idx) => (
                                            <div key={idx} className="p-3 bg-white rounded-lg border border-primary-200/80 shadow-sm">
                                                <p className="text-sm text-slate-900 leading-relaxed font-normal">
                                                    "{t}"
                                                </p>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* TAB 2: Structured Data & Media Gallery */}
                    {activeTab === 'data' && (
                        <div className="space-y-2.5">
                            {/* Top Row: Media Slider (Left) + AI Work Summary (Right) */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                
                                {/* Left: Media Slider Card */}
                                <div className="card p-2 bg-white border-2 border-slate-200 shadow-sm flex flex-col justify-between overflow-hidden">
                                    <div className="flex items-center justify-between gap-1 mb-1">
                                        <div className="flex items-center gap-1 text-[11px] font-black text-slate-900 uppercase tracking-wider">
                                            <ImageIcon className="w-3.5 h-3.5 text-primary-600" />
                                            <span>Media</span>
                                            {allMedia.length > 0 && (
                                                <span className="text-[10px] text-slate-500 font-bold">
                                                    ({mediaSliderIndex + 1}/{allMedia.length})
                                                </span>
                                            )}
                                        </div>
                                        {allMedia.length > 0 && allMedia[mediaSliderIndex]?.type === 'image' && (
                                            <button
                                                type="button"
                                                onClick={() => openLightbox(allMedia[mediaSliderIndex].imageIndex || 0)}
                                                className="btn-primary btn-xs"
                                                title="Pop / Expand Fullscreen"
                                            >
                                                <Maximize2 className="w-3 h-3" />
                                                Pop
                                            </button>
                                        )}
                                    </div>

                                    {/* Slider View */}
                                    {allMedia.length > 0 ? (
                                        <div className="relative rounded-md overflow-hidden border border-slate-200 bg-slate-900 h-28 flex items-center justify-center group">
                                            {allMedia[mediaSliderIndex]?.type === 'image' ? (
                                                <div 
                                                    onClick={() => openLightbox(allMedia[mediaSliderIndex].imageIndex || 0)}
                                                    className="w-full h-full relative cursor-pointer"
                                                >
                                                    <img
                                                        src={allMedia[mediaSliderIndex].url}
                                                        alt={`Evidence ${mediaSliderIndex + 1}`}
                                                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                                                    />
                                                    <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 flex items-center justify-center transition-colors">
                                                        <span className="opacity-0 group-hover:opacity-100 bg-black/85 text-white text-[10px] font-bold px-2 py-0.5 rounded-full flex items-center gap-1 shadow-sm">
                                                            <Maximize2 className="w-3 h-3" />
                                                            Expand
                                                        </span>
                                                    </div>
                                                </div>
                                            ) : (
                                                /* Audio in slider */
                                                <div className="w-full h-full p-2 bg-gradient-to-br from-primary-950 to-slate-900 flex flex-col justify-center items-center text-center">
                                                    <Volume2 className="w-4 h-4 text-primary-300 mb-1" />
                                                    <span className="text-[10px] font-bold text-primary-100 mb-1">
                                                        Voice Recording {(allMedia[mediaSliderIndex].audioIndex || 0) + 1}
                                                    </span>
                                                    <AudioPlayerChip 
                                                        src={allMedia[mediaSliderIndex].url} 
                                                        label={`Recording ${(allMedia[mediaSliderIndex].audioIndex || 0) + 1}`}
                                                        className="bg-white/95 text-[11px]"
                                                    />
                                                </div>
                                            )}

                                            {/* Slider Navigation Arrows */}
                                            {allMedia.length > 1 && (
                                                <>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setMediaSliderIndex(prev => (prev - 1 + allMedia.length) % allMedia.length);
                                                        }}
                                                        className="absolute left-1 top-1/2 -translate-y-1/2 p-1 rounded-full bg-black/70 hover:bg-black/90 text-white transition-colors cursor-pointer z-10"
                                                        title="Previous Media"
                                                    >
                                                        <ChevronLeft className="w-3 h-3" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setMediaSliderIndex(prev => (prev + 1) % allMedia.length);
                                                        }}
                                                        className="absolute right-1 top-1/2 -translate-y-1/2 p-1 rounded-full bg-black/70 hover:bg-black/90 text-white transition-colors cursor-pointer z-10"
                                                        title="Next Media"
                                                    >
                                                        <ChevronRight className="w-3 h-3" />
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                    ) : (
                                        <div className="rounded-md border-2 border-dashed border-slate-300 bg-slate-50 h-28 flex flex-col items-center justify-center text-slate-500 p-2 text-center">
                                            <ImageIcon className="w-5 h-5 mb-1 text-slate-400" />
                                            <span className="text-[11px] font-semibold">No media</span>
                                        </div>
                                    )}
                                </div>

                                {/* Right: User Text & AI Analysis Card */}
                                <div className="card p-2.5 bg-white border-2 border-primary-200 shadow-sm flex flex-col justify-between h-auto space-y-1.5">
                                    <div className="space-y-2">
                                        {/* 1. User Entered Raw Text */}
                                        <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200">
                                            <div className="flex items-center gap-1.5 text-slate-700 text-xs font-bold uppercase tracking-wider mb-1">
                                                <MessageSquare className="w-3.5 h-3.5 text-slate-500" />
                                                <span>User Entered Text</span>
                                            </div>
                                            <p className="text-sm text-slate-900 font-normal leading-relaxed">
                                                "{bucket.raw_text || 'No raw text provided'}"
                                            </p>
                                        </div>

                                        {/* 2. AI Work Summary */}
                                        <div className="bg-primary-50/80 p-2.5 rounded-lg border border-primary-200">
                                            <div className="flex items-center justify-between gap-1 mb-1">
                                                <div className="flex items-center gap-1 text-primary-950 text-xs font-bold uppercase tracking-wider">
                                                    <Sparkles className="w-3.5 h-3.5 text-primary-600" />
                                                    <span>AI Scope Summary</span>
                                                </div>
                                                {bucket.clarity_score !== null && bucket.clarity_score !== undefined && (
                                                    <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded-full">
                                                        {Math.round(bucket.clarity_score * 100)}% Match
                                                    </span>
                                                )}
                                            </div>
                                            <p className="text-sm text-primary-950 font-semibold leading-relaxed">
                                                {bucket.summary || 'Awaiting classification'}
                                            </p>
                                        </div>
                                    </div>

                                    {/* Scope & Project Tags */}
                                    <div className="pt-1 border-t border-slate-100 flex items-center gap-1 flex-wrap">
                                        {bucket.project_name && (
                                            <span className="badge-primary truncate max-w-[140px]">
                                                {bucket.project_name}
                                            </span>
                                        )}
                                        {bucket.potential_change && (
                                            <span className="badge-amber">
                                                Flagged Scope
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>


                            {/* Site Verification & Message Timestamps Card */}

                            <div className="card p-2.5 bg-white border-2 border-slate-200 shadow-sm space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 text-slate-900 text-[11px] font-black uppercase tracking-wider">
                                        <MapPin className="w-3.5 h-3.5 text-primary-600" />
                                        Site Check &amp; Timestamps
                                    </div>
                                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold border ${locationDisplay.pillClass}`}>
                                        {locationDisplay.badge}
                                    </span>
                                </div>
                                <div className="text-xs text-slate-800 font-medium">
                                    {locationDisplay.detail}
                                    {bucket.location_accuracy_m !== null && bucket.location_accuracy_m !== undefined && (
                                        <span className="text-slate-500"> · GPS accuracy ±{bucket.location_accuracy_m}m</span>
                                    )}
                                </div>
                                {bucket.location_source === 'direct' && bucket.latitude !== null && bucket.latitude !== undefined && bucket.longitude !== null && bucket.longitude !== undefined && (
                                    <div className="text-[11px] font-mono text-slate-500">
                                        Coords: {Number(bucket.latitude).toFixed(5)}, {Number(bucket.longitude).toFixed(5)} (device-reported)
                                    </div>
                                )}

                                {/* Manager Manual Verification & On-Demand Worker GPS Check Controls */}
                                {(onOverrideLocation || onRequestLocationCheck) && bucket.status !== 'rejected' && bucket.status !== 'cancelled' && (
                                    <div className="pt-2 border-t border-slate-100 space-y-2">
                                        {bucket.location_source === 'manual_override' && (
                                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                                <span className="text-[11px] text-primary-800 font-medium">
                                                    Recorded as manual manager override (not device GPS).
                                                </span>
                                                <div className="flex items-center gap-1.5">
                                                    {onOverrideLocation && (
                                                        <button
                                                            type="button"
                                                            disabled={locationBusy}
                                                            onClick={() => setShowManualForm((v) => !v)}
                                                            className="btn-secondary btn-xs"
                                                        >
                                                            <ShieldCheck className="w-3 h-3" />
                                                            Change
                                                        </button>
                                                    )}
                                                    {onOverrideLocation && (
                                                        <button
                                                            type="button"
                                                            disabled={locationBusy}
                                                            onClick={() => handleManualVerify('not_confirmed')}
                                                            className="btn-secondary btn-xs"
                                                        >
                                                            <RotateCcw className="w-3 h-3" />
                                                            Reset
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        )}

                                        {bucket.location_source !== 'manual_override' && (
                                            <div className="flex items-center gap-2 flex-wrap">
                                                {onOverrideLocation && (
                                                    <button
                                                        type="button"
                                                        disabled={locationBusy}
                                                        onClick={() => setShowManualForm((v) => !v)}
                                                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-primary-900 bg-primary-50 hover:bg-primary-100 border border-primary-300 rounded-md cursor-pointer disabled:opacity-50"
                                                    >
                                                        <ShieldCheck className="w-3.5 h-3.5" />
                                                        Manual GPS Override
                                                    </button>
                                                )}
                                                {onRequestLocationCheck && bucket.location_status !== 'confirmed' && (
                                                    <button
                                                        type="button"
                                                        disabled={locationBusy}
                                                        onClick={handleRequestCheck}
                                                        className="btn-secondary btn-xs"
                                                    >
                                                        <Send className="w-3 h-3" />
                                                        {locationBusy ? 'Sending...' : 'Request GPS Check'}
                                                    </button>
                                                )}
                                            </div>
                                        )}

                                        {showManualForm && onOverrideLocation && (
                                            <div className="p-2.5 rounded-lg bg-primary-50/70 border border-primary-200 space-y-2">
                                                <label className="block text-[11px] font-bold text-primary-950">
                                                    Manual Verification Note (optional — printed on CO packets)
                                                </label>
                                                <input
                                                    type="text"
                                                    value={overrideNote}
                                                    onChange={(e) => setOverrideNote(e.target.value)}
                                                    placeholder="e.g. Foreman confirmed on site / basement no GPS signal"
                                                    className="w-full px-2.5 py-1.5 text-xs bg-white border border-primary-300 rounded-md focus:outline-none focus:ring-1 focus:ring-primary-500"
                                                />
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <button
                                                        type="button"
                                                        disabled={locationBusy}
                                                        onClick={() => handleManualVerify('confirmed')}
                                                        className="btn-primary btn-xs"
                                                    >
                                                        {locationBusy ? 'Saving...' : 'Confirm on-site'}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={locationBusy}
                                                        onClick={() => handleManualVerify('off_site')}
                                                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-amber-950 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-md cursor-pointer disabled:opacity-50"
                                                    >
                                                        {locationBusy ? 'Saving...' : 'Mark off-site'}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={locationBusy}
                                                        onClick={() => { setShowManualForm(false); setOverrideNote(''); }}
                                                        className="btn-ghost btn-xs"
                                                    >
                                                        Cancel
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 border-t border-slate-100 text-[11px]">
                                    <div className="flex items-center gap-1.5 text-slate-600">
                                        <Clock className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                        <span>
                                            <strong className="text-slate-800">Server received:</strong>{' '}
                                            {formatDate(bucket.wa_received_timestamp || bucket.created_at)}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1.5 text-slate-600">
                                        <Clock className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                        <span>
                                            <strong className="text-slate-800">Provider sent:</strong>{' '}
                                            {bucket.wa_sent_timestamp ? formatDate(bucket.wa_sent_timestamp) : 'Not supplied'}
                                        </span>
                                    </div>
                                </div>
                            </div>


                            {/* Metadata & Financials Card (Compact Matrix) */}
                            <div className="card p-2.5 bg-white border-2 border-slate-200 shadow-sm space-y-2">
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-1.5 text-slate-900 text-[11px] font-black uppercase tracking-wider">
                                        <FileText className="w-3.5 h-3.5 text-primary-600" />
                                        Job & Financial Breakdown
                                    </div>
                                </div>

                                {/* Row 1: 4 Job Metadata Pills */}
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-xs">
                                    {/* Project */}
                                    <div className="p-1.5 bg-slate-50 rounded-md border border-slate-200">
                                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block leading-none mb-1">Project</span>
                                        <span className="font-black text-slate-950 truncate block text-xs" title={bucket.project_name || 'Unassigned'}>
                                            {bucket.project_name || 'Unassigned'}
                                        </span>
                                    </div>

                                    {/* Worker */}
                                    <div className="p-1.5 bg-slate-50 rounded-md border border-slate-200">
                                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block leading-none mb-1">Worker</span>
                                        <div className="flex items-center gap-1 font-black text-slate-950 truncate text-xs">
                                            <User className="w-3 h-3 text-slate-500 flex-shrink-0" />
                                            <span className="truncate">{bucket.member_name || bucket.member_phone || 'Unknown'}</span>
                                        </div>
                                    </div>

                                    {/* Logged Hours */}
                                    <div className="p-1.5 bg-primary-50/70 rounded-md border border-primary-200">
                                        <span className="text-[9px] font-bold text-primary-800 uppercase tracking-wider block leading-none mb-1">Logged Hours</span>
                                        {onUpdateHours ? (
                                            <div className="flex items-center gap-1">
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    value={bucket.hours || ''}
                                                    onChange={(e) => {
                                                        const val = e.target.value === '' ? null : parseFloat(e.target.value);
                                                        onUpdateHours(val);
                                                    }}
                                                    className="w-14 px-1 py-0 text-xs font-black border border-primary-300 rounded bg-white text-primary-950 focus:ring-1 focus:ring-primary-400 focus:outline-none"
                                                    placeholder="0"
                                                />
                                                <span className="text-primary-900 font-bold text-[10px]">hrs</span>
                                            </div>
                                        ) : (
                                            <span className="font-black text-primary-950 text-xs">
                                                {bucket.hours !== null ? `${bucket.hours} hrs` : '-'}
                                            </span>
                                        )}
                                    </div>

                                    {/* Audit Integrity */}
                                    <div className="p-1.5 bg-slate-50 rounded-md border border-slate-200">
                                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block leading-none mb-1">Integrity</span>
                                        <span className={`inline-block px-1.5 py-0.5 rounded text-[9px] border leading-tight ${integrity.color}`}>
                                            {integrity.label}
                                        </span>
                                    </div>
                                </div>

                                {/* Row 2: 3 Financial Metrics */}
                                <div className="pt-1.5 border-t border-slate-200 grid grid-cols-3 gap-1.5 text-center">
                                    <div className="p-1.5 bg-slate-100 rounded-md border border-slate-200">
                                        <span className="text-[9px] font-bold text-slate-600 uppercase tracking-wider block leading-none mb-0.5">
                                            Rate {bucket.worker_role ? `(${bucket.worker_role})` : ''}
                                        </span>
                                        <span className="text-xs font-black text-slate-900">${rate}/hr</span>
                                    </div>
                                    <div className="p-1.5 bg-primary-50 rounded-md border border-primary-200">
                                        <span className="text-[9px] font-bold text-primary-800 uppercase tracking-wider block leading-none mb-0.5">Labor Cost</span>
                                        <span className="text-xs font-black text-primary-950">
                                            ${laborCost.toFixed(2)}
                                        </span>
                                    </div>
                                    <div className="p-1.5 bg-emerald-50 border-2 border-emerald-300 rounded-md">
                                        <span className="text-[9px] font-extrabold text-emerald-800 uppercase tracking-wider block leading-none mb-0.5">Billable Total</span>
                                        <span className="text-xs sm:text-sm font-black text-emerald-950">
                                            ${billableTotal.toFixed(2)}
                                        </span>
                                    </div>
                                </div>
                            </div>

                            
                        </div>
                    )}
                </div>
            </div>

            {/* Fullscreen Lightbox Modal */}
            <ImageLightbox
                images={parsedImages}
                currentIndex={lightboxIndex}
                isOpen={lightboxOpen}
                onClose={() => setLightboxOpen(false)}
                onIndexChange={setLightboxIndex}
            />
        </>
    );
}
