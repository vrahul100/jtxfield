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

export async function transcribeAudio(audioUrl: string, contentType: string, headers?: Record<string, string>): Promise<string> {
    const tempFilePath = path.join(os.tmpdir(), `upload-${Date.now()}.mp3`);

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