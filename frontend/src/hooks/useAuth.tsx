import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api, registerAuthClear } from '../lib/api';

export interface User {
    id: number;
    email: string;
    role: 'OM' | 'SU';
    nodeId: number | null;
    nodeName?: string | null;
    fullName: string | null;
    termsAcceptedAt?: string | null;
    termsVersion?: string | null;
    requiresTermsAcceptance?: boolean;
}

interface AuthContextType {
    user: User | null;
    loading: boolean;
    login: (email: string, password: string) => Promise<void>;
    signup: (payload: {
        companyName: string;
        fullName: string;
        email: string;
        password: string;
        acceptTerms: boolean;
        termsVersion?: string;
        privacyVersion?: string;
        timezone?: string;
    }) => Promise<User>;
    acceptInvite: (
        token: string,
        payload: {
            fullName: string;
            email?: string;
            password: string;
            acceptTerms: boolean;
            termsVersion?: string;
            privacyVersion?: string;
        }
    ) => Promise<User>;
    logout: () => Promise<void>;
    checkSession: () => Promise<void>;
    acceptTerms: (termsVersion?: string, privacyVersion?: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);

    const checkSession = async () => {
        try {
            const data = await api<{ user: User }>('/api/auth/session');
            setUser(data.user);
        } catch (error) {
            const msg = error instanceof Error ? error.message : '';
            if (!/^(?:Not authenticated|Session expired|Unauthorized)$/i.test(msg)) {
                console.error('Session check failed:', error);
            }
            setUser(null);
        } finally {
            setLoading(false);
        }
    };

    const login = async (email: string, password: string) => {
        const data = await api<{ user: User; error?: string }>('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
        });
        setUser(data.user);
    };

    const signup = async (payload: {
        companyName: string;
        fullName: string;
        email: string;
        password: string;
        acceptTerms: boolean;
        termsVersion?: string;
        privacyVersion?: string;
        timezone?: string;
    }) => {
        const data = await api<{ user: User }>('/api/auth/signup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        setUser(data.user);
        return data.user;
    };

    const acceptInvite = async (
        token: string,
        payload: {
            fullName: string;
            email?: string;
            password: string;
            acceptTerms: boolean;
            termsVersion?: string;
            privacyVersion?: string;
        }
    ) => {
        const data = await api<{ user: User }>(`/api/invites/${encodeURIComponent(token)}/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        setUser(data.user);
        return data.user;
    };

    const logout = async () => {
        await api('/api/auth/logout', { method: 'POST' });
        setUser(null);
    };

    const acceptTerms = async (termsVersion?: string, privacyVersion?: string) => {
        const data = await api<{ success: boolean; user: User }>('/api/auth/accept-terms', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ termsVersion, privacyVersion }),
        });
        setUser(data.user);
    };

    useEffect(() => {
        registerAuthClear(() => setUser(null));
        checkSession();
        return () => registerAuthClear(null);
    }, []);

    return (
        <AuthContext.Provider value={{ user, loading, login, signup, acceptInvite, logout, checkSession, acceptTerms }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within AuthProvider');
    }
    return context;
}
