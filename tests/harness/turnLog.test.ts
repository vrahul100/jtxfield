import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTurnLogEnabled, recordTurnCommitment } from '../../src/harness/turnLog.js';
import type { TurnCommitment } from '../../src/harness/types.js';
import { FakeHarnessStorage } from './fakes.js';

const sample: TurnCommitment = {
    nodeId: 1,
    packId: 'construction',
    version: 1,
    source: { provider: 'twilio', accountId: 'AC', eventId: 'SM-log-1' },
    actorId: 20,
    decidedBy: 'pack_handler',
    command: 'ACTIVE_TODAY',
    status: 'handled',
    reply: 'Logged 3.5h',
    effectKeys: ['evidence:bucket:11:1'],
    createdAt: '2026-11-25T18:00:00.000Z',
};

describe('turn commitment logging', () => {
    afterEach(() => {
        delete process.env.HARNESS_TURN_LOG;
        vi.restoreAllMocks();
    });

    it('is off unless HARNESS_TURN_LOG=true', () => {
        expect(isTurnLogEnabled()).toBe(false);
        process.env.HARNESS_TURN_LOG = 'true';
        expect(isTurnLogEnabled()).toBe(true);
    });

    it('logs a JSON line when the flag is on and still persists to storage', async () => {
        process.env.HARNESS_TURN_LOG = 'true';
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const storage = new FakeHarnessStorage();

        await recordTurnCommitment(storage, sample);

        expect(log).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(String(log.mock.calls[0][0]));
        expect(payload.type).toBe('harness.turn_commitment');
        expect(payload.source.eventId).toBe('SM-log-1');
        expect(payload.effectKeys).toEqual(['evidence:bucket:11:1']);

        const stored = await storage.listTurnCommitments({ nodeId: 1, packId: 'construction' });
        expect(stored).toHaveLength(1);
    });

    it('logs without storage when only the flag is set', async () => {
        process.env.HARNESS_TURN_LOG = 'true';
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await recordTurnCommitment(null, sample);
        expect(log).toHaveBeenCalledTimes(1);
    });

    it('does not log when the flag is off', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await recordTurnCommitment(null, sample);
        expect(log).not.toHaveBeenCalled();
    });
});
