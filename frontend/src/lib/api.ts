/**
 * Shared API client.
 *
 * import { api, registerAuthClear } from '../lib/api';
 *
 * api<T>(path, init?): Promise<T>
 * - Always sends credentials: 'include'.
 * - Pass init.signal (AbortSignal) to cancel.
 * - Parses a JSON body and returns it (undefined when the body is empty).
 * - Throws Error whose message comes from JSON `error` or `message`, else status text.
 * - On HTTP 401, except /api/auth/session and /api/auth/login, clears auth
 *   (via registerAuthClear) and redirects to /login.
 *
 * registerAuthClear(fn | null): called from AuthProvider so 401 can drop in-memory user state.
 */

export interface ApiRequestInit extends Omit<RequestInit, 'credentials'> {
    signal?: AbortSignal;
}

const AUTH_NO_REDIRECT = new Set(['/api/auth/session', '/api/auth/login']);

let clearAuthState: (() => void) | null = null;

/** Register (or clear) the callback that drops in-memory auth before a 401 redirect. */
export function registerAuthClear(fn: (() => void) | null): void {
    clearAuthState = fn;
}

function pathnameOf(path: string): string {
    try {
        if (path.startsWith('http://') || path.startsWith('https://')) {
            return new URL(path).pathname;
        }
    } catch {
        /* keep the raw path */
    }
    return path.split('?')[0];
}

function headersToRecord(headers?: HeadersInit): Record<string, string> {
    const record: Record<string, string> = {};
    if (!headers) return record;
    if (headers instanceof Headers) {
        headers.forEach((value, key) => {
            record[key] = value;
        });
        return record;
    }
    if (Array.isArray(headers)) {
        for (const [key, value] of headers) record[key] = value;
        return record;
    }
    return { ...headers };
}

function messageFrom(data: unknown, res: Response): string {
    if (data && typeof data === 'object') {
        const body = data as { error?: unknown; message?: unknown };
        if (typeof body.error === 'string' && body.error) return body.error;
        if (typeof body.message === 'string' && body.message) return body.message;
    }
    if (typeof data === 'string' && data.trim()) return data;
    return res.statusText || `Request failed (${res.status})`;
}

async function readBody(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

export async function api<T = unknown>(path: string, init?: ApiRequestInit): Promise<T> {
    const headers = headersToRecord(init?.headers);
    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
    const body = init?.body;
    if (body != null && !(body instanceof FormData) && !hasContentType) {
        headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(path, {
        ...init,
        credentials: 'include',
        headers,
    });

    const data = await readBody(res);

    if (res.status === 401 && !AUTH_NO_REDIRECT.has(pathnameOf(path))) {
        clearAuthState?.();
        if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
            window.location.assign('/login');
        }
    }

    if (!res.ok) {
        throw new Error(messageFrom(data, res));
    }

    return data as T;
}
