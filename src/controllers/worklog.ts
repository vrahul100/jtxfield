import { Context } from 'hono';
import { Sql } from 'postgres';
import { User } from '../services/auth.js';
import { isSiteGoalsSchemaAvailable, setBucketGoalManualOverride } from '../services/siteGoals.js';
import { getRequestBody } from '../utils/request.js';

/**
 * GET /api/worklog
 * Get buckets with filters, sorting, pagination, and search
 * OM: only their node, SU: all nodes
 */
export async function getWorklog(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');

        // Query params
        const nodeId = c.req.query('nodeId');
        const status = c.req.query('status');
        const projectId = c.req.query('projectId');
        const memberId = c.req.query('memberId');
        const potentialChange = c.req.query('potentialChange');
        const isFlagged = c.req.query('isFlagged');
        const flagType = c.req.query('flagType');
        const locationStatus = c.req.query('locationStatus');
        const goalId = c.req.query('goalId');
        const hasSiteGoals = await isSiteGoalsSchemaAvailable(sql);
        const search = c.req.query('search') || '';
        const page = parseInt(c.req.query('page') || '1');
        const limit = parseInt(c.req.query('limit') || '20');
        const offset = (page - 1) * limit;
        const sortBy = c.req.query('sortBy') || 'created_at';
        const order = c.req.query('order') || 'desc';

        // Build WHERE clause based on role
        let conditions: string[] = [];
        if (user.role === 'OM') {
            // OM can only see their node
            conditions.push(`b.node_id = ${user.nodeId}`);
        } else if (nodeId) {
            // SU can filter by node
            conditions.push(`b.node_id = ${parseInt(nodeId)}`);
        }

        if (status) {
            if (status === 'flagged') {
                conditions.push(`(b.is_flagged = true OR b.status = 'flagged' OR b.status = 'pending_review')`);
            } else {
                conditions.push(`b.status = '${status}'`);
            }
        }
        if (projectId) {
            conditions.push(`b.project_id = ${parseInt(projectId)}`);
        }
        if (memberId) {
            conditions.push(`b.member_id = ${parseInt(memberId)}`);
        }
        if (potentialChange === 'true') {
            conditions.push(`b.potential_change::text IN ('true', 't', '1')`);
        } else if (potentialChange === 'false') {
            conditions.push(`(b.potential_change::text NOT IN ('true', 't', '1') OR b.potential_change IS NULL)`);
        }
        if (isFlagged === 'true') {
            conditions.push(`b.is_flagged = true`);
        } else if (isFlagged === 'false') {
            conditions.push(`(b.is_flagged = false OR b.is_flagged IS NULL)`);
        }
        if (flagType) {
            conditions.push(`b.flag_type = '${flagType.replace(/'/g, "''")}'`);
        }
        if (locationStatus && ['confirmed', 'not_confirmed', 'off_site'].includes(locationStatus)) {
            conditions.push(`COALESCE(b.location_status, 'not_confirmed') = '${locationStatus}'`);
        }
        if (hasSiteGoals && goalId) {
            if (goalId === 'unlinked') {
                conditions.push(`b.goal_id IS NULL`);
            } else if (goalId === 'linked') {
                conditions.push(`b.goal_id IS NOT NULL`);
            } else if (/^\d+$/.test(goalId)) {
                const gid = parseInt(goalId, 10);
                conditions.push(`(b.goal_id = ${gid} OR EXISTS (SELECT 1 FROM site_goal_events sge WHERE sge.goal_id = ${gid} AND sge.bucket_id = b.id AND sge.reverted_at IS NULL))`);
            }
        }

        // Search across ID, member name, project name, raw text, AI summary, and transcripts
        if (search.trim()) {
            const searchTerm = search.trim().replace(/'/g, "''");
            // Check if search term is a number (for ID search)
            const isNumeric = /^\d+$/.test(searchTerm);
            if (isNumeric) {
                // Numeric search: only match ID exactly, or in text fields (not phone)
                conditions.push(`(
                    b.id = ${parseInt(searchTerm)}
                    OR m.full_name ILIKE '%${searchTerm}%' 
                    OR p.name ILIKE '%${searchTerm}%'
                    OR b.raw_text ILIKE '%${searchTerm}%'
                    OR b.summary ILIKE '%${searchTerm}%'
                    OR b.transcripts::text ILIKE '%${searchTerm}%'
                )`);
            } else {
                // Text search: include phone numbers for text queries
                conditions.push(`(
                    m.full_name ILIKE '%${searchTerm}%' 
                    OR m.phone_number ILIKE '%${searchTerm}%'
                    OR p.name ILIKE '%${searchTerm}%'
                    OR b.raw_text ILIKE '%${searchTerm}%'
                    OR b.summary ILIKE '%${searchTerm}%'
                    OR b.transcripts::text ILIKE '%${searchTerm}%'
                )`);
            }
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const orderClause = `ORDER BY b.${sortBy} ${order.toUpperCase()}`;

        // Get total count
        const countResult = await sql.unsafe(`
            SELECT COUNT(*)::int as total
            FROM buckets b
            LEFT JOIN projects p ON b.project_id = p.id
            LEFT JOIN members m ON b.member_id = m.id
            ${whereClause}
        `);
        const total = countResult[0]?.total || 0;

        // Get buckets with joins and pagination
        const buckets = await sql.unsafe(`
            SELECT 
                b.id,
                b.raw_text,
                b.summary,
                b.image_urls,
                b.audio_urls,
                b.transcripts,
                b.ai_response,
                b.status,
                b.type,
                b.clarity_score,
                b.extracted_data,
                b.potential_change,
                b.hours,
                b.is_flagged,
                b.flag_type,
                b.flag_reason,
                b.reviewed_by,
                b.reviewed_at,
                b.created_at,
                b.updated_at,
                b.wa_sent_timestamp,
                b.wa_received_timestamp,
                b.latitude,
                b.longitude,
                b.location_status,
                b.location_source,
                b.location_accuracy_m,
                b.location_distance_m,
                b.location_captured_at,
                b.location_inherited_from_bucket_id,
                b.location_override_by,
                b.location_override_note,
                ou.full_name as location_override_by_name,
                b.node_id,
                b.project_id,
                b.member_id,
                ${hasSiteGoals ? 'b.goal_id, b.goal_signal, b.goal_match_source, sg.title as goal_title,' : 'NULL::int as goal_id, NULL::text as goal_signal, NULL::text as goal_match_source, NULL::text as goal_title,'}
                p.name as project_name,
                m.full_name as member_name,
                m.phone_number as member_phone,
                m.role as worker_role,
                n.name as node_name,
                n.default_hourly_rate as base_rate,
                COALESCE(rc.hourly_rate, n.default_hourly_rate, 85.00)::numeric as node_rate,
                COALESCE(rc.hourly_rate, n.default_hourly_rate, 85.00)::numeric as worker_rate
            FROM buckets b
            LEFT JOIN projects p ON b.project_id = p.id
            LEFT JOIN members m ON b.member_id = m.id
            ${hasSiteGoals ? 'LEFT JOIN site_goals sg ON b.goal_id = sg.id' : ''}
            LEFT JOIN users ou ON b.location_override_by = ou.id
            LEFT JOIN nodes n ON b.node_id = n.id
            LEFT JOIN rate_cards rc ON rc.company_id = b.node_id 
                AND LOWER(rc.position_name) = LOWER(COALESCE(m.role, 'General Labor'))
            ${whereClause}
            ${orderClause}
            LIMIT ${limit} OFFSET ${offset}
        `);

        return c.json({
            buckets,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        console.error('[Tickets] Error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * GET /api/worklog/:id
 * Get single worklog/ticket details by ID
 */
export async function getWorklogById(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const bucketId = parseInt(c.req.param('id'));
        const hasSiteGoals = await isSiteGoalsSchemaAvailable(sql);

        let conditions = [`b.id = ${bucketId}`];
        if (user.role === 'OM') {
            conditions.push(`b.node_id = ${user.nodeId}`);
        }

        const [bucket] = await sql.unsafe(`
            SELECT 
                b.*,
                ${hasSiteGoals ? 'sg.title as goal_title,' : 'NULL::text as goal_title,'}
                p.name as project_name,
                m.full_name as member_name,
                m.phone_number as member_phone,
                m.role as worker_role,
                n.name as node_name,
                n.default_hourly_rate as base_rate,
                COALESCE(rc.hourly_rate, n.default_hourly_rate, 85.00)::numeric as node_rate,
                COALESCE(rc.hourly_rate, n.default_hourly_rate, 85.00)::numeric as worker_rate,
                t.location,
                t.material,
                t.labor
            FROM buckets b
            LEFT JOIN projects p ON b.project_id = p.id
            LEFT JOIN members m ON b.member_id = m.id
            ${hasSiteGoals ? 'LEFT JOIN site_goals sg ON b.goal_id = sg.id' : ''}
            LEFT JOIN users ou ON b.location_override_by = ou.id
            LEFT JOIN nodes n ON b.node_id = n.id
            LEFT JOIN rate_cards rc ON rc.company_id = b.node_id 
                AND LOWER(rc.position_name) = LOWER(COALESCE(m.role, 'General Labor'))
            LEFT JOIN txns t ON b.id = t.bucket_id
            WHERE ${conditions.join(' AND ')}
        `);

        if (!bucket) {
            return c.json({ error: 'Bucket not found' }, 404);
        }

        return c.json({ bucket });
    } catch (error: any) {
        console.error('[Tickets] GetById error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

const ALLOWED_STATUS_OVERRIDES: Record<string, string> = {
    submitted: 'ACTIVE_TODAY',
    pending_review: 'FLAGGED_REVIEW',
    pending_processing: 'DRAFTING',
    draft_hours_pending: 'PENDING_HOURS',
    draft_project: 'PENDING_PROJECT',
    open: 'DRAFTING',
    rejected: 'SEALED',
};

/**
 * POST /api/worklog/:id/approve
 * Approve/complete a bucket (works for pending_processing, drafts, flagged, and open tickets)
 */
export async function approveBucket(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const bucketId = parseInt(c.req.param('id'));

        // Get bucket
        const buckets = await sql`SELECT * FROM buckets WHERE id = ${bucketId}`;
        if (buckets.length === 0) {
            return c.json({ error: 'Bucket not found' }, 404);
        }

        const bucket = buckets[0];

        // OM can only approve their node's buckets
        if (user.role === 'OM' && bucket.node_id !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        // Update status to submitted, align lifecycle_state, and resolve flag
        await sql`
            UPDATE buckets 
            SET status = 'submitted',
                lifecycle_state = 'ACTIVE_TODAY',
                is_flagged = false,
                reviewed_by = ${user.id},
                reviewed_at = NOW(),
                updated_at = NOW()
            WHERE id = ${bucketId}
        `;

        console.log(`[Tickets] Bucket #${bucketId} approved by user ${user.id}`);

        // Sync/extract transaction synchronously so timesheets & reports reflect immediately
        try {
            const { extractTransactionFromBucket } = await import('../services/transactionService.js');
            await extractTransactionFromBucket(sql, bucketId);
        } catch (err) {
            console.error(`[Tickets] Failed to extract transaction for bucket #${bucketId}:`, err);
        }

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Tickets] Approve error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * PUT /api/worklog/:id
 * Update a bucket's raw_text, summary, project_id, hours, status, flags, and/or potential_change
 */
export async function updateBucket(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const bucketId = parseInt(c.req.param('id'));
        const body = await getRequestBody(c);
        const { rawText, summary, projectId, potential_change, hours, status, is_flagged, flag_type, flag_reason, goalId, goalSignal } = body;

        // Get bucket
        const buckets = await sql`SELECT * FROM buckets WHERE id = ${bucketId}`;
        if (buckets.length === 0) {
            return c.json({ error: 'Bucket not found' }, 404);
        }

        const bucket = buckets[0];

        // OM can only update their node's buckets
        if (user.role === 'OM' && bucket.node_id !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        if (status !== undefined && !Object.prototype.hasOwnProperty.call(ALLOWED_STATUS_OVERRIDES, status)) {
            return c.json({ error: `Invalid status "${status}"` }, 400);
        }

        // Build dynamic update based on what's provided
        const updates: string[] = [];
        const values: any[] = [];
        let paramIndex = 1;

        if (rawText !== undefined) {
            updates.push(`raw_text = $${paramIndex++}`);
            values.push(rawText);
        }
        if (summary !== undefined) {
            updates.push(`summary = $${paramIndex++}`);
            values.push(summary);
        }
        if (projectId !== undefined) {
            updates.push(`project_id = $${paramIndex++}`);
            values.push(projectId);
        }
        if (potential_change !== undefined) {
            updates.push(`potential_change = $${paramIndex++}`);
            values.push(potential_change);
        }
        if (hours !== undefined) {
            updates.push(`hours = $${paramIndex++}`);
            values.push(hours);
        }
        if (status !== undefined) {
            updates.push(`status = $${paramIndex++}`);
            values.push(status);
            updates.push(`lifecycle_state = $${paramIndex++}`);
            values.push(ALLOWED_STATUS_OVERRIDES[status]);
            if (status === 'submitted' && is_flagged === undefined) {
                updates.push(`is_flagged = false`);
                updates.push(`reviewed_by = $${paramIndex++}`);
                values.push(user.id);
                updates.push(`reviewed_at = NOW()`);
            } else if (status === 'rejected') {
                updates.push(`reviewed_by = $${paramIndex++}`);
                values.push(user.id);
                updates.push(`reviewed_at = NOW()`);
            }
        }
        if (is_flagged !== undefined) {
            updates.push(`is_flagged = $${paramIndex++}`);
            values.push(is_flagged);
            if (is_flagged === false) {
                updates.push(`reviewed_by = $${paramIndex++}`);
                values.push(user.id);
                updates.push(`reviewed_at = NOW()`);
            }
        }
        if (flag_type !== undefined) {
            updates.push(`flag_type = $${paramIndex++}`);
            values.push(flag_type);
        }
        if (flag_reason !== undefined) {
            updates.push(`flag_reason = $${paramIndex++}`);
            values.push(flag_reason);
        }

        if (updates.length === 0 && goalId === undefined) {
            return c.json({ error: 'At least one field (rawText, summary, projectId, potential_change, hours, status, goalId) is required' }, 400);
        }

        if (updates.length > 0) {
            updates.push('updated_at = NOW()');
            values.push(bucketId);

            const query = `UPDATE buckets SET ${updates.join(', ')} WHERE id = $${paramIndex}`;
            await sql.unsafe(query, values);
        }

        // Keep linked txns row in sync with manual overrides
        const effectiveStatus = status ?? bucket.status;
        if (effectiveStatus === 'rejected') {
            await sql`DELETE FROM txns WHERE bucket_id = ${bucketId}`;
        } else if (
            effectiveStatus === 'submitted'
            && (status === 'submitted' || hours !== undefined || projectId !== undefined || summary !== undefined || potential_change !== undefined)
        ) {
            try {
                const { extractTransactionFromBucket } = await import('../services/transactionService.js');
                await extractTransactionFromBucket(sql, bucketId);
            } catch (err) {
                console.warn(`[Tickets] Failed to sync transaction for bucket #${bucketId}:`, err);
            }
        }

        // If the project was changed on a ticket from today, refresh the worker's 3-hour MRU project cache.
        if (projectId !== undefined && projectId !== null && Number(projectId) !== Number(bucket.project_id) && bucket.member_id) {
            try {
                const createdToday = bucket.created_at
                    && new Date(bucket.created_at).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);
                if (createdToday) {
                    await sql`
                        UPDATE members
                        SET last_confirmed_project_id = ${Number(projectId)},
                            project_confirmed_at = NOW()
                        WHERE id = ${bucket.member_id}
                          AND company_id = ${bucket.node_id}
                    `;
                }
            } catch (err) {
                console.warn('[Tickets] Failed to refresh member MRU project cache:', err);
            }
        }

        console.log(`[Tickets] Bucket #${bucketId} updated by user ${user.id}`);

        if (goalId !== undefined) {
            const parsedGoalId = goalId === null || goalId === '' ? null : Number(goalId);
            if (parsedGoalId === null || (Number.isSafeInteger(parsedGoalId) && parsedGoalId > 0)) {
                await setBucketGoalManualOverride(sql, {
                    nodeId: bucket.node_id,
                    bucketId,
                    goalId: parsedGoalId,
                    signal: goalSignal === 'completed' || goalSignal === 'blocked' ? goalSignal : 'progress',
                    actorUserId: user.id,
                });
            }
        }

        // Notification logic for hours change
        if (hours !== undefined && parseFloat(hours) !== parseFloat(bucket.hours || '0')) {
            try {
                const [member] = await sql`SELECT phone_number, language_preference FROM members WHERE id = ${bucket.member_id}`;
                if (member && member.phone_number) {
                    const todayRes = await sql`
                        SELECT COALESCE(SUM(hours), 0) as today_hours
                        FROM buckets
                        WHERE member_id = ${bucket.member_id}
                        AND DATE(created_at) = CURRENT_DATE
                        AND status != 'rejected'
                        AND id != ${bucketId}
                    `;
                    const newTotal = parseFloat(todayRes[0].today_hours) + parseFloat(hours);
                    
                    import('../services/twilio.js').then(({ sendTwilioMessage }) => {
                        const msg = member.language_preference === 'es' 
                            ? `⚠️ Ticket #${bucketId}: las horas fueron ajustadas a ${hours}h por el manager. Total de hoy: ${newTotal}h.`
                            : `⚠️ Ticket #${bucketId}: hours adjusted to ${hours}h by manager. Today revised: ${newTotal}h.`;
                        
                        sendTwilioMessage(member.phone_number, msg).catch(err => {
                            console.error('[Tickets] Failed to notify worker:', err);
                        });
                    });
                }
            } catch (err) {
                console.error('[Tickets] Notification error:', err);
            }
        }

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Tickets] Update error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/worklog/:id/reject
 * Reject a bucket (mark as closed/rejected)
 */
export async function rejectBucket(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const bucketId = parseInt(c.req.param('id'));

        // Get bucket
        const buckets = await sql`SELECT * FROM buckets WHERE id = ${bucketId}`;
        if (buckets.length === 0) {
            return c.json({ error: 'Bucket not found' }, 404);
        }

        const bucket = buckets[0];

        // OM can only reject their node's buckets
        if (user.role === 'OM' && bucket.node_id !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        // Update status to rejected, seal lifecycle_state, and remove any linked txn
        await sql`
            UPDATE buckets 
            SET status = 'rejected',
                lifecycle_state = 'SEALED',
                is_flagged = false,
                reviewed_by = ${user.id},
                reviewed_at = NOW(),
                updated_at = NOW()
            WHERE id = ${bucketId}
        `;
        await sql`DELETE FROM txns WHERE bucket_id = ${bucketId}`;

        console.log(`[Tickets] Bucket #${bucketId} rejected by user ${user.id}`);

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Tickets] Reject error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
