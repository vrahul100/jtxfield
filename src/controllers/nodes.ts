import { Context } from 'hono';
import { Sql } from 'postgres';
import { getRequestBody } from '../utils/request.js';
import { isValidIanaTimeZone, normalizeIanaTimeZone } from '../services/operationalMemory/timezones.js';
import { isValidPricingPlan, PRICING_PLANS } from '../config/pricingPlans.js';
import { clearNodeGpsCache } from '../harness/crew.js';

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
        const pricingPlan = isValidPricingPlan(body.pricingPlan) ? body.pricingPlan : 'starter';

        const [node] = await sql`
            INSERT INTO nodes (name, default_hourly_rate, timezone, pricing_plan, pricing_plan_selected_at)
            VALUES (${name}, ${defaultHourlyRate || '85.00'}, ${timeZone}, ${pricingPlan}, now())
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

        const pricingPlan = body.pricingPlan !== undefined
            ? (isValidPricingPlan(body.pricingPlan) ? body.pricingPlan : null)
            : null;
        if (body.pricingPlan !== undefined && pricingPlan === null) {
            return c.json({ error: 'Invalid pricing plan. Choose starter, growth, or pro.' }, 400);
        }

        const [node] = await sql`
            UPDATE nodes
            SET name = COALESCE(${name}, name),
                default_hourly_rate = COALESCE(${defaultHourlyRate}, default_hourly_rate),
                timezone = COALESCE(${timezone}, timezone),
                gps_site_check_enabled = COALESCE(${gpsSiteCheckEnabled}, gps_site_check_enabled),
                default_geofence_radius_m = COALESCE(${defaultGeofenceRadiusM}, default_geofence_radius_m),
                location_retention_days = COALESCE(${locationRetentionDays}, location_retention_days),
                chat_context_messages = COALESCE(${chatContextMessages}, chat_context_messages),
                pricing_plan = COALESCE(${pricingPlan}, pricing_plan),
                pricing_plan_selected_at = CASE WHEN ${pricingPlan}::varchar IS NOT NULL THEN now() ELSE pricing_plan_selected_at END
            WHERE id = ${nodeId}
            RETURNING *
        `;

        if (!node) {
            return c.json({ error: 'Node not found' }, 404);
        }
        if (gpsSiteCheckEnabled !== null) clearNodeGpsCache(nodeId);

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
        if (gpsEnabled !== null) clearNodeGpsCache(targetNodeId);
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

/**
 * GET /api/settings/pricing
 * Get the associated pricing plan for the authenticated OM's company (or SU's ?nodeId).
 * No billing enforcement yet — purely associates a plan with the node.
 */
export async function getPricingSettings(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { role: string; nodeId?: number | null };
        const qNodeId = c.req.query('nodeId');
        const targetNodeId = user.role === 'SU' && qNodeId ? parseInt(qNodeId, 10) : user.nodeId;
        if (!targetNodeId) {
            return c.json({ error: 'No company selected' }, 400);
        }

        const [node] = await sql`
            SELECT
                n.id,
                n.name,
                n.pricing_plan,
                n.pricing_plan_selected_at,
                (
                    SELECT COUNT(DISTINCT b.member_id)::int
                    FROM buckets b
                    WHERE b.node_id = n.id
                      AND b.created_at >= now() - interval '30 days'
                ) AS active_crew_30d,
                (
                    SELECT COUNT(*)::int
                    FROM members m
                    WHERE m.company_id = n.id
                      AND m.status = 'active'
                ) AS total_members
            FROM nodes n
            WHERE n.id = ${targetNodeId}
            LIMIT 1
        `;
        if (!node) return c.json({ error: 'Company not found' }, 404);

        const planId = isValidPricingPlan(node.pricing_plan) ? node.pricing_plan : 'starter';
        return c.json({
            nodeId: node.id,
            companyName: node.name,
            pricingPlan: planId,
            pricingPlanSelectedAt: node.pricing_plan_selected_at,
            activeCrew30d: Number(node.active_crew_30d ?? 0),
            totalMembers: Number(node.total_members ?? 0),
            enforced: false,
            plans: PRICING_PLANS,
        });
    } catch (error) {
        console.error('[Nodes] Get pricing settings error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * PUT /api/settings/pricing
 * Associate a pricing plan with the authenticated OM's company (or SU's nodeId).
 */
export async function updatePricingSettings(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { role: string; nodeId?: number | null };
        const body = await getRequestBody(c);
        const targetNodeId = user.role === 'SU' && body.nodeId ? Number(body.nodeId) : user.nodeId;
        if (!targetNodeId) {
            return c.json({ error: 'No company selected' }, 400);
        }

        const plan = body.pricingPlan;
        if (!isValidPricingPlan(plan)) {
            return c.json({ error: 'Invalid pricing plan. Choose starter, growth, or pro.' }, 400);
        }

        const [node] = await sql`
            UPDATE nodes
            SET pricing_plan = ${plan},
                pricing_plan_selected_at = now()
            WHERE id = ${targetNodeId}
            RETURNING id, name, pricing_plan, pricing_plan_selected_at
        `;
        if (!node) return c.json({ error: 'Company not found' }, 404);

        return c.json({
            nodeId: node.id,
            companyName: node.name,
            pricingPlan: node.pricing_plan,
            pricingPlanSelectedAt: node.pricing_plan_selected_at,
            enforced: false,
        });
    } catch (error) {
        console.error('[Nodes] Update pricing settings error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
