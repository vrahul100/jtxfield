import { useState } from 'react';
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
            toast.success(value ? 'Site foreman updated' : 'Site foreman cleared');
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not update foreman');
        } finally {
            await refresh();
            setSaving(false);
        }
    }

    return <div className="mt-3 border-t pt-3 flex flex-wrap items-start gap-5 text-sm">
        <label className="flex items-center gap-3 font-medium">
            Foreman
            <select className="input-field max-w-56" aria-label={`Foreman for ${site.name}`}
                disabled={saving || !site.foremen?.length} value={site.foreman_id ?? ''}
                onChange={event => void assign(event.target.value)}>
                <option value="">Unassigned</option>
                {site.foremen?.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
        </label>
        {!site.foremen?.length && <a className="py-2 text-sky-700 underline" href="/members">Add a foreman</a>}
        <details className="py-2">
            <summary className="cursor-pointer font-medium">On site today ({crew.length})</summary>
            <p className="mt-1 text-xs text-gray-500">Based on today’s latest check-in or work activity.</p>
            <ul className="mt-2 space-y-1">{crew.map(person => <li key={person.id}>{person.name}</li>)}</ul>
        </details>
    </div>;
}
