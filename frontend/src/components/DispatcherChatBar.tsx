import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bot, Loader2, MessageSquare, RefreshCw, Send, X } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface CompanySummary {
    id: number;
    name: string;
}

interface ForemanSummary {
    id: number;
    nodeId: number;
    companyName?: string;
    name: string;
    language: 'en' | 'es';
}

interface DispatcherMessage {
    id: string;
    role: 'user' | 'assistant';
    surface: 'web_chat' | 'whatsapp' | 'system';
    text: string;
    timestamp: string;
    purpose?: 'clarification' | 'receipt' | 'missing_fact' | 'blocker' | 'digest' | 'relay' | 'relay_reply' | 'planning';
    costUsd?: number;
}

interface MessagesResponse {
    company: CompanySummary | null;
    companies: CompanySummary[];
    foreman: ForemanSummary | null;
    foremen: ForemanSummary[];
    messages: DispatcherMessage[];
}

interface ChatPostResponse {
    ok: boolean;
    id: string;
    reply: string;
    replayed?: boolean;
    silent?: boolean;
    decidedBy?: string;
    foreman?: ForemanSummary;
    interactionCostUsd?: number;
}

interface DispatcherChatBarProps {
    open: boolean;
    onClose: () => void;
}

const QUICK_PROMPTS = ['Status', "Who's missing hours?", 'Wrap up'];

const PURPOSE_BADGE: Record<string, { label: string; className: string }> = {
    blocker: { label: 'Blocker', className: 'bg-amber-100 text-amber-800' },
    digest: { label: 'Digest', className: 'bg-primary-100 text-primary-800' },
    relay_reply: { label: 'Worker Reply', className: 'bg-emerald-100 text-emerald-800' },
    planning: { label: 'Planning', className: 'bg-accent-100 text-accent-900' },
};

function formatTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function DispatcherChatBar({ open, onClose }: DispatcherChatBarProps) {
    const { user } = useAuth();
    const { toast } = useToast();
    const [company, setCompany] = useState<CompanySummary | null>(null);
    const [companies, setCompanies] = useState<CompanySummary[]>([]);
    const [selectedCompanyId, setSelectedCompanyId] = useState<number | null>(null);
    const [foreman, setForeman] = useState<ForemanSummary | null>(null);
    const [foremen, setForemen] = useState<ForemanSummary[]>([]);
    const [selectedMemberId, setSelectedMemberId] = useState<number | null>(null);
    const [messages, setMessages] = useState<DispatcherMessage[]>([]);
    const [loading, setLoading] = useState(false);
    const [sending, setSending] = useState(false);
    const [draft, setDraft] = useState('');
    const bottomRef = useRef<HTMLDivElement | null>(null);
    const loadedKeyRef = useRef<string | null>(null);
    const inFlightRef = useRef(false);
    const lastLoadedAtRef = useRef(0);

    // Clear all conversation state when the signed-in user or company changes.
    useEffect(() => {
        loadedKeyRef.current = null;
        setCompany(null);
        setCompanies([]);
        setSelectedCompanyId(null);
        setForeman(null);
        setForemen([]);
        setSelectedMemberId(null);
        setMessages([]);
    }, [user?.id, user?.nodeId, user?.role]);

    const loadMessages = useCallback(async (
        companyIdOverride?: number | null,
        memberIdOverride?: number | null,
        signal?: AbortSignal,
        silent = false,
    ) => {
        if (!user) return;
        if (silent && inFlightRef.current) return;
        inFlightRef.current = true;
        if (!silent) setLoading(true);
        try {
            const params = new URLSearchParams();
            const targetCompanyId = user.role === 'SU' ? (companyIdOverride ?? selectedCompanyId) : null;
            const targetMemberId = memberIdOverride ?? selectedMemberId;
            if (targetCompanyId !== null) params.set('nodeId', String(targetCompanyId));
            if (targetMemberId !== null) params.set('memberId', String(targetMemberId));
            const qs = params.toString();
            const data = await api<MessagesResponse>(`/api/dispatcher/messages${qs ? `?${qs}` : ''}`, { signal });
            if (signal?.aborted) return;

            const resolvedCompanyId = user.role === 'SU'
                ? (targetCompanyId ?? data.company?.id ?? null)
                : (data.company?.id ?? null);
            const resolvedMemberId = data.foreman && (targetMemberId === null || !data.foremen.some(f => f.id === targetMemberId))
                ? data.foreman.id
                : targetMemberId;

            loadedKeyRef.current = `${user.id}:${resolvedCompanyId ?? ''}:${resolvedMemberId ?? ''}`;
            lastLoadedAtRef.current = Date.now();

            setCompany(data.company);
            setCompanies(data.companies);
            setForeman(data.foreman);
            setForemen(data.foremen);
            if (data.company && selectedCompanyId === null) {
                setSelectedCompanyId(data.company.id);
            }
            if (data.foreman && (selectedMemberId === null || !data.foremen.some(f => f.id === selectedMemberId))) {
                setSelectedMemberId(data.foreman.id);
            }
            setMessages(data.messages);
        } catch (err) {
            if (signal?.aborted) return;
            if (!silent) toast.error(err instanceof Error ? err.message : 'Failed to load AI Dispatcher chat');
        } finally {
            inFlightRef.current = false;
            if (!signal?.aborted && !silent) setLoading(false);
        }
    }, [user, selectedCompanyId, selectedMemberId, toast]);

    useEffect(() => {
        if (!open || !user) return;
        const effectiveCompanyId = user.role === 'SU' ? selectedCompanyId : (company?.id ?? null);
        const targetKey = `${user.id}:${effectiveCompanyId ?? ''}:${selectedMemberId ?? ''}`;
        if (loadedKeyRef.current === targetKey) return;
        const controller = new AbortController();
        void loadMessages(selectedCompanyId, selectedMemberId, controller.signal);
        return () => controller.abort();
    }, [open, user, company?.id, selectedCompanyId, selectedMemberId, loadMessages]);

    useEffect(() => {
        const handleForemenUpdated = () => {
            loadedKeyRef.current = null;
            if (open && user) {
                void loadMessages(selectedCompanyId, selectedMemberId);
            }
        };
        window.addEventListener('jentyx:foremen-updated', handleForemenUpdated);
        return () => window.removeEventListener('jentyx:foremen-updated', handleForemenUpdated);
    }, [open, user, selectedCompanyId, selectedMemberId, loadMessages]);

    // Gently refresh open drawer every 30s only while focused, plus a throttled refresh on window focus.
    useEffect(() => {
        if (!open || !user || sending) return;
        const id = window.setInterval(() => {
            if (document.visibilityState === 'visible' && document.hasFocus()) {
                void loadMessages(selectedCompanyId, selectedMemberId, undefined, true);
            }
        }, 30_000);
        const onFocus = () => {
            if (Date.now() - lastLoadedAtRef.current >= 5_000) {
                void loadMessages(selectedCompanyId, selectedMemberId, undefined, true);
            }
        };
        window.addEventListener('focus', onFocus);
        return () => {
            window.clearInterval(id);
            window.removeEventListener('focus', onFocus);
        };
    }, [open, user, sending, selectedCompanyId, selectedMemberId, loadMessages]);

    useEffect(() => {
        if (!open) return;
        bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [open, messages.length]);

    const retry = useRef<{ key: string; id: string } | null>(null);
    const sendMessage = async (textToSend?: string) => {
        const text = (textToSend ?? draft).trim();
        if (!text || sending || !foreman) return;

        const key = JSON.stringify([foreman.nodeId, foreman.id, text]);
        const clientMessageId = retry.current?.key === key ? retry.current.id : `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const nowIso = new Date().toISOString();
        const optimisticId = `optimistic:${clientMessageId}`;

        setMessages(prev => [
            ...prev,
            {
                id: optimisticId,
                role: 'user',
                surface: 'web_chat',
                text,
                timestamp: nowIso,
            },
        ]);
        if (textToSend === undefined) setDraft('');
        setSending(true);

        try {
            const res = await api<ChatPostResponse>('/api/dispatcher/chat', {
                method: 'POST',
                body: JSON.stringify({
                    text,
                    nodeId: foreman.nodeId,
                    memberId: foreman.id,
                    clientMessageId,
                }),
            });

            retry.current = null;
            setMessages(prev => {
                const next = prev.map(m =>
                    m.id === optimisticId ? { ...m, id: `web_chat:${res.id}:in` } : m,
                );
                if (res.reply) {
                    next.push({
                        id: `web_chat:${res.id}:out`,
                        role: 'assistant',
                        surface: 'web_chat',
                        text: res.reply,
                        timestamp: new Date().toISOString(),
                        ...(typeof res.interactionCostUsd === 'number' ? { costUsd: res.interactionCostUsd } : {}),
                    });
                }
                return next;
            });
        } catch (err) {
            retry.current = { key, id: clientMessageId };
            setMessages(prev => prev.filter(m => m.id !== optimisticId));
            if (textToSend === undefined) setDraft(text);
            toast.error(err instanceof Error ? err.message : 'Failed to send message');
        } finally {
            setSending(false);
        }
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void sendMessage();
        }
    };

    if (!open) return null;

    return (
        <aside
            aria-label="AI Dispatcher chat"
            className="fixed right-0 top-14 bottom-0 z-30 w-full sm:w-[27rem] bg-white border-l border-primary-200 shadow-xl shadow-primary-950/10 flex flex-col print:hidden"
        >
            {/* Header */}
            <div className="px-4 py-3.5 border-b border-primary-700 bg-primary-600 flex items-center justify-between gap-2">
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <Bot className="w-5 h-5 text-white flex-shrink-0" />
                        <h2 className="text-base font-bold text-white truncate">AI Dispatcher</h2>
                    </div>
                    {user?.role === 'SU' && companies.length > 1 ? (
                        <select
                            aria-label="Select company"
                            value={selectedCompanyId ?? company?.id ?? ''}
                            onChange={e => {
                                const nextId = Number(e.target.value);
                                setMessages([]);
                                setForeman(null);
                                setSelectedMemberId(null);
                                setSelectedCompanyId(nextId);
                            }}
                            className="mt-1.5 mr-1.5 text-sm text-primary-950 bg-white border border-primary-200 rounded px-2 py-1 max-w-full"
                        >
                            {companies.map(c => (
                                <option key={c.id} value={c.id}>
                                    {c.name}
                                </option>
                            ))}
                        </select>
                    ) : company ? (
                        <p className="text-xs font-medium text-primary-100 mt-0.5 truncate">
                            {company.name}{foreman && foremen.length <= 1 ? ` · ${foreman.name}` : ''}
                        </p>
                    ) : null}
                    {foremen.length > 1 ? (
                        <select
                            aria-label="Select foreman thread"
                            value={selectedMemberId ?? foreman?.id ?? ''}
                            onChange={e => {
                                setMessages([]);
                                setSelectedMemberId(Number(e.target.value));
                            }}
                            className="mt-1.5 text-sm text-primary-950 bg-white border border-primary-200 rounded px-2 py-1 max-w-full"
                        >
                            {foremen.map(f => (
                                <option key={f.id} value={f.id}>
                                    {f.name}
                                </option>
                            ))}
                        </select>
                    ) : !company && foreman ? (
                        <p className="text-xs text-primary-100 mt-0.5 truncate">
                            Thread for {foreman.name} (synced with WhatsApp)
                        </p>
                    ) : null}
                </div>

                <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                        type="button"
                        onClick={() => void loadMessages(selectedCompanyId, selectedMemberId)}
                        disabled={loading}
                        className="p-1.5 text-white hover:bg-white/10 rounded-md transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-white disabled:opacity-50"
                        title="Refresh messages"
                        aria-label="Refresh messages"
                    >
                        <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                    </button>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1.5 text-white hover:bg-white/10 rounded-md transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
                        title="Close AI Dispatcher"
                        aria-label="Close AI Dispatcher"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>
            </div>

            {/* Message Feed */}
            <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 bg-slate-50/40">
                {loading && messages.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-sm text-slate-600 gap-2">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        <span>Loading conversation…</span>
                    </div>
                ) : !foreman ? (
                    <div className="rounded-lg border border-primary-200 bg-white p-4 text-sm text-slate-700 space-y-2">
                        <div className="flex items-center gap-2 font-bold text-slate-900">
                            <MessageSquare className="w-5 h-5 text-primary-600" />
                            <span>No active foreman configured</span>
                        </div>
                        <p>
                            Assign an active member as a <strong>Foreman</strong> on the Members page to start chatting with the AI Dispatcher directly from the dashboard.
                        </p>
                    </div>
                ) : messages.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-primary-300 bg-white p-4 text-sm text-slate-700 space-y-2">
                        <p className="font-bold text-slate-900">Ready when you are</p>
                        <p className="text-sm leading-relaxed">
                            Ask for crew status, set project goals, reply to blockers, or ask a worker a question. Web chat stays in-app (no Twilio); only outbound crew pings go over WhatsApp/SMS.
                        </p>
                    </div>
                ) : (
                    messages.map(msg => {
                        const isUser = msg.role === 'user';
                        const badge = msg.purpose ? PURPOSE_BADGE[msg.purpose] : null;
                        return (
                            <div
                                key={msg.id}
                                className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                            >
                                <div
                                    className={`max-w-[88%] rounded-2xl px-4 py-2.5 text-base leading-relaxed whitespace-pre-wrap shadow-sm ${
                                        isUser
                                            ? 'bg-primary-600 text-white rounded-br-sm'
                                            : 'bg-white text-primary-950 border border-primary-200 rounded-bl-sm'
                                    }`}
                                >
                                    {badge && (
                                        <span className={`inline-block mb-1.5 px-2 py-0.5 rounded text-xs font-bold ${badge.className}`}>
                                            {badge.label}
                                        </span>
                                    )}
                                    <div>{msg.text}</div>
                                </div>
                                <div className="mt-1 flex items-center gap-1.5 text-xs font-medium text-slate-600 px-1">
                                    <span>{msg.surface === 'whatsapp' ? 'WhatsApp' : msg.surface === 'system' ? 'Dispatcher' : 'Web'}</span>
                                    {msg.timestamp && <span>· {formatTime(msg.timestamp)}</span>}
                                    {user?.role === 'SU' && typeof msg.costUsd === 'number' && (
                                        <span className="font-mono text-xs rounded bg-amber-100 text-amber-900 px-1.5 py-0.5">
                                            ${msg.costUsd < 0.01 ? msg.costUsd.toFixed(4) : msg.costUsd.toFixed(3)}
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })
                )}
                <div ref={bottomRef} />
            </div>

            {/* Quick Prompts + Composer */}
            <div className="border-t border-primary-100 bg-white p-3.5 space-y-2.5">
                {foreman && (
                    <div className="flex flex-wrap gap-2">
                        {QUICK_PROMPTS.map(prompt => (
                            <button
                                key={prompt}
                                type="button"
                                disabled={sending}
                                onClick={() => void sendMessage(prompt)}
                                className="px-3 py-1.5 text-sm font-semibold text-accent-950 bg-accent-50 hover:bg-accent-100 border border-accent-200 rounded-full transition-colors disabled:opacity-50"
                            >
                                {prompt}
                            </button>
                        ))}
                    </div>
                )}

                <div className="flex items-end gap-2">
                    <textarea
                        rows={2}
                        value={draft}
                        onChange={e => setDraft(e.target.value)}
                        onKeyDown={handleKeyDown}
                        disabled={!foreman || sending}
                        placeholder={foreman ? 'Message AI Dispatcher (e.g. "Status", "Ask Carlos if rough-in is done")…' : 'Assign a foreman first…'}
                        className="min-w-0 flex-1 resize-none rounded-xl border border-primary-200 px-3.5 py-2.5 text-base text-slate-900 placeholder:text-slate-500 focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:bg-slate-100"
                    />
                    <button
                        type="button"
                        onClick={() => void sendMessage()}
                        disabled={!foreman || sending || !draft.trim()}
                        className="btn-accent h-11 px-3.5"
                        title="Send message"
                        aria-label="Send message"
                    >
                        {sending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
                    </button>
                </div>
            </div>
        </aside>
    );
}
