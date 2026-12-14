import { Context } from 'hono';
import { Sql } from 'postgres';
import { User } from '../services/auth.js';
import { sendTwilioMessage } from '../services/twilio.js';
import { getRequestBody } from '../utils/request.js';
import { normalizePhoneNumber } from '../utils/normalize.js';
import { t, getLang } from '../services/i18n.js';

/**
 * Send confirmation request message to member
 */
async function sendConfirmationMessage(phoneNumber: string, memberName?: string, lang?: string) {
    const name = memberName ? ` ${memberName}` : '';
    const message = t(lang, 'confirmation_request', { name });
    const logoUrl = process.env.JENTYX_LOGO_URL;
    return sendTwilioMessage(phoneNumber, message, 'whatsapp', logoUrl);
}

/**
 * Send invitation message from an OM to join their node
 */
async function sendInvitationMessage(phoneNumber: string, memberName?: string, nodeName?: string, lang?: string) {
    const name = memberName ? ` ${memberName}` : '';
    const company = nodeName || 'our team';
    const message = t(lang, 'invitation', { name, company });
    const logoUrl = process.env.JENTYX_LOGO_URL;
    return sendTwilioMessage(phoneNumber, message, 'whatsapp', logoUrl);
}

/**
 * GET /api/members
 * Get members list with pagination and search
 * OM: only their node, SU: all nodes
 */
