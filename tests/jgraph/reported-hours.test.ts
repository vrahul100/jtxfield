import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runStateMachine } from '../../supabase/functions/process-bucket/jgraph/engine.ts'
import { getSupabase, sendMessage } from '../../supabase/functions/process-bucket/jgraph/io.ts'
import { interpretTurn } from '../../supabase/functions/process-bucket/jgraph/interpret.ts'
import { createRecord, decideNextAction } from '../../supabase/functions/process-bucket/jgraph/record.ts'

vi.mock('../../supabase/functions/process-bucket/jgraph/io.ts', () => ({
    analyzeImage: async () => 'Framing',
    extractTradePhrase: (text: string) => text,
    getSupabase: vi.fn(),
    sendMessage: vi.fn(),
    stripThinking: (text: string | null) => text || '',
    transcribeAudio: vi.fn(),
    translateToEnglish: vi.fn(),
    withTimeout: (value: Promise<unknown>) => value,
}))
vi.mock('../../supabase/functions/process-bucket/jgraph/interpret.ts', () => ({
    interpretTurn: vi.fn(),
}))

describe('Edge reported hours', () => {
    beforeEach(() => {
        vi.resetAllMocks()
    })

    it.each([null, 0, -1, Infinity, NaN])('asks for valid hours when the stored duration is %s', (hours) => {
        const record = { ...createRecord(), projectId: 4, hours }
        expect(decideNextAction(record)).toEqual({ type: 'ASK_HOURS' })
        expect(record.hours).toBe(hours)
    })

    it('prompts without writing labor and submits the same ticket with the worker’s reply', async () => {
        const bucket = {
            id: 12,
            node_id: 3,
            member_id: 7,
            from_phone: '+15555550100',
            source: 'whatsapp',
            image_urls: '["first.jpg","second.jpg","third.jpg"]',
            raw_text: '',
            status: 'open',
            hours: null,
            extracted_data: '',
        }
        const project = { id: 4, name: 'Downtown' }
        const insert = vi.fn().mockResolvedValue({ error: null })
        vi.mocked(getSupabase).mockReturnValue({
            from(table: string) {
                const query = {
                    select: () => query,
                    eq: () => query,
                    order: () => query,
                    limit: (count: number) => count === 1 ? query : Promise.resolve({ data: [project] }),
                    single: () => Promise.resolve({
                        data: {
                            buckets: bucket,
                            members: { id: 7, language_preference: 'en' },
                            nodes: { code: 'ACE' },
                            projects: project,
                        }[table],
                    }),
                    update: (fields: object) => ({
                        eq: async () => {
                            if (table === 'buckets') Object.assign(bucket, fields)
                            return { error: null }
                        },
                    }),
                    insert,
                }
                return query
            },
        } as unknown as ReturnType<typeof getSupabase>)
        const photoInterpretation = {
            language: 'en',
            isWorkRelated: true,
            intent: 'provide',
            projectHint: project.name,
            summary: 'Framing',
        } as const
        vi.mocked(interpretTurn)
            .mockResolvedValueOnce({ ...photoInterpretation, hours: 8 })
            .mockResolvedValueOnce({ ...photoInterpretation, materials: ['3 brackets'] })

        const missing = await runStateMachine(bucket.id)
        expect(missing).toMatchObject({ status: 'draft_hours_pending', action: 'waiting' })
        expect(missing.response).toContain('number of hours')
        expect(JSON.parse(bucket.extracted_data)).toMatchObject({ hours: null, lastAsked: 'hours' })
        expect(bucket.hours).toBeNull()
        expect(insert).not.toHaveBeenCalled()
        expect(sendMessage).not.toHaveBeenCalled()

        bucket.raw_text += '\nUsed 3 brackets'
        const quantity = await runStateMachine(bucket.id)
        expect(quantity).toMatchObject({ status: 'draft_hours_pending', action: 'waiting' })
        expect(insert).not.toHaveBeenCalled()

        bucket.raw_text += '\n3.5'
        const completed = await runStateMachine(bucket.id)
        expect(completed).toMatchObject({ status: 'submitted', action: 'success' })
        expect(completed.response).toContain('Duration: 3.5 hours')
        expect(bucket).toMatchObject({ hours: 3.5, status: 'submitted' })
        expect(JSON.parse(bucket.extracted_data)).toMatchObject({ hours: 3.5, lastAsked: null })
        expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            bucket_id: 12, user_id: 7, project_id: 4, time: 3.5,
        }))
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(bucket.from_phone, completed.response, bucket.source)
        expect(interpretTurn).toHaveBeenCalledTimes(2)
    })
})
