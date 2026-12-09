import { describe, expect, it } from 'vitest';
import { constructionConfig, pinWorkflow, resolveWorkflow, validateConfigUpdate } from '../../src/harness/workflows.js';
import { FakeDispatcher, FakeHarnessStorage } from './fakes.js';
import { twoProjects } from './two-projects.js';

describe('Construction workflow configuration', () => {
    it('validates revision numbers, duplicate pins, and workflow-specific fields', () => {
        for (const workflows of [
            [{ template: 'work_log', revision: 0 }],
            [{ template: 'work_log', revision: 1.5 }],
            [{ template: 'work_log', revision: 1 }, { template: 'work_log', revision: 1 }],
            [{ template: 'unknown', revision: 1 }],
            [{ template: 'work_log', revision: 1, additional_required_fields: ['hours'] }],
            [{ template: 'collect_crew_hours', revision: 1, reminder_limit: -1 }],
            [{ template: 'inspection_readiness', revision: 1, completion: 'any_worker' }],
            [{ template: 'work_log', revision: 1, completion: 'unexpected_field' }],
        ]) {
            expect(constructionConfig.safeParse({ workflows }).success).toBe(false);
        }
    });

    it('pins new runs to the latest revision and resolves an open run with its original settings', () => {
        const { config } = twoProjects();
        const openRun = pinWorkflow(config, 'work_log');
        const published = validateConfigUpdate(config, { workflows: [
            { template: 'work_log', revision: 2, additional_required_fields: ['photo'] },
            ...config.workflows,
        ] });
        expect(pinWorkflow(published, 'work_log')).toEqual({ template: 'work_log', revision: 2 });
        expect(resolveWorkflow(published, 'work_log')).toMatchObject({ additional_required_fields: ['photo'] });
        expect(resolveWorkflow(published, 'work_log', openRun)).toMatchObject({ revision: 1, additional_required_fields: [] });
        expect(() => resolveWorkflow(published, 'inspection_readiness', openRun)).toThrow('Pinned template mismatch');
        const missing = constructionConfig.parse({ workflows: [published.workflows[0]] });
        expect(() => resolveWorkflow(missing, 'work_log', openRun)).toThrow('Workflow revision unavailable');
    });

    it('preserves published definitions and disallows publishing older revisions', () => {
        const old = constructionConfig.parse({ workflows: [{ template: 'work_log', revision: 2 }] });
        expect(() => validateConfigUpdate(old, { workflows: [] })).toThrow('Workflow revision unavailable');
        expect(() => validateConfigUpdate(old, {
            workflows: [{ template: 'work_log', revision: 2, additional_required_fields: ['photo'] }],
        })).toThrow('Published workflow revision is immutable');
        expect(() => validateConfigUpdate(old, {
            workflows: [...old.workflows, { template: 'work_log', revision: 1 }],
        })).toThrow('New workflow revision must advance');
    });
});

describe('two-project harness fixture', () => {
    it('replays one crew report without crossing scope, tenant, or pack', async () => {
        const { cityHall, westside, receipt, report, hoursGoal, readinessGoal } = twoProjects();
        const storage = new FakeHarnessStorage();
        expect(await storage.recordReceipt(receipt)).toMatchObject({ state: 'pending' });
        expect(await storage.saveGoal(hoursGoal, null)).toBe(true);
        expect(await storage.saveGoal(readinessGoal, null)).toBe(true);
        await storage.appendEvidence(report);
        await storage.appendEvidence(report);
        expect(await storage.completeReceipt(receipt, receipt.source, 'saved')).toBe(true);
        expect(await storage.recordReceipt(receipt)).toMatchObject({ state: 'processed', acknowledgement: 'saved' });
        expect(await storage.listEvidence(cityHall)).toEqual([report]);
        expect(await storage.listEvidence(westside)).toEqual([]);
        expect(await storage.listEvidence({ ...cityHall, nodeId: 2 })).toEqual([]);
        expect(await storage.listEvidence({ ...cityHall, packId: 'restoration' })).toEqual([]);
        expect(await storage.listGoals(westside)).toEqual([readinessGoal]);
        expect(await storage.saveGoal({ ...hoursGoal, revision: 2, status: 'blocked' }, 1)).toBe(true);
        expect(await storage.saveGoal({ ...hoursGoal, revision: 2, status: 'completed' }, 1)).toBe(false);
        expect(await storage.listGoals(cityHall)).toMatchObject([{ revision: 2, status: 'blocked' }]);
    });

    it('claims one logical reminder and holds unknown acceptance for reconciliation', async () => {
        const { cityHall, now, reminder } = twoProjects();
        const storage = new FakeHarnessStorage();
        const dispatcher = new FakeDispatcher([{ status: 'unknown' }]);
        const leaseUntil = '2026-11-25T23:05:00.000Z';
        await storage.enqueue(reminder);
        await storage.enqueue(reminder);
        const claims = (await Promise.all([
            storage.claimDueIntents(cityHall, now, leaseUntil, 2),
            storage.claimDueIntents(cityHall, now, leaseUntil, 2),
        ])).flat();
        expect(claims).toHaveLength(1);
        const [claim] = claims;
        await storage.completeIntent(claim, now, await dispatcher.send(claim.intent));
        expect(dispatcher.attempts).toEqual([reminder]);
        expect(await storage.claimDueIntents(cityHall, leaseUntil, '2026-11-25T23:10:00.000Z', 2)).toEqual([]);
    });
});
