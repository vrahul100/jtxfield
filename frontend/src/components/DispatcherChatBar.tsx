import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bot, Loader2, MessageSquare, RefreshCw, Send, X } from 'lucide-react';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';

interface ForemanSummary {
    id: number;
    nodeId: number;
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
}

interface MessagesResponse {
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
}

interface DispatcherChatBarProps {
    open: boolean;
    onClose: () => void;
}

const QUICK_PROMPTS = ['Status', "Who's missing hours?", 'Wrap up'];

const PURPOSE_BADGE: Record<string, { label: string; className: string }> = {
    blocker: { label: 'Blocker', className: 'bg-amber-100 text-amber-800' },
    digest: { label: 'Digest', className: 'bg-sky-100 text-sky-800' },
    relay_reply: { label: 'Worker Reply', className: 'bg-emerald-100 text-emerald-800' },
    planning: { label: 'Planning', className: 'bg-indigo-100 text-indigo-800' },
};

function formatTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function DispatcherChatBar({ open, onClose }: DispatcherChatBarProps) {
    const { toast } = useToast();
    const [foreman, setForeman] = useState<ForemanSummary | null>(null);
    const [foremen, setForemen] = useState<ForemanSummary[]>([]);
    const [selectedMemberId, setSelectedMemberId] = useState<number | null>(null);
    const [messages, setMessages] = useState<DispatcherMessage[]>([]);
    const [loading, setLoading] = useState(false);
    const [sending, setSending] = useState(false);
    const [draft, setDraft] = useState('');
    const bottomRef = useRef<HTMLDivElement | null>(null);

    const loadMessages = useCallback(async (memberIdOverride?: number | null, signal?: AbortSignal) => {
        setLoading(true);
        try {
            const targetId = memberIdOverride ?? selectedMemberId;
            const query = targetId ? `?memberId=${targetId}` : '';
            const data = await api<MessagesResponse>(`/api/dispatcher/messages${query}`, { signal });
            if (signal?.aborted) return;
            setForeman(data.foreman);
            setForemen(data.foremen);
            if (data.foreman && selectedMemberId === null) {
                setSelectedMemberId(data.foreman.id);
            }
            setMessages(data.messages);
        } catch (err) {
            if (signal?.aborted) return;
            toast.error(err instanceof Error ? err.message : 'Failed to load AI Dispatcher chat');
        } finally {
            if (!signal?.aborted) setLoading(false);
        }
    }, [selectedMemberId, toast]);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        void loadMessages(selectedMemberId, controller.signal);
        return () => controller.abort();
    }, [open, selectedMemberId, loadMessages]);

    useEffect(() => {
        if (!open) return;
        bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [open, messages.length]);

    const sendMessage = async (textToSend?: string) => {
        const text = (textToSend ?? draft).trim();
        if (!text || sending || !foreman) return;

        const clientMessageId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
                    memberId: foreman.id,
                    clientMessageId,
                }),
            });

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
                    });
                }
                return next;
            });
        } catch (err) {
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
            className="fixed right-0 top-14 bottom-0 z-30 w-full sm:w-96 bg-white border-l border-primary-200 shadow-xl shadow-primary-950/10 flex flex-col print:hidden"
        >
            {/* Header */}
            <div className="px-4 py-3 border-b border-primary-700 bg-primary-600 flex items-center justify-between gap-2">
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <Bot className="w-4 h-4 text-white flex-shrink-0" />
                        <h2 className="text-sm font-bold text-white truncate">AI Dispatcher</h2>
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-accent-100 text-accent-950 rounded whitespace-nowrap">
                            In-app · No Twilio
                        </span>
                    </div>
                    {foremen.length > 1 ? (
                        <select
                            aria-label="Select foreman thread"
                            value={selectedMemberId ?? foreman?.id ?? ''}
                            onChange={e => setSelectedMemberId(Number(e.target.value))}
                            className="mt-1 text-xs text-primary-950 bg-white border border-primary-200 rounded px-1.5 py-0.5 max-w-full"
                        >
                            {foremen.map(f => (
                                <option key={f.id} value={f.id}>
                                    {f.name}
                                </option>
                            ))}
                        </select>
                    ) : foreman ? (
                        <p className="text-[11px] text-primary-100 mt-0.5 truncate">
                            Thread for {foreman.name} (synced with WhatsApp)
                        </p>
                    ) : null}
                </div>

                <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                        type="button"
                        onClick={() => void loadMessages(selectedMemberId)}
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
            <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 bg-primary-50">
                {loading && messages.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-xs text-slate-500 gap-2">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Loading conversation…</span>
                    </div>
                ) : !foreman ? (
                    <div className="rounded-lg border border-primary-200 bg-white p-4 text-xs text-slate-600 space-y-2">
                        <div className="flex items-center gap-2 font-semibold text-slate-800">
                            <MessageSquare className="w-4 h-4 text-primary-600" />
                            <span>No active foreman configured</span>
                        </div>
                        <p>
                            Assign an active member as a <strong>Foreman</strong> on the Members page to start chatting with the AI Dispatcher directly from the dashboard.
                        </p>
                    </div>
                ) : messages.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-primary-300 bg-white p-4 text-xs text-slate-600 space-y-2">
                        <p className="font-semibold text-slate-800">Ready when you are</p>
                        <p>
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
                                    className={`max-w-[85%] rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap shadow-xs ${
                                        isUser
                                            ? 'bg-primary-600 text-white rounded-br-sm'
                                            : 'bg-white text-primary-950 border border-primary-200 rounded-bl-sm'
                                    }`}
                                >
                                    {badge && (
                                        <span className={`inline-block mb-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${badge.className}`}>
                                            {badge.label}
                                        </span>
                                    )}
                                    <div>{msg.text}</div>
                                </div>
                                <div className="mt-1 flex items-center gap-1.5 text-[10px] text-slate-600 px-1">
                                    <span>{msg.surface === 'whatsapp' ? 'WhatsApp' : msg.surface === 'system' ? 'Dispatcher' : 'Web'}</span>
                                    {msg.timestamp && <span>· {formatTime(msg.timestamp)}</span>}
                                </div>
                            </div>
                        );
                    })
                )}
                <div ref={bottomRef} />
            </div>

            {/* Quick Prompts + Composer */}
            <div className="border-t border-primary-200 bg-white p-3 space-y-2">
                {foreman && (
                    <div className="flex flex-wrap gap-1.5">
                        {QUICK_PROMPTS.map(prompt => (
                            <button
                                key={prompt}
                                type="button"
                                disabled={sending}
                                onClick={() => void sendMessage(prompt)}
                                className="px-2.5 py-1 text-[11px] font-semibold text-accent-950 bg-accent-50 hover:bg-accent-100 border border-accent-200 rounded-full transition-colors disabled:opacity-50"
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
                        placeholder={foreman ? 'Message AI Dispatcher (e.g. "Status", "Ask Carlos if trench is done")…' : 'Assign a foreman first…'}
                        className="min-w-0 flex-1 resize-none rounded-lg border border-primary-200 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-500 focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500 disabled:bg-slate-100"
                    />
                    <button
                        type="button"
                        onClick={() => void sendMessage()}
                        disabled={!foreman || sending || !draft.trim()}
                        className="btn-accent h-9 px-3"
                        title="Send message"
                        aria-label="Send message"
                    >
                        {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    </button>
                </div>
            </div>
        </aside>
    );
}
