import { describe, expect, it, vi } from 'vitest'
import { handleTwilioWebhook } from '../../src/controllers/webhook'

function makeContext(body: Record<string, string>) {
    const c = {
        req: {
            method: 'POST',
            url: 'http://localhost/twhook',
            header: vi.fn().mockReturnValue('application/x-www-form-urlencoded'),
            parseBody: vi.fn().mockResolvedValue(body),
        },
        text: vi.fn(),
    } as any
    return c
}

function member(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        company_id: 10,
        status: 'active',
        phone_number: '+15102198037',
        full_name: 'Steve',
        language_preference: 'en',
        ...overrides,
    }
}

describe('Webhook Controller (canonical intake)', () => {
    it('sends unknown users to the holding tank', async () => {
        const queries: string[] = []
        const mockSql = ((strings: TemplateStringsArray) => {
            const query = strings.join(' ')
            queries.push(query)
            if (query.includes('SELECT * FROM members')) return []
            return []
        }) as any

        const c = makeContext({ From: '+19999999999', Body: 'hello', NumMedia: '0' })
        await handleTwilioWebhook(c, mockSql)

        expect(c.text).toHaveBeenCalledWith(
            expect.stringContaining("You're not registered"),
            200,
            expect.objectContaining({ 'Content-Type': 'text/xml' }),
        )
        expect(queries.some(query => query.includes('holding_tank'))).toBe(true)
    })

    it('holds messages from members without a node assignment', async () => {
        const mockSql = ((strings: TemplateStringsArray) => {
            const query = strings.join(' ')
            if (query.includes('SELECT * FROM members')) return [member({ company_id: null })]
            return []
        }) as any

        const c = makeContext({ From: '+15102198037', Body: 'fixed the wiring', NumMedia: '0' })
        await handleTwilioWebhook(c, mockSql)

        expect(c.text).toHaveBeenCalledWith(
            expect.stringContaining('waiting for team assignment'),
            200,
            expect.objectContaining({ 'Content-Type': 'text/xml' }),
        )
    })

    it('answers TOTAL with the summed txn hours', async () => {
        const mockSql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
            const query = strings.join(' ')
            if (query.includes('SELECT * FROM members')) return [member()]
            if (query.includes('SUM(time)')) return [{ total: '7.50' }]
            return []
        }) as any

        const c = makeContext({ From: '+15102198037', Body: 'total', NumMedia: '0' })
        await handleTwilioWebhook(c, mockSql)

        expect(c.text).toHaveBeenCalledWith(
            expect.stringContaining('7.5'),
            200,
            expect.objectContaining({ 'Content-Type': 'text/xml' }),
        )
    })

    it('greets non-work messages without creating work records', async () => {
        const queries: string[] = []
        const mockSql = ((strings: TemplateStringsArray) => {
            const query = strings.join(' ')
            queries.push(query)
            if (query.includes('SELECT * FROM members')) return [member()]
            return []
        }) as any

        const c = makeContext({ From: '+15102198037', Body: 'hello', NumMedia: '0' })
        await handleTwilioWebhook(c, mockSql)

        expect(c.text).toHaveBeenCalledWith(
            expect.stringContaining('Send photos'),
            200,
            expect.objectContaining({ 'Content-Type': 'text/xml' }),
        )
        expect(queries.some(query => query.includes('INSERT INTO txns'))).toBe(false)
        expect(queries.some(query => query.includes('INSERT INTO buckets'))).toBe(false)
    })

    it('returns an empty TwiML response for invalid payloads', async () => {
        const mockSql = vi.fn() as any
        const c = makeContext({})
        await handleTwilioWebhook(c, mockSql)

        expect(c.text).toHaveBeenCalledWith('<Response></Response>', 200, { 'Content-Type': 'text/xml' })
    })
})
