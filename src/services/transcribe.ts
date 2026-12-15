import Groq from 'groq-sdk';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { recordUsageEvent } from './costTracker.js';

// Lazy-initialize to ensure dotenv has loaded
let groq: Groq | null = null;
function getGroq(): Groq {
    if (!groq) {
        groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    }
    return groq;
}

function audioExtensionForMime(contentType: string): string {
    const clean = (contentType || '').toLowerCase().split(';')[0].trim();
    if (clean.includes('ogg') || clean.includes('opus')) return '.ogg';
    if (clean.includes('mp4') || clean.includes('m4a') || clean.includes('aac')) return '.m4a';
    if (clean.includes('wav')) return '.wav';
    if (clean.includes('webm')) return '.webm';
    if (clean.includes('amr')) return '.amr';
    if (clean.includes('3gpp')) return '.3gp';
    if (clean.includes('flac')) return '.flac';
    return '.mp3';
}

export async function transcribeAudio(
    audioUrl: string,
    contentType: string,
    headers?: Record<string, string>,
    prompt?: string,
): Promise<string> {
    const ext = audioExtensionForMime(contentType);
    const tempFilePath = path.join(os.tmpdir(), `upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);

    try {
        console.log(`🎙️ Transcribing audio from: ${audioUrl}`);

        // Download the Audio File (Groq SDK doesn't support URL parameter reliably).
        // headers carries Twilio Basic auth when fetching a raw Twilio media URL.
        console.log(`📥 Downloading audio file...`);
        const response = await fetch(audioUrl, headers ? { headers } : undefined);
        if (!response.ok || !response.body) {
            throw new Error(`Failed to fetch audio: ${response.statusText}`);
        }

        // Stream to temp file
        // @ts-ignore - ReadableStream/NodeStream mismatch
        await pipeline(response.body, createWriteStream(tempFilePath));

        // Upload to Groq Whisper (verbose_json includes exact audio duration for cost tracking)
        console.log(`📤 Uploading to Groq Whisper...`);
        const model = process.env.WHISPER_MODEL || "whisper-large-v3";
        const startedAt = Date.now();
        const transcription = await getGroq().audio.transcriptions.create({
            file: fs.createReadStream(tempFilePath),
            model,
            response_format: "verbose_json",
            temperature: 0.0,
            ...(prompt?.trim() ? { prompt: prompt.trim().slice(0, 400) } : {}),
        }) as { text: string; duration?: number };
        const durationSec = typeof transcription.duration === 'number' && Number.isFinite(transcription.duration)
            ? transcription.duration
            : 10;
        await recordUsageEvent({
            category: 'transcription',
            provider: 'groq',
            modelOrChannel: model,
            inputUnits: durationSec,
            latencyMs: Date.now() - startedAt,
            metadata: { contentType, durationSec },
        });

        console.log(`✅ Transcript: "${transcription.text}"`);
        return transcription.text;

    } catch (error) {
        console.error("❌ Transcription Failed:");
        console.error("   URL:", audioUrl);
        console.error("   Type:", contentType);
        console.error("   Error:", error);
        if (error instanceof Error) {
            console.error("   Message:", error.message);
            console.error("   Stack:", error.stack);
        }
        return ""; // Return empty string so the pipeline doesn't crash
    } finally {
        // Cleanup temp file
        if (fs.existsSync(tempFilePath)) {
            fs.unlinkSync(tempFilePath);
        }
    }
}