export async function getMembers(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const nodeId = c.req.query('nodeId');
        const status = c.req.query('status');
        const search = c.req.query('search') || '';
        const page = parseInt(c.req.query('page') || '1');
        const limit = parseInt(c.req.query('limit') || '20');
        const offset = (page - 1) * limit;

        // Build conditions
        let conditions: string[] = [];

        if (user.role === 'OM') {
            conditions.push(`(m.company_id = ${user.nodeId} OR m.pending_node_id = ${user.nodeId})`);
        } else if (nodeId) {
            conditions.push(`(m.company_id = ${parseInt(nodeId)} OR m.pending_node_id = ${parseInt(nodeId)})`);
        }

        if (status) {
            conditions.push(`m.status = '${status}'`);
        }

        if (search.trim()) {
            const searchTerm = search.trim().replace(/'/g, "''");
            conditions.push(`(m.full_name ILIKE '%${searchTerm}%' OR m.phone_number ILIKE '%${searchTerm}%')`);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        // Get total count
        const countResult = await sql.unsafe(`
            SELECT COUNT(*)::int as total
            FROM members m
            ${whereClause}
        `);
        const total = countResult[0]?.total || 0;

        // Get members with pagination and effective rate
        const members = await sql.unsafe(`
            SELECT 
                m.*, 
                n.name as node_name,
                n.default_hourly_rate as base_rate,
                COALESCE(rc.hourly_rate, n.default_hourly_rate, 85.00)::numeric as effective_rate,
                rc.position_name as matched_rate_role,
                fm.full_name as foreman_name
            FROM members m
            LEFT JOIN nodes n ON COALESCE(m.company_id, m.pending_node_id) = n.id
            LEFT JOIN rate_cards rc ON rc.company_id = COALESCE(m.company_id, m.pending_node_id) 
                AND LOWER(rc.position_name) = LOWER(COALESCE(m.role, 'General Labor'))
            LEFT JOIN members fm ON m.foreman_member_id = fm.id
            ${whereClause}
            ORDER BY m.created_at DESC
            LIMIT ${limit} OFFSET ${offset}
        `);

        // Also return all non-inactive foremen in scope so assignment dropdowns are complete across pagination
        const foremanScope = user.role === 'OM'
            ? `AND COALESCE(company_id, pending_node_id) = ${user.nodeId}`
            : nodeId
                ? `AND COALESCE(company_id, pending_node_id) = ${parseInt(nodeId)}`
                : '';
        const foremen = await sql.unsafe(`
            SELECT id, full_name, COALESCE(company_id, pending_node_id) as company_id, status
            FROM members
            WHERE member_kind = 'foreman'
              AND status != 'inactive'
              ${foremanScope}
            ORDER BY full_name ASC NULLS LAST, id ASC
        `);

        return c.json({
            members,
            foremen,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        console.error('[Members] Get error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * Shared member activation logic (used by Web Admin approve & WhatsApp YES confirmation)
 */
export async function activateMember(
    sql: Sql,
    memberId: number,
    targetNodeId?: number | null,
    confirmedByMessage = false
): Promise<{ success: boolean; member?: any; nodeName?: string }> {
    const members = await sql`
        SELECT m.*
        FROM members m
        WHERE m.id = ${memberId}
    `;

    if (members.length === 0) {
        return { success: false };
    }

    const member = members[0];
    const finalNodeId = targetNodeId || member.pending_node_id || member.company_id;

    await sql`
        UPDATE members 
        SET status = 'active',
            company_id = ${finalNodeId || null},
            pending_node_id = NULL,
            onboarded_at = NOW(),
            last_inbound_at = CASE WHEN ${confirmedByMessage} THEN NOW() ELSE last_inbound_at END
        WHERE id = ${member.id}
    `;

    // Fetch node name for onboarding welcome message
    let nodeName: string | undefined = undefined;
    if (finalNodeId) {
        const nodes = await sql`SELECT name FROM nodes WHERE id = ${finalNodeId}`;
        if (nodes.length > 0) nodeName = nodes[0].name;
    }

    console.log(`[Members] Member #${member.id} activated, assigned to node ${finalNodeId || 'none'}`);
    return { success: true, member, nodeName };
}

/**
 * POST /api/members/:id/approve
 * Approve a pending (orphan) member
 * OM only
 */
export async function approveMember(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const memberId = parseInt(c.req.param('id'));

        // Get member
        const members = await sql`SELECT * FROM members WHERE id = ${memberId}`;
        if (members.length === 0) {
            return c.json({ error: 'Member not found' }, 404);
        }

        const member = members[0];

        const assignedNodeId = member.pending_node_id ?? member.company_id;
        if (user.role === 'OM' && assignedNodeId && assignedNodeId !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        const res = await activateMember(sql, memberId, user.nodeId);

        // Send WhatsApp welcome message with logo
        try {
            const logoUrl = process.env.JENTYX_LOGO_URL;
            const lang = getLang(member);
            const name = member.full_name ? `, ${member.full_name}` : '';
            const team = res.nodeName ? ` (${res.nodeName})` : '';
            const welcomeMsg = t(lang, 'welcome', { name, team });

            await sendTwilioMessage(member.phone_number, welcomeMsg, 'whatsapp', logoUrl);
        } catch (err) {
            console.error('[Members] Failed to send welcome message:', err);
        }

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Members] Approve error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/members
 * Invite a member to join the OM's node.
 * Save a pending invitation and ask the worker to confirm in WhatsApp.
 */
export async function inviteMember(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');

        const body = await getRequestBody(c);
        const phone = typeof body.phoneNumber === 'string' ? normalizePhoneNumber(body.phoneNumber) : '';
        if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
            return c.json({ error: 'Enter a valid phone number with the country code.' }, 400);
        }
        const targetNodeId = Number(user.role === 'SU' ? body.nodeId ?? user.nodeId : user.nodeId);
        if (!Number.isSafeInteger(targetNodeId) || targetNodeId < 1) {
            return c.json({ error: 'Choose a workspace first.' }, 400);
        }

        const name = body.fullName || body.name;
        const fullName = typeof name === 'string' ? name.trim() || null : null;
        const role = typeof body.role === 'string' ? body.role.trim() || null : null;
        const language = body.language === 'es' || body.language === 'en' ? body.language : null;
        const memberKind = body.memberKind === 'foreman' ? 'foreman' : 'worker';
        const rawForemanId = body.foremanMemberId != null && body.foremanMemberId !== ''
            ? Number(body.foremanMemberId)
            : null;
        const foremanMemberId = memberKind === 'worker' && rawForemanId && Number.isSafeInteger(rawForemanId) && rawForemanId > 0
            ? rawForemanId
            : null;
        const [workspace] = await sql`SELECT name FROM nodes WHERE id = ${targetNodeId}`;
        if (!workspace) return c.json({ error: 'Workspace unavailable' }, 404);

        const [member] = await sql`
            INSERT INTO members (
                phone_number, full_name, role, language_preference,
                pending_node_id, invited_by, status, domain,
                member_kind, foreman_member_id
            )
            VALUES (
                ${phone}, ${fullName}, COALESCE(${role}, 'General Labor'), COALESCE(${language}, 'en'),
                ${targetNodeId}, ${user.id}, 'pending', 'construction',
                ${memberKind}, ${foremanMemberId}
            )
            ON CONFLICT (phone_number) DO UPDATE
            SET full_name = COALESCE(EXCLUDED.full_name, members.full_name),
                role = COALESCE(${role}, members.role),
                language_preference = COALESCE(${language}, members.language_preference, 'en'),
                pending_node_id = EXCLUDED.pending_node_id,
                invited_by = EXCLUDED.invited_by,
                member_kind = EXCLUDED.member_kind,
                foreman_member_id = EXCLUDED.foreman_member_id,
                status = 'pending'
            WHERE members.status IS DISTINCT FROM 'active'
                AND COALESCE(members.pending_node_id, members.company_id, EXCLUDED.pending_node_id) = EXCLUDED.pending_node_id
            RETURNING *
        `;
        if (!member) {
            return c.json({ error: 'This phone number is already active or has an invitation for another workspace.' }, 409);
        }

        const delivery = await sendInvitationMessage(phone, member.full_name, workspace.name, getLang(member));
        const reply = getLang(member) === 'es' ? 'SÍ' : 'YES';
        return c.json({
            member,
            sent: delivery.success,
            message: delivery.success
                ? `WhatsApp accepted the invitation. The worker joins when they reply ${reply}.`
                : `Invitation saved. WhatsApp could not send it. Ask the worker to message ${reply} to Jentyx, or retry from the crew directory.`,
        });
    } catch (error: any) {
        console.error('[Members] Invite error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * PUT /api/members/:id
 * Update member
 */
export async function updateMember(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const memberId = parseInt(c.req.param('id'));

        // VERCEL ADAPTER FIX: Check if body is pre-parsed
        // VERCEL ADAPTER FIX: Use helper to handle pre-parsed body
        const body = await getRequestBody(c);

        // Convert undefined to null for postgres.js compatibility
        const fullName = body.fullName ?? null;
        const domain = body.domain ?? null;
        const role = body.role ?? null;
        const status = body.status ?? null;
        const languagePreference = body.language ?? null;

        let [member] = await sql`
            UPDATE members
            SET full_name = COALESCE(${fullName}, full_name),
                domain = COALESCE(${domain}, domain),
                role = COALESCE(${role}, role),
                status = COALESCE(${status}, status),
                language_preference = COALESCE(${languagePreference}, language_preference)
            WHERE id = ${memberId}
            ${user.role === 'OM' ? sql`AND COALESCE(company_id, pending_node_id) = ${user.nodeId}` : sql``}
            RETURNING *
        `;

        if (!member) {
            return c.json({ error: 'Member not found or access denied' }, 404);
        }

        // Trade `role` is unchanged. member_kind is the crew-lead flag for the foreman agent.
        const setKind = body.memberKind === 'foreman' || body.memberKind === 'worker';
        const setForeman = Object.prototype.hasOwnProperty.call(body, 'foremanMemberId');
        if (setKind) {
            await sql`
                UPDATE members
                SET member_kind = ${body.memberKind},
                    foreman_member_id = CASE WHEN ${body.memberKind} = 'foreman' THEN NULL ELSE foreman_member_id END
                WHERE id = ${memberId}
                ${user.role === 'OM' ? sql`AND COALESCE(company_id, pending_node_id) = ${user.nodeId}` : sql``}
            `;
        }
        if (setForeman && body.memberKind !== 'foreman') {
            const foremanMemberId = body.foremanMemberId == null || body.foremanMemberId === ''
                ? null
                : Number(body.foremanMemberId);
            if (foremanMemberId !== null) {
                if (!Number.isSafeInteger(foremanMemberId) || foremanMemberId < 1) {
                    return c.json({ error: 'Invalid foreman selection' }, 400);
                }
                if (foremanMemberId === memberId) {
                    return c.json({ error: 'A member cannot be assigned as their own foreman' }, 400);
                }
            }
            await sql`
                UPDATE members
                SET foreman_member_id = ${foremanMemberId}
                WHERE id = ${memberId}
                ${user.role === 'OM' ? sql`AND COALESCE(company_id, pending_node_id) = ${user.nodeId}` : sql``}
            `;
        }
        const setConsent = typeof body.locationConsent === 'boolean';
        if (setConsent) {
            if (body.locationConsent) {
                await sql`
                    UPDATE members
                    SET location_consent_at = COALESCE(location_consent_at, NOW()),
                        location_consent_version = 'v1'
                    WHERE id = ${memberId}
                    ${user.role === 'OM' ? sql`AND COALESCE(company_id, pending_node_id) = ${user.nodeId}` : sql``}
                `;
            } else {
                await sql`
                    UPDATE members
                    SET location_consent_at = NULL,
                        location_consent_version = 'revoked',
                        last_site_check_project_id = NULL,
                        last_site_check_bucket_id = NULL,
                        last_site_check_at = NULL,
                        last_site_check_date = NULL
                    WHERE id = ${memberId}
                    ${user.role === 'OM' ? sql`AND COALESCE(company_id, pending_node_id) = ${user.nodeId}` : sql``}
                `;
            }
        }
        if (setKind || setForeman || setConsent) {
            const [fresh] = await sql`SELECT * FROM members WHERE id = ${memberId}`;
            if (fresh) member = fresh;
        }

        return c.json({ member });
    } catch (error: any) {
        console.error('[Members] Update error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * DELETE /api/members/:id
 * Delete (soft delete) a member
 */
export async function deleteMember(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const memberId = parseInt(c.req.param('id'));

        // Get member first to verify access
        const members = await sql`SELECT * FROM members WHERE id = ${memberId}`;
        if (members.length === 0) {
            return c.json({ error: 'Member not found' }, 404);
        }

        const member = members[0];

        // OM can only delete members from their node (active or pending invitation)
        const memberNodeId = member.company_id ?? member.pending_node_id;
        if (user.role === 'OM' && memberNodeId !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        // Soft delete by setting status to 'inactive'
        await sql`
            UPDATE members 
            SET status = 'inactive'
            WHERE id = ${memberId}
        `;

        console.log(`[Members] Deleted (soft) member #${memberId} by user #${user.id}`);

        return c.json({ success: true, message: 'Member deleted successfully' });
    } catch (error: any) {
        console.error('[Members] Delete error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/members/:id/resend-confirmation
 * Resend confirmation message to a pending member
 */
export async function resendConfirmation(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const memberId = parseInt(c.req.param('id'));

        // Get member
        const members = await sql`SELECT * FROM members WHERE id = ${memberId}`;
        if (members.length === 0) {
            return c.json({ error: 'Member not found' }, 404);
        }

        const member = members[0];

        // OM can only resend for their node
        const targetNodeId = member.company_id || member.pending_node_id;
        if (user.role === 'OM' && targetNodeId !== user.nodeId) {
            return c.json({ error: 'Forbidden' }, 403);
        }

        // Only resend to pending members
        if (member.status !== 'pending') {
            return c.json({ error: 'Member is not in pending status' }, 400);
        }

        // Send confirmation message
        try {
            const lang = getLang(member);
            let delivery;
            if (member.pending_node_id) {
                const nodes = await sql`SELECT name FROM nodes WHERE id = ${member.pending_node_id}`;
                const nodeName = nodes.length > 0 ? nodes[0].name : 'our team';
                delivery = await sendInvitationMessage(member.phone_number, member.full_name, nodeName, lang);
            } else {
                delivery = await sendConfirmationMessage(member.phone_number, member.full_name, lang);
            }
            if (!delivery.success) return c.json({ error: 'WhatsApp could not send the confirmation. Please try again.' }, 502);
            console.log(`[Members] Resent confirmation/invitation to ${member.phone_number}`);
        } catch (err) {
            console.error('[Members] Failed to resend confirmation/invitation:', err);
            return c.json({ error: 'Failed to send confirmation message' }, 500);
        }

        return c.json({ success: true, message: 'Confirmation message sent' });
    } catch (error: any) {
        console.error('[Members] Resend confirmation error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * Handle member confirmation from webhook
 * Called when a pending member replies "CONFIRM"
 * Sets company_id from pending_node_id if an invitation is pending
 */
export async function confirmMemberByPhone(sql: Sql, phoneNumber: string): Promise<{ success: boolean; member?: any; nodeName?: string }> {
    const normalizedPhone = normalizePhoneNumber(phoneNumber);

    // Find pending member with this phone
    const members = await sql`
        SELECT * FROM members 
        WHERE phone_number = ${normalizedPhone} 
        AND status = 'pending'
    `;

    if (members.length === 0) {
        return { success: false };
    }

    return await activateMember(sql, members[0].id, undefined, true);
}

