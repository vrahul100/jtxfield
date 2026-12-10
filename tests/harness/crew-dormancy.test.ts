import { expect, it } from 'vitest';
import { dispatchDueIntents } from '../../src/harness/delivery.js';
import { createConstructionDispatchPolicy } from '../../src/harness/policy.js';
import type { OutboundIntent, Tenant } from '../../src/harness/types.js';
import { FakeHarnessStorage } from './fakes.js';

const now = new Date('2026-12-10T12:00:00.000Z');
const tenant: Tenant = { nodeId: 7, packId: 'construction' };
const reminder: OutboundIntent = {
    ...tenant,
    scopeKind: 'project',
    scopeRef: '41',
    version: 1,
    effectKey: 'crew:burst_close:100:missing_hours',
    purpose: 'missing_fact',
    source: { provider: 'harness', accountId: 'node-7', eventId: 'burst-close-100' },
    goal: null,
    recipientId: 22,
    channel: 'whatsapp',
    body: 'How many hours today?',
    releaseAt: now.toISOString(),
    expiresAt: '2026-12-10T16:00:00.000Z',
};

it('skips queued hours reminders at seven days and sends future reminders after a new text', async () => {
    const storage = new FakeHarnessStorage();
    const delivered: string[] = [];
    let lastInboundAt = '2026-12-03T12:00:00.000Z';
    const policy = createConstructionDispatchPolicy({
        storage,
        timeZone: 'UTC',
        resolveParticipant: (_tenant, id) => ({ id, phone: '+12025550122', lastInboundAt }),
    });
    const dispatch = () => dispatchDueIntents(tenant, {
        storage,
        clock: () => now,
        policy,
        dispatcher: {
            send: async (intent) => {
                delivered.push(intent.effectKey);
                return { status: 'accepted', providerMessageId: 'SM-active' };
            },
        },
    });

    await storage.enqueue(reminder); // Legacy intent without a missingFactField.
    expect(await dispatch()).toMatchObject([{ status: 'skipped', reason: 'worker_dormant' }]);
    expect(delivered).toEqual([]);

    lastInboundAt = '2026-12-10T11:55:00.000Z';
    const fresh = { ...reminder, effectKey: 'goal:94:1:member:22:checkpoint:2026-12-10', missingFactField: 'hours' as const };
    await storage.enqueue(fresh);
    expect(await dispatch()).toMatchObject([{ status: 'accepted' }]);
    expect(delivered).toEqual([fresh.effectKey]);
});

it('leaves readiness and explicit relays eligible when hours reminders are paused', async () => {
    const policy = createConstructionDispatchPolicy({
        storage: new FakeHarnessStorage(),
        timeZone: 'UTC',
        resolveParticipant: (_tenant, id) => ({ id, phone: '+12025550122', lastInboundAt: null }),
    });
    const context = { now, goal: null, evidence: [] };
    expect(await policy({ ...reminder, missingFactField: 'hours' }, context))
        .toEqual({ kind: 'skip', reason: 'worker_dormant' });
    expect(await policy({ ...reminder, missingFactField: 'readiness' }, context))
        .toEqual({ kind: 'send' });
    expect(await policy({ ...reminder, purpose: 'relay' }, context)).toEqual({ kind: 'send' });
});
