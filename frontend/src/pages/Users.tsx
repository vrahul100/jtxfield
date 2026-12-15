import { useState, useEffect } from 'react';
import { Check, Clock, Plus, RefreshCw, Shield } from 'lucide-react';
import { Layout } from '../components/Layout';
import { api } from '../lib/api';
import { useConfirm } from '../lib/confirm';
import { useToast } from '../lib/toast';

interface User {
    id: number;
    email: string;
    role: 'OM' | 'SU';
    nodeId?: number | null;
    nodeName?: string | null;
    fullName?: string | null;
    isActive: boolean;
    createdAt: string;
    termsAcceptedAt?: string | null;
    termsVersion?: string | null;
}

interface Node {
    id: number;
    name: string;
}

export function Users() {
    const confirm = useConfirm();
    const { toast } = useToast();
    const [users, setUsers] = useState<User[]>([]);
    const [nodes, setNodes] = useState<Node[]>([]);
    const [loading, setLoading] = useState(true);
    const [showForm, setShowForm] = useState(false);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [formData, setFormData] = useState({
        email: '',
        password: '',
        role: 'OM' as 'OM' | 'SU',
        nodeId: '',
    });
    const [refreshing, setRefreshing] = useState(false);

    useEffect(() => {
        fetchData();
    }, []);

    const fetchData = async () => {
        setRefreshing(true);
        try {
            const [usersData, nodesData] = await Promise.all([
                api<{ users?: User[] }>('/api/users').catch(() => null),
                api<{ nodes?: Node[] }>('/api/nodes').catch(() => null),
            ]);

            if (usersData?.users && Array.isArray(usersData.users)) {
                setUsers(usersData.users);
            } else {
                setUsers([]);
            }
            if (nodesData?.nodes && Array.isArray(nodesData.nodes)) {
                setNodes(nodesData.nodes);
            } else {
                setNodes([]);
            }
        } catch (error) {
            setUsers([]);
            setNodes([]);
            console.error('Failed to fetch data:', error);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const url = editingId ? `/api/users/${editingId}` : '/api/users';
        const method = editingId ? 'PUT' : 'POST';

        const payload: Record<string, unknown> = {
            email: formData.email,
            role: formData.role,
        };

        if (formData.password.trim()) {
            payload.password = formData.password;
        }

        if (formData.role === 'OM' && formData.nodeId) {
            payload.nodeId = parseInt(formData.nodeId, 10);
        } else if (formData.role === 'SU') {
            payload.nodeId = null;
        }

        try {
            await api(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            resetForm();
            toast.success(editingId ? 'User updated' : 'User created');
            fetchData();
        } catch (error) {
            console.error('Failed to save user:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to save user');
        }
    };

    const handleEdit = (user: User) => {
        setEditingId(user.id);
        setFormData({
            email: user.email,
            password: '',
            role: user.role,
            nodeId: user.nodeId?.toString() || '',
        });
        setShowForm(true);
    };

    const handleDelete = async (id: number) => {
        const ok = await confirm({
            title: 'Deactivate user',
            message: 'Are you sure you want to deactivate this user?',
            confirmLabel: 'Deactivate',
            danger: true,
        });
        if (!ok) return;

        try {
            await api(`/api/users/${id}`, { method: 'DELETE' });
            toast.success('User deactivated');
            fetchData();
        } catch (error) {
            console.error('Failed to delete user:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to deactivate user');
        }
    };

    const resetForm = () => {
        setFormData({ email: '', password: '', role: 'OM', nodeId: '' });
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
            <div className="py-6 space-y-6">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                        <h1 className="text-2xl font-bold text-primary-950 flex items-center gap-2">
                            <Shield className="w-6 h-6 text-primary-700" />
                            Users
                        </h1>
                        <p className="text-sm text-slate-600 mt-1">
                            Manage Office logins (Boss & delegated Office Managers scoped to one company) and platform Super Users (SU).
                        </p>
                    </div>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => fetchData()}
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
                            {showForm ? 'Cancel' : 'Add User'}
                        </button>
                    </div>
                </div>

                {/* User Form */}
                {showForm && (
                    <div className="card p-6">
                        <h2 className="text-xl font-semibold text-primary-950 mb-4">
                            {editingId ? 'Edit User' : 'Add New User'}
                        </h2>
                        <form onSubmit={handleSubmit} className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Email
                                </label>
                                <input
                                    type="email"
                                    value={formData.email}
                                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                                    className="input-field"
                                    required
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    {editingId ? 'New Password (optional)' : 'Password'}
                                </label>
                                <input
                                    type="password"
                                    value={formData.password}
                                    onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                                    className="input-field"
                                    placeholder={editingId ? 'Leave blank to keep current password' : '••••••••'}
                                    required={!editingId}
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    Role
                                </label>
                                <select
                                    value={formData.role}
                                    onChange={(e) => setFormData({ ...formData, role: e.target.value as 'OM' | 'SU' })}
                                    className="input-field"
                                >
                                    <option value="OM">Office (Owner / Delegated Manager)</option>
                                    <option value="SU">Super User (SU)</option>
                                </select>
                            </div>
                            {formData.role === 'OM' && (
                                <div>
                                    <label className="block text-sm font-medium text-slate-700 mb-1">
                                        Assign to Node
                                    </label>
                                    <select
                                        value={formData.nodeId}
                                        onChange={(e) => setFormData({ ...formData, nodeId: e.target.value })}
                                        className="input-field"
                                        required={formData.role === 'OM'}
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
                                    {editingId ? 'Update' : 'Create'} User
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

                {/* Users List */}
                <div className="card overflow-hidden">
                    <div className="overflow-x-auto">
                        <table className="min-w-full divide-y divide-slate-200">
                            <thead className="bg-slate-50">
                                <tr>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Email
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Role
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Node
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Terms
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Status
                                    </th>
                                    <th className="px-6 py-3 text-right text-xs font-semibold uppercase tracking-wider text-slate-500">
                                        Actions
                                    </th>
                                </tr>
                            </thead>
                            <tbody className="bg-white divide-y divide-slate-200">
                                {users.map((user) => {
                                    const termsTitle = user.termsVersion
                                        ? `Accepted ${user.termsVersion}${
                                              user.termsAcceptedAt
                                                  ? ` on ${new Date(user.termsAcceptedAt).toLocaleDateString()}`
                                                  : ''
                                          }`
                                        : 'Pending Terms acceptance';
                                    return (
                                        <tr key={user.id} className="hover:bg-slate-50/80 transition-colors">
                                            <td className="px-6 py-4 whitespace-nowrap">
                                                <div className="text-sm font-medium text-slate-900">
                                                    {user.email}
                                                </div>
                                                {user.fullName && (
                                                    <div className="text-xs text-slate-500">{user.fullName}</div>
                                                )}
                                            </td>
                                            <td className="px-6 py-4 whitespace-nowrap">
                                                <span className={user.role === 'SU' ? 'badge-primary-solid' : 'badge-primary'}>
                                                    {user.role}
                                                </span>
                                            </td>
                                            <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-600">
                                                {user.nodeName || 'All Nodes'}
                                            </td>
                                            <td className="px-6 py-4 whitespace-nowrap">
                                                {user.termsVersion ? (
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
                                                <span className={user.isActive ? 'badge-emerald' : 'badge-neutral'}>
                                                    {user.isActive ? 'Active' : 'Inactive'}
                                                </span>
                                            </td>
                                            <td className="px-6 py-4 whitespace-nowrap text-right text-sm space-x-2">
                                                <button
                                                    type="button"
                                                    onClick={() => handleEdit(user)}
                                                    className="btn-secondary btn-xs"
                                                >
                                                    Edit
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleDelete(user.id)}
                                                    className="btn-danger-outline btn-xs"
                                                >
                                                    Delete
                                                </button>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                        {users.length === 0 && (
                            <div className="text-center py-8 text-slate-500">
                                No users found
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </Layout>
    );
}
