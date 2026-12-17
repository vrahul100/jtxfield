import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, Building2, CheckCircle2, Lock, RotateCw } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface InviteInfoResponse {
    invite: {
        companyName: string;
        email: string | null;
        fullName: string | null;
        invitedByName: string | null;
        expiresAt: string;
        status: string;
    };
}

interface LegalMetadata {
    termsVersion: string;
    privacyVersion: string;
}

const FALLBACK_META: LegalMetadata = {
    termsVersion: '2026-12-v1',
    privacyVersion: '2026-12-v1',
};

export function AcceptInvite() {
    const { token = '' } = useParams();
    const { acceptInvite } = useAuth();
    const { toast } = useToast();
    const navigate = useNavigate();

    const [loadingInvite, setLoadingInvite] = useState(true);
    const [inviteError, setInviteError] = useState('');
    const [invite, setInvite] = useState<InviteInfoResponse['invite'] | null>(null);
    const [meta, setMeta] = useState<LegalMetadata>(FALLBACK_META);

    const [fullName, setFullName] = useState('');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [agreed, setAgreed] = useState(false);
    const [formError, setFormError] = useState('');
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        let cancelled = false;
        setLoadingInvite(true);
        setInviteError('');

        Promise.all([
            api<InviteInfoResponse>(`/api/invites/${encodeURIComponent(token)}`),
            api<LegalMetadata>('/api/legal/current').catch(() => FALLBACK_META),
        ])
            .then(([inviteData, legalMeta]) => {
                if (cancelled) return;
                setInvite(inviteData.invite);
                if (inviteData.invite.fullName) setFullName(inviteData.invite.fullName);
                if (inviteData.invite.email) setEmail(inviteData.invite.email);
                if (legalMeta?.termsVersion) setMeta(legalMeta);
            })
            .catch((err: any) => {
                if (cancelled) return;
                setInvite(null);
                setInviteError(err?.message || 'This invite link is invalid or has expired.');
            })
            .finally(() => {
                if (!cancelled) setLoadingInvite(false);
            });

        return () => {
            cancelled = true;
        };
    }, [token]);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setFormError('');

        if (fullName.trim().length < 2) {
            setFormError('Full name must be at least 2 characters.');
            return;
        }
        if (!email.trim()) {
            setFormError('Please enter your work email address.');
            return;
        }
        if (password.length < 8) {
            setFormError('Password must be at least 8 characters.');
            return;
        }
        if (password !== confirmPassword) {
            setFormError('Passwords do not match.');
            return;
        }
        if (!agreed) {
            setFormError('Please accept the Terms of Service, Privacy Policy, and Software License.');
            return;
        }

        setSubmitting(true);
        try {
            await acceptInvite(token, {
                fullName: fullName.trim(),
                email: invite?.email ? invite.email : email.trim(),
                password,
                acceptTerms: true,
                termsVersion: meta.termsVersion,
                privacyVersion: meta.privacyVersion,
            });
            toast.success(`Joined ${invite?.companyName || 'company workspace'} as Office Manager.`);
            navigate('/crew', { replace: true });
        } catch (err: any) {
            setFormError(err?.message || 'Unable to accept invite. Please try again.');
        } finally {
            setSubmitting(false);
        }
    };

    const lockedEmail = Boolean(invite?.email);

    return (
        <div className="h-full overflow-y-auto bg-gradient-to-br from-primary-100 via-primary-50 to-accent-100 flex items-start justify-center p-4 py-8">
            <div className="card max-w-md w-full border-t-4 border-t-accent-500 p-7 sm:p-8 my-auto">
                <div className="flex justify-center mb-6">
                    <a href="/" className="brand-logo w-44" aria-label="Jentyx home">
                        <img src="/logo.jpg" alt="Jentyx" />
                    </a>
                </div>

                {loadingInvite ? (
                    <div className="py-10 text-center space-y-3">
                        <RotateCw className="w-6 h-6 animate-spin text-primary-600 mx-auto" />
                        <p className="text-sm font-medium text-slate-600">Checking your invite link...</p>
                    </div>
                ) : inviteError || !invite ? (
                    <div className="text-center space-y-4 py-2">
                        <div className="mx-auto w-12 h-12 rounded-full bg-amber-100 text-amber-800 flex items-center justify-center">
                            <AlertTriangle className="w-6 h-6" aria-hidden="true" />
                        </div>
                        <h1 className="text-xl font-bold text-primary-950">Invite Unavailable</h1>
                        <p className="text-sm text-slate-600 leading-relaxed">
                            {inviteError || 'This invite link is no longer valid.'}
                        </p>
                        <div className="pt-2 flex flex-col sm:flex-row gap-2 justify-center">
                            <Link to="/login" className="btn-secondary btn-sm">
                                Go to Sign In
                            </Link>
                            <Link to="/signup" className="btn-primary btn-sm">
                                Create New Company
                            </Link>
                        </div>
                    </div>
                ) : (
                    <>
                        <div className="text-center mb-6">
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary-50 border border-primary-200 px-3 py-1 text-xs font-bold text-primary-800 mb-3">
                                <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
                                Office Manager Invite
                            </span>
                            <h1 className="text-2xl font-bold text-primary-950">
                                Join {invite.companyName}
                            </h1>
                            <p className="text-sm text-slate-600 mt-1">
                                {invite.invitedByName
                                    ? `Invited by ${invite.invitedByName} — set your login to get started.`
                                    : 'Set your name and password to activate your Office Manager login.'}
                            </p>
                        </div>

                        <form onSubmit={handleSubmit} className="space-y-4">
                            {formError && (
                                <div role="alert" className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded-lg text-sm font-medium">
                                    {formError}
                                </div>
                            )}

                            <div>
                                <label htmlFor="invite-name" className="block text-sm font-medium text-slate-700 mb-1">
                                    Full Name
                                </label>
                                <input
                                    id="invite-name"
                                    type="text"
                                    value={fullName}
                                    onChange={(e) => setFullName(e.target.value)}
                                    className="input-field"
                                    placeholder="Sarah Williams"
                                    minLength={2}
                                    maxLength={100}
                                    required
                                    autoFocus
                                />
                            </div>

                            <div>
                                <label htmlFor="invite-email" className="block text-sm font-medium text-slate-700 mb-1">
                                    Work Email
                                </label>
                                <div className="relative">
                                    <input
                                        id="invite-email"
                                        type="email"
                                        value={email}
                                        onChange={(e) => !lockedEmail && setEmail(e.target.value)}
                                        readOnly={lockedEmail}
                                        className={`input-field ${lockedEmail ? 'bg-slate-100 text-slate-700 pr-9 cursor-not-allowed' : ''}`}
                                        placeholder="you@company.com"
                                        autoComplete="email"
                                        required
                                    />
                                    {lockedEmail && (
                                        <Lock className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                                    )}
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <div>
                                    <label htmlFor="invite-password" className="block text-sm font-medium text-slate-700 mb-1">
                                        Password
                                    </label>
                                    <input
                                        id="invite-password"
                                        type="password"
                                        value={password}
                                        onChange={(e) => setPassword(e.target.value)}
                                        className="input-field"
                                        placeholder="Min. 8 chars"
                                        minLength={8}
                                        autoComplete="new-password"
                                        required
                                    />
                                </div>
                                <div>
                                    <label htmlFor="invite-confirm" className="block text-sm font-medium text-slate-700 mb-1">
                                        Confirm Password
                                    </label>
                                    <input
                                        id="invite-confirm"
                                        type="password"
                                        value={confirmPassword}
                                        onChange={(e) => setConfirmPassword(e.target.value)}
                                        className="input-field"
                                        placeholder="••••••••"
                                        minLength={8}
                                        autoComplete="new-password"
                                        required
                                    />
                                </div>
                            </div>

                            <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-xs text-slate-700 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={agreed}
                                    onChange={(e) => setAgreed(e.target.checked)}
                                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500 cursor-pointer"
                                    required
                                />
                                <span className="leading-relaxed">
                                    I agree to the{' '}
                                    <Link
                                        to="/legal/terms"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="font-semibold text-primary-700 hover:text-primary-900 underline underline-offset-2"
                                    >
                                        Terms of Service
                                    </Link>
                                    ,{' '}
                                    <Link
                                        to="/legal/privacy"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="font-semibold text-primary-700 hover:text-primary-900 underline underline-offset-2"
                                    >
                                        Privacy Policy
                                    </Link>
                                    , and{' '}
                                    <Link
                                        to="/legal/license"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="font-semibold text-primary-700 hover:text-primary-900 underline underline-offset-2"
                                    >
                                        Software License
                                    </Link>
                                    .
                                </span>
                            </label>

                            <button
                                type="submit"
                                disabled={submitting}
                                className="w-full btn-primary btn-md shadow-md shadow-primary-600/20"
                            >
                                <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                                {submitting ? 'Activating account...' : `Join ${invite.companyName}`}
                            </button>
                        </form>
                    </>
                )}
            </div>
        </div>
    );
}
