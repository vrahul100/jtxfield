import { Context } from 'hono';
import { Sql } from 'postgres';
import { User } from '../services/auth.js';
import { getRequestBody } from '../utils/request.js';

export async function submitIntegrationInterest(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const body = await getRequestBody(c);
        const integrationName = typeof body.integrationName === 'string' ? body.integrationName.trim() : '';
        const notes = typeof body.notes === 'string' ? body.notes.trim() || null : null;

        if (!integrationName) {
            return c.json({ error: 'Integration name is required' }, 400);
        }

        let companyName: string | null = typeof body.companyName === 'string' ? body.companyName.trim() || null : null;
        if (!companyName && user.nodeId) {
            const [node] = await sql`SELECT name FROM nodes WHERE id = ${user.nodeId}`;
            companyName = node?.name ?? null;
        }

        const [interest] = await sql`
            INSERT INTO integration_interest (company_name, user_email, integration_name, notes)
            VALUES (${companyName}, ${user.email}, ${integrationName}, ${notes})
            RETURNING *
        `;

        return c.json({ interest });
    } catch (error: any) {
        console.error('[Integrations] Error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
