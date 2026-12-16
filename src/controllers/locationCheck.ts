import type { Context } from 'hono';
import type { Sql } from 'postgres';
import { CrewCoordinator, PostgresCrewDomainStore } from '../harness/crew.js';
import { PostgresHarnessStorage } from '../harness/postgres.js';
import { zonedDayBounds } from '../services/foremanAgent/time.js';
import { linkBucketToSiteGoals } from '../services/goalLinker.js';
import {
    DEFAULT_GEOFENCE_RADIUS_M,
    evaluateConfirmLocation,
    evaluatePickerLocation,
    isValidCoordinate,
    mintLocationCheckToken,
    normalizeAccuracy,
    type GeofenceProject,
    type LocationStatus,
} from '../services/locationCheck.js';
import { sendTwilioMessage } from '../services/twilio.js';
import { recordOutboundMessage } from '../services/chatTools/index.js';
import { getRequestBody } from '../utils/request.js';

interface TokenRow {
    token: string;
    node_id: number;
    member_id: number;
    bucket_id: number;
    mode: 'picker' | 'confirm';
    expected_project_id: number | null;
    expected_ticket_revision: number | null;
    expires_at: Date | string;
    consumed_at: Date | string | null;
}

interface NodeRow {
    id: number;
    name: string;
    timezone: string | null;
    gps_site_check_enabled: boolean;
    default_geofence_radius_m: number | null;
}

interface MemberRow {
    id: number;
    company_id: number;
    full_name: string | null;
    phone_number: string;
    role: string | null;
    member_kind: string | null;
    language_preference: string | null;
    status: string;
    location_consent_at: Date | string | null;
    location_consent_version: string | null;
}

interface BucketRow {
    id: number;
    node_id: number;
    member_id: number;
    project_id: number | null;
    summary: string | null;
    hours: string | number | null;
    status: string;
    lifecycle_state: string | null;
    location_status: string | null;
}

interface ProjectRow {
    id: number;
    name: string;
    latitude: string | number | null;
    longitude: string | number | null;
    radius: number | null;
}

function toGeofenceProject(row: ProjectRow): GeofenceProject {
    const lat = row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null;
    const lng = row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null;
    return {
        id: Number(row.id),
        name: row.name,
        latitude: lat !== null && Number.isFinite(lat) ? lat : null,
        longitude: lng !== null && Number.isFinite(lng) ? lng : null,
        radius: row.radius !== null && row.radius !== undefined ? Number(row.radius) : null,
    };
}

function setNoIndexHeaders(c: Context): void {
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
}

/**
 * GET /api/loc/:token
 * Strictly read-only metadata endpoint for the mobile site-check web page.
 * Never mutates or consumes the token so WhatsApp link-preview crawlers cannot invalidate it.
 */
