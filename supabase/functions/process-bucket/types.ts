export interface MediaJobRow {
    node_id: number;
    pack_id: string;
    provider: string;
    account_id: string;
    event_id: string;
    bucket_id: number;
    scope_kind: string;
    scope_ref: string;
    actor_id: number;
    raw_text: string;
    image_urls: string[] | string | null;
    audio_urls: string[] | string | null;
    state: 'queued' | 'processing' | 'completed' | 'failed';
    attempts: number;
    claim_token: string | null;
    lease_until: string | null;
}

export interface ProcessJobOutcome {
    eventId: string;
    bucketId: number;
    status: 'completed' | 'retry_scheduled' | 'failed';
    copiedImages?: number;
    copiedAudio?: number;
    visionSummary?: string | null;
    flagged?: boolean;
    goalMatched?: boolean;
    error?: string;
}

export interface VisionValidationResult {
    theme: string | null;
    isMismatch: boolean;
    mismatchReason: string | null;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
}
