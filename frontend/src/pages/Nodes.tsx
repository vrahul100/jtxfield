import { useState, useEffect } from 'react';
import { Building2, Clock, FolderKanban, MapPin, Plus, RefreshCw, UserCheck, Users } from 'lucide-react';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';

interface Node {
    id: number;
    name: string;
    timezone?: string | null;
    pricing_plan?: string | null;
    member_count: number;
    project_count: number;
    user_count: number;
    gps_site_check_enabled?: boolean;
    default_geofence_radius_m?: number;
    location_retention_days?: number;
    chat_context_messages?: number;
    created_at: string;
}

const COMMON_TIMEZONES = [
    { value: 'America/Los_Angeles', label: 'Pacific Time (America/Los_Angeles)' },
    { value: 'America/Denver', label: 'Mountain Time (America/Denver)' },
    { value: 'America/Phoenix', label: 'Arizona (America/Phoenix)' },
    { value: 'America/Chicago', label: 'Central Time (America/Chicago)' },
    { value: 'America/New_York', label: 'Eastern Time (America/New_York)' },
    { value: 'America/Anchorage', label: 'Alaska (America/Anchorage)' },
    { value: 'Pacific/Honolulu', label: 'Hawaii (Pacific/Honolulu)' },
    { value: 'America/Toronto', label: 'Toronto (America/Toronto)' },
    { value: 'America/Vancouver', label: 'Vancouver (America/Vancouver)' },
    { value: 'America/Mexico_City', label: 'Mexico City (America/Mexico_City)' },
    { value: 'Europe/London', label: 'London (Europe/London)' },
    { value: 'UTC', label: 'UTC' },
];

function getBrowserTimeZone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

