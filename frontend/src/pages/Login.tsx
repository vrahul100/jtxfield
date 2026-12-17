import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';

export function Login() {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const { login } = useAuth();
    const navigate = useNavigate();

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');
        setLoading(true);

        try {
            await login(email, password);
            navigate('/crew', { replace: true });
        } catch (err: any) {
            setError(err.message || 'Login failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="h-screen overflow-y-auto bg-gradient-to-br from-primary-100 via-primary-50 to-accent-100 flex items-center justify-center p-4">
            <div className="card max-w-md w-full border-t-4 border-t-accent-500 p-8 my-auto">
                {/* Logo */}
                <div className="flex justify-center mb-8">
                    <a href="/" className="brand-logo w-48" aria-label="Jentyx home">
                        <img src="/logo.jpg" alt="Jentyx" />
                    </a>
                </div>

                <h2 className="text-2xl font-bold text-center text-primary-950 mb-2">
                    Welcome to Jentyx
                </h2>
                <p className="text-center text-slate-600 mb-8">
                    Sign in to your account
                </p>

                <form onSubmit={handleSubmit} className="space-y-4">
                    {error && (
                        <div className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded-lg text-sm">
                            {error}
                        </div>
                    )}

                    <div>
                        <label htmlFor="email" className="block text-sm font-medium text-slate-700 mb-1">
                            Email
                        </label>
                        <input
                            id="email"
                            type="email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            className="input-field"
                            placeholder="admin@jtxfield.com"
                            required
                        />
                    </div>

                    <div>
                        <label htmlFor="password" className="block text-sm font-medium text-slate-700 mb-1">
                            Password
                        </label>
                        <input
                            id="password"
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="input-field"
                            placeholder="••••••••"
                            required
                        />
                    </div>

                    <button
                        type="submit"
                        disabled={loading}
                        className="w-full btn-primary btn-md"
                    >
                        {loading ? 'Signing in...' : 'Sign In'}
                    </button>
                </form>

                <p className="mt-5 text-center text-sm text-slate-600">
                    New to Jentyx?{' '}
                    <Link to="/signup" className="font-semibold text-primary-700 hover:text-primary-900 underline underline-offset-2">
                        Create a company account
                    </Link>
                </p>

                <p className="mt-4 text-center text-xs text-slate-500 leading-relaxed">
                    By signing in, you agree to our{' '}
                    <Link to="/legal/terms" className="text-xs font-medium text-primary-700 hover:text-primary-900 underline underline-offset-2">
                        Terms of Service
                    </Link>
                    ,{' '}
                    <Link to="/legal/privacy" className="text-xs font-medium text-primary-700 hover:text-primary-900 underline underline-offset-2">
                        Privacy Policy
                    </Link>
                    , and{' '}
                    <Link to="/legal/license" className="text-xs font-medium text-primary-700 hover:text-primary-900 underline underline-offset-2">
                        Software License
                    </Link>
                    .
                </p>
            </div>
        </div>
    );
}
