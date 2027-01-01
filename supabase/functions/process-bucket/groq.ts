import type { Sql } from 'postgres';
import type { VisionValidationResult } from './types.ts';

const GROQ_BASE = 'https://api.groq.com/openai/v1';

/**
 * Validate a construction jobsite photo against worker-stated text using Groq Vision.
 * Never invents or alters worker-stated hours.
 */
export async function validateImageWithVision(input: {
    rawText: string;
    imageUrl: string;
    projectName: string;
}): Promise<VisionValidationResult> {
    const apiKey = (Deno.env.get('GROQ_API_KEY') ?? '').trim();
    const model = (Deno.env.get('VISION_MODEL') ?? 'qwen/qwen3.6-27b').trim();
    if (!apiKey) {
        return { theme: null, isMismatch: false, mismatchReason: null, inputTokens: 0, outputTokens: 0, latencyMs: 0 };
    }

    const prompt = [
        'You verify construction field work log photos.',
        `Project: ${input.projectName || 'Unknown'}`,
        `Worker text: ${input.rawText || '(no text)'}`,
        'Return strict JSON with keys:',
        '- "theme": concise 5-12 word description of the work visible in the photo (or null)',
        '- "isMismatch": boolean (true ONLY if the photo clearly contradicts the worker text or is obviously non-jobsite, e.g. desk/mug/selfie)',
        '- "mismatchReason": short plain-English reason when isMismatch is true, else null',
    ].join('\n');

    const t0 = Date.now();
    const res = await fetch(`${GROQ_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 220,
            response_format: { type: 'json_object' },
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: prompt },
                        { type: 'image_url', image_url: { url: input.imageUrl } },
                    ],
                },
            ],
        }),
    });
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Groq Vision failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = data.choices?.[0]?.message?.content ?? '{}';
    let parsed: { theme?: unknown; isMismatch?: unknown; mismatchReason?: unknown } = {};
    try {
        parsed = JSON.parse(content);
    } catch {
        parsed = {};
    }

    return {
        theme: typeof parsed.theme === 'string' && parsed.theme.trim() ? parsed.theme.trim() : null,
        isMismatch: parsed.isMismatch === true,
        mismatchReason: typeof parsed.mismatchReason === 'string' && parsed.mismatchReason.trim()
            ? parsed.mismatchReason.trim()
            : null,
        inputTokens: Number(data.usage?.prompt_tokens ?? 0),
        outputTokens: Number(data.usage?.completion_tokens ?? 0),
        latencyMs,
    };
}

/**
 * Transcribe an audio attachment with Groq Whisper when transcript text is missing.
 */
export async function transcribeAudioBytes(
    bytes: Uint8Array,
    contentType: string,
    prompt?: string,
): Promise<{ text: string; latencyMs: number }> {
    const apiKey = (Deno.env.get('GROQ_API_KEY') ?? '').trim();
    const model = (Deno.env.get('WHISPER_MODEL') ?? 'whisper-large-v3').trim();
    if (!apiKey) return { text: '', latencyMs: 0 };

    const ext = contentType.includes('mp4') ? 'mp4' : contentType.includes('mpeg') ? 'mp3' : 'ogg';
    const form = new FormData();
    form.append('file', new Blob([bytes.slice()], { type: contentType }), `note.${ext}`);
    form.append('model', model);
    form.append('response_format', 'json');
    if (prompt) form.append('prompt', prompt);

    const t0 = Date.now();
    const res = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
    });
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Groq Whisper failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const data = await res.json() as { text?: string };
    return { text: (data.text ?? '').trim(), latencyMs };
}

/**
 * Append a usage event directly inside Supabase Postgres (low-latency local write).
 */
export async function recordUsage(
    sql: Sql,
    input: {
        nodeId: number;
        memberId: number;
        bucketId: number;
        projectId: number | null;
        conversationId: string;
        interactionId: string;
        category: 'vision' | 'transcription' | 'messaging_out';
        provider: 'groq' | 'twilio';
        modelOrChannel: string;
        inputUnits: number;
        outputUnits?: number;
        estimatedCostUsd: number;
        latencyMs?: number;
        providerRef?: string | null;
    },
): Promise<void> {
    try {
        await sql`
            INSERT INTO usage_events (
                node_id, member_id, bucket_id, project_id, conversation_id, interaction_id,
                surface, category, provider, model_or_channel, provider_ref,
                input_units, output_units, estimated_cost_usd, cost_source, latency_ms
            )
            VALUES (
                ${input.nodeId}, ${input.memberId}, ${input.bucketId}, ${input.projectId},
                ${input.conversationId}, ${input.interactionId},
                'whatsapp', ${input.category}, ${input.provider}, ${input.modelOrChannel},
                ${input.providerRef ?? null}, ${input.inputUnits}, ${input.outputUnits ?? 0},
                ${input.estimatedCostUsd}, 'estimated', ${input.latencyMs ?? null}
            )
        `;
    } catch (err) {
        console.warn('[process-bucket] usage_events insert failed:', err);
    }
}
