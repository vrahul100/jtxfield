import { z } from 'zod';
import type { WorkflowPin } from './types.js';

const revision = z.number().int().positive();
const workflowSchema = z.discriminatedUnion('template', [
    z.strictObject({
        template: z.literal('work_log'),
        revision,
        additional_required_fields: z.array(z.literal('photo')).max(1).default([]),
        prompt_style: z.literal('combine_missing_fields').default('combine_missing_fields'),
    }),
    z.strictObject({
        template: z.literal('collect_crew_hours'),
        revision,
        scope: z.literal('assigned_project_crew').default('assigned_project_crew'),
        evidence: z.literal('completed_work_logs').default('completed_work_logs'),
        completion: z.literal('all_assigned_workers_reported').default('all_assigned_workers_reported'),
        reminder_limit: z.number().int().nonnegative().default(1),
        on_timeout: z.literal('report_outstanding_to_requester').default('report_outstanding_to_requester'),
    }),
    z.strictObject({
        template: z.literal('inspection_readiness'),
        revision,
        completion: z.literal('assigned_lead_confirmed').default('assigned_lead_confirmed'),
    }),
]);

export type ConstructionWorkflow = z.infer<typeof workflowSchema>;

// Call for one node's Construction pack. The document can retain multiple published
// revisions so an open run can resolve the exact settings pinned when it started.
export const constructionConfig = z.strictObject({
    workflows: z.array(workflowSchema),
}).superRefine(({ workflows }, ctx) => {
    const keys = new Set<string>();
    workflows.forEach((workflow, index) => {
        const key = workflow.template + '/' + workflow.revision;
        if (keys.has(key)) {
            ctx.addIssue({ code: 'custom', path: ['workflows', index], message: 'Duplicate workflow revision' });
        }
        keys.add(key);
    });
});

export function resolveWorkflow(config: z.infer<typeof constructionConfig>, template: string, pinned?: WorkflowPin): ConstructionWorkflow {
    if (pinned && pinned.template !== template) throw new Error('Pinned template mismatch');
    const candidates = config.workflows.filter(workflow => workflow.template === template);
    const selected = pinned
        ? candidates.find(workflow => workflow.revision === pinned.revision)
        : candidates.sort((a, b) => b.revision - a.revision)[0];
    if (!selected) throw new Error('Workflow revision unavailable: ' + template);
    return selected;
}

export function pinWorkflow(config: z.infer<typeof constructionConfig>, template: string): WorkflowPin {
    const { revision } = resolveWorkflow(config, template);
    return { template, revision };
}

export function validateConfigUpdate(previous: z.infer<typeof constructionConfig>, input: unknown) {
    const next = constructionConfig.parse(input);
    for (const workflow of previous.workflows) {
        const retained = resolveWorkflow(next, workflow.template, workflow);
        if (JSON.stringify(retained) !== JSON.stringify(workflow)) {
            throw new Error(`Published workflow revision is immutable: ${workflow.template}/${workflow.revision}`);
        }
    }
    for (const workflow of next.workflows) {
        const published = previous.workflows.filter(item => item.template === workflow.template);
        if (!published.some(item => item.revision === workflow.revision)
            && published.some(item => item.revision > workflow.revision)) {
            throw new Error(`New workflow revision must advance: ${workflow.template}/${workflow.revision}`);
        }
    }
    return next;
}
