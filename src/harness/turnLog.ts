import type { HarnessStorage } from './storage.js';
import type { TurnCommitment } from './types.js';

/** Set `HARNESS_TURN_LOG=true` to emit one JSON line per committed turn for ops review. */
export function isTurnLogEnabled(): boolean {
    return process.env.HARNESS_TURN_LOG === 'true';
}

/**
 * Optionally log a turn commitment and persist it when the storage adapter supports it.
 * Logging is independent of Postgres so production can review turns before a ledger table exists.
 */
export async function recordTurnCommitment(
    storage: Pick<HarnessStorage, 'appendTurnCommitment'> | null | undefined,
    commitment: TurnCommitment,
): Promise<void> {
    if (isTurnLogEnabled()) {
        console.log(JSON.stringify({
            type: 'harness.turn_commitment',
            ...commitment,
        }));
    }

    if (storage?.appendTurnCommitment) {
        await storage.appendTurnCommitment(commitment);
    }
}
