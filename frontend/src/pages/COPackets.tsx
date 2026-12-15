import { useState, useEffect } from 'react';
import { Layout } from '../components/Layout';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { FileText, Download, Plus, Loader2, X } from 'lucide-react';

interface COPacket {
    id: number;
    title: string;
    status: string;
    gc_contact: string | null;
    pdf_url: string | null;
    created_at: string;
}

interface TicketOption {
    id: number;
    summary: string | null;
    hours: number | string | null;
    status: string;
    member_name?: string | null;
    project_name?: string | null;
    potential_change?: boolean | string | null;
}

function packetStatusBadge(status: string): string {
    switch (status) {
        case 'submitted':
            return 'badge-primary';
        case 'approved':
        case 'paid':
            return 'badge-emerald';
        case 'rejected':
            return 'badge-rose';
        case 'draft':
        default:
            return 'badge-neutral';
    }
}

export function COPackets() {
    const { toast } = useToast();
    const [packets, setPackets] = useState<COPacket[]>([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [generatingId, setGeneratingId] = useState<number | null>(null);
    const [statusFilter, setStatusFilter] = useState('all');

    // Create CO Packet modal state
    const [showCreateModal, setShowCreateModal] = useState(false);
    const [loadingTickets, setLoadingTickets] = useState(false);
    const [eligibleTickets, setEligibleTickets] = useState<TicketOption[]>([]);
    const [selectedIds, setSelectedIds] = useState<number[]>([]);
    const [title, setTitle] = useState('');
    const [gcContact, setGcContact] = useState('');
    const [coverNote, setCoverNote] = useState('');
    const [creating, setCreating] = useState(false);

    useEffect(() => {
        fetchPackets();
    }, []);

    const fetchPackets = async () => {
        setRefreshing(true);
        try {
            const data = await api<{ packets?: COPacket[] }>('/api/copackets');
            setPackets(data.packets || []);
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to load CO packets');
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    };

    const openCreateModal = async () => {
        setTitle(`CO Packet - ${new Date().toLocaleDateString()}`);
        setGcContact('');
        setCoverNote('');
        setSelectedIds([]);
        setShowCreateModal(true);
        setLoadingTickets(true);
        try {
            const data = await api<{ buckets?: TicketOption[] }>('/api/worklog?limit=50');
            const available = (data.buckets || []).filter(
                (b) => b.status !== 'submitted_co' && b.status !== 'rejected'
            );
            setEligibleTickets(available);
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to load tickets');
        } finally {
            setLoadingTickets(false);
        }
    };

    const toggleTicketSelection = (id: number) => {
        setSelectedIds((prev) =>
            prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
        );
    };

    const handleCreatePacket = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!title.trim()) {
            toast.error('Enter a packet title');
            return;
        }
        if (selectedIds.length === 0) {
            toast.error('Select at least one ticket');
            return;
        }
        setCreating(true);
        try {
            await api('/api/copackets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: title.trim(),
                    gcContact: gcContact.trim() || null,
                    coverNote: coverNote.trim() || null,
                    bucketIds: selectedIds,
                }),
            });
            toast.success('Change Order packet created');
            setShowCreateModal(false);
            await fetchPackets();
        } catch (err) {
            console.error(err);
            toast.error(err instanceof Error ? err.message : 'Failed to create CO packet');
        } finally {
            setCreating(false);
        }
    };

    const generatePdf = async (id: number) => {
        setGeneratingId(id);
        try {
            await api(`/api/copackets/${id}/generate`, { method: 'POST' });
            toast.success('PDF generated');
            await fetchPackets();
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to generate PDF');
        } finally {
            setGeneratingId(null);
        }
    };

    const filteredPackets = statusFilter === 'all'
        ? packets
        : packets.filter(p => p.status === statusFilter);

    if (loading) {
        return (
            <Layout>
                <div className="p-8 text-center text-slate-600">Loading...</div>
            </Layout>
        );
    }

    return (
        <Layout>
            <div className="relative">
                <div className="sticky top-0 z-10 bg-primary-50 pt-2 pb-2 mb-4">
                    <div className="flex justify-between items-center gap-3 flex-wrap mb-4">
                        <div>
                            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900">Change Order Packets</h1>
                            <p className="text-xs text-slate-500 mt-0.5">
                                Bundle scope-change work tickets into customer-ready Change Order PDFs.
                            </p>
                        </div>
                        <div className="flex items-center gap-2">
                            <button
                                onClick={fetchPackets}
                                disabled={refreshing}
                                className="btn-secondary btn-sm"
                            >
                                {refreshing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                Refresh
                            </button>
                            <button
                                onClick={openCreateModal}
                                className="btn-primary btn-sm"
                            >
                                <Plus className="w-4 h-4" />
                                New CO Packet
                            </button>
                        </div>
                    </div>

                    <div className="mb-0 flex gap-2 border-b border-slate-200 overflow-x-auto">
                        {['all', 'draft', 'submitted', 'approved', 'rejected', 'paid'].map(status => (
                            <button
                                key={status}
                                className={`px-4 py-2 border-b-2 capitalize text-sm cursor-pointer transition-colors ${
                                    statusFilter === status
                                        ? 'tab-nav-active'
                                        : 'tab-nav-inactive'
                                }`}
                                onClick={() => setStatusFilter(status)}
                            >
                                {status}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredPackets.map(packet => (
                        <div key={packet.id} className="card p-6 border border-slate-200">
                            <div className="flex justify-between items-start gap-2 mb-4">
                                <h3 className="font-bold text-lg text-slate-900">{packet.title}</h3>
                                <span className={packetStatusBadge(packet.status)}>
                                    {packet.status.toUpperCase()}
                                </span>
                            </div>
                            <div className="text-sm text-slate-500 mb-4 space-y-1">
                                <p>Created: {new Date(packet.created_at).toLocaleDateString()}</p>
                                {packet.gc_contact && <p>GC Contact: {packet.gc_contact}</p>}
                            </div>
                            <div className="pt-4 border-t border-slate-100 flex gap-2">
                                {packet.pdf_url ? (
                                    <a href={packet.pdf_url} target="_blank" rel="noreferrer" className="btn-primary flex-1 btn-sm">
                                        <Download className="w-4 h-4" /> Download PDF
                                    </a>
                                ) : (
                                    <button
                                        onClick={() => generatePdf(packet.id)}
                                        disabled={generatingId === packet.id}
                                        className="btn-secondary flex-1 btn-sm"
                                    >
                                        {generatingId === packet.id ? (
                                            <Loader2 className="w-4 h-4 animate-spin" />
                                        ) : (
                                            <FileText className="w-4 h-4" />
                                        )}
                                        {generatingId === packet.id ? 'Generating...' : 'Generate PDF'}
                                    </button>
                                )}
                            </div>
                        </div>
                    ))}
                    {filteredPackets.length === 0 && (
                        <div className="col-span-full py-12 text-center text-slate-500 bg-slate-50 rounded-xl border border-dashed border-slate-300">
                            No packets found in this status.
                        </div>
                    )}
                </div>

                {/* Create CO Packet Modal */}
                {showCreateModal && (
                    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
                        <div className="bg-white rounded-xl max-w-lg w-full p-6 shadow-2xl space-y-4 max-h-[90vh] flex flex-col">
                            <div className="flex justify-between items-center border-b border-slate-100 pb-3">
                                <h3 className="text-lg font-bold text-slate-900">Create Change Order Packet</h3>
                                <button
                                    type="button"
                                    onClick={() => setShowCreateModal(false)}
                                    className="text-slate-400 hover:text-slate-600 p-1"
                                    aria-label="Close modal"
                                >
                                    <X className="w-5 h-5" />
                                </button>
                            </div>

                            <form onSubmit={handleCreatePacket} className="space-y-4 overflow-y-auto pr-1">
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                                        Packet Title
                                    </label>
                                    <input
                                        type="text"
                                        value={title}
                                        onChange={(e) => setTitle(e.target.value)}
                                        className="input-field"
                                        required
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                                        GC Contact (Optional)
                                    </label>
                                    <input
                                        type="text"
                                        value={gcContact}
                                        onChange={(e) => setGcContact(e.target.value)}
                                        placeholder="e.g. Jane Doe (PM)"
                                        className="input-field"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                                        Cover Note (Optional)
                                    </label>
                                    <textarea
                                        value={coverNote}
                                        onChange={(e) => setCoverNote(e.target.value)}
                                        rows={2}
                                        placeholder="Summary of scope change..."
                                        className="input-field"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                                        Select Tickets ({selectedIds.length} selected)
                                    </label>
                                    {loadingTickets ? (
                                        <div className="py-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                                            <Loader2 className="w-4 h-4 animate-spin text-primary-600" />
                                            Loading tickets...
                                        </div>
                                    ) : eligibleTickets.length === 0 ? (
                                        <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-500 text-center">
                                            No eligible tickets available.
                                        </div>
                                    ) : (
                                        <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                                            {eligibleTickets.map((t) => {
                                                const checked = selectedIds.includes(t.id);
                                                return (
                                                    <label
                                                        key={t.id}
                                                        className={`flex items-start gap-2.5 p-2.5 text-xs cursor-pointer transition-colors ${
                                                            checked ? 'bg-primary-50/70' : 'hover:bg-slate-50'
                                                        }`}
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={checked}
                                                            onChange={() => toggleTicketSelection(t.id)}
                                                            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500"
                                                        />
                                                        <div className="flex-1 min-w-0">
                                                            <div className="font-semibold text-slate-900 flex items-center justify-between gap-2">
                                                                <span>#{t.id} · {t.project_name || 'Unassigned'}</span>
                                                                <span className="text-slate-600">{t.hours ?? 0}h</span>
                                                            </div>
                                                            <div className="text-slate-500 truncate">
                                                                {t.member_name ? `${t.member_name}: ` : ''}{t.summary || 'Work ticket'}
                                                            </div>
                                                        </div>
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>

                                <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
                                    <button
                                        type="button"
                                        onClick={() => setShowCreateModal(false)}
                                        className="btn-secondary btn-sm"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={creating || selectedIds.length === 0}
                                        className="btn-primary btn-sm"
                                    >
                                        {creating ? 'Creating...' : 'Create Packet'}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </div>
                )}
            </div>
        </Layout>
    );
}
