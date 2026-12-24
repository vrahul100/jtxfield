import React, { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { Building2, CheckCircle2 } from 'lucide-react';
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

export function Signup() {
    const { user, loading: authLoading, signup } = useAuth();
    const { toast } = useToast();
    const navigate = useNavigate();

    const [companyName, setCompanyName] = useState('');
    const [fullName, setFullName] = useState('');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [agreed, setAgreed] = useState(false);
    const [meta, setMeta] = useState<LegalMetadata>(FALLBACK_META);
    const [error, setError] = useState('');
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        let cancelled = false;
        api<LegalMetadata>('/api/legal/current')
            .then((data) => {
                if (!cancelled && data?.termsVersion) {
                    setMeta(data);
                }
            })
            .catch(() => {
                // Keep fallback version metadata if unreachable.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    if (!authLoading && user) {
        return <Navigate to="/crew" replace />;
    }

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');

        if (companyName.trim().length < 2) {
            setError('Company name must be at least 2 characters.');
            return;
        }
        if (fullName.trim().length < 2) {
            setError('Full name must be at least 2 characters.');
            return;
        }
        if (password.length < 8) {
            setError('Password must be at least 8 characters.');
            return;
        }
        if (password !== confirmPassword) {
            setError('Passwords do not match.');
            return;
        }
        if (!agreed) {
            setError('Please accept the Terms of Service, Privacy Policy, and Software License.');
            return;
        }

        setSubmitting(true);
        try {
            let detectedTimezone: string | undefined;
            try {
                detectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
            } catch {
                detectedTimezone = undefined;
            }
            await signup({
                companyName: companyName.trim(),
                fullName: fullName.trim(),
                email: email.trim(),
                password,
                acceptTerms: true,
                termsVersion: meta.termsVersion,
                privacyVersion: meta.privacyVersion,
                timezone: detectedTimezone,
            });
            toast.success('Welcome to Jentyx! Your company workspace is ready.');
            navigate('/crew', { replace: true });
        } catch (err: any) {
            setError(err?.message || 'Unable to create account. Please try again.');
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="h-full overflow-y-auto bg-gradient-to-br from-primary-100 via-primary-50 to-accent-100 flex items-start justify-center p-4 py-8">
            <div className="card max-w-md w-full border-t-4 border-t-accent-500 p-7 sm:p-8 my-auto">
                <div className="flex justify-center mb-6">
                    <a href="/" className="brand-logo w-44" aria-label="Jentyx home">
                        <img src="/logo.jpg" alt="Jentyx" />
                    </a>
                </div>

                <div className="text-center mb-6">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-primary-50 border border-primary-200 px-3 py-1 text-xs font-bold text-primary-800 mb-3">
                        <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Office Manager Setup
                    </span>
                    <h1 className="text-2xl font-bold text-primary-950">
                        Create your company workspace
                    </h1>
                    <p className="text-sm text-slate-600 mt-1">
                        Set up your crew desk and WhatsApp dispatcher in under a minute.
                    </p>
                </div>

                <form onSubmit={handleSubmit} className="space-y-4">
                    {error && (
                        <div role="alert" className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded-lg text-sm font-medium">
                            {error}
                        </div>
                    )}

                    <div>
                        <label htmlFor="companyName" className="block text-sm font-medium text-slate-700 mb-1">
                            Company Name
                        </label>
                        <input
                            id="companyName"
                            type="text"
                            value={companyName}
                            onChange={(e) => setCompanyName(e.target.value)}
                            className="input-field"
                            placeholder="Apex Builders"
                            minLength={2}
                            maxLength={120}
                            required
                            autoFocus
                        />
                    </div>

                    <div>
                        <label htmlFor="fullName" className="block text-sm font-medium text-slate-700 mb-1">
                            Your Full Name
                        </label>
                        <input
                            id="fullName"
                            type="text"
                            value={fullName}
                            onChange={(e) => setFullName(e.target.value)}
                            className="input-field"
                            placeholder="Sarah Williams"
                            minLength={2}
                            maxLength={100}
                            required
                        />
                    </div>

                    <div>
                        <label htmlFor="signup-email" className="block text-sm font-medium text-slate-700 mb-1">
                            Work Email
                        </label>
                        <input
                            id="signup-email"
                            type="email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            className="input-field"
                            placeholder="sarah@apexbuilders.com"
                            autoComplete="email"
                            required
                        />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label htmlFor="signup-password" className="block text-sm font-medium text-slate-700 mb-1">
                                Password
                            </label>
                            <input
                                id="signup-password"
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
                            <label htmlFor="signup-confirm" className="block text-sm font-medium text-slate-700 mb-1">
                                Confirm Password
                            </label>
                            <input
                                id="signup-confirm"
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
                        {submitting ? 'Creating workspace...' : 'Create Company Account'}
                    </button>
                </form>

                <p className="mt-6 text-center text-sm text-slate-600">
                    Already have an account?{' '}
                    <Link to="/login" className="font-semibold text-primary-700 hover:text-primary-900 underline underline-offset-2">
                        Sign in
                    </Link>
                </p>
            </div>
        </div>
    );
}
