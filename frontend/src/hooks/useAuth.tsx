import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api, registerAuthClear } from '../lib/api';

interface User {
    id: number;
    email: string;
    role: 'OM' | 'SU';
    nodeId: number | null;
    fullName: string | null;
}

interface AuthContextType {
    user: User | null;
    loading: boolean;
    login: (email: string, password: string) => Promise<void>;
    logout: () => Promise<void>;
    checkSession: () => Promise<void>;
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
            console.error('Session check failed:', error);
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

    const logout = async () => {
        await api('/api/auth/logout', { method: 'POST' });
        setUser(null);
    };

    useEffect(() => {
        registerAuthClear(() => setUser(null));
        checkSession();
        return () => registerAuthClear(null);
    }, []);

    return (
        <AuthContext.Provider value={{ user, loading, login, logout, checkSession }}>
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
