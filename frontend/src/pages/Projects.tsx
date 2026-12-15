import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';
import { PencilIcon, TrashIcon, FileText, MapPin } from 'lucide-react';
import { SiteCrew } from './SiteCrew';

interface Project {
    id: number;
    name: string;
    foreman_id: number | null;
    foremen: NodeOption[] | null;
    crew_today: NodeOption[] | null;
    description: string;
    aliases: string | null;  // JSON string from database
    radius: number | null;
    latitude?: number | null;
    longitude?: number | null;
    address?: string | null;
    nodeId: number;
    node_id?: number;
    nodeName?: string;
    node_name?: string;
    isActive?: boolean;
    is_active?: boolean;
    createdAt?: string;
    created_at?: string;
}

interface NodeOption {
    id: number;
    name: string;
}

interface ProjectsResponse {
    projects?: Project[];
    totalPages?: number;
    total?: number;
}

interface NodesResponse {
    nodes?: NodeOption[];
}

const SEARCH_DEBOUNCE_MS = 280;

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

// Helper to safely parse aliases JSON string
function parseAliases(aliases: string | null): string[] {
    if (!aliases) return [];
    try {
        const parsed = JSON.parse(aliases);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

// Helper to get isActive from project (handles both snake_case and camelCase)
function getIsActive(project: Project): boolean {
    return project.is_active ?? project.isActive ?? true;
}

// Helper to get node_id from project
function getNodeId(project: Project): number {
    return project.node_id ?? project.nodeId ?? 0;
}

export function Projects() {
    const { user } = useAuth();
    const { toast } = useToast();
    const confirm = useConfirm();
    const [projects, setProjects] = useState<Project[]>([]);
    const [nodes, setNodes] = useState<NodeOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [showForm, setShowForm] = useState(false);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [formData, setFormData] = useState({
        name: '',
        description: '',
        aliases: '',
        address: '',
        latitude: '',
        longitude: '',
        radius: '250',
        isActive: true,
        nodeId: '',
    });
    const [locatingSite, setLocatingSite] = useState(false);
    const [geocodingAddress, setGeocodingAddress] = useState(false);
    const [gpsEnabled, setGpsEnabled] = useState<boolean | null>(null);
    const [gpsSaving, setGpsSaving] = useState(false);
    const [searchInput, setSearchInput] = useState('');
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);
    const [refreshing, setRefreshing] = useState(false);
    const listAbortRef = useRef<AbortController | null>(null);
    const prevSearchRef = useRef(search);

    useEffect(() => {
        const handle = window.setTimeout(() => {
            setSearch(searchInput);
        }, SEARCH_DEBOUNCE_MS);
        return () => window.clearTimeout(handle);
    }, [searchInput]);

    useEffect(() => {
        if (prevSearchRef.current === search) return;
        prevSearchRef.current = search;
        setPage(1);
    }, [search]);

    useEffect(() => {
        if (user?.role !== 'SU') return;
        const controller = new AbortController();
        (async () => {
            try {
                const data = await api<NodesResponse>('/api/nodes', { signal: controller.signal });
                if (data.nodes && Array.isArray(data.nodes)) {
                    setNodes(data.nodes);
                }
            } catch (error) {
                if (!isAbortError(error)) console.error('Failed to fetch nodes:', error);
            }
        })();
        return () => controller.abort();
    }, [user?.role]);

    const fetchProjects = useCallback(async () => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        setLoading(true);
        setRefreshing(true);
        try {
            const params = new URLSearchParams();
            if (search.trim()) params.append('search', search.trim());
            params.append('page', page.toString());
            params.append('limit', '10');
            params.append('excludeInbox', 'true');

            const data = await api<ProjectsResponse>(`/api/projects?${params.toString()}`, {
                signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (data.projects && Array.isArray(data.projects)) {
                const filtered = data.projects.filter((p: Project) => p.name !== 'Inbox');
                setProjects(filtered);
                setTotalPages(data.totalPages || 1);
                setTotal(data.total || 0);
            } else {
                setProjects([]);
            }
        } catch (error) {
            if (isAbortError(error) || controller.signal.aborted) return;
            console.error('Failed to fetch projects:', error);
            setProjects([]);
        } finally {
            if (!controller.signal.aborted) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [search, page]);

    useEffect(() => {
        fetchProjects();
        return () => listAbortRef.current?.abort();
    }, [fetchProjects]);

    useEffect(() => {
        if (user?.role === 'SU' && !user?.nodeId) return;
        let cancelled = false;
        (async () => {
            try {
                const res = await api<{ gpsSiteCheckEnabled?: boolean }>('/api/settings/gps');
                if (!cancelled && typeof res.gpsSiteCheckEnabled === 'boolean') {
                    setGpsEnabled(res.gpsSiteCheckEnabled);
                }
            } catch {
                // Non-fatal if company has no nodeId
            }
        })();
        return () => { cancelled = true; };
    }, [user?.role, user?.nodeId]);

    const handleToggleGpsSiteCheck = async () => {
        if (gpsEnabled === null) return;
        setGpsSaving(true);
        try {
            const next = !gpsEnabled;
            const res = await api<{ gpsSiteCheckEnabled: boolean }>('/api/settings/gps', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ gpsSiteCheckEnabled: next }),
            });
            setGpsEnabled(res.gpsSiteCheckEnabled);
            toast.success(
                res.gpsSiteCheckEnabled
                    ? 'GPS Site Check enabled for your company. Opted-in crew will receive one-tap site check links on job transitions.'
                    : 'GPS Site Check turned off for your company.'
            );
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Failed to update GPS setting');
        } finally {
            setGpsSaving(false);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const url = editingId ? `/api/projects/${editingId}` : '/api/projects';
        const method = editingId ? 'PUT' : 'POST';

        const payload: any = {
            name: formData.name,
            description: formData.description,
            aliases: formData.aliases.split(',').map(a => a.trim()).filter(Boolean),
            address: formData.address.trim() || null,
            latitude: formData.latitude.trim() === '' ? null : Number(formData.latitude),
            longitude: formData.longitude.trim() === '' ? null : Number(formData.longitude),
            radius: formData.radius,
            isActive: formData.isActive,
        };

        // Include nodeId for SU
        if (user?.role === 'SU' && formData.nodeId) {
            payload.nodeId = parseInt(formData.nodeId);
        }

        try {
            await api(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            resetForm();
            toast.success(editingId ? 'Site updated' : 'Site created');
            await fetchProjects();
        } catch (error) {
            console.error('Failed to save project:', error);
            const message = error instanceof Error && error.message ? error.message : 'Unknown error';
            toast.error(`Save failed: ${message}`);
        }
    };

    const handleEdit = (project: Project) => {
        setEditingId(project.id);
        setFormData({
            name: project.name,
            description: project.description || '',
            aliases: parseAliases(project.aliases).join(', '),
            address: project.address || '',
            latitude: project.latitude !== null && project.latitude !== undefined ? String(project.latitude) : '',
            longitude: project.longitude !== null && project.longitude !== undefined ? String(project.longitude) : '',
            radius: project.radius ? project.radius.toString() : '250',
            isActive: getIsActive(project),
            nodeId: getNodeId(project).toString(),
        });
        setShowForm(true);
    };

    const handleUseCurrentLocation = () => {
        if (!('geolocation' in navigator)) {
            toast.error('Browser geolocation is not available.');
            return;
        }
        setLocatingSite(true);
        const onSuccess = (pos: GeolocationPosition) => {
            setFormData((prev) => ({
                ...prev,
                latitude: pos.coords.latitude.toFixed(6),
                longitude: pos.coords.longitude.toFixed(6),
            }));
            setLocatingSite(false);
            toast.success('Site coordinates populated from your current location.');
        };
        const onFinalError = (err: GeolocationPositionError) => {
            setLocatingSite(false);
            if (err.code === err.PERMISSION_DENIED) {
                toast.error('Location permission denied. Enable Location Services for your browser, or use "Lookup from Address" / paste lat, lng.');
            } else {
                toast.error('macOS/browser could not resolve a location fix (ensure Wi-Fi & Location Services are on), or use "Lookup from Address" / paste lat, lng.');
            }
        };
        // Try high-accuracy first, then automatically fall back to Wi-Fi/OS cached location
        // (avoids macOS CoreLocation kCLErrorLocationUnknown on desktops without GPS hardware).
        navigator.geolocation.getCurrentPosition(
            onSuccess,
            (err) => {
                if (err.code === err.PERMISSION_DENIED) {
                    onFinalError(err);
                    return;
                }
                navigator.geolocation.getCurrentPosition(
                    onSuccess,
                    onFinalError,
                    { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 }
                );
            },
            { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
        );
    };

    const handleLookupAddress = async () => {
        const query = formData.address.trim();
        if (!query) {
            toast.error('Enter a site address first.');
            return;
        }
        setGeocodingAddress(true);
        try {
            const res = await fetch(
                `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`,
                { headers: { Accept: 'application/json' } }
            );
            const results = (await res.json()) as Array<{ lat?: string; lon?: string; display_name?: string }>;
            if (!Array.isArray(results) || results.length === 0 || !results[0].lat || !results[0].lon) {
                toast.error('Address not found. Try a more specific street address or paste lat, lng from Google Maps.');
                return;
            }
            setFormData((prev) => ({
                ...prev,
                latitude: Number(results[0].lat).toFixed(6),
                longitude: Number(results[0].lon).toFixed(6),
            }));
            toast.success('Coordinates populated from address.');
        } catch {
            toast.error('Could not reach address lookup service. You can paste lat, lng manually.');
        } finally {
            setGeocodingAddress(false);
        }
    };

    const handleDelete = async (id: number) => {
        const ok = await confirm({
            title: 'Delete site',
            message: 'Are you sure you want to delete this site?',
            confirmLabel: 'Delete',
            danger: true,
        });
        if (!ok) return;

        try {
            await api(`/api/projects/${id}`, { method: 'DELETE' });
            toast.success('Site deleted');
            await fetchProjects();
        } catch (error) {
            console.error('Failed to delete project:', error);
            const message = error instanceof Error && error.message ? error.message : 'Unknown error';
            toast.error(`Delete failed: ${message}`);
        }
    };

    const resetForm = () => {
        setFormData({ name: '', description: '', aliases: '', address: '', latitude: '', longitude: '', radius: '250', isActive: true, nodeId: '' });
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
            <div className="relative">
                <div className="sticky top-0 z-10 bg-primary-50 pt-2 pb-3 mb-4">
                    <div className="flex justify-between items-center gap-3 flex-wrap">
                        <div>
                            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900">Sites</h1>
                            <p className="text-xs text-slate-500 mt-0.5">Manage job sites, geofences, and assigned foremen.</p>
                        </div>
                        <div className="flex gap-2">
                            <button
                                onClick={() => fetchProjects()}
                                disabled={refreshing}
                                className="btn-secondary btn-sm"
                                style={refreshing ? { cursor: 'wait' } : {}}
                            >
                                {refreshing && (
                                    <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24">
                                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                                    </svg>
                                )}
                                {refreshing ? 'Loading...' : 'Refresh'}
                            </button>
                            <button
                                onClick={() => setShowForm(!showForm)}
                                className="btn-primary btn-sm"
                            >
                                {showForm ? 'Cancel' : '+ Add Site'}
                            </button>
                        </div>
                    </div>
                </div>

                {/* Company GPS Site Check Toggle Banner (OM & SU with company) */}
                {gpsEnabled !== null && (
                    <div className={`card p-4 mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border ${gpsEnabled ? 'bg-emerald-50/70 border-emerald-200' : 'bg-slate-50 border-slate-200'}`}>
                        <div className="space-y-0.5">
                            <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                                <MapPin className={`w-4 h-4 ${gpsEnabled ? 'text-emerald-600' : 'text-slate-500'}`} />
                                <span>Optional GPS Site Check: {gpsEnabled ? 'ON' : 'OFF'}</span>
                            </div>
                            <p className="text-xs text-slate-600">
                                {gpsEnabled
                                    ? 'Opted-in crew (text LOCATION ON or enable in Crew Directory) receive a one-tap site check link when starting the day or switching jobs.'
                                    : 'Turn on to include an optional one-tap site check link in WhatsApp receipts for geocoded sites. Zero background tracking.'}
                            </p>
                        </div>
                        <button
                            type="button"
                            disabled={gpsSaving}
                            onClick={handleToggleGpsSiteCheck}
                            className={`btn-sm flex-shrink-0 ${gpsEnabled ? 'btn-secondary' : 'btn-primary'}`}
                        >
                            {gpsSaving ? 'Saving...' : gpsEnabled ? 'Turn Off GPS Check' : 'Enable GPS Site Check'}
                        </button>
                    </div>
                )}

                {/* Search */}
                <div className="card p-4 mb-6">
                    <input
                        type="text"
                        placeholder="Search sites by name or alias..."
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                        className="input-field w-full"
                    />
                </div>

                {/* Project Form */}
                {showForm && (
                    <div className="card p-6 mb-6">
                        <h2 className="text-xl font-semibold mb-4">
                            {editingId ? 'Edit Site' : 'Add New Site'}
                        </h2>
                        <form onSubmit={handleSubmit} className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Site Name
                                </label>
                                <input
                                    type="text"
                                    value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    className="input-field"
                                    required
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Description
                                </label>
                                <textarea
                                    value={formData.description}
                                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                                    className="input-field"
                                    rows={3}
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Aliases (comma-separated)
                                </label>
                                <input
                                    type="text"
                                    value={formData.aliases}
                                    onChange={(e) => setFormData({ ...formData, aliases: e.target.value })}
                                    className="input-field"
                                    placeholder="mall site, downtown mall, city center"
                                />
                                <p className="text-xs text-slate-500 mt-1">
                                    Alternative names workers might use to refer to this site
                                </p>
                            </div>
                            <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                                <div className="flex items-center justify-between flex-wrap gap-2">
                                    <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                                        <MapPin className="w-4 h-4 text-primary-600" />
                                        <span>Site Geofence (Optional GPS Site Check)</span>
                                    </div>
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <button
                                            type="button"
                                            onClick={handleLookupAddress}
                                            disabled={geocodingAddress || !formData.address.trim()}
                                            className="btn-secondary btn-sm text-xs disabled:opacity-50"
                                        >
                                            {geocodingAddress ? 'Looking up...' : '🔍 Lookup from address'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={handleUseCurrentLocation}
                                            disabled={locatingSite}
                                            className="btn-secondary btn-sm text-xs"
                                        >
                                            {locatingSite ? 'Locating...' : '📍 Use my current location'}
                                        </button>
                                    </div>
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-slate-700 mb-1">
                                        Site Address
                                    </label>
                                    <input
                                        type="text"
                                        value={formData.address}
                                        onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                                        className="input-field"
                                        placeholder="1200 Main St, Austin, TX"
                                    />
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                    <div>
                                        <label className="block text-xs font-medium text-slate-700 mb-1">
                                            Latitude
                                        </label>
                                        <input
                                            type="text"
                                            inputMode="decimal"
                                            value={formData.latitude}
                                            onChange={(e) => {
                                                const val = e.target.value;
                                                const pair = val.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
                                                if (pair) {
                                                    setFormData({ ...formData, latitude: pair[1], longitude: pair[2] });
                                                } else {
                                                    setFormData({ ...formData, latitude: val });
                                                }
                                            }}
                                            className="input-field"
                                            placeholder="30.267200 (or paste lat, lng)"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-slate-700 mb-1">
                                            Longitude
                                        </label>
                                        <input
                                            type="number"
                                            step="any"
                                            value={formData.longitude}
                                            onChange={(e) => setFormData({ ...formData, longitude: e.target.value })}
                                            className="input-field"
                                            placeholder="-97.743100"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-slate-700 mb-1">
                                            Geofence Radius (m)
                                        </label>
                                        <input
                                            type="number"
                                            min="25"
                                            max="5000"
                                            value={formData.radius}
                                            onChange={(e) => setFormData({ ...formData, radius: e.target.value })}
                                            className="input-field"
                                            placeholder="250"
                                        />
                                    </div>
                                </div>
                                <p className="text-xs text-slate-500">
                                    Set coordinates to enable optional one-tap GPS site confirmation on job transitions (default 250m radius).
                                </p>
                            </div>
                            <div className="flex items-center">
                                <input
                                    type="checkbox"
                                    id="isActive"
                                    checked={formData.isActive}
                                    onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                                    className="h-4 w-4 text-primary-600 focus:ring-primary-500 border-slate-300 rounded"
                                />
                                <label htmlFor="isActive" className="ml-2 block text-sm text-slate-900">
                                    Active Site
                                </label>
                            </div>
                            {user?.role === 'SU' && nodes.length > 0 && (
                                <div>
                                    <label className="block text-sm font-medium text-slate-700 mb-1">
                                        Node
                                    </label>
                                    <select
                                        value={formData.nodeId}
                                        onChange={(e) => setFormData({ ...formData, nodeId: e.target.value })}
                                        className="input-field"
                                    >
                                        <option value="">Select a node...</option>
                                        {nodes.map((node) => (
                                            <option key={node.id} value={node.id}>
                                                {node.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}
                            <div className="flex gap-2">
                                <button type="submit" className="btn-primary btn-sm">
                                    {editingId ? 'Update' : 'Create'} Site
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

                {/* Projects List */}
                <div className="space-y-4">
                    {projects.map((project) => (
                        <div key={project.id} className="card p-6">
                            <div className="flex flex-col gap-4 lg:flex-row lg:justify-between lg:items-start">
                                <div className="flex-1">
                                    <div className="flex items-center gap-3 mb-2">
                                        <h3 className="text-xl font-semibold text-slate-900">
                                            <Link to={`/projects/${project.id}/coordination`} className="text-primary-700 hover:text-primary-800 hover:underline">{project.name}</Link>
                                        </h3>
                                        <span
                                            className={getIsActive(project) ? 'badge-emerald' : 'badge-neutral'}
                                        >
                                            {getIsActive(project) ? 'Active' : 'Inactive'}
                                        </span>
                                    </div>
                                    {project.description && (
                                        <p className="text-slate-600 mb-3">{project.description}</p>
                                    )}
                                    {parseAliases(project.aliases).length > 0 && (
                                        <div className="flex flex-wrap gap-2 mb-2">
                                            <span className="text-sm text-slate-500">Aliases:</span>
                                            {parseAliases(project.aliases).map((alias, idx) => (
                                                <span
                                                    key={idx}
                                                    className="badge-primary"
                                                >
                                                    {alias}
                                                </span>
                                            ))}
                                        </div>
                                    )}
                                    {user?.role === 'SU' && (project.node_name || project.nodeName) && (
                                        <p className="text-sm text-slate-500 mb-2">Node: {project.node_name || project.nodeName}</p>
                                    )}
                                    {project.latitude !== null && project.latitude !== undefined && project.longitude !== null && project.longitude !== undefined ? (
                                        <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold mb-2">
                                            <MapPin className="w-3.5 h-3.5" />
                                            <span>
                                                Geofence active ({project.radius || 250}m)
                                                {project.address ? ` · ${project.address}` : ` · ${Number(project.latitude).toFixed(4)}, ${Number(project.longitude).toFixed(4)}`}
                                            </span>
                                        </p>
                                    ) : project.radius !== null && project.radius !== undefined ? (
                                        <p className="text-sm text-slate-500 mb-2">📍 Radius: {project.radius}m (set coordinates to activate GPS site check)</p>
                                    ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <Link to={`/projects/${project.id}/coordination`} className="btn-secondary btn-sm">Plan &amp; updates</Link>
                                    <Link to={`/projects/${project.id}/timeline`} className="btn-secondary btn-sm">Timeline</Link>
                                    <Link
                                        to={`/reports?tab=project-report&projectId=${project.id}`}
                                        className="btn-soft-primary"
                                        title="View Site Progress Report"
                                    >
                                        <FileText className="w-3.5 h-3.5" />
                                        <span>Progress Report</span>
                                    </Link>
                                    <button
                                        onClick={() => handleEdit(project)}
                                        className="p-1.5 text-slate-500 hover:text-primary-600 hover:bg-slate-100 rounded-lg transition-colors"
                                        title="Edit Site"
                                    >
                                        <PencilIcon className="w-4 h-4" />
                                    </button>
                                    <button
                                        onClick={() => handleDelete(project.id)}
                                        className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                                        title="Delete Site"
                                    >
                                        <TrashIcon className="w-4 h-4" />
                                    </button>
                                </div>
                            </div>
                            <SiteCrew site={project} refresh={fetchProjects} />
                        </div>
                    ))}
                    {projects.length === 0 && (
                        <div className="card p-8 text-center text-slate-500">
                            No sites found. Click "Add Site" to create one.
                        </div>
                    )}
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                    <div className="flex justify-between items-center mt-6">
                        <span className="text-sm text-slate-600">
                            Showing {projects.length} of {total} sites
                        </span>
                        <div className="flex items-center gap-2">
                            <button
                                onClick={() => setPage(p => Math.max(1, p - 1))}
                                disabled={page === 1}
                                className="btn-secondary btn-sm"
                            >
                                Previous
                            </button>
                            <span className="px-3 py-1 text-sm text-slate-700">
                                Page {page} of {totalPages}
                            </span>
                            <button
                                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                                disabled={page === totalPages}
                                className="btn-secondary btn-sm"
                            >
                                Next
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </Layout>
    );
}
