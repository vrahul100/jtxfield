import { describe, expect, it, vi } from 'vitest';
import { dispatchDueIntents, type DispatchDependencies } from '../../src/harness/delivery.js';
import { FakeDispatcher, FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

async function dispatchFixture() {
    const fixture = twoProjects();
    const storage = new FakeHarnessStorage();
    const dispatcher = new FakeDispatcher();
    let tickTime = fixture.now;
    const policy = vi.fn<DispatchDependencies['policy']>(async () => ({ kind: 'send' }));
    const deps: DispatchDependencies = { storage, dispatcher, clock: () => new Date(tickTime), policy };
    await storage.saveGoal(fixture.hoursGoal, null);
    await storage.enqueue(fixture.reminder);
    return {
        ...fixture, storage, dispatcher, deps, policy,
        setTime: (time: string) => { tickTime = time; },
        dispatch: () => dispatchDueIntents(fixture.cityHall, deps),
    };
}

describe('dispatch due intents', () => {
    it('checks scoped evidence again when dispatching a previously queued reminder', async () => {
        const { storage, dispatcher, report, westside, reminder, policy, dispatch } = await dispatchFixture();
        await storage.appendEvidence({ ...report, ...westside, actorId: reminder.recipientId });
        await storage.appendEvidence({ ...report, actorId: reminder.recipientId });
        policy.mockImplementation(async (intent, { evidence }) => evidence.some(event =>
            event.actorId === intent.recipientId && event.hours !== null && !event.retracted)
            ? { kind: 'skip', reason: 'hours_received' }
            : { kind: 'send' });

        expect(await dispatch()).toEqual([{ effectKey: reminder.effectKey, status: 'skipped', reason: 'hours_received' }]);
        expect(policy.mock.calls[0][1].evidence).toEqual([{ ...report, actorId: reminder.recipientId }]);
        expect(await dispatch()).toEqual([]);
        expect(dispatcher.attempts).toEqual([]);
    });

    it('suppresses reminders pinned to an older goal revision', async () => {
        const { storage, dispatcher, hoursGoal, policy, dispatch } = await dispatchFixture();
        await storage.saveGoal({ ...hoursGoal, revision: hoursGoal.revision + 1 }, hoursGoal.revision);
        expect(await dispatch()).toMatchObject([{ status: 'skipped', reason: 'stale_goal' }]);
        expect(policy).not.toHaveBeenCalled();
        expect(dispatcher.attempts).toEqual([]);
    });

    it('lets overlapping ticks dispatch only one copy of a logical intent', async () => {
        const { storage, reminder, dispatcher, dispatch } = await dispatchFixture();
        await storage.enqueue(reminder);
        expect((await Promise.all([dispatch(), dispatch()])).flat()).toMatchObject([{ status: 'accepted' }]);
        expect(dispatcher.attempts).toEqual([reminder]);
    });

    it.each(['result', 'exception'])('holds unknown acceptance for reconciliation after a provider %s', async (mode) => {
        const { deps, reminder, setTime, dispatch } = await dispatchFixture();
        const send = vi.fn<DispatchDependencies['dispatcher']['send']>(async () => {
            if (mode === 'exception') throw new Error('request timed out');
            return { status: 'unknown' };
        });
        deps.dispatcher = { send };
        expect(await dispatch()).toMatchObject([{ status: 'reconciliation_required' }]);
        setTime('2026-11-25T23:10:00.000Z');
        expect(await dispatch()).toEqual([]);
        expect(send).toHaveBeenCalledExactlyOnceWith(reminder, expect.any(String));
    });

    it('does not submit to the provider when the intent expires during policy evaluation', async () => {
        const { reminder, dispatcher, setTime, policy, dispatch } = await dispatchFixture();
        setTime(new Date(Date.parse(reminder.expiresAt) - 1000).toISOString());
        policy.mockImplementation(async () => {
            setTime(reminder.expiresAt);
            return { kind: 'send' };
        });
        expect(await dispatch()).toMatchObject([{ status: 'skipped', reason: 'expired' }]);
        expect(dispatcher.attempts).toEqual([]);
    });

    it('does not submit to the provider after the claim lease elapses', async () => {
        const { dispatcher, setTime, policy, dispatch } = await dispatchFixture();
        policy.mockImplementation(async () => {
            setTime('2026-11-25T23:01:00.000Z');
            return { kind: 'send' };
        });
        expect(await dispatch()).toMatchObject([{ status: 'claim_lost' }]);
        expect(await dispatch()).toEqual([]);
        expect(dispatcher.attempts).toEqual([]);
    });

    it('does not defer a reminder to its goal deadline', async () => {
        const { hoursGoal, storage, dispatcher, policy, dispatch, reminder } = await dispatchFixture();
        const deadlineAt = '2026-11-25T23:10:00.000Z';
        await storage.saveGoal({ ...hoursGoal, revision: 2, deadlineAt }, hoursGoal.revision);
        await storage.enqueue({ ...reminder, effectKey: 'revision-2', goal: { id: hoursGoal.id, revision: 2 } });
        policy.mockResolvedValue({ kind: 'defer', until: deadlineAt, reason: 'quiet_hours' });
        expect(await dispatch()).toMatchObject([
            { status: 'skipped', reason: 'stale_goal' },
            { status: 'skipped', reason: 'deferral_past_deadline' },
        ]);
        expect(dispatcher.attempts).toEqual([]);
    });

    it('defers to a permitted time and checks policy again before sending', async () => {
        const { dispatcher, policy, setTime, dispatch } = await dispatchFixture();
        const until = '2026-11-25T23:10:00.000Z';
        policy.mockResolvedValueOnce({ kind: 'defer', until, reason: 'quiet_hours' });
        expect(await dispatch()).toMatchObject([{ status: 'deferred', retryAt: until }]);
        expect(await dispatch()).toEqual([]);
        setTime(until);
        expect(await dispatch()).toMatchObject([{ status: 'accepted' }]);
        expect(policy).toHaveBeenCalledTimes(2);
        expect(dispatcher.attempts).toHaveLength(1);
    });

    it('retries confirmed transient rejections only while the deadline allows it', async () => {
        const { deps, reminder, setTime, dispatch } = await dispatchFixture();
        const provider = new FakeDispatcher([
            { status: 'rejected', retryable: true },
            { status: 'rejected', retryable: true },
        ]);
        deps.dispatcher = provider;
        expect(await dispatch()).toMatchObject([{ status: 'retry_scheduled', retryAt: '2026-11-25T23:01:00.000Z' }]);
        setTime(new Date(Date.parse(reminder.expiresAt) - 60_000).toISOString());
        expect(await dispatch()).toMatchObject([{ status: 'rejected' }]);
        expect(await dispatch()).toEqual([]);
        expect(provider.attempts).toEqual([reminder, reminder]);
    });
});
