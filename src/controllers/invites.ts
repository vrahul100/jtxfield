import crypto from 'node:crypto';
import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { hashPassword, mapDbUser, type User } from '../services/auth.js';
import { createSession, setSessionCookie } from '../middleware/auth.js';
import {
    CURRENT_PRIVACY_VERSION,
    CURRENT_TERMS_VERSION,
    recordUserTermsAcceptance,
} from '../services/legal.js';
import { serializeAuthUser } from './auth.js';
import { getRequestBody } from '../utils/request.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class HttpError extends Error {
    status: 400 | 404 | 409 | 410;
    codeStatus?: string;
    constructor(status: 400 | 404 | 409 | 410, message: string, codeStatus?: string) {
        super(message);
        this.status = status;
        this.codeStatus = codeStatus;
    }
}

export function hashInviteToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function resolvePublicAppBaseUrl(c: Context): string {
    const raw =
        process.env.FRONTEND_URL
        || process.env.PUBLIC_URL
        || process.env.APP_URL
        || c.req.header('origin')
        || (() => {
            try {
                return new URL(c.req.url).origin;
            } catch {
                return 'http://localhost:5173';
            }
        })();
    return String(raw).trim().replace(/\/+$/, '');
}

export function computeInviteStatus(row: {
    revoked_at?: Date | string | null;
    used_at?: Date | string | null;
    expires_at: Date | string;
}): 'pending' | 'used' | 'revoked' | 'expired' {
    if (row.revoked_at) return 'revoked';
    if (row.used_at) return 'used';
    if (new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
    return 'pending';
}

/**
 * POST /api/invites (OM & SU)
 * Create a single-use invite link to onboard a delegated Office Manager onto an existing company.
 */
export async function createOfficeInvite(c: Context, sql: Sql) {
    try {
        const actor = c.get('user') as User;
        const body = await getRequestBody(c);

        let targetNodeId: number | null = null;
        if (actor.role === 'OM') {
            if (!actor.nodeId) {
                return c.json({ error: 'Your account is not linked to a company.' }, 400);
            }
            targetNodeId = actor.nodeId;
        } else if (actor.role === 'SU') {
            const parsed = Number(body?.nodeId);
            if (!Number.isInteger(parsed) || parsed <= 0) {
                return c.json({ error: 'Please select a company for this invite.' }, 400);
            }
            targetNodeId = parsed;
        } else {
            return c.json({ error: 'Forbidden' }, 403);
        }

        const [node] = await sql<{ id: number; name: string }[]>`
            SELECT id, name FROM nodes WHERE id = ${targetNodeId} LIMIT 1
        `;
        if (!node) {
            return c.json({ error: 'Company not found.' }, 404);
        }

        const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (rawEmail) {
            if (!EMAIL_RE.test(rawEmail) || rawEmail.length > 255) {
                return c.json({ error: 'Please enter a valid email address or leave it blank.' }, 400);
            }
            const existingUsers = await sql`
                SELECT id FROM users WHERE LOWER(email) = ${rawEmail} LIMIT 1
            `;
            if (existingUsers.length > 0) {
                return c.json({ error: 'An account with this email already exists.' }, 409);
            }
        }

        const rawFullName = typeof body?.fullName === 'string' ? body.fullName.trim() : '';
        if (rawFullName.length > 100) {
            return c.json({ error: 'Full name must be 100 characters or fewer.' }, 400);
        }

        const parsedDays = Number(body?.expiresInDays);
        const expiresInDays = Number.isFinite(parsedDays)
            ? Math.max(1, Math.min(30, Math.floor(parsedDays)))
            : 7;

        c.header('Cache-Control', 'no-store');
        const rawToken = crypto.randomBytes(24).toString('base64url');
        const tokenHash = hashInviteToken(rawToken);
        const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

        const [inserted] = await sql`
            INSERT INTO office_manager_invites (
                token_hash, node_id, invited_by_user_id, email, full_name, expires_at
            )
            VALUES (
                ${tokenHash},
                ${node.id},
                ${actor.id},
                ${rawEmail || null},
                ${rawFullName || null},
                ${expiresAt.toISOString()}
            )
            RETURNING id, node_id, email, full_name, expires_at, created_at
        `;

        const inviteUrl = `${resolvePublicAppBaseUrl(c)}/invite/${rawToken}`;

        return c.json({
            invite: {
                id: inserted.id,
                nodeId: inserted.node_id,
                nodeName: node.name,
                email: inserted.email,
                fullName: inserted.full_name,
                expiresAt: inserted.expires_at,
                createdAt: inserted.created_at,
                status: 'pending' as const,
            },
            inviteUrl,
            token: rawToken,
        }, 201);
    } catch (error: any) {
        console.error('[Invites] Create error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * GET /api/invites (OM & SU)
 * List Office Manager invites scoped to the caller's company (or filtered by ?nodeId for SU).
 */
export async function listOfficeInvites(c: Context, sql: Sql) {
    try {
        const actor = c.get('user') as User;
        const qNodeId = c.req.query('nodeId');
        const filterNodeId = actor.role === 'OM'
            ? actor.nodeId
            : (qNodeId ? Number(qNodeId) : null);

        if (actor.role === 'OM' && !actor.nodeId) {
            return c.json({ invites: [] });
        }

        const rows = await sql`
            SELECT
                i.id,
                i.node_id,
                n.name AS node_name,
                i.email,
                i.full_name,
                i.expires_at,
                i.used_at,
                i.revoked_at,
                i.created_at,
                COALESCE(inviter.full_name, inviter.email) AS invited_by_name,
                used_u.email AS used_by_email,
                used_u.full_name AS used_by_name
            FROM office_manager_invites i
            JOIN nodes n ON n.id = i.node_id
            LEFT JOIN users inviter ON inviter.id = i.invited_by_user_id
            LEFT JOIN users used_u ON used_u.id = i.used_by_user_id
            ${filterNodeId && Number.isInteger(filterNodeId) ? sql`WHERE i.node_id = ${filterNodeId}` : sql``}
            ORDER BY i.created_at DESC
            LIMIT 100
        `;

        const invites = rows.map((r: any) => ({
            id: r.id,
            nodeId: r.node_id,
            nodeName: r.node_name,
            email: r.email,
            fullName: r.full_name,
            invitedByName: r.invited_by_name,
            usedByEmail: r.used_by_email,
            usedByName: r.used_by_name,
            expiresAt: r.expires_at,
            usedAt: r.used_at,
            revokedAt: r.revoked_at,
            createdAt: r.created_at,
            status: computeInviteStatus(r),
        }));

        return c.json({ invites });
    } catch (error: any) {
        console.error('[Invites] List error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * DELETE /api/invites/:id (OM & SU)
 * Revoke a pending invite link.
 */
export async function revokeOfficeInvite(c: Context, sql: Sql) {
    try {
        const actor = c.get('user') as User;
        const inviteId = parseInt(c.req.param('id'), 10);
        if (!Number.isInteger(inviteId) || inviteId <= 0) {
            return c.json({ error: 'Invalid invite ID' }, 400);
        }

        const updated = await sql`
            UPDATE office_manager_invites
            SET revoked_at = NOW()
            WHERE id = ${inviteId}
              AND used_at IS NULL
              AND revoked_at IS NULL
              ${actor.role === 'OM' ? sql`AND node_id = ${actor.nodeId}` : sql``}
            RETURNING id
        `;

        if (updated.length === 0) {
            return c.json({ error: 'Pending invite not found.' }, 404);
        }

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Invites] Revoke error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * GET /api/invites/:token (public, read-only)
 * Inspect an invite token before displaying the onboarding form.
 */
export async function getOfficeInviteInfo(c: Context, sql: Sql) {
    try {
        c.header('Cache-Control', 'no-store');
        const rawToken = c.req.param('token')?.trim() || '';
        if (!rawToken || rawToken.length < 16) {
            return c.json({ error: 'This invite link is invalid.', status: 'invalid' }, 404);
        }

        const tokenHash = hashInviteToken(rawToken);
        const rows = await sql`
            SELECT
                i.id,
                i.email,
                i.full_name,
                i.expires_at,
                i.used_at,
                i.revoked_at,
                n.name AS company_name,
                COALESCE(inviter.full_name, inviter.email) AS invited_by_name
            FROM office_manager_invites i
            JOIN nodes n ON n.id = i.node_id
            LEFT JOIN users inviter ON inviter.id = i.invited_by_user_id
            WHERE i.token_hash = ${tokenHash}
            LIMIT 1
        `;

        if (rows.length === 0) {
            return c.json({ error: 'This invite link is invalid or no longer exists.', status: 'invalid' }, 404);
        }

        const row = rows[0] as any;
        const status = computeInviteStatus(row);
        if (status === 'revoked') {
            return c.json({ error: 'This invite link was revoked by an administrator.', status }, 410);
        }
        if (status === 'used') {
            return c.json({ error: 'This invite link has already been used.', status }, 410);
        }
        if (status === 'expired') {
            return c.json({ error: 'This invite link has expired. Ask your admin for a new one.', status }, 410);
        }

        return c.json({
            invite: {
                companyName: row.company_name,
                email: row.email,
                fullName: row.full_name,
                invitedByName: row.invited_by_name,
                expiresAt: row.expires_at,
                status,
            },
        });
    } catch (error: any) {
        console.error('[Invites] Info error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/invites/:token/accept (public)
 * Atomically consume an invite token, create the delegated OM user, accept Terms, and sign in.
 */
export async function acceptOfficeInvite(c: Context, sql: Sql) {
    try {
        c.header('Cache-Control', 'no-store');
        const rawToken = c.req.param('token')?.trim() || '';
        if (!rawToken || rawToken.length < 16) {
            return c.json({ error: 'This invite link is invalid.', status: 'invalid' }, 404);
        }

        const body = await getRequestBody(c);
        const fullName = typeof body?.fullName === 'string' ? body.fullName.trim() : '';
        const submittedEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body?.password === 'string' ? body.password : '';
        const acceptTerms = body?.acceptTerms === true;
        const termsVersion = body?.termsVersion;
        const privacyVersion = typeof body?.privacyVersion === 'string' && body.privacyVersion
            ? body.privacyVersion
            : CURRENT_PRIVACY_VERSION;

        if (fullName.length < 2 || fullName.length > 100) {
            return c.json({ error: 'Full name must be between 2 and 100 characters.' }, 400);
        }
        if (password.length < 8) {
            return c.json({ error: 'Password must be at least 8 characters.' }, 400);
        }
        if (!acceptTerms) {
            return c.json({ error: 'You must accept the Terms of Service and Privacy Policy.' }, 400);
        }
        if ((termsVersion && termsVersion !== CURRENT_TERMS_VERSION) || privacyVersion !== CURRENT_PRIVACY_VERSION) {
            return c.json({
                error: 'Outdated terms version. Please refresh and review the latest Terms.',
            }, 400);
        }

        const ipAddress = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
            || c.req.header('x-real-ip')
            || null;
        const userAgent = c.req.header('user-agent') || null;
        const tokenHash = hashInviteToken(rawToken);
        const passwordHash = await hashPassword(password);

        const accepted = await sql.begin(async (tx) => {
            const rows = await tx`
                SELECT i.*, n.name AS company_name
                FROM office_manager_invites i
                JOIN nodes n ON n.id = i.node_id
                WHERE i.token_hash = ${tokenHash}
                FOR UPDATE OF i
            `;

            if (rows.length === 0) {
                throw new HttpError(404, 'This invite link is invalid or no longer exists.', 'invalid');
            }

            const invite = rows[0] as any;
            const status = computeInviteStatus(invite);
            if (status === 'revoked') {
                throw new HttpError(410, 'This invite link was revoked by an administrator.', 'revoked');
            }
            if (status === 'used') {
                throw new HttpError(410, 'This invite link has already been used.', 'used');
            }
            if (status === 'expired') {
                throw new HttpError(410, 'This invite link has expired. Ask your admin for a new one.', 'expired');
            }

            let resolvedEmail = '';
            if (invite.email) {
                const lockedEmail = String(invite.email).trim().toLowerCase();
                if (submittedEmail && submittedEmail !== lockedEmail) {
                    throw new HttpError(400, 'This invite is locked to a different email address.');
                }
                resolvedEmail = lockedEmail;
            } else {
                if (!EMAIL_RE.test(submittedEmail) || submittedEmail.length > 255) {
                    throw new HttpError(400, 'Please enter a valid work email address.');
                }
                resolvedEmail = submittedEmail;
            }

            const existingUsers = await tx`
                SELECT id FROM users WHERE LOWER(email) = ${resolvedEmail} LIMIT 1
            `;
            if (existingUsers.length > 0) {
                throw new HttpError(409, 'An account with this email already exists.');
            }

            const [dbUser] = await tx`
                INSERT INTO users (
                    email, password_hash, role, node_id, full_name, is_active,
                    terms_accepted_at, terms_version, terms_accepted_ip
                )
                VALUES (
                    ${resolvedEmail}, ${passwordHash}, 'OM', ${invite.node_id}, ${fullName}, true,
                    NOW(), ${CURRENT_TERMS_VERSION}, ${ipAddress}
                )
                RETURNING *
            `;

            await tx`
                UPDATE office_manager_invites
                SET used_at = NOW(), used_by_user_id = ${dbUser.id}
                WHERE id = ${invite.id}
            `;

            await recordUserTermsAcceptance(tx as unknown as Sql, {
                userId: dbUser.id,
                nodeId: invite.node_id,
                channel: 'web_invite',
                ipAddress,
                userAgent,
                termsVersion: CURRENT_TERMS_VERSION,
                privacyVersion,
            });

            return {
                user: mapDbUser(dbUser),
                sessionId: await createSession(tx as unknown as Sql, dbUser.id),
                companyName: invite.company_name as string,
            };
        });

        setSessionCookie(c, accepted.sessionId);

        return c.json({
            user: serializeAuthUser(accepted.user, accepted.companyName),
        }, 201);
    } catch (error: any) {
        if (error instanceof HttpError) {
            return c.json({
                error: error.message,
                ...(error.codeStatus ? { status: error.codeStatus } : {}),
            }, error.status);
        }
        if (error?.code === '23505') {
            return c.json({ error: 'An account with this email already exists.' }, 409);
        }
        console.error('[Invites] Accept error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
