/**
 * Promise-based confirmation modal. Replaces window.confirm.
 *
 * import { ConfirmProvider, useConfirm } from '../lib/confirm';
 *
 * Wrap the app in <ConfirmProvider>.
 * const confirm = useConfirm();
 * const ok = await confirm({ title?, message, confirmLabel?, danger? }); // Promise<boolean>
 */
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

export type ConfirmOptions = {
    title?: string;
    message: string;
    confirmLabel?: string;
    danger?: boolean;
};

type PendingConfirm = ConfirmOptions & {
    resolve: (value: boolean) => void;
};

const ConfirmContext = createContext<((options: ConfirmOptions) => Promise<boolean>) | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
    const [pending, setPending] = useState<PendingConfirm | null>(null);

    const confirm = useCallback((options: ConfirmOptions) => {
        return new Promise<boolean>((resolve) => {
            setPending({ ...options, resolve });
        });
    }, []);

    const settle = (value: boolean) => {
        pending?.resolve(value);
        setPending(null);
    };

    return (
        <ConfirmContext.Provider value={confirm}>
            {children}
            {pending && (
                <div className="fixed inset-0 z-[90] bg-black/50 flex items-center justify-center p-4">
                    <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6" role="dialog" aria-modal="true">
                        <h2 className="text-lg font-semibold text-gray-900">
                            {pending.title || 'Please confirm'}
                        </h2>
                        <p className="mt-2 text-sm text-gray-600">{pending.message}</p>
                        <div className="mt-6 flex justify-end gap-2">
                            <button type="button" className="btn-secondary btn-sm" onClick={() => settle(false)}>
                                Cancel
                            </button>
                            <button
                                type="button"
                                className={
                                    pending.danger
                                        ? 'btn-sm px-3 py-1.5 rounded-md bg-red-600 text-white font-medium hover:bg-red-700'
                                        : 'btn-primary btn-sm'
                                }
                                onClick={() => settle(true)}
                            >
                                {pending.confirmLabel || 'Confirm'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </ConfirmContext.Provider>
    );
}

export function useConfirm(): (options: ConfirmOptions) => Promise<boolean> {
    const confirm = useContext(ConfirmContext);
    if (!confirm) {
        throw new Error('useConfirm must be used within ConfirmProvider');
    }
    return confirm;
}
