import { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { useConfirm } from '../lib/confirm';
import { Check, Clock, TrashIcon, PencilIcon } from 'lucide-react';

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
    managed_sites?: string[];
    last_site?: string | null;
    effective_rate?: number;
    base_rate?: number;
    location_consent_at?: string | null;
    location_consent_version?: string | null;
    terms_accepted_at?: string | null;
    terms_version?: string | null;
    terms_accepted_channel?: string | null;
    created_at: string;
}

const EMPTY_FORM = {
    name: '',
    phone: '',
    language: 'en',
    domain: 'construction',
    role: 'General Labor',
    memberKind: 'worker' as 'worker' | 'foreman',
    locationConsent: false,
};

export function Members() {
    const { user } = useAuth();
    const { toast } = useToast();
    const confirm = useConfirm();
    const [members, setMembers] = useState<Member[]>([]);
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

            const data = await api<{ members?: Member[]; totalPages?: number; total?: number }>(
                `/api/members?${params.toString()}`
            );
            if (data?.members && Array.isArray(data.members)) {
                setMembers(data.members);
                setTotalPages(data.totalPages || 1);
                setTotal(data.total || 0);
            } else {
                setMembers([]);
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
            toast.success('Member approved!');
            fetchMembers();
        } catch (error) {
            console.error('Failed to approve member:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to approve member');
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
            locationConsent: Boolean(member.location_consent_at),
        });
        setShowAddForm(false);
        window.scrollTo(0, 0);
    };

    const getStatusBadge = (status: string) => {
        switch (status) {
            case 'active':
                return 'badge-emerald';
            case 'pending':
                return 'badge-amber';
            case 'inactive':
                return 'badge-neutral';
            default:
                return 'badge-neutral';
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
                            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900">Crew directory</h1>
                            <p className="text-xs text-slate-500 mt-0.5">
                                Manage crew members, foremen, GPS opt-ins, and Terms compliance.
                            </p>
                        </div>
                        <div className="flex gap-2">
                            <button
                                onClick={() => fetchMembers()}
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
                            <h2 className="text-xl font-semibold text-slate-900">
                                {editingMember ? 'Edit crew member' : 'Invite worker'}
                            </h2>
                            <button
                                onClick={() => {
                                    setShowAddForm(false);
                                    setEditingMember(null);
                                    setFormData(EMPTY_FORM);
                                }}
                                className="text-slate-500 hover:text-slate-700"
                            >
                                &times;
                            </button>
                        </div>
                        {formError && (
                            <div className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded mb-4">
                                {formError}
                            </div>
                        )}
                        <form onSubmit={editingMember ? handleUpdateMember : handleAddMember} className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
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
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Phone Number
                                </label>
                                <input
                                    type="tel"
                                    value={formData.phone}
                                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                                    className={`input-field ${editingMember ? 'bg-slate-100 cursor-not-allowed' : ''}`}
                                    placeholder="+15551234567"
                                    required
                                    disabled={!!editingMember}
                                />
                                {!editingMember && (
                                    <p className="text-sm text-slate-500 mt-1">
                                        Member will receive a WhatsApp invitation to join your team.
                                    </p>
                                )}
                                {editingMember && (
                                    <p className="text-sm text-slate-500 mt-1">
                                        Phone number cannot be changed.
                                    </p>
                                )}
                            </div>
                            <label className="block text-sm font-medium text-slate-700">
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
                                        <label className="block text-sm font-medium text-slate-700 mb-1">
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
                                <label className="block text-sm font-medium text-slate-700 mb-1">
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
                                <p className="text-xs text-slate-500 mt-1">
                                    Worker rate will automatically calculate from the node's <Link to="/rate-card" className="text-primary-600 font-semibold hover:underline">Rate Card</Link>.
                                </p>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-100">
                                <div>
                                    <label className="block text-sm font-medium text-slate-700 mb-1">
                                        Field Role (WhatsApp)
                                    </label>
                                    <select
                                        value={formData.memberKind}
                                        onChange={(e) => {
                                            const nextKind = e.target.value === 'foreman' ? 'foreman' : 'worker';
                                            setFormData({
                                                ...formData,
                                                memberKind: nextKind,
                                            });
                                        }}
                                        className="input-field w-full"
                                    >
                                        <option value="worker">Crew (Logs Own Work)</option>
                                        <option value="foreman">Field Lead (Coordinates All Sites & Crew)</option>
                                    </select>
                                    <p className="text-xs text-slate-500 mt-1">
                                        Field Leads can coordinate any active site or crew on WhatsApp (without access to billing rates or payroll).
                                    </p>
                                </div>
                                {editingMember && (
                                    <div className="md:col-span-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
                                        <label className="flex items-center gap-2 text-sm font-medium text-slate-800 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={formData.locationConsent}
                                                onChange={(e) => setFormData({ ...formData, locationConsent: e.target.checked })}
                                                className="h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500"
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
                    <div className="flex flex-wrap gap-4">
                        <div>
                            <label className="block text-sm font-medium text-slate-700 mb-1">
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
                            <label className="block text-sm font-medium text-slate-700 mb-1">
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
                        <table className="min-w-full divide-y divide-slate-200">
                            <thead className="bg-slate-50">
                                <tr>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Name
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Phone
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Status
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Terms
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Role / Position
                                    </th>
                                    <th className="px-6 py-3 text-center text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Rate ($/hr)
                                    </th>
                                    {user?.role === 'SU' && (
                                        <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                            Node
                                        </th>
                                    )}
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Language
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Domain
                                    </th>
                                    <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Actions
                                    </th>
                                </tr>
                            </thead>
                            <tbody className="bg-white divide-y divide-slate-200">
                                {sortedMembers.map((member: Member) => {
                                    const termsTitle = member.terms_version
                                        ? `Accepted ${member.terms_version}${
                                              member.terms_accepted_at
                                                  ? ` on ${new Date(member.terms_accepted_at).toLocaleDateString()}`
                                                  : ''
                                          }${member.terms_accepted_channel ? ` via ${member.terms_accepted_channel}` : ''}`
                                        : 'Pending Terms acceptance';
                                    return (
                                    <tr key={member.id} className="hover:bg-slate-50/80 transition-colors">
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <div className="flex items-center gap-2">
                                                <span className="text-sm font-medium text-slate-900">
                                                    {member.full_name || '(No name)'}
                                                </span>
                                                {member.member_kind === 'foreman' && (
                                                    <span className="badge-amber">
                                                        Field Lead
                                                    </span>
                                                )}
                                                {member.location_consent_at && (
                                                    <span
                                                        className="badge-emerald"
                                                        title={`Opted in on ${new Date(member.location_consent_at).toLocaleDateString()}`}
                                                    >
                                                        📍 GPS Opt-In
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-xs text-slate-500 mt-1">
                                                {member.member_kind === 'foreman' ? (
                                                    <Link to="/projects" className="text-primary-700 hover:underline">
                                                        {member.managed_sites?.length
                                                            ? `Digest lead · ${member.managed_sites.join(', ')}`
                                                            : 'All active sites'}
                                                    </Link>
                                                ) : member.last_site && <>Last known site · {member.last_site}</>}
                                            </div>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <div className="text-sm text-slate-600">{member.phone_number}</div>
                                        </td>

                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <span className={getStatusBadge(member.status)}>
                                                {getStatusLabel(member.status)}
                                            </span>
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            {member.terms_version ? (
                                                <span className="badge-emerald" title={termsTitle}>
                                                    <Check className="w-3 h-3" aria-hidden="true" />
                                                    Terms &#10003;
                                                </span>
                                            ) : (
                                                <span className="badge-amber" title={termsTitle}>
                                                    <Clock className="w-3 h-3" aria-hidden="true" />
                                                    Pending Terms
                                                </span>
                                            )}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap">
                                            <span className="badge-primary">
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
                                            <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-600">
                                                {member.node_name || 'N/A'}
                                            </td>
                                        )}
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-600">
                                            {member.language_preference}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-600">
                                            {member.domain}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-right text-sm space-x-2">
                                            {member.status === 'pending' && (
                                                <>
                                                    <button
                                                        onClick={() => handleApprove(member.id)}
                                                        disabled={actionLoading === member.id}
                                                        className="btn-secondary btn-xs text-emerald-700 border-emerald-200 hover:bg-emerald-50 disabled:opacity-50"
                                                    >
                                                        {actionLoading === member.id ? '...' : 'Approve'}
                                                    </button>
                                                    <button
                                                        onClick={() => handleResendConfirmation(member.id)}
                                                        disabled={actionLoading === member.id}
                                                        className="btn-secondary btn-xs text-primary-700 disabled:opacity-50"
                                                    >
                                                        Resend Invite
                                                    </button>
                                                </>
                                            )}
                                            {member.status !== 'inactive' && (
                                                <button
                                                    onClick={() => handleDelete(member.id, member.full_name)}
                                                    disabled={actionLoading === member.id}
                                                    className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors disabled:opacity-50"
                                                    title="Delete member"
                                                >
                                                    <TrashIcon className="w-4 h-4" />
                                                </button>
                                            )}
                                            <button
                                                onClick={() => startEdit(member)}
                                                disabled={actionLoading === member.id}
                                                className="p-1.5 text-slate-500 hover:text-primary-600 hover:bg-slate-100 rounded-lg transition-colors disabled:opacity-50"
                                                title="Edit member"
                                            >
                                                <PencilIcon className="w-4 h-4" />
                                            </button>
                                        </td>
                                    </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                        {sortedMembers.length === 0 && (
                            <div className="text-center py-8 text-slate-500">
                                No members found
                            </div>
                        )}
                    </div>
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                    <div className="flex justify-between items-center mt-6">
                        <span className="text-sm text-slate-600">
                            Showing {sortedMembers.length} of {total} members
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

