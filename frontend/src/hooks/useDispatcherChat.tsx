import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from './useAuth';
import { DispatcherChatBar } from '../components/DispatcherChatBar';

const CHAT_OPEN_KEY = 'jtx_dispatcher_chat_open';

interface DispatcherChatContextValue {
    chatOpen: boolean;
    toggleChat: () => void;
    closeChat: () => void;
    openChat: () => void;
}

const DispatcherChatContext = createContext<DispatcherChatContextValue | null>(null);

export function DispatcherChatProvider({ children }: { children: ReactNode }) {
    const { user } = useAuth();
    const { pathname } = useLocation();
    const [chatOpen, setChatOpen] = useState(() => {
        try {
            return localStorage.getItem(CHAT_OPEN_KEY) === 'true';
        } catch {
            return false;
        }
    });

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_OPEN_KEY, String(chatOpen));
        } catch {
            /* ignore storage errors */
        }
    }, [chatOpen]);

    const toggleChat = useCallback(() => setChatOpen(open => !open), []);
    const closeChat = useCallback(() => setChatOpen(false), []);
    const openChat = useCallback(() => setChatOpen(true), []);

    const showChat = Boolean(user) && pathname !== '/login';

    return (
        <DispatcherChatContext.Provider value={{ chatOpen, toggleChat, closeChat, openChat }}>
            {children}
            {showChat && <DispatcherChatBar open={chatOpen} onClose={closeChat} />}
        </DispatcherChatContext.Provider>
    );
}

export function useDispatcherChat(): DispatcherChatContextValue {
    const ctx = useContext(DispatcherChatContext);
    if (!ctx) {
        throw new Error('useDispatcherChat must be used within a DispatcherChatProvider');
    }
    return ctx;
}
