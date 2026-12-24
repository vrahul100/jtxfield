import { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { Sql } from 'postgres';
import { authenticateUser, getUserById, hashPassword, mapDbUser, type User } from '../services/auth.js';
import { createSession, deleteSession, setSessionCookie, clearSessionCookie, getSession } from '../middleware/auth.js';
import {
    CURRENT_PRIVACY_VERSION,
    CURRENT_TERMS_VERSION,
    recordUserTermsAcceptance,
    requiresTermsAcceptance,
} from '../services/legal.js';
import { getRequestBody } from '../utils/request.js';
import { normalizeIanaTimeZone } from '../services/operationalMemory/timezones.js';

async function resolveNodeName(sql: Sql, nodeId: number | null | undefined): Promise<string | null> {
    if (!nodeId) return null;
    try {
        const [row] = await sql<{ name: string }[]>`
            SELECT name FROM nodes WHERE id = ${nodeId} LIMIT 1
        `;
        return row?.name ?? null;
    } catch {
        return null;
    }
}

export function serializeAuthUser(user: User, nodeName: string | null = null) {
    return {
        id: user.id,
        email: user.email,
        role: user.role,
        nodeId: user.nodeId,
        nodeName,
        fullName: user.fullName,
        termsAcceptedAt: user.termsAcceptedAt ?? null,
        termsVersion: user.termsVersion ?? null,
        requiresTermsAcceptance: requiresTermsAcceptance(user.termsVersion),
    };
}

/**
 * POST /api/auth/login
 * Authenticate user and create session
 */
export async function login(c: Context, sql: Sql) {
    try {
        console.log(`[Auth] Login request. Headers:`, c.req.header());
        console.log(`[Auth] Content-Length: ${c.req.header('content-length')}`);
        console.log(`[Auth] BodyUsed: ${c.req.raw.bodyUsed}`);

        // Deep inspection of Environment and Request
        // Vercel/Node adapter fix: use helper to handle pre-parsed body
        const body = await getRequestBody(c);

        const { email, password } = body;

        if (!email || !password) {
            return c.json({ error: 'Email and password are required' }, 400);
        }

        // Authenticate user
        const user = await authenticateUser(sql, email, password);

        if (!user) {
            return c.json({ error: 'Invalid email or password' }, 401);
        }

        // Create session
        const sessionId = await createSession(sql, user.id);

        // Set cookie
        setSessionCookie(c, sessionId);

        // Return user (without password hash)
        const nodeName = await resolveNodeName(sql, user.nodeId);
        return c.json({
            user: serializeAuthUser(user, nodeName),
        });
    } catch (error: any) {
        console.error('[Auth] Login error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/auth/logout
 * Delete session and clear cookie
 */
export async function logout(c: Context, sql: Sql) {
    try {
        const sessionId = getCookie(c, 'sessionId');

        if (sessionId) {
            await deleteSession(sql, sessionId);
        }

        clearSessionCookie(c);

        return c.json({ success: true });
    } catch (error: any) {
        console.error('[Auth] Logout error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * GET /api/auth/session
 * Check if user is authenticated and return current user
 */
export async function checkSession(c: Context, sql: Sql) {
    try {
        const sessionId = getCookie(c, 'sessionId');

        if (!sessionId) {
            return c.json({ error: 'Not authenticated' }, 401);
        }

        const session = await getSession(sql, sessionId);
        if (!session) {
            clearSessionCookie(c);
            return c.json({ error: 'Session expired' }, 401);
        }

        // Get user
        const user = await getUserById(sql, session.userId);
        if (!user) {
            await deleteSession(sql, sessionId);
            clearSessionCookie(c);
            return c.json({ error: 'User not found' }, 401);
        }

        // Return user (without password hash)
        const nodeName = await resolveNodeName(sql, user.nodeId);
        return c.json({
            user: serializeAuthUser(user, nodeName),
        });
    } catch (error: any) {
        console.error('[Auth] Session check error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/auth/accept-terms
 * Record authenticated Web user's acceptance of the current Terms & Privacy Policy
 */
export async function acceptTerms(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const body = await getRequestBody(c);
        const { termsVersion, privacyVersion } = body ?? {};

        if (termsVersion && termsVersion !== CURRENT_TERMS_VERSION) {
            return c.json({
                error: 'Outdated terms version. Please refresh and review the latest Terms.',
            }, 400);
        }

        const ipAddress = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
            || c.req.header('x-real-ip')
            || null;
        const userAgent = c.req.header('user-agent') || null;

        await recordUserTermsAcceptance(sql, {
            userId: user.id,
            nodeId: user.nodeId,
            channel: 'web_gate',
            ipAddress,
            userAgent,
            termsVersion: CURRENT_TERMS_VERSION,
            privacyVersion: typeof privacyVersion === 'string' && privacyVersion
                ? privacyVersion
                : CURRENT_PRIVACY_VERSION,
        });

        const freshUser = await getUserById(sql, user.id);
        if (!freshUser) {
            return c.json({ error: 'User not found' }, 404);
        }

        const nodeName = await resolveNodeName(sql, freshUser.nodeId);
        return c.json({
            success: true,
            user: serializeAuthUser(freshUser, nodeName),
        });
    } catch (error: any) {
        console.error('[Auth] Accept terms error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class ConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConflictError';
    }
}

/**
 * POST /api/auth/signup
 * Self-service onboarding: create a new company (node), default Inbox project,
 * and first Office Manager (OM) login with Terms & Privacy recorded.
 */
export async function signup(c: Context, sql: Sql) {
    try {
        const body = await getRequestBody(c);
        const companyName = typeof body?.companyName === 'string' ? body.companyName.trim() : '';
        const fullName = typeof body?.fullName === 'string' ? body.fullName.trim() : '';
        const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body?.password === 'string' ? body.password : '';
        const acceptTerms = body?.acceptTerms === true;
        const termsVersion = body?.termsVersion;
        const privacyVersion = typeof body?.privacyVersion === 'string' && body.privacyVersion
            ? body.privacyVersion
            : CURRENT_PRIVACY_VERSION;

        if (companyName.length < 2 || companyName.length > 120) {
            return c.json({ error: 'Company name must be between 2 and 120 characters.' }, 400);
        }
        if (fullName.length < 2 || fullName.length > 100) {
            return c.json({ error: 'Full name must be between 2 and 100 characters.' }, 400);
        }
        if (!EMAIL_RE.test(rawEmail) || rawEmail.length > 255) {
            return c.json({ error: 'Please enter a valid work email address.' }, 400);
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
        const timeZone = normalizeIanaTimeZone(body?.timezone, 'UTC');
        const passwordHash = await hashPassword(password);

        const created = await sql.begin(async (tx) => {
            const existing = await tx`
                SELECT id FROM users WHERE LOWER(email) = ${rawEmail} LIMIT 1
            `;
            if (existing.length > 0) {
                throw new ConflictError('An account with this email already exists.');
            }

            const [node] = await tx`
                INSERT INTO nodes (name, default_hourly_rate, timezone)
                VALUES (${companyName}, '85.00', ${timeZone})
                RETURNING *
            `;

            await tx`
                INSERT INTO projects (node_id, name, is_inbox, is_active)
                VALUES (${node.id}, 'Inbox', true, true)
            `;

            const [dbUser] = await tx`
                INSERT INTO users (
                    email, password_hash, role, node_id, full_name, is_active,
                    terms_accepted_at, terms_version, terms_accepted_ip
                )
                VALUES (
                    ${rawEmail}, ${passwordHash}, 'OM', ${node.id}, ${fullName}, true,
                    NOW(), ${CURRENT_TERMS_VERSION}, ${ipAddress}
                )
                RETURNING *
            `;

            await recordUserTermsAcceptance(tx as unknown as Sql, {
                userId: dbUser.id,
                nodeId: node.id,
                channel: 'web_signup',
                ipAddress,
                userAgent,
                termsVersion: CURRENT_TERMS_VERSION,
                privacyVersion,
            });

            return {
                user: mapDbUser(dbUser),
                sessionId: await createSession(tx as unknown as Sql, dbUser.id),
                nodeName: node.name as string,
            };
        });

        setSessionCookie(c, created.sessionId);

        return c.json({
            user: serializeAuthUser(created.user, created.nodeName),
        }, 201);
    } catch (error: any) {
        if (error instanceof ConflictError || error?.code === '23505') {
            return c.json({ error: 'An account with this email already exists.' }, 409);
        }
        console.error('[Auth] Signup error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
