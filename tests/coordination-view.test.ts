import { describe, expect, it } from 'vitest';
import { getProjectCoordination } from '../src/controllers/projectCoordination.js';

function context(id: number, user: { role: string; nodeId: number }) {
    const result: { body?: unknown; status?: number } = {};
    return {
        result,
        c: {
            get: () => user,
            req: { param: () => String(id) },
            json: (body: unknown, status = 200) => {
                result.body = body;
                result.status = status;
                return { body, status };
            },
        } as any,
    };
}

function sql(options: {
    project?: { id: number; name: string; node_id: number } | null;
    visibleNodeId?: number;
    reports?: unknown[];
    goals?: unknown[] | null;
    goalsAvailable?: boolean;
}) {
    return ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = strings.join('?');
        if (query.includes('SELECT id, name, node_id FROM projects')) {
            if (!options.project) return [];
            const [id] = values;
            if (options.project.id !== id) return [];
            if (options.visibleNodeId !== undefined && options.project.node_id !== options.visibleNodeId) return [];
            return [options.project];
        }
        if (query.includes('SELECT to_regclass')) {
            return [{ available: options.goalsAvailable ?? true }];
        }
        if (query.includes('FROM coordination_goals')) {
            return options.goals ?? [];
        }
        if (query.includes('FROM buckets')) {
            return options.reports ?? [];
        }
        return [];
    }) as any;
}

describe('manager project coordination view', () => {
    it('returns the accepted plan and recent crew reports for the manager tenant', async () => {
        const { c, result } = context(101, { role: 'OM', nodeId: 1 });
        await getProjectCoordination(c, sql({
            project: { id: 101, name: 'Westside', node_id: 1 },
            visibleNodeId: 1,
            reports: [{ id: 11, worker: 'Ana', summary: 'Framing', hours: '3.50' }],
            goals: [{ id: 1, objective: 'Westside framing ready for inspection', status: 'completed', revision: 2 }],
        }));
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({
            project: { id: 101, name: 'Westside' },
            goals: [expect.objectContaining({ id: 1, revision: 2 })],
            reports: [expect.objectContaining({ id: 11, worker: 'Ana', hours: '3.50' })],
        });
    });

    it('isolates projects by node and distinguishes unavailable and empty plan states', async () => {
        const otherTenant = context(101, { role: 'OM', nodeId: 2 });
        await getProjectCoordination(otherTenant.c, sql({
            project: { id: 101, name: 'Westside', node_id: 1 },
            visibleNodeId: 2,
        }));
        expect(otherTenant.result.status).toBe(404);

        const unavailable = context(101, { role: 'OM', nodeId: 1 });
        await getProjectCoordination(unavailable.c, sql({
            project: { id: 101, name: 'Westside', node_id: 1 },
            visibleNodeId: 1,
            goalsAvailable: false,
            reports: [],
        }));
        expect(unavailable.result.body).toMatchObject({ goals: null, reports: [] });

        const empty = context(101, { role: 'OM', nodeId: 1 });
        await getProjectCoordination(empty.c, sql({
            project: { id: 101, name: 'Westside', node_id: 1 },
            visibleNodeId: 1,
            goals: [],
            reports: [],
        }));
        expect(empty.result.body).toMatchObject({ goals: [], reports: [] });
    });
});
