import { describe, expect, it, vi } from 'vitest';
import {
    isGenericSummary,
    processDueMediaJobs,
    type MediaJob,
    type MediaJobClaim,
    type MediaJobQueue,
    type TicketMediaUpdate,
} from '../../src/harness/media.js';
import type { EvidenceEvent, Tenant } from '../../src/harness/types.js';
import { FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

interface FakeMediaRow {
    job: MediaJob;
    state: 'queued' | 'processing' | 'completed' | 'failed';
    attempts: number;
    token: string | null;
    leaseUntil: number | null;
    lastError: string | null;
}

class FakeMediaJobQueue implements MediaJobQueue {
    readonly rows = new Map<string, FakeMediaRow>();
    private nextToken = 0;

    private key(job: MediaJob): string {
        return JSON.stringify([
            job.nodeId,
            job.packId,
            job.source.provider,
            job.source.accountId,
            job.source.eventId,
        ]);
    }

    async enqueue(job: MediaJob): Promise<boolean> {
        const k = this.key(job);
        if (this.rows.has(k)) return false;
        this.rows.set(k, {
            job: structuredClone(job),
            state: 'queued',
            attempts: 0,
            token: null,
            leaseUntil: null,
            lastError: null,
        });
        return true;
    }

    async claimDue(
        tenant: Tenant,
        now: string,
        leaseUntil: string,
        limit: number,
        maxAttempts = 3,
    ): Promise<MediaJobClaim[]> {
        const nowMs = Date.parse(now);
        const leaseMs = Date.parse(leaseUntil);
        const claims: MediaJobClaim[] = [];

        for (const row of this.rows.values()) {
            if (row.job.nodeId !== tenant.nodeId || row.job.packId !== tenant.packId) continue;
            if (row.state === 'processing' && row.leaseUntil !== null && row.leaseUntil <= nowMs) {
                row.state = row.attempts >= maxAttempts ? 'failed' : 'queued';
                row.token = null;
                row.leaseUntil = null;
            }
            if (row.state !== 'queued' || row.attempts >= maxAttempts || claims.length >= limit) continue;
            row.state = 'processing';
            row.attempts += 1;
            row.token = `media-claim-${++this.nextToken}`;
            row.leaseUntil = leaseMs;
            claims.push({
                job: structuredClone(row.job),
                token: row.token,
                attempts: row.attempts,
                leaseUntil,
            });
        }

        return claims;
    }

    async complete(claim: MediaJobClaim): Promise<boolean> {
        const row = this.rows.get(this.key(claim.job));
        if (!row || row.state !== 'processing' || row.token !== claim.token) return false;
        row.state = 'completed';
        row.token = null;
        row.leaseUntil = null;
        return true;
    }

    async fail(claim: MediaJobClaim, error: string, retryable: boolean, maxAttempts = 3): Promise<boolean> {
        const row = this.rows.get(this.key(claim.job));
        if (!row || row.state !== 'processing' || row.token !== claim.token) return false;
        row.state = retryable && claim.attempts < maxAttempts ? 'queued' : 'failed';
        row.token = null;
        row.leaseUntil = null;
        row.lastError = error;
        return true;
    }
}

describe('Async media copy and vision interpretation (media.ts)', () => {
    it('deduplicates by inbound receipt, copies all Twilio URLs, enriches generic summary & evidence without inventing hours', async () => {
        const fixture = twoProjects();
        const queue = new FakeMediaJobQueue();
        const storage = new FakeHarnessStorage();

        // Initial committed evidence with generic photo summary and worker-stated hours = 3.5
        const initialEvidence: EvidenceEvent = {
            ...fixture.report,
            summary: 'Field photo',
            hours: 3.5,
        };
        await storage.appendEvidence(initialEvidence);

        const job: MediaJob = {
            ...fixture.cityHall,
            source: fixture.receipt.source,
            bucketId: 11,
            actorId: 20,
            rawText: '',
            imageUrls: [
                'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1',
                'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME2',
            ],
            audioUrls: ['https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/AU1'],
        };

        // Replaying the same inbound receipt enqueues only one media job
        expect(await queue.enqueue(job)).toBe(true);
        expect(await queue.enqueue(job)).toBe(false);

        const updates: TicketMediaUpdate[] = [];
        const interpretImage = vi.fn(async () => ({
            theme: 'Drywall framing',
            isMismatch: true,
            mismatchReason: 'Caption mentions concrete but photo shows drywall framing',
        }));

        const outcomes = await processDueMediaJobs(fixture.cityHall, {
            queue,
            storage,
            clock: () => new Date('2026-11-25T23:02:00.000Z'),
            copyMedia: async (j) => ({
                imageUrls: j.imageUrls.map((_, idx) => `https://supabase.example/media/images/img-${idx + 1}.jpg`),
                audioUrls: j.audioUrls.map((_, idx) => `https://supabase.example/media/audio/aud-${idx + 1}.ogg`),
            }),
            interpretImage,
            updateTicketMedia: async (update) => {
                updates.push(update);
            },
        });

        expect(outcomes).toEqual([{
            eventId: fixture.receipt.source.eventId,
            bucketId: 11,
            status: 'completed',
            copiedImages: 2,
            copiedAudio: 1,
            visionSummary: 'Drywall framing',
            flagged: true,
        }]);
        expect(interpretImage).toHaveBeenCalledTimes(1);
        expect(updates).toEqual([{
            nodeId: 1,
            bucketId: 11,
            imageUrls: [
                'https://supabase.example/media/images/img-1.jpg',
                'https://supabase.example/media/images/img-2.jpg',
            ],
            audioUrls: ['https://supabase.example/media/audio/aud-1.ogg'],
            visionSummary: 'Drywall framing',
            isMismatch: true,
            mismatchReason: 'Caption mentions concrete but photo shows drywall framing',
        }]);

        // Appended revision 2 with vision summary while preserving exact worker-stated hours (3.5) and blocker
        const evidence = await storage.listEvidence(fixture.cityHall);
        expect(evidence).toHaveLength(2);
        expect(evidence[1].record).toEqual({ kind: 'bucket', id: 11, revision: 2 });
        expect(evidence[1].summary).toBe('Drywall framing');
        expect(evidence[1].hours).toBe(3.5);
        expect(evidence[1].blocker).toEqual(fixture.report.blocker);

        // Subsequent tick has nothing left to process
        expect(await processDueMediaJobs(fixture.cityHall, {
            queue,
            storage,
            updateTicketMedia: async () => {},
        })).toEqual([]);
    });

    it('retries transient upload/vision failures up to maxAttempts and marks failed after exhaustion', async () => {
        const fixture = twoProjects();
        const queue = new FakeMediaJobQueue();
        const storage = new FakeHarnessStorage();

        await queue.enqueue({
            ...fixture.westside,
            source: { provider: 'twilio', accountId: 'AC1', eventId: 'SM-fail' },
            bucketId: 12,
            actorId: 20,
            rawText: '',
            imageUrls: ['https://api.twilio.com/media/1'],
            audioUrls: [],
        });

        const failingDeps = {
            queue,
            storage,
            copyMedia: async () => { throw new Error('Supabase 503'); },
            updateTicketMedia: async () => {},
        };

        const first = await processDueMediaJobs(fixture.westside, failingDeps, { maxAttempts: 2 });
        expect(first).toEqual([{
            eventId: 'SM-fail',
            bucketId: 12,
            status: 'retry_scheduled',
            error: 'Supabase 503',
        }]);

        const second = await processDueMediaJobs(fixture.westside, failingDeps, { maxAttempts: 2 });
        expect(second).toEqual([{
            eventId: 'SM-fail',
            bucketId: 12,
            status: 'failed',
            error: 'Supabase 503',
        }]);

        // Exhausted job is no longer claimed
        expect(await processDueMediaJobs(fixture.westside, failingDeps, { maxAttempts: 2 })).toEqual([]);
    });

    it('treats "Site photo" and bare hours as generic summaries so Vision enriches them into extracted work', async () => {
        expect(isGenericSummary('Site photo')).toBe(true);
        expect(isGenericSummary('3.5 hours')).toBe(true);
        expect(isGenericSummary('Field work')).toBe(true);
        expect(isGenericSummary('Electrical — Panel installation')).toBe(false);

        const fixture = twoProjects();
        const queue = new FakeMediaJobQueue();
        const storage = new FakeHarnessStorage();
        await storage.appendEvidence({
            ...fixture.westside,
            version: 1,
            source: { provider: 'twilio', accountId: 'AC1', eventId: 'SM-site-photo' },
            actorId: 20,
            record: { kind: 'bucket', id: 25, revision: 1 },
            occurredAt: '2026-11-25T20:00:00.000Z',
            effectiveDate: '2026-11-25',
            summary: 'Site photo',
            hours: 4,
            blocker: null,
            readiness: null,
            retracted: false,
        });

        await queue.enqueue({
            ...fixture.westside,
            source: { provider: 'twilio', accountId: 'AC1', eventId: 'SM-site-photo' },
            bucketId: 25,
            actorId: 20,
            rawText: '4 hours on Westside',
            imageUrls: ['https://api.twilio.com/media/25'],
            audioUrls: [],
        });

        await processDueMediaJobs(fixture.westside, {
            queue,
            storage,
            clock: () => new Date('2026-11-25T20:00:05.000Z'),
            copyMedia: async () => ({ imageUrls: ['https://supabase.example/media/25.jpg'], audioUrls: [] }),
            interpretImage: async () => ({
                theme: 'Electrical — Panel installation',
                isMismatch: false,
                mismatchReason: null,
            }),
            updateTicketMedia: async () => {},
        });

        const evidence = await storage.listEvidence(fixture.westside);
        expect(evidence).toHaveLength(2);
        expect(evidence[1].summary).toBe('Electrical — Panel installation');
        expect(evidence[1].hours).toBe(4);
    });
});
