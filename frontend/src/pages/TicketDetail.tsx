import { useState, useEffect } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { AudioPlayerChip } from '../components/AudioPlayerChip';
import { EditModal, EditField } from '../components/EditModal';
import { ImageLightbox } from '../components/ImageLightbox';
import { api } from '../lib/api';
import { useConfirm } from '../lib/confirm';
import { useToast } from '../lib/toast';
import { ClipboardList, MapPin, CheckCircle, AlertTriangle, ArrowLeft, Pencil, RotateCw, FileX2 } from 'lucide-react';

interface Project {
    id: number;
    name: string;
}

function mediaUrls(value: unknown): string[] {
    try {
        const urls = typeof value === 'string' ? JSON.parse(value) : value;
        return Array.isArray(urls) ? urls.filter((url): url is string => typeof url === 'string' && !!url) : [];
    } catch {
        return [];
    }
}

function getStatusBadgeClass(status: string): string {
    switch (status?.toLowerCase()) {
        case 'submitted':
            return 'badge-emerald';
        case 'rejected':
            return 'badge-rose';
        case 'open':
            return 'badge-primary-solid';
        case 'pending_review':
        case 'pending_processing':
        case 'processing':
        case 'draft_hours_pending':
        case 'draft_project':
        case 'flagged':
            return 'badge-amber';
        default:
            return 'badge-neutral';
    }
}

