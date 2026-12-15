import { useState } from 'react';
import { Layout } from '../components/Layout';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { Settings2, ArrowRight, CheckCircle2 } from 'lucide-react';

const INTEGRATIONS = [
    { id: 'procore', name: 'Procore', desc: 'Sync timesheets, photos, and daily logs directly to Procore.', icon: '🏗️' },
    { id: 'samsara', name: 'Samsara', desc: 'Fleet tracking and equipment hours integrated with Jentyx.', icon: '🚚' },
    { id: 'quickbooks', name: 'QuickBooks', desc: 'Push approved hours and billable values to QuickBooks Payroll.', icon: '💼' }
];

export function Integrations() {
    const { toast } = useToast();
    const [submitting, setSubmitting] = useState<string | null>(null);
    const [submitted, setSubmitted] = useState<string[]>([]);

    const handleInterest = async (id: string, name: string) => {
        setSubmitting(id);
        try {
            await api('/api/integrations/interest', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ integrationName: name })
            });
            setSubmitted(prev => [...prev, id]);
            toast.success(`Early access interest registered for ${name}`);
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Failed to register interest');
        } finally {
            setSubmitting(null);
        }
    };

    return (
        <Layout>
            <div className="max-w-4xl mx-auto py-6 space-y-6">
                <div>
                    <h1 className="text-2xl font-bold text-primary-950 flex items-center gap-2">
                        <Settings2 className="w-6 h-6 text-primary-700" />
                        Integrations
                    </h1>
                    <p className="text-sm text-slate-600 mt-1">
                        Connect Jentyx with your existing tools. Let us know which connections you need first.
                    </p>
                </div>

                <div className="grid md:grid-cols-2 gap-6">
                    {INTEGRATIONS.map(int => (
                        <div key={int.id} className="card p-6 border border-primary-100 hover:border-primary-300 transition-colors">
                            <div className="flex items-start gap-4">
                                <div className="w-12 h-12 bg-primary-50 border border-primary-100 rounded-xl flex items-center justify-center text-2xl shrink-0">
                                    {int.icon}
                                </div>
                                <div className="flex-1 min-w-0">
                                    <h3 className="text-xl font-bold text-slate-900 mb-2">{int.name}</h3>
                                    <p className="text-sm text-slate-600 mb-6">{int.desc}</p>

                                    {submitted.includes(int.id) ? (
                                        <span className="badge-emerald">
                                            <CheckCircle2 className="w-4 h-4" />
                                            Interest Registered
                                        </span>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={() => handleInterest(int.id, int.name)}
                                            disabled={submitting === int.id}
                                            className="btn-soft-primary group"
                                        >
                                            <span>{submitting === int.id ? 'Registering...' : 'Request Early Access'}</span>
                                            <ArrowRight className="w-4 h-4 ml-1.5 group-hover:translate-x-1 transition-transform" />
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </Layout>
    );
}