export async function getLocationCheckInfo(c: Context, sql: Sql) {
    setNoIndexHeaders(c);
    try {
        const token = (c.req.param('token') || '').trim();
        if (!token || token.length > 64) {
            return c.json({ valid: false, reason: 'invalid_token' }, 404);
        }

        const [tok] = await sql<TokenRow[]>`
            SELECT * FROM location_check_tokens WHERE token = ${token} LIMIT 1
        `;
        if (!tok) {
            return c.json({ valid: false, reason: 'not_found' }, 404);
        }

        const now = new Date();
        const expired = new Date(tok.expires_at).getTime() <= now.getTime();
        const consumed = tok.consumed_at !== null;

        const [[node], [member], [bucket], projectRows] = await Promise.all([
            sql<NodeRow[]>`
                SELECT id, name, timezone, gps_site_check_enabled, default_geofence_radius_m
                FROM nodes WHERE id = ${tok.node_id} LIMIT 1
            `,
            sql<MemberRow[]>`
                SELECT id, company_id, full_name, phone_number, role, member_kind,
                       language_preference, status, location_consent_at, location_consent_version
                FROM members WHERE id = ${tok.member_id} AND company_id = ${tok.node_id} LIMIT 1
            `,
            sql<BucketRow[]>`
                SELECT id, node_id, member_id, project_id, summary, hours, status, lifecycle_state, location_status
                FROM buckets WHERE id = ${tok.bucket_id} AND node_id = ${tok.node_id} LIMIT 1
            `,
            sql<ProjectRow[]>`
                SELECT id, name, latitude, longitude, radius
                FROM projects
                WHERE node_id = ${tok.node_id} AND is_active = true AND is_inbox = false
                ORDER BY name ASC, id ASC
            `,
        ]);

        if (!node || !member || !bucket) {
            return c.json({ valid: false, reason: 'not_found' }, 404);
        }

        const language: 'en' | 'es' = member.language_preference === 'es' ? 'es' : 'en';
        const consentRevoked = member.location_consent_version === 'revoked';
        const needsConsent = !consentRevoked && member.location_consent_at === null;
        const consentActive = member.status === 'active' && !consentRevoked;
        const featureActive = Boolean(node.gps_site_check_enabled);
        const isRejected = bucket.status === 'rejected' || bucket.status === 'cancelled';
        const alreadyResolved = tok.mode === 'picker' && bucket.lifecycle_state !== 'PENDING_PROJECT';
        const currentProject = projectRows.find((p) => p.id === bucket.project_id) ?? null;
        const valid = !expired && !consumed && !isRejected && !alreadyResolved && consentActive && featureActive;
        const reason = consumed
            ? 'already_used'
            : expired
                ? 'expired'
                : !featureActive
                    ? 'feature_disabled'
                    : !consentActive
                        ? 'consent_revoked'
                        : isRejected
                            ? 'ticket_closed'
                            : alreadyResolved
                                ? 'already_resolved'
                                : undefined;

        return c.json({
            ok: valid || alreadyResolved,
            valid,
            reason,
            expired,
            consumed,
            alreadyResolved,
            consentActive,
            needsConsent,
            featureActive,
            mode: tok.mode,
            language,
            companyName: node.name,
            ticketId: bucket.id,
            summary: bucket.summary,
            ticketSummary: bucket.summary,
            hours: bucket.hours !== null && bucket.hours !== undefined ? Number(bucket.hours) : null,
            ticketHours: bucket.hours !== null && bucket.hours !== undefined ? Number(bucket.hours) : null,
            projectName: currentProject?.name ?? null,
            locationStatus: bucket.location_status ?? 'not_confirmed',
            // Never expose raw site coordinates or phone numbers on the public endpoint.
            projects: projectRows.map((p) => ({ id: p.id, name: p.name })),
        });
    } catch (error) {
        console.error('[LocationCheck] GET error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/loc/:token
 * Submits device GPS coordinates (and optional manual project selection on ambiguous/off-site picker).
 * Runs under the same per-actor Postgres advisory lock as WhatsApp webhooks and delegates picker
 * transitions to CrewCoordinator.resolvePendingProjectSelection so no workflow rules are bypassed.
 */
export async function submitLocationCheck(c: Context, sql: Sql) {
    setNoIndexHeaders(c);
    try {
        const token = (c.req.param('token') || '').trim();
        if (!token || token.length > 64) {
            return c.json({ ok: false, status: 'invalid_token' }, 404);
        }

        const body = await getRequestBody(c);
        const rawLat = body.latitude !== undefined && body.latitude !== null && body.latitude !== ''
            ? Number(body.latitude)
            : null;
        const rawLng = body.longitude !== undefined && body.longitude !== null && body.longitude !== ''
            ? Number(body.longitude)
            : null;
        const hasCoords = isValidCoordinate(rawLat, rawLng);
        const accuracyMeters = normalizeAccuracy(body.accuracyMeters ?? body.accuracy);
        const selectedProjectId = body.selectedProjectId !== undefined && body.selectedProjectId !== null && body.selectedProjectId !== ''
            ? Number(body.selectedProjectId)
            : null;
        const acceptConsent = body.acceptConsent === true;

        if (!hasCoords && selectedProjectId === null) {
            return c.json({ ok: false, error: 'Valid coordinates or project selection required' }, 400);
        }

        const now = new Date();
        const nowIso = now.toISOString();

        const outcome = await sql.begin(async (tx) => {
            const [tok] = await tx<TokenRow[]>`
                SELECT * FROM location_check_tokens WHERE token = ${token} FOR UPDATE
            `;
            if (!tok) {
                return { httpStatus: 404 as const, payload: { ok: false, status: 'not_found', reason: 'not_found' } };
            }
            if (tok.consumed_at !== null) {
                return { httpStatus: 409 as const, payload: { ok: false, status: 'already_used', reason: 'already_used' } };
            }
            if (new Date(tok.expires_at).getTime() <= now.getTime()) {
                return { httpStatus: 410 as const, payload: { ok: false, status: 'expired', reason: 'expired' } };
            }

            // Serialize against concurrent WhatsApp webhooks / UNDO for the same worker.
            await tx`SELECT pg_advisory_xact_lock(${tok.node_id}, ${tok.member_id})`;

            const [node] = await tx<NodeRow[]>`
                SELECT id, name, timezone, gps_site_check_enabled, default_geofence_radius_m
                FROM nodes WHERE id = ${tok.node_id} LIMIT 1
            `;
            const [member] = await tx<MemberRow[]>`
                SELECT id, company_id, full_name, phone_number, role, member_kind,
                       language_preference, status, location_consent_at, location_consent_version
                FROM members WHERE id = ${tok.member_id} AND company_id = ${tok.node_id} LIMIT 1
            `;
            const [bucket] = await tx<BucketRow[]>`
                SELECT id, node_id, member_id, project_id, summary, hours, status, lifecycle_state, location_status
                FROM buckets WHERE id = ${tok.bucket_id} AND node_id = ${tok.node_id} FOR UPDATE
            `;

            if (!node || !member || !bucket) {
                return { httpStatus: 404 as const, payload: { ok: false, status: 'not_found', reason: 'not_found' } };
            }
            if (!node.gps_site_check_enabled) {
                return { httpStatus: 403 as const, payload: { ok: false, status: 'feature_disabled', reason: 'feature_disabled' } };
            }
            if (member.status !== 'active' || member.location_consent_version === 'revoked') {
                return { httpStatus: 403 as const, payload: { ok: false, status: 'consent_revoked', reason: 'consent_revoked' } };
            }
            if (!member.location_consent_at) {
                if (!acceptConsent) {
                    return { httpStatus: 403 as const, payload: { ok: false, status: 'consent_required', reason: 'consent_required' } };
                }
                await tx`
                    UPDATE members
                    SET location_consent_at = ${now},
                        location_consent_version = 'v1'
                    WHERE id = ${member.id} AND company_id = ${tok.node_id}
                `;
            }
            if (bucket.member_id !== member.id || bucket.status === 'rejected' || bucket.status === 'cancelled') {
                await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;
                return { httpStatus: 409 as const, payload: { ok: false, status: 'ticket_closed' } };
            }

            const projectRows = await tx<ProjectRow[]>`
                SELECT id, name, latitude, longitude, radius
                FROM projects
                WHERE node_id = ${tok.node_id} AND is_active = true AND is_inbox = false
                ORDER BY name ASC, id ASC
            `;
            const geofenceProjects = projectRows.map(toGeofenceProject);
            const defaultRadiusM = node.default_geofence_radius_m ?? DEFAULT_GEOFENCE_RADIUS_M;
            const timeZone = node.timezone || 'UTC';
            const localDate = zonedDayBounds(timeZone, now).label;

            const recordLocationOnBucket = async (params: {
                locationStatus: LocationStatus;
                distanceMeters: number | null;
                projectId: number | null;
            }) => {
                await tx`
                    UPDATE buckets
                    SET latitude = ${hasCoords ? rawLat : null},
                        longitude = ${hasCoords ? rawLng : null},
                        location_status = ${params.locationStatus},
                        location_source = 'direct',
                        location_accuracy_m = ${accuracyMeters},
                        location_distance_m = ${params.distanceMeters},
                        location_captured_at = ${now},
                        location_inherited_from_bucket_id = NULL,
                        updated_at = NOW()
                    WHERE id = ${bucket.id} AND node_id = ${tok.node_id}
                `;

                if (params.locationStatus === 'confirmed' && params.projectId !== null) {
                    await tx`
                        UPDATE members
                        SET last_site_check_project_id = ${params.projectId},
                            last_site_check_bucket_id = ${bucket.id},
                            last_site_check_at = ${now},
                            last_site_check_date = ${localDate},
                            last_site_check_prompted_project_id = ${params.projectId},
                            last_site_check_prompted_date = ${localDate},
                            last_confirmed_project_id = ${params.projectId},
                            project_confirmed_at = ${now}
                        WHERE id = ${member.id} AND company_id = ${tok.node_id}
                    `;
                } else if (params.locationStatus === 'off_site') {
                    // Worker checked from off-site (e.g. logging on the drive in):
                    // clear the prompted-project marker so their next log on this job
                    // offers another optional site check once they arrive on site.
                    await tx`
                        UPDATE members
                        SET last_site_check_prompted_project_id = NULL
                        WHERE id = ${member.id} AND company_id = ${tok.node_id}
                    `;
                } else if (params.projectId !== null) {
                    await tx`
                        UPDATE members
                        SET last_site_check_prompted_project_id = ${params.projectId},
                            last_site_check_prompted_date = ${localDate}
                        WHERE id = ${member.id} AND company_id = ${tok.node_id}
                    `;
                }
            };

            // ── PICKER MODE ──────────────────────────────────────────────────
            if (tok.mode === 'picker') {
                if (bucket.lifecycle_state !== 'PENDING_PROJECT') {
                    await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;
                    const resolvedProj = geofenceProjects.find((p) => p.id === bucket.project_id);
                    return {
                        httpStatus: 200 as const,
                        payload: {
                            ok: true,
                            status: 'already_resolved',
                            ticketId: bucket.id,
                            projectName: resolvedProj?.name ?? null,
                        },
                    };
                }

                let chosenProject: GeofenceProject | null = null;
                let locationStatus: LocationStatus = 'not_confirmed';
                let distanceMeters: number | null = null;

                if (selectedProjectId !== null) {
                    chosenProject = geofenceProjects.find((p) => p.id === selectedProjectId) ?? null;
                    if (!chosenProject) {
                        return { httpStatus: 400 as const, payload: { ok: false, error: 'Selected project is not active' } };
                    }
                    if (hasCoords) {
                        const evalRes = evaluateConfirmLocation({
                            latitude: rawLat,
                            longitude: rawLng,
                            accuracyMeters,
                            project: chosenProject,
                            defaultRadiusM,
                        });
                        locationStatus = evalRes.status;
                        distanceMeters = evalRes.distanceMeters;
                    }
                } else if (hasCoords) {
                    const pickerEval = evaluatePickerLocation({
                        latitude: rawLat,
                        longitude: rawLng,
                        accuracyMeters,
                        projects: geofenceProjects,
                        defaultRadiusM,
                    });

                    if (pickerEval.outcome === 'low_accuracy') {
                        // Do NOT consume token yet — let the worker tap a project right on the page.
                        return {
                            httpStatus: 200 as const,
                            payload: {
                                ok: true,
                                status: 'low_accuracy_pick',
                                accuracyMeters: pickerEval.accuracyMeters,
                                ticketId: bucket.id,
                                projects: geofenceProjects.map((p) => ({ id: p.id, name: p.name })),
                            },
                        };
                    }
                    if (pickerEval.outcome === 'ambiguous') {
                        // Multiple overlapping sites matched — never guess silently; ask worker to tap.
                        return {
                            httpStatus: 200 as const,
                            payload: {
                                ok: true,
                                status: 'ambiguous',
                                ticketId: bucket.id,
                                matchingProjects: pickerEval.matches.map((m) => ({
                                    id: m.project.id,
                                    name: m.project.name,
                                    distanceMeters: m.distanceMeters,
                                })),
                            },
                        };
                    }
                    if (pickerEval.outcome === 'off_site') {
                        return {
                            httpStatus: 200 as const,
                            payload: {
                                ok: true,
                                status: 'off_site_pick',
                                ticketId: bucket.id,
                                nearestProjectName: pickerEval.nearest?.project.name ?? null,
                                nearestDistanceMeters: pickerEval.nearest?.distanceMeters ?? null,
                                projects: geofenceProjects.map((p) => ({ id: p.id, name: p.name })),
                            },
                        };
                    }

                    // Exactly 1 unambiguous site matched!
                    chosenProject = pickerEval.match.project;
                    locationStatus = 'confirmed';
                    distanceMeters = pickerEval.match.distanceMeters;
                }

                if (!chosenProject) {
                    return { httpStatus: 400 as const, payload: { ok: false, error: 'Unable to resolve project' } };
                }

                // Delegate to the shared CrewCoordinator transition so hours/missingPhoto/UNDO/EvidenceEvent/txns match WhatsApp 1:1.
                const txStorage = new PostgresHarnessStorage(tx as unknown as Sql);
                const domain = new PostgresCrewDomainStore(tx as unknown as Sql, {
                    source: 'whatsapp',
                    fromPhone: member.phone_number,
                });
                const coordinator = new CrewCoordinator({ storage: txStorage, domain });
                const transition = await coordinator.resolvePendingProjectSelection({
                    nodeId: tok.node_id,
                    actor: {
                        id: member.id,
                        nodeId: tok.node_id,
                        name: member.full_name || `Member #${member.id}`,
                        role: member.member_kind || member.role || 'worker',
                        language: member.language_preference === 'es' ? 'es' : 'en',
                        phone: member.phone_number,
                    },
                    ticketId: bucket.id,
                    scopeRef: String(chosenProject.id),
                    projectName: chosenProject.name,
                    source: {
                        provider: 'web_chat',
                        accountId: `node-${tok.node_id}`,
                        eventId: `loc:${token}`,
                    },
                    now,
                });

                if (!transition.resolved) {
                    await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;
                    return {
                        httpStatus: 200 as const,
                        payload: { ok: true, status: 'already_resolved', ticketId: bucket.id },
                    };
                }

                await recordLocationOnBucket({
                    locationStatus,
                    distanceMeters,
                    projectId: chosenProject.id,
                });
                await linkBucketToSiteGoals(
                    tx as unknown as Sql,
                    {
                        nodeId: tok.node_id,
                        bucketId: bucket.id,
                        actorMemberId: member.id,
                    },
                    { now },
                ).catch((err) => {
                    console.warn('[GoalLinker] Location-picker goal link failed:', err instanceof Error ? err.message : err);
                });
                await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;

                return {
                    httpStatus: 200 as const,
                    payload: {
                        ok: true,
                        status: locationStatus,
                        mode: 'picker',
                        ticketId: bucket.id,
                        projectId: chosenProject.id,
                        projectName: chosenProject.name,
                        distanceMeters,
                        accuracyMeters,
                        hours: transition.ticket.hours,
                        lifecycleState: transition.ticket.lifecycleState,
                        reply: transition.result.reply,
                        capturedAt: nowIso,
                    },
                };
            }

            // ── CONFIRM MODE (project already assigned) ──────────────────────
            if (!hasCoords) {
                return { httpStatus: 400 as const, payload: { ok: false, error: 'Valid GPS coordinates are required' } };
            }

            const currentProjectId = bucket.project_id ?? tok.expected_project_id;
            const currentProject = currentProjectId !== null
                ? geofenceProjects.find((p) => p.id === currentProjectId) ?? null
                : null;

            if (!currentProject || currentProject.latitude === null || currentProject.longitude === null) {
                await recordLocationOnBucket({
                    locationStatus: 'not_confirmed',
                    distanceMeters: null,
                    projectId: currentProjectId,
                });
                await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;
                return {
                    httpStatus: 200 as const,
                    payload: {
                        ok: true,
                        status: 'not_confirmed',
                        reason: 'no_project_geofence',
                        ticketId: bucket.id,
                        projectName: currentProject?.name ?? null,
                    },
                };
            }

            const evalRes = evaluateConfirmLocation({
                latitude: rawLat,
                longitude: rawLng,
                accuracyMeters,
                project: currentProject,
                defaultRadiusM,
            });

            await recordLocationOnBucket({
                locationStatus: evalRes.status,
                distanceMeters: evalRes.distanceMeters,
                projectId: currentProject.id,
            });
            await tx`UPDATE location_check_tokens SET consumed_at = ${now} WHERE token = ${token}`;

            return {
                httpStatus: 200 as const,
                payload: {
                    ok: true,
                    status: evalRes.status,
                    reason: evalRes.reason,
                    mode: 'confirm',
                    ticketId: bucket.id,
                    projectId: currentProject.id,
                    projectName: currentProject.name,
                    distanceMeters: evalRes.distanceMeters,
                    accuracyMeters: evalRes.accuracyMeters,
                    capturedAt: nowIso,
                },
            };
        });

        return c.json(outcome.payload, outcome.httpStatus);
    } catch (error) {
        console.error('[LocationCheck] POST error:', error);
        return c.json({ ok: false, error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/worklog/:id/location-override
 * Allows an authenticated OM/SU to manually verify a ticket as on-site (or mark off-site / reset)
 * with an honest `manual_override` audit trail. Never fabricates GPS coordinates and never
 * mutates worker carry-forward pointers.
 */
export async function overrideBucketLocation(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { id: number; role: string; nodeId?: number | null; fullName?: string | null };
        const bucketId = parseInt(c.req.param('id'), 10);
        if (!Number.isFinite(bucketId)) {
            return c.json({ error: 'Invalid ticket ID' }, 400);
        }

        const body = await getRequestBody(c);
        const status = body.status as LocationStatus;
        if (!['confirmed', 'off_site', 'not_confirmed'].includes(status)) {
            return c.json({ error: 'status must be confirmed, off_site, or not_confirmed' }, 400);
        }
        const rawNote = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
        const note = rawNote || null;

        const [existing] = await sql<{ id: number; node_id: number }[]>`
            SELECT id, node_id FROM buckets WHERE id = ${bucketId} LIMIT 1
        `;
        if (!existing) return c.json({ error: 'Ticket not found' }, 404);
        if (user.role === 'OM' && existing.node_id !== user.nodeId) {
            return c.json({ error: 'Access denied' }, 403);
        }

        const [updated] = status === 'not_confirmed'
            ? await sql`
                UPDATE buckets
                SET location_status = 'not_confirmed',
                    location_source = NULL,
                    location_override_by = NULL,
                    location_override_note = NULL,
                    location_captured_at = NULL,
                    location_inherited_from_bucket_id = NULL,
                    updated_at = NOW()
                WHERE id = ${bucketId}
                RETURNING id, location_status, location_source, location_accuracy_m, location_distance_m,
                          location_captured_at, location_inherited_from_bucket_id,
                          location_override_by, location_override_note
            `
            : await sql`
                UPDATE buckets
                SET location_status = ${status},
                    location_source = 'manual_override',
                    location_override_by = ${user.id},
                    location_override_note = ${note},
                    location_captured_at = NOW(),
                    location_inherited_from_bucket_id = NULL,
                    latitude = NULL,
                    longitude = NULL,
                    location_accuracy_m = NULL,
                    location_distance_m = NULL,
                    updated_at = NOW()
                WHERE id = ${bucketId}
                RETURNING id, location_status, location_source, location_accuracy_m, location_distance_m,
                          location_captured_at, location_inherited_from_bucket_id,
                          location_override_by, location_override_note
            `;

        const [reviewer] = updated?.location_override_by
            ? await sql<{ full_name: string | null }[]>`SELECT full_name FROM users WHERE id = ${updated.location_override_by} LIMIT 1`
            : [];

        return c.json({
            ok: true,
            bucket: {
                ...updated,
                location_override_by_name: reviewer?.full_name ?? user.fullName ?? null,
            },
        });
    } catch (error) {
        console.error('[LocationCheck] Manual override error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/worklog/:id/request-location-check
 * Allows an authenticated OM/SU to send an on-demand 15-minute GPS check link via WhatsApp/SMS
 * for an unconfirmed/off-site ticket (e.g. worker is still on site and missed/skipped the link).
 */
export async function requestBucketLocationCheck(c: Context, sql: Sql) {
    try {
        const user = c.get('user') as { id: number; role: string; nodeId?: number | null };
        const bucketId = parseInt(c.req.param('id'), 10);
        if (!Number.isFinite(bucketId)) {
            return c.json({ error: 'Invalid ticket ID' }, 400);
        }

        const [row] = await sql<{
            id: number;
            node_id: number;
            member_id: number | null;
            project_id: number | null;
            status: string;
            source: string | null;
            member_name: string | null;
            member_phone: string | null;
            member_status: string | null;
            member_language: string | null;
            location_consent_version: string | null;
            project_name: string | null;
            project_lat: string | number | null;
            project_lng: string | number | null;
            gps_site_check_enabled: boolean | null;
        }[]>`
            SELECT b.id, b.node_id, b.member_id, b.project_id, b.status, b.source,
                   m.full_name AS member_name, m.phone_number AS member_phone,
                   m.status AS member_status, m.language_preference AS member_language,
                   m.location_consent_version,
                   p.name AS project_name, p.latitude AS project_lat, p.longitude AS project_lng,
                   n.gps_site_check_enabled
            FROM buckets b
            LEFT JOIN members m ON m.id = b.member_id
            LEFT JOIN projects p ON p.id = b.project_id
            LEFT JOIN nodes n ON n.id = b.node_id
            WHERE b.id = ${bucketId}
            LIMIT 1
        `;

        if (!row) return c.json({ error: 'Ticket not found' }, 404);
        if (user.role === 'OM' && row.node_id !== user.nodeId) {
            return c.json({ error: 'Access denied' }, 403);
        }
        if (row.status === 'rejected' || row.status === 'cancelled') {
            return c.json({ error: 'Cannot request location check on a rejected or cancelled ticket' }, 400);
        }
        if (!row.gps_site_check_enabled) {
            return c.json({ error: 'Enable GPS Site Check in Sites before requesting a worker check' }, 400);
        }
        if (!row.member_id || !row.member_phone || row.member_status !== 'active') {
            return c.json({ error: 'Ticket has no active worker phone number' }, 400);
        }
        if (row.location_consent_version === 'revoked') {
            return c.json({ error: 'Worker has opted out of GPS site checks (LOCATION OFF)' }, 400);
        }
        if (!row.project_id || row.project_lat === null || row.project_lng === null) {
            return c.json({ error: 'Assign a project with geofence coordinates before requesting a GPS check' }, 400);
        }

        const fwdHost = c.req.header('x-forwarded-host') || c.req.header('host') || '';
        const fwdProto = c.req.header('x-forwarded-proto') || (fwdHost.includes('localhost') ? 'http' : 'https');
        const publicBaseUrl = fwdHost ? `${fwdProto}://${fwdHost}` : undefined;

        const minted = await mintLocationCheckToken(sql, {
            nodeId: row.node_id,
            memberId: row.member_id,
            bucketId: row.id,
            mode: 'confirm',
            expectedProjectId: row.project_id,
            expectedTicketRevision: null,
            publicBaseUrl,
        });
        if (!minted) {
            return c.json({ error: 'Could not create location check link' }, 500);
        }

        const lang = row.member_language === 'es' ? 'es' : 'en';
        const siteLabel = row.project_name || 'your job site';
        const message = lang === 'es'
            ? `📍 Confirmación de obra para el ticket #${row.id} · ${siteLabel}. Toca aquí si estás en obra (opcional): ${minted.url}`
            : `📍 Site check for ticket #${row.id} · ${siteLabel}. Tap to confirm you're on site (optional): ${minted.url}`;

        let sent = false;
        let deliveryError: string | undefined;
        if (process.env.NODE_ENV !== 'test') {
            const channel = row.source === 'sms' ? 'sms' : 'whatsapp';
            const delivery = await sendTwilioMessage(
                row.member_phone,
                message,
                channel,
            );
            sent = delivery.success;
            deliveryError = delivery.error;
            if (delivery.success) {
                await recordOutboundMessage(sql, {
                    nodeId: row.node_id,
                    memberId: row.member_id,
                    providerMessageId: delivery.sid ?? null,
                    channel,
                    body: message,
                });
            }
        }

        return c.json({
            ok: true,
            sent,
            deliveryError,
            token: minted.token,
            url: minted.url,
            expiresAt: minted.expiresAt,
            message: sent
                ? `GPS check link sent to ${row.member_name || row.member_phone} via ${row.source === 'sms' ? 'SMS' : 'WhatsApp'}.`
                : 'GPS check link generated (WhatsApp delivery not configured in this environment — you can copy the link).',
        });
    } catch (error) {
        console.error('[LocationCheck] Request check error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
