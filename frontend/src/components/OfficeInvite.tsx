import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';

interface LinkResult {
    inviteUrl: string;
    invite: { id: number; nodeName: string; email: string };
}

export function OfficeInvite({ nodes }: { nodes?: { id: number; name: string }[] }) {
    const [result, setResult] = useState<LinkResult | null>(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');

    async function generate(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setBusy(true);
        setMessage('');
        try {
            setResult(await api<LinkResult>('/api/invites', {
                method: 'POST',
                body: JSON.stringify({ email: data.get('email'), nodeId: data.get('nodeId') }),
            }));
        } catch (error) {
            setMessage(error instanceof Error ? error.message : 'Could not create invite.');
        } finally {
            setBusy(false);
        }
    }

    async function revoke() {
        if (!result) return;
        setBusy(true);
        try {
            await api('/api/invites/' + result.invite.id, { method: 'DELETE' });
            setResult(null);
            setMessage('Invite revoked.');
        } catch (error) {
            setMessage(error instanceof Error ? error.message : 'Could not revoke invite.');
        } finally {
            setBusy(false);
        }
    }

    return (
        <details className="card p-4 text-sm">
            <summary className="cursor-pointer font-semibold">Invite an Office Manager</summary>
            {result ? (
                <div className="mt-3 space-y-3">
                    <p>Share this link privately with <strong>{result.invite.email}</strong> to grant Office Manager access to {result.invite.nodeName}. It works once and expires in 7 days.</p>
                    <input aria-label="Invite link" className="input-field" readOnly value={result.inviteUrl} onFocus={e => e.target.select()} />
                    <div className="flex flex-wrap gap-2">
                        <button className="btn-primary btn-sm" onClick={async () => {
                            try {
                                await navigator.clipboard.writeText(result.inviteUrl);
                                setMessage('Link copied.');
                            } catch {
                                setMessage('Select the link above and copy it manually.');
                            }
                        }}>Copy link</button>
                        <button className="btn-secondary btn-sm" disabled={busy} onClick={revoke}>Revoke link</button>
                        <button className="btn-secondary btn-sm" disabled={busy} onClick={() => { setResult(null); setMessage(''); }}>Done</button>
                    </div>
                </div>
            ) : (
                <form onSubmit={generate} className="mt-3 flex flex-wrap items-end gap-3">
                    {nodes && <label>Company
                        <select className="input-field" name="nodeId" required defaultValue="">
                            <option value="" disabled>Select company</option>
                            {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
                        </select>
                    </label>}
                    <label>Office Manager email
                        <input className="input-field" name="email" required type="email" maxLength={255} />
                    </label>
                    <button className="btn-primary btn-sm" disabled={busy}>Generate invite link</button>
                </form>
            )}
            {message && <p role="status" className="mt-2">{message}</p>}
        </details>
    );
}
