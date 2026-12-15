/**
 * Lightweight auto-dismissing toasts. No extra UI library.
 *
 * import { ToastProvider, useToast } from '../lib/toast';
 *
 * Wrap the app in <ToastProvider>.
 * const { toast } = useToast();
 * toast.success(message) | toast.error(message) | toast.info(message)
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

export type ToastApi = {
    success: (message: string) => void;
    error: (message: string) => void;
    info: (message: string) => void;
};

type ToastKind = 'success' | 'error' | 'info';

type ToastItem = {
    id: number;
    kind: ToastKind;
    message: string;
};

const ToastContext = createContext<ToastApi | null>(null);

const KIND_CLASS: Record<ToastKind, string> = {
    success: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    error: 'bg-rose-50 border-rose-200 text-rose-800',
    info: 'bg-primary-50 border-primary-200 text-primary-800',
};

export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<ToastItem[]>([]);

    const push = useCallback((kind: ToastKind, message: string) => {
        const id = Date.now() + Math.random();
        setToasts((current) => [...current, { id, kind, message }]);
        window.setTimeout(() => {
            setToasts((current) => current.filter((item) => item.id !== id));
        }, 4000);
    }, []);

    const toast = useMemo<ToastApi>(
        () => ({
            success: (message) => push('success', message),
            error: (message) => push('error', message),
            info: (message) => push('info', message),
        }),
        [push]
    );

    return (
        <ToastContext.Provider value={toast}>
            {children}
            <div className="fixed top-4 right-4 z-[80] flex flex-col gap-2 w-full max-w-sm pointer-events-none">
                {toasts.map((item) => (
                    <div
                        key={item.id}
                        className={`pointer-events-auto border rounded-lg shadow-md px-4 py-3 text-sm font-medium ${KIND_CLASS[item.kind]}`}
                        role="status"
                    >
                        {item.message}
                    </div>
                ))}
            </div>
        </ToastContext.Provider>
    );
}

export function useToast(): { toast: ToastApi } {
    const toast = useContext(ToastContext);
    if (!toast) {
        throw new Error('useToast must be used within ToastProvider');
    }
    return { toast };
}