export function TicketDetail() {
    const { id } = useParams();
    const navigate = useNavigate();
    const location = useLocation();
    const [bucket, setBucket] = useState<any>(null);
    const [projects, setProjects] = useState<Project[]>([]);
    const [loading, setLoading] = useState(true);
    const [notFound, setNotFound] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [refresh, setRefresh] = useState(0);
    const [saving, setSaving] = useState(false);
    const [editOpen, setEditOpen] = useState(false);
    const [lightboxOpen, setLightboxOpen] = useState(false);
    const [lightboxIndex, setLightboxIndex] = useState(0);
    const { toast } = useToast();
    const confirm = useConfirm();

    const fromState = (location.state as { from?: string } | null)?.from;
    const handleBack = () => {
        if (typeof fromState === 'string' && fromState.startsWith('/')) {
            navigate(fromState);
        } else if (typeof window.history.state?.idx === 'number' && window.history.state.idx > 0) {
            navigate(-1);
        } else {
            navigate('/tickets');
        }
    };

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setNotFound(false);
        setLoadError('');
        setBucket(null);

        if (!id || !/^\d+$/.test(id)) {
            setNotFound(true);
            setLoading(false);
            return () => controller.abort();
        }

        api<{ bucket?: any }>(`/api/worklog/${id}`, { signal: controller.signal })
            .then(data => {
                if (controller.signal.aborted) return;
                if (!data.bucket) {
                    setNotFound(true);
                } else {
                    setBucket(data.bucket);
                }
            })
            .catch(error => {
                if (controller.signal.aborted) return;
                const msg = error instanceof Error ? error.message : 'Could not load work log.';
                if (/not found/i.test(msg)) {
                    setNotFound(true);
                } else {
                    setLoadError(msg);
                }
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [id, refresh]);

    useEffect(() => {
        if (!bucket) return;
        const controller = new AbortController();
        const params = new URLSearchParams({ limit: '100' });
        if (bucket.node_id) params.set('nodeId', String(bucket.node_id));
        api<{ projects?: Project[] }>(`/api/projects?${params}`, { signal: controller.signal })
            .then(data => {
                if (!controller.signal.aborted && Array.isArray(data.projects)) {
                    setProjects(data.projects);
                }
            })
            .catch(() => {
                /* ignore project dropdown load errors */
            });
        return () => controller.abort();
    }, [bucket?.node_id]);

    if (loading) {
        return (
            <Layout>
                <div className="flex items-center justify-center h-64">
                    <div role="status" className="text-slate-600 font-medium flex items-center gap-2">
                        <RotateCw className="w-5 h-5 animate-spin text-primary-600" />
                        Loading work log...
                    </div>
                </div>
            </Layout>
        );
    }

    if (loadError) {
        return (
            <Layout>
                <div className="mx-auto max-w-lg py-12">
                    <div className="card p-6 space-y-4">
                        <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm font-medium text-rose-900">
                            {loadError}
                        </p>
                        <div className="flex items-center gap-2">
                            <button type="button" className="btn-secondary btn-sm" onClick={handleBack}>
                                <ArrowLeft className="w-4 h-4" />
                                Back to Work Logs
                            </button>
                            <button type="button" className="btn-primary btn-sm" onClick={() => setRefresh(value => value + 1)}>
                                Retry
                            </button>
                        </div>
                    </div>
                </div>
            </Layout>
        );
    }

    if (notFound || !bucket) {
        return (
            <Layout>
                <div className="mx-auto max-w-lg py-12">
                    <div className="card p-8 text-center space-y-4">
                        <div className="mx-auto w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center text-slate-500">
                            <FileX2 className="w-6 h-6" />
                        </div>
                        <div className="space-y-1">
                            <h1 className="text-xl font-bold text-primary-950">Work log not found</h1>
                            <p className="text-sm text-slate-600">
                                Work log #{id} could not be found or you do not have access to view it.
                            </p>
                        </div>
                        <div className="pt-2">
                            <button type="button" className="btn-primary btn-sm" onClick={handleBack}>
                                <ArrowLeft className="w-4 h-4" />
                                Back to Work Logs
                            </button>
                        </div>
                    </div>
                </div>
            </Layout>
        );
    }

    const canReview = ['open', 'processing', 'pending_review', 'pending_processing', 'draft_hours_pending', 'draft_project', 'flagged'].includes(bucket.status);
    const canFlag = !bucket.is_flagged && !['flagged', 'pending_review', 'submitted', 'rejected'].includes(bucket.status);

    async function review(action: 'approve' | 'reject' | 'flag') {
        if (action !== 'flag' && !await confirm({
            title: action === 'approve' ? 'Approve work log' : 'Reject work log',
            message: action === 'approve' ? 'This will submit the work log for processing.' : 'This will mark the work log as rejected.',
            confirmLabel: action === 'approve' ? 'Approve' : 'Reject',
            danger: action === 'reject',
        })) return;
        setSaving(true);
        try {
            if (action === 'flag') {
                await api(`/api/worklog/${id}`, { method: 'PUT', body: JSON.stringify({ is_flagged: true }) });
            } else {
                await api(`/api/worklog/${id}/${action}`, { method: 'POST' });
            }
            toast.success(action === 'flag' ? 'Flagged for review' : action === 'approve' ? 'Work log approved' : 'Work log rejected');
            setRefresh(value => value + 1);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not update work log.');
        } finally {
            setSaving(false);
        }
    }

    const editFields: EditField[] = [
        {
            name: 'projectId',
            label: 'Project',
            type: 'select',
            value: bucket.project_id ?? '',
            options: projects.map(p => ({ value: p.id, label: p.name })),
        },
        {
            name: 'summary',
            label: 'Work Summary',
            type: 'text',
            value: bucket.summary ?? bucket.raw_text ?? '',
        },
        {
            name: 'hours',
            label: 'Logged Hours',
            type: 'number',
            value: bucket.hours ?? '',
        },
        {
            name: 'status',
            label: 'Status Override',
            type: 'select',
            value: bucket.status,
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

    async function handleSaveEdit(values: Record<string, any>) {
        const payload: Record<string, any> = {
            projectId: values.projectId ? Number(values.projectId) : null,
            summary: typeof values.summary === 'string' ? values.summary.trim() : undefined,
            hours: values.hours === '' || values.hours === null || values.hours === undefined
                ? null
                : Number(values.hours),
        };
        if (values.status && values.status !== bucket.status) {
            payload.status = values.status;
        }
        await api(`/api/worklog/${id}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
        });
        toast.success(`Work log #${id} updated.`);
        setRefresh(value => value + 1);
    }

    // Calculate labor/billable
    const nodeRate = bucket.node_rate ? parseFloat(bucket.node_rate) : 85;
    const hours = bucket.hours ? parseFloat(bucket.hours) : 0;
    const laborCents = hours * nodeRate;
    const billableCents = laborCents * 1.2;

    let messages = [];
    try {
        messages = bucket.conversation_history ? (typeof bucket.conversation_history === 'string' ? JSON.parse(bucket.conversation_history) : bucket.conversation_history) : [];
    } catch (e) {}

    const images = mediaUrls(bucket.image_urls);
    const audio = mediaUrls(bucket.audio_urls);

    const getTimeIntegrity = () => {
        if (!bucket.wa_sent_timestamp || !bucket.wa_received_timestamp) {
            return { status: 'verified', label: 'Verified', color: 'text-emerald-700', icon: CheckCircle };
        }
        const sent = new Date(bucket.wa_sent_timestamp).getTime();
        const received = new Date(bucket.wa_received_timestamp).getTime();
        const diffHours = Math.abs(received - sent) / (1000 * 60 * 60);

        if (diffHours > 24) return { status: 'rose', label: 'Delayed (>24h)', color: 'text-rose-700', icon: AlertTriangle };
        if (diffHours > 4) return { status: 'amber', label: 'Delayed (>4h)', color: 'text-amber-700', icon: AlertTriangle };
        return { status: 'verified', label: 'Verified', color: 'text-emerald-700', icon: CheckCircle };
    };

    const integrity = getTimeIntegrity();
    const IntegrityIcon = integrity.icon;

    return (
        <Layout>
            <div className="w-full space-y-5">
                <PageHeader
                    icon={ClipboardList}
                    title={`Work log #${bucket.id}`}
                    badge={
                        <span className={`${getStatusBadgeClass(bucket.status)} capitalize`}>
                            {bucket.status.replace(/_/g, ' ')}
                        </span>
                    }
                    back={
                        <button type="button" onClick={handleBack} className="btn-secondary btn-sm">
                            <ArrowLeft className="w-3.5 h-3.5" /> Work logs
                        </button>
                    }
                />

                <div className="flex flex-col lg:flex-row gap-6">
                {/* Main Column */}
                <div className="flex-1 space-y-6">
                    {/* Header Summary */}
                    <div className="card p-6">
                        <div className="flex items-center gap-4 mb-4">
                            <div className="w-12 h-12 bg-primary-100 rounded-full flex items-center justify-center text-primary-900 font-bold text-xl">
                                {bucket.member_name ? bucket.member_name.charAt(0).toUpperCase() : '?'}
                            </div>
                            <div>
                                <h2 className="text-xl font-bold text-slate-900">{bucket.member_name || 'Unknown Worker'}</h2>
                                <p className="text-sm text-slate-500">{bucket.member_phone}</p>
                            </div>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-4 pt-4 border-t border-slate-100">
                            <div>
                                <p className="text-xs font-medium text-slate-500">Project</p>
                                <p className="font-semibold text-slate-900">{bucket.project_name || 'None'}</p>
                            </div>
                            <div>
                                <p className="text-xs font-medium text-slate-500">Date</p>
                                <p className="font-semibold text-slate-900">{new Date(bucket.created_at).toLocaleDateString()}</p>
                            </div>
                            <div>
                                <p className="text-xs font-medium text-slate-500">Time</p>
                                <p className="font-semibold text-slate-900">{new Date(bucket.created_at).toLocaleTimeString()}</p>
                            </div>
                            <div>
                                <p className="text-xs font-medium text-slate-500">Time Integrity</p>
                                <p className={`font-semibold flex items-center gap-1 ${integrity.color}`}><IntegrityIcon className="w-4 h-4"/> {integrity.label}</p>
                            </div>
                        </div>
                    </div>

                    {/* AI Summary Block */}
                    {bucket.summary && (
                        <div className="card p-6 bg-primary-50/70 border-primary-200">
                            <h3 className="text-lg font-bold text-primary-950 mb-2 flex items-center gap-2">AI Summary</h3>
                            <p className="text-sm text-primary-900 leading-relaxed">{bucket.summary}</p>
                        </div>
                    )}

                    {/* Evidence Panel */}
                    <div className="card p-6">
                        <h3 className="text-lg font-bold text-slate-900 mb-4">Evidence</h3>
                        {images.length > 0 && (
                            <div className="grid grid-cols-2 gap-4">
                                {images.map((url: string, i: number) => (
                                    <button
                                        key={i}
                                        type="button"
                                        onClick={() => {
                                            setLightboxIndex(i);
                                            setLightboxOpen(true);
                                        }}
                                        className="group relative overflow-hidden rounded-lg border border-slate-200 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500"
                                    >
                                        <img
                                            src={url}
                                            alt={`Evidence ${i + 1}`}
                                            className="object-cover w-full h-48 group-hover:scale-105 transition-transform"
                                        />
                                    </button>
                                ))}
                            </div>
                        )}
                        {audio.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-2">
                                {audio.map((url, i) => <AudioPlayerChip key={i} src={url} label={`Voice note ${i + 1}`} />)}
                            </div>
                        )}
                        {images.length === 0 && audio.length === 0 && <p className="text-sm text-slate-500">No media attached.</p>}
                    </div>

                    {/* Conversation Thread */}
                    <div className="card p-6">
                        <h3 className="text-lg font-bold text-slate-900 mb-4">Conversation Thread</h3>
                        <div className="space-y-3">
                            {messages.map((msg: any, i: number) => (
                                <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                                    <div className={`max-w-[80%] p-3 rounded-lg text-sm ${msg.role === 'user' ? 'bg-primary-600 text-white' : 'bg-slate-100 text-slate-900'}`}>
                                        <p className="whitespace-pre-wrap">{msg.content}</p>
                                        {msg.media && msg.media.length > 0 && <span className="text-xs opacity-75 mt-1 block">📎 {msg.media.length} attachments</span>}
                                    </div>
                                </div>
                            ))}
                            {messages.length === 0 && <p className="text-sm text-slate-500">No conversation history available.</p>}
                        </div>
                    </div>

                    {/* Mapbox */}
                    <div className="card p-6">
                        <h3 className="text-lg font-bold text-slate-900 mb-4">Location</h3>
                        <div className="bg-slate-100 h-64 rounded-lg flex items-center justify-center border border-slate-200 relative overflow-hidden">
                            {bucket.latitude && bucket.longitude ? (
                                <div className="absolute inset-0 w-full h-full">
                                    <img 
                                        src={`https://api.mapbox.com/styles/v1/mapbox/streets-v12/static/pin-s-l+ef4444(${bucket.longitude},${bucket.latitude})/${bucket.longitude},${bucket.latitude},14/800x400?access_token=pk.placeholder`} 
                                        alt="Map"
                                        className="w-full h-full object-cover"
                                        onError={(e) => {
                                            (e.target as HTMLImageElement).style.display = 'none';
                                            (e.target as HTMLImageElement).nextElementSibling?.classList.remove('hidden');
                                        }}
                                    />
                                    <div className="hidden absolute inset-0 flex flex-col items-center justify-center bg-slate-100">
                                        <MapPin className="w-8 h-8 text-rose-500 mx-auto mb-2" />
                                        <p className="text-slate-900 font-mono text-sm">{bucket.latitude}, {bucket.longitude}</p>
                                        <p className="text-slate-500 text-xs mt-2">{bucket.address || 'Address pending...'}</p>
                                    </div>
                                </div>
                            ) : (
                                <div className="text-center">
                                    <MapPin className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                                    <p className="text-sm text-slate-500">No GPS location attached.</p>
                                    <p className="text-slate-400 text-xs mt-1">Stated: {bucket.location || 'None'}</p>
                                </div>
                            )}
                        </div>
                    </div>

                </div>

                {/* Sidebar Column */}
                <div className="w-full lg:w-96 space-y-6">
                    {/* Status & Actions */}
                    <div className="card p-6">
                        <h3 className="font-bold text-slate-900 mb-4">Actions</h3>
                        <div className="space-y-2">
                            {canReview && <>
                                <button type="button" className="btn-primary min-h-11 w-full" disabled={saving} onClick={() => review('approve')}>Approve work log</button>
                                <button type="button" className="btn-danger-outline min-h-11 w-full" disabled={saving} onClick={() => review('reject')}>Reject work log</button>
                            </>}
                            <button type="button" className="btn-secondary min-h-11 w-full gap-2" disabled={saving} onClick={() => setEditOpen(true)}>
                                <Pencil className="w-4 h-4" />
                                Edit work log
                            </button>
                            {canFlag && <button type="button" className="btn-secondary min-h-11 w-full" disabled={saving} onClick={() => review('flag')}>Flag for review</button>}
                        </div>
                    </div>

                    {/* Scope & Materials */}
                    <div className="card p-6">
                        <h3 className="font-bold text-slate-900 mb-4">Scope & Materials</h3>
                        <div className="space-y-4">
                            <div>
                                <label className="block text-xs font-medium text-slate-500 mb-1">Scope</label>
                                <p className="text-sm text-slate-700">{bucket.summary || 'No scope reported'}</p>
                            </div>
                            <div>
                                <label className="block text-xs font-medium text-slate-500 mb-1">Materials</label>
                                <p className="text-sm text-slate-700">{bucket.material || 'None reported'}</p>
                            </div>
                        </div>
                    </div>

                    {/* Hours & Labor */}
                    <div className="card p-6">
                        <h3 className="font-bold text-slate-900 mb-4">Financials</h3>
                        <div className="space-y-4 text-sm">
                            <div>
                                <label className="block text-xs font-medium text-slate-500 mb-1">Hours</label>
                                <p className="text-sm font-medium text-slate-800">{bucket.hours ?? 'Hours unreported'}</p>
                            </div>
                            <div className="flex justify-between items-center pt-2 border-t border-slate-100">
                                <span className="text-slate-600">Labor Rate</span>
                                <span className="font-mono text-slate-900">${nodeRate.toFixed(2)}/hr</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-slate-600">Labor Total</span>
                                <span className="font-mono font-bold text-slate-900">${laborCents.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center pt-2 border-t border-slate-100">
                                <span className="text-slate-600">Billable Markup</span>
                                <span className="font-mono text-slate-900">1.20x</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-primary-700 font-medium">Billable Total</span>
                                <span className="font-mono font-bold text-primary-800">${billableCents.toFixed(2)}</span>
                            </div>
                        </div>
                    </div>

                </div>
                </div>
            </div>

            <EditModal
                isOpen={editOpen}
                title={`Edit Work Log #${bucket.id}`}
                fields={editFields}
                onSave={handleSaveEdit}
                onClose={() => setEditOpen(false)}
            />

            <ImageLightbox
                images={images}
                currentIndex={lightboxIndex}
                isOpen={lightboxOpen}
                onClose={() => setLightboxOpen(false)}
                onIndexChange={setLightboxIndex}
            />
        </Layout>
    );
}