export function Nodes() {
    const { toast } = useToast();
    const confirm = useConfirm();
    const [nodes, setNodes] = useState<Node[]>([]);
    const [loading, setLoading] = useState(true);
    const [showForm, setShowForm] = useState(false);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [formData, setFormData] = useState({
        name: '',
        timezone: getBrowserTimeZone(),
        gpsSiteCheckEnabled: false,
        defaultGeofenceRadiusM: '250',
        locationRetentionDays: '90',
        chatContextMessages: '8',
    });
    const [refreshing, setRefreshing] = useState(false);

    useEffect(() => {
        fetchNodes();
    }, []);

    const fetchNodes = async () => {
        setRefreshing(true);
        try {
            const data = await api<{ nodes?: Node[] }>('/api/nodes');
            if (data?.nodes && Array.isArray(data.nodes)) {
                setNodes(data.nodes);
            } else {
                setNodes([]);
            }
        } catch (error) {
            console.error('Failed to fetch nodes:', error);
            setNodes([]);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const url = editingId ? `/api/nodes/${editingId}` : '/api/nodes';
        const method = editingId ? 'PUT' : 'POST';

        try {
            await api(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: formData.name,
                    timezone: formData.timezone,
                    gpsSiteCheckEnabled: formData.gpsSiteCheckEnabled,
                    defaultGeofenceRadiusM: Number(formData.defaultGeofenceRadiusM) || 250,
                    locationRetentionDays: Number(formData.locationRetentionDays) || 90,
                    chatContextMessages: Math.max(0, Math.min(30, Number(formData.chatContextMessages) || 0)),
                }),
            });
            resetForm();
            toast.success(editingId ? 'Node updated' : 'Node created');
            fetchNodes();
        } catch (error) {
            console.error('Failed to save node:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to save node');
        }
    };

    const handleEdit = (node: Node) => {
        setEditingId(node.id);
        setFormData({
            name: node.name,
            timezone: node.timezone || 'UTC',
            gpsSiteCheckEnabled: Boolean(node.gps_site_check_enabled),
            defaultGeofenceRadiusM: String(node.default_geofence_radius_m ?? 250),
            locationRetentionDays: String(node.location_retention_days ?? 90),
            chatContextMessages: String(node.chat_context_messages ?? 8),
        });
        setShowForm(true);
    };

    const handleDelete = async (id: number) => {
        const ok = await confirm({
            title: 'Delete node',
            message: 'Are you sure you want to delete this node?',
            confirmLabel: 'Delete',
            danger: true,
        });
        if (!ok) return;

        try {
            await api(`/api/nodes/${id}`, { method: 'DELETE' });
            toast.success('Node deleted');
            fetchNodes();
        } catch (error) {
            console.error('Failed to delete node:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to delete node');
        }
    };

    const resetForm = () => {
        setFormData({
            name: '',
            timezone: getBrowserTimeZone(),
            gpsSiteCheckEnabled: false,
            defaultGeofenceRadiusM: '250',
            locationRetentionDays: '90',
            chatContextMessages: '8',
        });
        setEditingId(null);
        setShowForm(false);
    };

    if (loading) {
        return (
            <Layout>
                <div className="flex items-center justify-center h-64">
                    <div className="text-slate-600">Loading...</div>
                </div>
            </Layout>
        );
    }

    return (
        <Layout>
            <div className="w-full space-y-5">
                <PageHeader
                    icon={Building2}
                    title="Nodes"
                    subtitle="Manage contractor companies, optional GPS site check defaults, and chat context windows."
                    actions={
                        <>
                            <button
                                type="button"
                                onClick={() => fetchNodes()}
                                disabled={refreshing}
                                className="btn-secondary btn-sm"
                            >
                                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                                {refreshing ? 'Loading...' : 'Refresh'}
                            </button>
                            <button
                                type="button"
                                onClick={() => (showForm ? resetForm() : setShowForm(true))}
                                className="btn-primary btn-sm"
                            >
                                {!showForm && <Plus className="w-3.5 h-3.5" />}
                                {showForm ? 'Cancel' : 'Add Node'}
                            </button>
                        </>
                    }
                />

                {/* Node Form */}
                {showForm && (
                    <div className="card p-6">
                        <h2 className="text-xl font-semibold text-primary-950 mb-4">
                            {editingId ? 'Edit Node' : 'Add New Node'}
                        </h2>
                        <form onSubmit={handleSubmit} className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Node Name
                                </label>
                                <input
                                    type="text"
                                    value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    className="input-field"
                                    placeholder="Downtown Construction"
                                    required
                                />
                            </div>
                            <div>
                                <label htmlFor="node-timezone" className="block text-sm font-medium text-slate-700 mb-1">
                                    Company Timezone
                                </label>
                                <select
                                    id="node-timezone"
                                    value={formData.timezone}
                                    onChange={(e) => setFormData({ ...formData, timezone: e.target.value })}
                                    className="input-field"
                                >
                                    {!COMMON_TIMEZONES.some((tz) => tz.value === formData.timezone) && formData.timezone && (
                                        <option value={formData.timezone}>{formData.timezone}</option>
                                    )}
                                    {COMMON_TIMEZONES.map((tz) => (
                                        <option key={tz.value} value={tz.value}>
                                            {tz.label}
                                        </option>
                                    ))}
                                </select>
                                <p className="text-xs text-slate-500 mt-1">
                                    Default IANA timezone for quiet hours, deadlines, morning carryover, and end-of-day recaps.
                                </p>
                            </div>
                            {editingId && (
                                <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                                    <label className="flex items-center gap-2 text-sm font-semibold text-slate-900 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={formData.gpsSiteCheckEnabled}
                                            onChange={(e) => setFormData({ ...formData, gpsSiteCheckEnabled: e.target.checked })}
                                            className="h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500"
                                        />
                                        <span>Enable Optional GPS Site Check on Job Transitions</span>
                                    </label>
                                    <p className="text-xs text-slate-600">
                                        Adds a one-tap site confirmation link inside existing WhatsApp receipts when opted-in crew start their day or switch projects. Zero background tracking.
                                    </p>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                        <div>
                                            <label className="block text-xs font-medium text-slate-700 mb-1">
                                                Default Geofence Radius (m)
                                            </label>
                                            <input
                                                type="number"
                                                min="25"
                                                max="5000"
                                                value={formData.defaultGeofenceRadiusM}
                                                onChange={(e) => setFormData({ ...formData, defaultGeofenceRadiusM: e.target.value })}
                                                className="input-field"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-medium text-slate-700 mb-1">
                                                Raw Coordinate Retention (days)
                                            </label>
                                            <input
                                                type="number"
                                                min="1"
                                                max="365"
                                                value={formData.locationRetentionDays}
                                                onChange={(e) => setFormData({ ...formData, locationRetentionDays: e.target.value })}
                                                className="input-field"
                                            />
                                        </div>
                                    </div>
                                    <div className="pt-3 border-t border-slate-200">
                                        <div className="flex items-center justify-between mb-1">
                                            <label className="block text-xs font-semibold text-slate-800">
                                                Chat Conversation Context Window (messages)
                                            </label>
                                            <span className="text-xs font-mono font-semibold text-primary-700 bg-primary-50 border border-primary-200 px-2 py-0.5 rounded">
                                                {formData.chatContextMessages} msgs
                                            </span>
                                        </div>
                                        <input
                                            type="range"
                                            min="0"
                                            max="30"
                                            step="1"
                                            value={formData.chatContextMessages}
                                            onChange={(e) => setFormData({ ...formData, chatContextMessages: e.target.value })}
                                            className="w-full accent-primary-600"
                                        />
                                        <p className="text-[11px] text-slate-500 mt-1">
                                            Controls how many recent chat messages (0 = stateless, default 8, max 30) are passed into the AI chat router for conversational continuity.
                                        </p>
                                    </div>
                                </div>
                            )}
                            <div className="flex gap-2">
                                <button type="submit" className="btn-primary btn-sm">
                                    {editingId ? 'Update' : 'Create'} Node
                                </button>
                                {editingId && (
                                    <button
                                        type="button"
                                        onClick={resetForm}
                                        className="btn-secondary btn-sm"
                                    >
                                        Cancel Edit
                                    </button>
                                )}
                            </div>
                        </form>
                    </div>
                )}

                {/* Nodes List */}
                <div className="grid gap-4">
                    {nodes.map((node) => {
                        const hasChildren = node.member_count > 0 || node.project_count > 0 || node.user_count > 0;
                        return (
                            <div key={node.id} className="card p-6">
                                <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-4">
                                    <div className="flex-1 min-w-0">
                                        <div className="flex flex-wrap items-center gap-2 mb-2">
                                            <h3 className="text-xl font-semibold text-slate-900">
                                                {node.name}
                                            </h3>
                                            <span className="rounded-full bg-primary-50 border border-primary-200 px-2.5 py-0.5 text-xs font-bold capitalize text-primary-800">
                                                {node.pricing_plan || 'starter'} plan
                                            </span>
                                            {node.gps_site_check_enabled && (
                                                <span className="badge-emerald">
                                                    <MapPin className="w-3 h-3" />
                                                    GPS Site Check ON ({node.default_geofence_radius_m ?? 250}m)
                                                </span>
                                            )}
                                            <span className="badge-neutral">
                                                <Clock className="w-3 h-3" />
                                                {node.timezone || 'UTC'}
                                            </span>
                                            <span className="badge-neutral">
                                                Context: {node.chat_context_messages ?? 8} msgs
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap gap-4 text-sm text-slate-600 mb-2">
                                            <span className="inline-flex items-center gap-1.5">
                                                <Users className="w-4 h-4 text-slate-400" />
                                                {node.member_count || 0} members
                                            </span>
                                            <span className="inline-flex items-center gap-1.5">
                                                <FolderKanban className="w-4 h-4 text-slate-400" />
                                                {node.project_count || 0} projects
                                            </span>
                                            <span className="inline-flex items-center gap-1.5">
                                                <UserCheck className="w-4 h-4 text-slate-400" />
                                                {node.user_count || 0} users
                                            </span>
                                        </div>
                                        <p className="text-xs text-slate-500">
                                            Created: {new Date(node.created_at).toLocaleDateString()}
                                        </p>
                                    </div>
                                    <div className="flex gap-2 shrink-0">
                                        <button
                                            type="button"
                                            onClick={() => handleEdit(node)}
                                            className="btn-secondary btn-sm"
                                        >
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => handleDelete(node.id)}
                                            className="btn-danger-outline btn-sm"
                                            disabled={hasChildren}
                                            title={hasChildren ? 'Cannot delete node with members, projects, or users' : 'Delete node'}
                                        >
                                            Delete
                                        </button>
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                    {nodes.length === 0 && (
                        <div className="card p-8 text-center text-slate-500">
                            No nodes found. Click &ldquo;Add Node&rdquo; to create one.
                        </div>
                    )}
                </div>
            </div>
        </Layout>
    );
}
