import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, ExternalLink, LogOut, ShieldCheck } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface LegalMetadata {
    termsVersion: string;
    privacyVersion: string;
    licenseVersion: string;
    effectiveDate: string;
}

const FALLBACK_META: LegalMetadata = {
    termsVersion: '2026-12-v1',
    privacyVersion: '2026-12-v1',
    licenseVersion: '2026-12-v1',
    effectiveDate: '2026-12-15',
};

export function TermsAcceptanceModal() {
    const { user, acceptTerms, logout } = useAuth();
    const { toast } = useToast();
    const navigate = useNavigate();

    const [meta, setMeta] = useState<LegalMetadata>(FALLBACK_META);
    const [agreed, setAgreed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [signingOut, setSigningOut] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let cancelled = false;
        api<LegalMetadata>('/api/legal/current')
            .then((data) => {
                if (!cancelled && data?.termsVersion) {
                    setMeta(data);
                }
            })
            .catch(() => {
                // Keep fallback version metadata if offline.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleAccept = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!agreed || submitting) return;
        setError('');
        setSubmitting(true);
        try {
            await acceptTerms(meta.termsVersion, meta.privacyVersion);
            toast.success('Terms and Privacy Policy accepted.');
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to record acceptance. Please try again.';
            setError(msg);
            toast.error(msg);
        } finally {
            setSubmitting(false);
        }
    };

    const handleSignOut = async () => {
        setSigningOut(true);
        try {
            await logout();
            navigate('/login', { replace: true });
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to sign out';
            setError(msg);
            setSigningOut(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
            role="dialog"
            aria-modal="true"
            aria-labelledby="terms-modal-title"
        >
            <div className="card w-full max-w-lg border-t-4 border-t-accent-500 p-6 sm:p-8 my-auto shadow-xl">
                <div className="flex items-center justify-between gap-3 mb-4">
                    <div className="brand-logo w-28">
                        <img src="/logo.jpg" alt="Jentyx" />
                    </div>
                    <span className="badge-primary">
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        Version {meta.termsVersion}
                    </span>
                </div>

                <h2 id="terms-modal-title" className="text-xl font-bold text-primary-950">
                    Review &amp; Accept Updated Terms
                </h2>
                <p className="mt-1 text-sm text-slate-600">
                    {user?.termsVersion
                        ? `Our legal terms have been updated from ${user.termsVersion} to ${meta.termsVersion}. Please review and accept to continue.`
                        : 'Before accessing your workspace, please review and accept the Jentyx Field legal terms.'}
                </p>

                <ul className="mt-4 space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
                    <li className="flex items-start gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-primary-600 mt-0.5" aria-hidden="true" />
                        <span>
                            <strong>AI Assistance &amp; Payroll Review:</strong> Voice transcription, photo checks, and
                            chat routing are productivity aids; contractors &amp; Office Managers remain responsible for
                            approving timesheets, payroll exports, and Change Orders.
                        </span>
                    </li>
                    <li className="flex items-start gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-primary-600 mt-0.5" aria-hidden="true" />
                        <span>
                            <strong>Optional Point-in-Time GPS Check:</strong> Only requested when a worker taps a
                            shift-start or job-switch link (no continuous background tracking); revocable anytime via{' '}
                            <code className="font-mono">LOCATION OFF</code>.
                        </span>
                    </li>
                    <li className="flex items-start gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-primary-600 mt-0.5" aria-hidden="true" />
                        <span>
                            <strong>WhatsApp / SMS Messaging:</strong> Standard carrier/data rates may apply; crew can
                            reply <code className="font-mono">STOP</code> or <code className="font-mono">HELP</code>{' '}
                            anytime.
                        </span>
                    </li>
                    <li className="flex items-start gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-primary-600 mt-0.5" aria-hidden="true" />
                        <span>
                            <strong>Customer Data Ownership:</strong> Your organization retains ownership of all work
                            tickets, photos, voice notes, timesheets, and Change Order PDFs.
                        </span>
                    </li>
                </ul>

                <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs font-medium text-primary-700">
                    <a
                        href="/legal/terms"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 hover:text-primary-900 underline underline-offset-2"
                    >
                        Terms of Service
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                    <a
                        href="/legal/privacy"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 hover:text-primary-900 underline underline-offset-2"
                    >
                        Privacy Policy
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                    <a
                        href="/legal/license"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 hover:text-primary-900 underline underline-offset-2"
                    >
                        Software License (EULA)
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                </div>

                {error && (
                    <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
                        {error}
                    </div>
                )}

                <form onSubmit={handleAccept} className="mt-5 space-y-4">
                    <label className="flex items-start gap-2.5 text-sm text-slate-800 cursor-pointer select-none">
                        <input
                            type="checkbox"
                            checked={agreed}
                            onChange={(e) => setAgreed(e.target.checked)}
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500"
                        />
                        <span>
                            I have read and agree to the Terms of Service, Privacy Policy, and Software License (EULA).
                        </span>
                    </label>

                    <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2 pt-2">
                        <button
                            type="button"
                            onClick={handleSignOut}
                            disabled={submitting || signingOut}
                            className="btn-secondary btn-md"
                        >
                            <LogOut className="h-4 w-4" aria-hidden="true" />
                            <span>{signingOut ? 'Signing out...' : 'Sign Out'}</span>
                        </button>
                        <button
                            type="submit"
                            disabled={!agreed || submitting || signingOut}
                            className="btn-primary btn-md"
                        >
                            {submitting ? 'Saving...' : 'Accept & Continue'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
