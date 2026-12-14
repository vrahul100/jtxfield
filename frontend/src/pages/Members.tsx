import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';
import { TrashIcon, PencilIcon } from 'lucide-react';

interface Member {
    id: number;
    full_name: string;
    phone_number: string;
    status: 'active' | 'pending' | 'inactive';
    company_id: number | null;
    pending_node_id?: number | null;
    node_name?: string;
    language_preference?: string;
    domain?: string;
    role?: string;
    member_kind?: 'foreman' | 'worker' | null;
    foreman_member_id?: number | null;
    foreman_name?: string | null;
    effective_rate?: number;
    base_rate?: number;
    location_consent_at?: string | null;
    location_consent_version?: string | null;
    created_at: string;
}

interface ForemanOption {
    id: number;
    full_name: string | null;
    company_id: number | null;
    status: string;
}

const EMPTY_FORM = {
    name: '',
    phone: '',
    language: 'en',
    domain: 'construction',
    role: 'General Labor',
    memberKind: 'worker' as 'worker' | 'foreman',
    foremanMemberId: '',
    locationConsent: false,
};

export function Members() {
    const { user } = useAuth();
    const { toast } = useToast();
    const confirm = useConfirm();
    const [members, setMembers] = useState<Member[]>([]);
    const [foremen, setForemen] = useState<ForemanOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [params, setParams] = useSearchParams();
    const status = params.get('status');
    const filter = status === 'active' || status === 'pending' || status === 'inactive' ? status : 'all';
    const nodeId = user?.role === 'SU' ? params.get('nodeId') : null;
    const [sortBy, setSortBy] = useState('name');
    const [showAddForm, setShowAddForm] = useState(false);
    const [editingMember, setEditingMember] = useState<Member | null>(null);
    const [formData, setFormData] = useState(EMPTY_FORM);
    const [formError, setFormError] = useState('');
    const [actionLoading, setActionLoading] = useState<number | null>(null);
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);
    const [refreshing, setRefreshing] = useState(false);

    useEffect(() => {
        setPage(1);
    }, [filter, search, nodeId]);

    useEffect(() => {
        fetchMembers();
    }, [filter, search, page, nodeId]);

    const fetchMembers = async () => {
        setRefreshing(true);
        try {
            const params = new URLSearchParams();
            if (filter !== 'all') params.append('status', filter);
            if (nodeId) params.set('nodeId', nodeId);
            if (search.trim()) params.append('search', search.trim());
            params.append('page', page.toString());
            params.append('limit', '10');

            const data = await api<{ members?: Member[]; foremen?: ForemanOption[]; totalPages?: number; total?: number }>(
                `/api/members?${params.toString()}`
            );
            if (data?.members && Array.isArray(data.members)) {
                setMembers(data.members);
                setForemen(Array.isArray(data.foremen) ? data.foremen : []);
                setTotalPages(data.totalPages || 1);
                setTotal(data.total || 0);
            } else {
                setMembers([]);
                setForemen([]);
            }
        } catch (error) {
            console.error('Failed to fetch members:', error);
            setMembers([]);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    };

    const handleApprove = async (id: number) => {
        setActionLoading(id);
        try {
            await api(`/api/members/${id}/approve`, { method: 'POST' });
            fetchMembers();
        } catch (error) {
            console.error('Failed to approve member:', error);
        } finally {
            setActionLoading(null);
        }
    };

    const handleResendConfirmation = async (id: number) => {
        setActionLoading(id);
        try {
            await api(`/api/members/${id}/resend-confirmation`, { method: 'POST' });
            toast.success('Confirmation message sent!');
        } catch (error) {
            console.error('Failed to resend confirmation:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to resend confirmation');
        } finally {
            setActionLoading(null);
        }
    };

    const handleDelete = async (id: number, name: string) => {
        const ok = await confirm({
            title: 'Delete member',
            message: `Are you sure you want to delete ${name || 'this member'}?`,
            confirmLabel: 'Delete',
            danger: true,
        });
        if (!ok) {
            return;
        }

        setActionLoading(id);
        try {
            await api(`/api/members/${id}`, { method: 'DELETE' });
            fetchMembers();
        } catch (error) {
            console.error('Failed to delete member:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to delete member');
        } finally {
            setActionLoading(null);
        }
    };

    const handleAddMember = async (e: React.FormEvent) => {
        e.preventDefault();
        setFormError('');

        try {
            const data = await api<{ message: string; sent: boolean }>('/api/members', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phoneNumber: formData.phone,
                    fullName: formData.name,
                    role: formData.role,
                    language: formData.language,
                    memberKind: formData.memberKind,
                    foremanMemberId: formData.memberKind === 'worker' && formData.foremanMemberId
                        ? Number(formData.foremanMemberId)
                        : null,
                    nodeId,
                }),
            });

            setFormData(EMPTY_FORM);
            setShowAddForm(false);
            fetchMembers();
            window.dispatchEvent(new Event('jentyx:foremen-updated'));
            if (data.sent) toast.success(data.message);
            else toast.info(data.message);
        } catch (error) {
            console.error('Failed to add member:', error);
            setFormError(error instanceof Error ? error.message : 'An error occurred while adding the member');
        }
    };

    const handleUpdateMember = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!editingMember) return;
        setFormError('');

        try {
            await api(`/api/members/${editingMember.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    fullName: formData.name,
                    language: formData.language,
                    domain: formData.domain,
                    role: formData.role,
                    memberKind: formData.memberKind,
                    foremanMemberId: formData.memberKind === 'worker' && formData.foremanMemberId
                        ? Number(formData.foremanMemberId)
                        : null,
                    locationConsent: formData.locationConsent,
                }),
            });

            setFormData(EMPTY_FORM);
            setEditingMember(null);
            fetchMembers();
            window.dispatchEvent(new Event('jentyx:foremen-updated'));
            toast.success('Member updated successfully!');
        } catch (error) {
            console.error('Failed to update member:', error);
            setFormError(error instanceof Error ? error.message : 'An error occurred while updating the member');
        }
    };

    const startEdit = (member: Member) => {
        setEditingMember(member);
        setFormData({
            name: member.full_name,
            phone: member.phone_number,
            language: member.language_preference || 'en',
            domain: member.domain || 'construction',
            role: member.role || 'General Labor',
            memberKind: member.member_kind === 'foreman' ? 'foreman' : 'worker',
            foremanMemberId: member.foreman_member_id ? String(member.foreman_member_id) : '',
            locationConsent: Boolean(member.location_consent_at),
        });
        setShowAddForm(false);
        window.scrollTo(0, 0);
    };

    const targetCompanyIdForForm = editingMember
        ? (editingMember.company_id ?? editingMember.pending_node_id ?? null)
        : (nodeId ? Number(nodeId) : (user?.nodeId ?? null));

    const availableForemen = foremen.filter((f) => {
        if (editingMember && f.id === editingMember.id) return false;
        if (targetCompanyIdForForm && f.company_id && f.company_id !== targetCompanyIdForForm) return false;
        return true;
    });

    const getStatusBadge = (status: string) => {
        switch (status) {
            case 'active':
                return 'bg-green-100 text-green-800';
            case 'pending':
                return 'bg-amber-100 text-yellow-800';
            case 'inactive':
                return 'bg-gray-100 text-gray-800';
            default:
                return 'bg-gray-100 text-gray-800';
        }
    };

    const getStatusLabel = (status: string) => {
        switch (status) {
            case 'pending':
                return 'Awaiting Confirmation';
            case 'active':
                return 'Active';
            case 'inactive':
                return 'Inactive';
            default:
                return status;
        }
    };

    // Client-side sorting only (server handles filtering/pagination)
    const sortedMembers = [...members].sort((a, b) => {
        const aName = a.full_name || '';
        const bName = b.full_name || '';
        const aPhone = a.phone_number || '';
        const bPhone = b.phone_number || '';

        if (sortBy === 'name') return aName.localeCompare(bName);
        if (sortBy === 'phone') return aPhone.localeCompare(bPhone);
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    if (loading) {
        return (
            <Layout>
                <div className="flex items-center justify-center h-64">
                    <div className="text-gray-600">Loading...</div>
                </div>
            </Layout>
        );
    }

    return (
        <Layout>
            <div className="relative">
                <div className="sticky top-0 z-10 bg-primary-50 pt-2 pb-3 mb-4">
                    <div className="flex justify-between items-center">
                        <h1 className="text-3xl font-bold text-gray-900">Crew directory</h1>
                        <div className="flex gap-2">
                            <button
                                onClick={() => fetchMembers()}
                                disabled={refreshing}
                                className="btn-primary btn-sm"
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
                                onClick={() => {
                                    if (showAddForm) {
                                        setShowAddForm(false);
                                    } else {
                                        setEditingMember(null);
                                        setFormData(EMPTY_FORM);
                                        setFormError('');
                                        setShowAddForm(true);
                                    }
                                }}
                                className="btn-primary btn-sm"
                            >
                                {showAddForm ? 'Cancel' : '+ Invite worker'}
                            </button>
                        </div>
                    </div>
                </div>

                {/* Add/Edit Member Form */}
                {(showAddForm || editingMember) && (
                    <div className="card p-6 mb-6">
                        <div className="flex justify-between items-center mb-4">
                            <h2 className="text-xl font-semibold">
                                {editingMember ? 'Edit crew member' : 'Invite worker'}
                            </h2>
                            <button
                                onClick={() => {
                                    setShowAddForm(false);
                                    setEditingMember(null);
                                    setFormData(EMPTY_FORM);
                                }}
                                className="text-gray-500 hover:text-gray-700"
                            >
                                &times;
                            </button>
                        </div>
                        {formError && (
                            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">
                                {formError}
                            </div>
                        )}
                        <form onSubmit={editingMember ? handleUpdateMember : handleAddMember} className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">
                                    Name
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
                                <label className="block text-sm font-medium text-gray-700 mb-1">
                                    Phone Number
                                </label>
                                <input
                                    type="tel"
                                    value={formData.phone}
                                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                                    className={`input-field ${editingMember ? 'bg-gray-100 cursor-not-allowed' : ''}`}
                                    placeholder="+15551234567"
                                    required
                                    disabled={!!editingMember}
                                />
                                {!editingMember && (
                                    <p className="text-sm text-gray-500 mt-1">
                                        Member will receive a WhatsApp invitation to join your team.
                                    </p>
                                )}
                                {editingMember && (
                                    <p className="text-sm text-gray-500 mt-1">
                                        Phone number cannot be changed.
                                    </p>
                                )}
                            </div>
                            <label className="block text-sm font-medium text-gray-700">
                                Language preference
                                <select
                                    value={formData.language}
                                    onChange={(e) => setFormData({ ...formData, language: e.target.value })}
                                    className="input-field mt-1"
                                >
                                    <option value="en">English</option>
                                    <option value="es">Español</option>
                                </select>
                            </label>
                            {editingMember && (
                                <>
                                    <div>
                                        <label className="block text-sm font-medium text-gray-700 mb-1">
                                            Domain
                                        </label>
                                        <select
                                            value={formData.domain}
                                             onChange={(e) => setFormData({ ...formData, domain: e.target.value })}
                                            className="input-field"
                                        >
                                            <option value="construction">Construction</option>
                                            <option value="recovery">Recovery</option>
                                        </select>
                                    </div>
                                </>
                            )}
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">
                                    Role / Trade Position (Determines Rate)
                                </label>
                                <input
                                    type="text"
                                    list="member-roles-list"
                                    value={formData.role}
                                    onChange={(e) => setFormData({ ...formData, role: e.target.value })}
                                    placeholder="e.g. Foreman, Journeyman, General Labor"
                                    className="input-field w-full"
                                />
                                <datalist id="member-roles-list">
                                    <option value="Foreman" />
                                    <option value="Journeyman" />
                                    <option value="Apprentice" />
                                    <option value="General Labor" />
                                    <option value="Equipment Operator" />
                                    <option value="Carpenter" />
                                    <option value="Electrician" />
                                    <option value="Plumber" />
                                    <option value="Welder" />
                                </datalist>
                                <p className="text-xs text-gray-500 mt-1">
                                    Worker rate will automatically calculate from the node's <a href="/rate-card" className="text-sky-600 font-semibold hover:underline">Rate Card</a>.
                                </p>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-gray-100">
                                <div>
                                    <label className="block text-sm font-medium text-gray-700 mb-1">
                                        Crew Access Role
                                    </label>
                                    <select
                                        value={formData.memberKind}
                                        onChange={(e) => {
                                            const nextKind = e.target.value === 'foreman' ? 'foreman' : 'worker';
                                            setFormData({
                                                ...formData,
                                                memberKind: nextKind,
                                                foremanMemberId: nextKind === 'foreman' ? '' : formData.foremanMemberId,
                                            });
                                        }}
                                        className="input-field w-full"
                                    >
                                        <option value="worker">Worker (Crew Member)</option>
                                        <option value="foreman">Foreman (Crew Lead)</option>
                                    </select>
                                    <p className="text-xs text-gray-500 mt-1">
                                        Foremen can use the AI Dispatcher, view crew status, relay instructions, and receive daily digests.
                                    </p>
                                </div>
                                {formData.memberKind === 'worker' && (
                                    <div>
                                        <label className="block text-sm font-medium text-gray-700 mb-1">
                                            Assigned Foreman
                                        </label>
                                        <select
                                            value={formData.foremanMemberId}
                                            onChange={(e) => setFormData({ ...formData, foremanMemberId: e.target.value })}
                                            className="input-field w-full"
                                        >
                                            <option value="">Default (Any company foreman)</option>
                                            {availableForemen.map((f) => (
                                                <option key={f.id} value={String(f.id)}>
                                                    {f.full_name || `Foreman #${f.id}`}
                                                    {f.status === 'pending' ? ' (Pending)' : ''}
                                                </option>
                                            ))}
                                        </select>
                                        <p className="text-xs text-gray-500 mt-1">
                                            Optional. Leave default so any company foreman can coordinate this worker.
                                        </p>
                                    </div>
                                )}
                                {editingMember && (
                                    <div className="md:col-span-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
                                        <label className="flex items-center gap-2 text-sm font-medium text-slate-800 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={formData.locationConsent}
                                                onChange={(e) => setFormData({ ...formData, locationConsent: e.target.checked })}
                                                className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                                            />
                                            <span>GPS Site Check Opt-In (One-tap on job transitions only)</span>
                                        </label>
                                        <p className="text-xs text-slate-500 mt-1">
                                            Workers can also opt in or out anytime via WhatsApp by texting LOCATION ON / LOCATION OFF (or UBICACION ON / OFF).
                                        </p>
                                    </div>
                                )}
                            </div>
                            <div className="flex gap-2 justify-end">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setShowAddForm(false);
                                        setEditingMember(null);
                                        setFormData(EMPTY_FORM);
                                    }}
                                    className="btn-secondary btn-sm"
                                >
                                    Cancel
                                </button>
                                <button type="submit" className="btn-primary btn-sm">
                                    {editingMember ? 'Update Member' : 'Send Invitation'}
                                </button>
                            </div>
                        </form>
                    </div>
                )}

                {/* Search, Filters and Sort */}
                <div className="card p-4 mb-6">
                    <div className="mb-4">
                        <input
                            type="text"
                            placeholder="Search by name or phone..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="input-field w-full"
                        />
                    </div>
                    <div className="flex gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">
                                Filter by Status
                            </label>
                            <select
                                value={filter}
                                onChange={(event) => {
                                    const next = new URLSearchParams(params);
                                    if (event.target.value === 'all') next.delete('status');
                                    else next.set('status', event.target.value);
                                    setParams(next, { replace: true });
                                }}
                                className="input-field"
                            >
                                <option value="all">All</option>
                                <option value="active">Confirmed</option>
                                <option value="pending">Awaiting Confirmation</option>
                                <option value="inactive">Inactive</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">
                                Sort by
                            </label>
                            <select
                                value={sortBy}
                                onChange={(e) => setSortBy(e.target.value)}
                                className="input-field"
                            >
                                <option value="name">Name</option>
                                <option value="phone">Phone</option>
                                <option value="created">Date Added</option>
                            </select>
                        </div>
                    </div>
                </div>

                {/* Members List */}
                <div className="card overflow-hidden">
                    <div className="overflow-x-auto">
                        <table className="min-w-full divide-y divide-gray-200">
                            <thead className="bg-gray-50">
                                <tr>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Name
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Phone
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Status
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Role / Position
                                    </th>
                                    <th className="px-6 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Rate ($/hr)
                                    </th>
                                    {user?.role === 'SU' && (
                                        <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                            Node
                                        </th>
                                    )}
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Language
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Domain
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                        Actions
                                    </th>
                                </tr>
                            </thead>
                            <tbody className="bg-white divide-y divide-gray-200">
                                {sortedMembers.map((member: Member) => (
                                    <tr key={member.id} className="hover:bg-gray-50">
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <div className="flex items-center gap-2">
                                                <span className="text-sm font-medium text-gray-900">
                                                    {member.full_name || '(No name)'}
                                                </span>
                                                {member.member_kind === 'foreman' && (
                                                    <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-amber-100 text-amber-800 border border-amber-200">
                                                        Foreman
                                                    </span>
                                                )}
                                                {member.location_consent_at && (
                                                    <span
                                                        className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200"
                                                        title={`Opted in on ${new Date(member.location_consent_at).toLocaleDateString()}`}
                                                    >
                                                        📍 GPS Opt-In
                                                    </span>
                                                )}
                                            </div>
                                            {member.member_kind !== 'foreman' && member.foreman_name && (
                                                <div className="text-xs text-gray-500 mt-0.5">
                                                    Foreman: {member.foreman_name}
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <div className="text-sm text-gray-500">{member.phone_number}</div>
                                        </td>

                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <span
                                                className={`px-2 inline-flex text-xs leading-5 font-semibold rounded-full ${getStatusBadge(member.status)}`}
                                            >
                                                {getStatusLabel(member.status)}
                                            </span>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <span className="badge-indigo">
                                                {member.role || 'General Labor'}
                                            </span>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-center">
                                            <span className="text-sm font-bold text-slate-900">
                                                ${parseFloat(member.effective_rate?.toString() || '85.00').toFixed(2)}
                                                <span className="text-[11px] font-normal text-slate-500">/hr</span>
                                            </span>
                                        </td>
                                        {user?.role === 'SU' && (
                                            <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                                {member.node_name || 'N/A'}
                                            </td>
                                        )}
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                            <div className="text-sm text-gray-500">{member.language_preference}</div>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                            <div className="text-sm text-gray-500">{member.domain}</div>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm space-x-2">
                                            {member.status === 'pending' && (
                                                <>
                                                    <button
                                                        onClick={() => handleApprove(member.id)}
                                                        disabled={actionLoading === member.id}
                                                        className="text-green-600 hover:text-green-900 disabled:opacity-50"
                                                    >
                                                        {actionLoading === member.id ? '...' : 'Approve'}
                                                    </button>
                                                    <button
                                                        onClick={() => handleResendConfirmation(member.id)}
                                                        disabled={actionLoading === member.id}
                                                        className="text-blue-600 hover:text-blue-900 disabled:opacity-50"
                                                    >
                                                        Resend Invite
                                                    </button>
                                                </>
                                            )}
                                            {member.status !== 'inactive' && (
                                                <button
                                                    onClick={() => handleDelete(member.id, member.full_name)}
                                                    disabled={actionLoading === member.id}
                                                    className="text-red-600 hover:text-red-900 disabled:opacity-50"
                                                >
                                                    <TrashIcon className="w-6 h-6" strokeWidth={3} />
                                                </button>
                                            )}
                                            <button
                                                onClick={() => startEdit(member)}
                                                disabled={actionLoading === member.id}
                                                className="text-sky-600 hover:text-sky-900 disabled:opacity-50"
                                            >
                                                <PencilIcon className="w-6 h-6" strokeWidth={3} />
                                            </button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        {sortedMembers.length === 0 && (
                            <div className="text-center py-8 text-gray-500">
                                No members found
                            </div>
                        )}
                    </div>
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                    <div className="flex justify-between items-center mt-6">
                        <span className="text-sm text-gray-600">
                            Showing {sortedMembers.length} of {total} members
                        </span>
                        <div className="flex gap-2">
                            <button
                                onClick={() => setPage(p => Math.max(1, p - 1))}
                                disabled={page === 1}
                                className="btn-secondary btn-xs"
                            >
                                Previous
                            </button>
                            <span className="px-3 py-1 text-sm">
                                Page {page} of {totalPages}
                            </span>
                            <button
                                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                                disabled={page === totalPages}
                                className="btn-secondary btn-xs"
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

