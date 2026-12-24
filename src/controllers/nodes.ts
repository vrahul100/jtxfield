import { Context } from 'hono';
import { Sql } from 'postgres';
import { getRequestBody } from '../utils/request.js';
import { isValidIanaTimeZone, normalizeIanaTimeZone } from '../services/operationalMemory/timezones.js';

/**
 * GET /api/nodes
 * Get all nodes (SU only)
 */
export async function getNodes(c: Context, sql: Sql) {
    try {
        const nodes = await sql`
            SELECT n.*, 
                   COUNT(DISTINCT m.id) as member_count,
                   COUNT(DISTINCT p.id) as project_count,
                   COUNT(DISTINCT u.id) as user_count
            FROM nodes n
            LEFT JOIN members m ON n.id = m.company_id
            LEFT JOIN projects p ON n.id = p.node_id
            LEFT JOIN users u ON n.id = u.node_id
            GROUP BY n.id
            ORDER BY n.created_at DESC
        `;

        return c.json({ nodes });
    } catch (error: any) {
        console.error('[Nodes] Get error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/nodes
 * Create a new node (SU only)
 */
export async function createNode(c: Context, sql: Sql) {
    try {
        const body = await getRequestBody(c);
        const { name, defaultHourlyRate } = body;

        if (!name) {
            return c.json({ error: 'Node name is required' }, 400);
        }

        const timeZone = normalizeIanaTimeZone(body.timezone, 'UTC');

        const [node] = await sql`
            INSERT INTO nodes (name, default_hourly_rate, timezone)
            VALUES (${name}, ${defaultHourlyRate || '85.00'}, ${timeZone})
            RETURNING *
        `;

        // Create Inbox project for new node
        await sql`
            INSERT INTO projects (node_id, name, is_inbox, is_active)
            VALUES (${node.id}, 'Inbox', true, true)
        `;

        return c.json({ node });
    } catch (error: any) {
        console.error('[Nodes] Create error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * PUT /api/nodes/:id
 * Update a node (SU only)
 */
export async function updateNode(c: Context, sql: Sql) {
    try {
        const nodeId = parseInt(c.req.param('id'));
        const body = await getRequestBody(c);

        // Convert undefined to null for postgres.js compatibility
        const name = body.name ?? null;
        const defaultHourlyRate = body.defaultHourlyRate ?? null;
        const gpsSiteCheckEnabled = typeof body.gpsSiteCheckEnabled === 'boolean' ? body.gpsSiteCheckEnabled : null;
        const defaultGeofenceRadiusM = body.defaultGeofenceRadiusM !== undefined && body.defaultGeofenceRadiusM !== ''
            ? Math.max(25, Math.min(5000, parseInt(String(body.defaultGeofenceRadiusM), 10) || 250))
            : null;
        const locationRetentionDays = body.locationRetentionDays !== undefined && body.locationRetentionDays !== ''
            ? Math.max(1, Math.min(3650, parseInt(String(body.locationRetentionDays), 10) || 90))
            : null;
        const parsedContextMessages = body.chatContextMessages !== undefined && body.chatContextMessages !== ''
            ? parseInt(String(body.chatContextMessages), 10)
            : NaN;
        const chatContextMessages = Number.isFinite(parsedContextMessages)
            ? Math.max(0, Math.min(30, parsedContextMessages))
            : null;
        const timezone = body.timezone !== undefined
            ? (isValidIanaTimeZone(body.timezone) ? body.timezone.trim() : null)
            : null;

        if (body.timezone !== undefined && body.timezone !== '' && timezone === null) {
            return c.json({ error: 'Invalid IANA timezone identifier' }, 400);
        }

        const [node] = await sql`
            UPDATE nodes
            SET name = COALESCE(${name}, name),
                default_hourly_rate = COALESCE(${defaultHourlyRate}, default_hourly_rate),
                timezone = COALESCE(${timezone}, timezone),
                gps_site_check_enabled = COALESCE(${gpsSiteCheckEnabled}, gps_site_check_enabled),
                default_geofence_radius_m = COALESCE(${defaultGeofenceRadiusM}, default_geofence_radius_m),
                location_retention_days = COALESCE(${locationRetentionDays}, location_retention_days),
                chat_context_messages = COALESCE(${chatContextMessages}, chat_context_messages)
            WHERE id = ${nodeId}
            RETURNING *
        `;

        if (!node) {
            return c.json({ error: 'Node not found' }, 404);
        }

        return c.json({ node });
    } catch (error: any) {
        console.error('[Nodes] Update error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * DELETE /api/nodes/:id
 * Delete a node (SU only)
 */
export async function deleteNode(c: Context, sql: Sql) {
    try {
        const nodeId = parseInt(c.req.param('id'));

        // Check if node has members, projects, or users
        const [counts] = await sql`
            SELECT 
                (SELECT COUNT(*) FROM members WHERE company_id = ${nodeId}) as member_count,
                (SELECT COUNT(*) FROM projects WHERE node_id = ${nodeId} AND is_inbox = false) as project_count,
                (SELECT COUNT(*) FROM users WHERE node_id = ${nodeId}) as user_count
        `;

        if (counts.member_count > 0 || counts.project_count > 0 || counts.user_count > 0) {
            const issues = [];
            if (counts.member_count > 0) issues.push(`${counts.member_count} members`);
            if (counts.project_count > 0) issues.push(`${counts.project_count} projects`);
            if (counts.user_count > 0) issues.push(`${counts.user_count} users`);
            return c.json({
                error: `Cannot delete node with ${issues.join(', ')}`
            }, 400);
        }

        // Clean up inbox project and rate cards for an otherwise empty node
        await sql`DELETE FROM rate_cards WHERE company_id = ${nodeId}`;
        await sql`DELETE FROM projects WHERE node_id = ${nodeId} AND is_inbox = true`;

        // Delete the node
        await sql`DELETE FROM nodes WHERE id = ${nodeId}`;

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Nodes] Delete error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * GET /api/settings/gps
 * Get GPS Site Check settings for the authenticated OM's company (or SU's ?nodeId)
 */
export async function getGpsSettings(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { role: string; nodeId?: number | null };
        const qNodeId = c.req.query('nodeId');
        const targetNodeId = user.role === 'SU' && qNodeId ? parseInt(qNodeId, 10) : user.nodeId;
        if (!targetNodeId) {
            return c.json({ error: 'No company selected' }, 400);
        }
        const [node] = await sql`
            SELECT id, name, gps_site_check_enabled, default_geofence_radius_m, location_retention_days
            FROM nodes
            WHERE id = ${targetNodeId}
            LIMIT 1
        `;
        if (!node) return c.json({ error: 'Company not found' }, 404);
        return c.json({
            nodeId: node.id,
            companyName: node.name,
            gpsSiteCheckEnabled: Boolean(node.gps_site_check_enabled),
            defaultGeofenceRadiusM: Number(node.default_geofence_radius_m ?? 250),
            locationRetentionDays: Number(node.location_retention_days ?? 90),
        });
    } catch (error) {
        console.error('[Nodes] Get GPS settings error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * PUT /api/settings/gps
 * Update GPS Site Check settings for the authenticated OM's company (or SU's nodeId)
 */
export async function updateGpsSettings(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { role: string; nodeId?: number | null };
        const body = await c.req.json();
        const targetNodeId = user.role === 'SU' && body.nodeId ? Number(body.nodeId) : user.nodeId;
        if (!targetNodeId) {
            return c.json({ error: 'No company selected' }, 400);
        }
        const gpsEnabled = typeof body.gpsSiteCheckEnabled === 'boolean' ? body.gpsSiteCheckEnabled : null;
        const defaultRadius = body.defaultGeofenceRadiusM !== undefined && body.defaultGeofenceRadiusM !== ''
            ? Math.max(25, Math.min(5000, Math.round(Number(body.defaultGeofenceRadiusM))))
            : null;
        const retentionDays = body.locationRetentionDays !== undefined && body.locationRetentionDays !== ''
            ? Math.max(1, Math.min(365, Math.round(Number(body.locationRetentionDays))))
            : null;

        const [node] = await sql`
            UPDATE nodes
            SET gps_site_check_enabled = COALESCE(${gpsEnabled}, gps_site_check_enabled),
                default_geofence_radius_m = COALESCE(${defaultRadius}, default_geofence_radius_m),
                location_retention_days = COALESCE(${retentionDays}, location_retention_days)
            WHERE id = ${targetNodeId}
            RETURNING id, name, gps_site_check_enabled, default_geofence_radius_m, location_retention_days
        `;
        if (!node) return c.json({ error: 'Company not found' }, 404);
        return c.json({
            nodeId: node.id,
            companyName: node.name,
            gpsSiteCheckEnabled: Boolean(node.gps_site_check_enabled),
            defaultGeofenceRadiusM: Number(node.default_geofence_radius_m ?? 250),
            locationRetentionDays: Number(node.location_retention_days ?? 90),
        });
    } catch (error) {
        console.error('[Nodes] Update GPS settings error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
