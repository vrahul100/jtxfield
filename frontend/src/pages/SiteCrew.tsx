import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface Person { id: number; name: string }
interface Site {
    id: number;
    name: string;
    foreman_id: number | null;
    foremen: Person[] | null;
    crew_today: Person[] | null;
}

export function SiteCrew({ site, refresh }: { site: Site; refresh: () => Promise<void> }) {
    const [saving, setSaving] = useState(false);
    const { toast } = useToast();
    const crew = site.crew_today ?? [];

    async function assign(value: string) {
        setSaving(true);
        try {
            await api(`/api/projects/${site.id}/foreman`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ foremanId: value ? Number(value) : null, previousForemanId: site.foreman_id }),
            });
            toast.success(value ? 'Site digest lead updated' : 'Site digest lead cleared');
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not update site lead');
        } finally {
            await refresh();
            setSaving(false);
        }
    }

    return <div className="mt-3 border-t border-slate-200 pt-3 flex flex-wrap items-start gap-5 text-sm">
        <label className="flex items-center gap-3 font-medium text-slate-700">
            <span>Site Lead <span className="text-xs font-normal text-slate-500">(optional · digests)</span></span>
            <select className="input-field max-w-56" aria-label={`Site lead for ${site.name}`}
                disabled={saving || !site.foremen?.length} value={site.foreman_id ?? ''}
                onChange={event => void assign(event.target.value)}>
                <option value="">Any Field Lead (default)</option>
                {site.foremen?.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
        </label>
        {!site.foremen?.length && <Link className="py-2 text-primary-700 hover:text-primary-800 underline font-medium" to="/members">Promote a Field Lead</Link>}
        <details className="py-2">
            <summary className="cursor-pointer font-medium text-slate-700">On site today ({crew.length})</summary>
            <p className="mt-1 text-xs text-slate-500">Based on today’s latest check-in or work activity.</p>
            {crew.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                    {crew.map(person => (
                        <li key={person.id} className="badge-neutral">{person.name}</li>
                    ))}
                </ul>
            )}
        </details>
    </div>;
}
