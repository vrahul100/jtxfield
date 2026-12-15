import { randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';

export const DEFAULT_GEOFENCE_RADIUS_M = 250;
export const MAX_RELIABLE_ACCURACY_M = 150;
export const MAX_ACCURACY_BUFFER_M = 50;
export const LOCATION_TOKEN_TTL_MS = 15 * 60_000;
export const LOCATION_CONSENT_VERSION = 'v1';

export type LocationStatus = 'confirmed' | 'not_confirmed' | 'off_site';
export type LocationSource = 'direct' | 'inherited' | 'manual_override';
export type LocationCheckMode = 'picker' | 'confirm';

export interface GeofenceProject {
    id: number;
    name: string;
    latitude: number | null;
    longitude: number | null;
    radius: number | null;
}

export interface ConfirmLocationEvaluation {
    status: LocationStatus;
    reason?: 'low_gps_accuracy' | 'no_project_geofence';
    distanceMeters: number | null;
    accuracyMeters: number | null;
}

export interface PickerProjectMatch {
    project: GeofenceProject;
    distanceMeters: number;
    effectiveRadiusMeters: number;
}

export type PickerLocationEvaluation =
    | { outcome: 'low_accuracy'; accuracyMeters: number; matches: [] }
    | { outcome: 'matched_one'; match: PickerProjectMatch; matches: [PickerProjectMatch]; accuracyMeters: number | null }
    | { outcome: 'ambiguous'; matches: PickerProjectMatch[]; accuracyMeters: number | null }
    | { outcome: 'off_site'; matches: []; nearest: { project: GeofenceProject; distanceMeters: number } | null; accuracyMeters: number | null };

/**
 * Great-circle Haversine distance in meters between two WGS84 coordinates.
 */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6_371_000; // Earth mean radius in meters
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

export function isValidCoordinate(lat: unknown, lng: unknown): lat is number {
    return typeof lat === 'number'
        && typeof lng === 'number'
        && Number.isFinite(lat)
        && Number.isFinite(lng)
        && lat >= -90
        && lat <= 90
        && lng >= -180
        && lng <= 180;
}

export function normalizeAccuracy(accuracy: unknown): number | null {
    if (accuracy === null || accuracy === undefined || accuracy === '') return null;
    const n = Number(accuracy);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n);
}

/**
 * Evaluate a device GPS fix against a single target project's geofence.
 * Rejects weak fixes (> 150m accuracy) as inconclusive (`not_confirmed`) and caps
 * the accuracy buffer at 50m so sloppy fixes cannot falsely confirm off-site logs.
 */
export function evaluateConfirmLocation(params: {
    latitude: number;
    longitude: number;
    accuracyMeters: number | null;
    project: GeofenceProject;
    defaultRadiusM?: number;
}): ConfirmLocationEvaluation {
    const { latitude, longitude, accuracyMeters, project, defaultRadiusM = DEFAULT_GEOFENCE_RADIUS_M } = params;
    if (project.latitude === null || project.longitude === null) {
        return {
            status: 'not_confirmed',
            reason: 'no_project_geofence',
            distanceMeters: null,
            accuracyMeters,
        };
    }

    const distanceMeters = Math.round(haversineMeters(latitude, longitude, project.latitude, project.longitude));
    if (accuracyMeters !== null && accuracyMeters > MAX_RELIABLE_ACCURACY_M) {
        return {
            status: 'not_confirmed',
            reason: 'low_gps_accuracy',
            distanceMeters,
            accuracyMeters,
        };
    }

    const baseRadius = project.radius && project.radius > 0 ? project.radius : defaultRadiusM;
    const buffer = accuracyMeters !== null ? Math.min(accuracyMeters, MAX_ACCURACY_BUFFER_M) : 0;
    const effectiveRadius = baseRadius + buffer;

    return {
        status: distanceMeters <= effectiveRadius ? 'confirmed' : 'off_site',
        distanceMeters,
        accuracyMeters,
    };
}

/**
 * Evaluate a device GPS fix across multiple eligible projects in picker mode.
 * Only auto-matches when exactly ONE site matches cleanly; overlapping/ambiguous
 * matches are returned for explicit worker tap selection instead of silently guessing.
 */
export function evaluatePickerLocation(params: {
    latitude: number;
    longitude: number;
    accuracyMeters: number | null;
    projects: readonly GeofenceProject[];
    defaultRadiusM?: number;
}): PickerLocationEvaluation {
    const { latitude, longitude, accuracyMeters, projects, defaultRadiusM = DEFAULT_GEOFENCE_RADIUS_M } = params;
    if (accuracyMeters !== null && accuracyMeters > MAX_RELIABLE_ACCURACY_M) {
        return { outcome: 'low_accuracy', accuracyMeters, matches: [] };
    }

    const buffer = accuracyMeters !== null ? Math.min(accuracyMeters, MAX_ACCURACY_BUFFER_M) : 0;
    const geocoded = projects.filter(
        (p): p is GeofenceProject & { latitude: number; longitude: number } =>
            p.latitude !== null && p.longitude !== null,
    );

    const measured = geocoded
        .map((project) => {
            const distanceMeters = Math.round(haversineMeters(latitude, longitude, project.latitude, project.longitude));
            const baseRadius = project.radius && project.radius > 0 ? project.radius : defaultRadiusM;
            const effectiveRadiusMeters = baseRadius + buffer;
            return { project, distanceMeters, effectiveRadiusMeters };
        })
        .sort((a, b) => a.distanceMeters - b.distanceMeters || a.project.id - b.project.id);

    const matches = measured.filter((entry) => entry.distanceMeters <= entry.effectiveRadiusMeters);
    if (matches.length === 1) {
        return { outcome: 'matched_one', match: matches[0], matches: [matches[0]], accuracyMeters };
    }
    if (matches.length >= 2) {
        return { outcome: 'ambiguous', matches, accuracyMeters };
    }

    const nearest = measured[0]
        ? { project: measured[0].project, distanceMeters: measured[0].distanceMeters }
        : null;
    return { outcome: 'off_site', matches: [], nearest, accuracyMeters };
}

let lastObservedPublicBaseUrl: string | null = null;

function isLocalhostUrl(url: string): boolean {
    return /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(url.trim());
}

/**
 * Remember the latest public (non-localhost) origin observed on an incoming webhook/request
 * so admin actions triggered from localhost (e.g. "Request GPS Check") still emit clickable
 * public HTTPS links in WhatsApp.
 */
export function rememberPublicBaseUrl(url?: string | null): void {
    const clean = (url ?? '').trim().replace(/\/+$/, '');
    if (!clean || isLocalhostUrl(clean)) return;
    if (/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(clean)) {
        lastObservedPublicBaseUrl = clean;
    }
}

export function buildLocationCheckUrl(token: string, fallbackBaseUrl?: string): string {
    const envBase = (
        process.env.FRONTEND_URL
        || process.env.PUBLIC_URL
        || process.env.APP_URL
        || ''
    ).trim().replace(/\/+$/, '');

    const cleanFallback = (fallbackBaseUrl ?? '').trim().replace(/\/+$/, '');
    if (cleanFallback) rememberPublicBaseUrl(cleanFallback);

    const rawBase = envBase
        || (cleanFallback && !isLocalhostUrl(cleanFallback) ? cleanFallback : '')
        || lastObservedPublicBaseUrl
        || cleanFallback
        || 'http://localhost:5173';
    return `${rawBase}/loc/${token}`;
}

export function formatLocationPromptLine(params: {
    mode: LocationCheckMode;
    url: string;
    language: 'en' | 'es';
}): string {
    if (params.mode === 'picker') {
        return params.language === 'es'
            ? `O 📍 toca aquí para elegir por ubicación: ${params.url}`
            : `Or 📍 tap here to pick by location: ${params.url}`;
    }
    return params.language === 'es'
        ? `📍 Opcional — toca para confirmar que estás en obra: ${params.url}`
        : `📍 Optional — tap to confirm you're on site: ${params.url}`;
}

export function formatDistanceLabel(meters: number | null | undefined): string {
    if (meters === null || meters === undefined || !Number.isFinite(meters)) return '';
    if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters)}m`;
}

/**
 * Honest audit label for CO Packets, Work Logs, and Daily Reports.
 * Always distinguishes direct device checks from carried-forward prior job checks.
 */
export function formatLocationAuditLabel(record: {
    location_status?: string | null;
    location_source?: string | null;
    location_distance_m?: number | null;
    location_captured_at?: string | Date | null;
    location_inherited_from_bucket_id?: number | null;
    location_override_by_name?: string | null;
    location_override_note?: string | null;
}): string {
    const status = record.location_status || 'not_confirmed';
    const captured = record.location_captured_at
        ? new Date(record.location_captured_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
        : '';
    const dist = formatDistanceLabel(record.location_distance_m);

    if (record.location_source === 'manual_override') {
        const by = record.location_override_by_name ? ` by ${record.location_override_by_name}` : '';
        const note = record.location_override_note ? ` — ${record.location_override_note}` : '';
        if (status === 'confirmed') {
            return `Manually verified on-site${by}${captured ? ` at ${captured}` : ''}${note}`;
        }
        if (status === 'off_site') {
            return `Manually marked off-site${by}${captured ? ` at ${captured}` : ''}${note}`;
        }
    }

    if (status === 'confirmed') {
        if (record.location_source === 'inherited') {
            const origin = record.location_inherited_from_bucket_id
                ? ` (from #${record.location_inherited_from_bucket_id})`
                : '';
            return `Prior job site check${captured ? ` at ${captured}` : ''}${origin}`;
        }
        return `Device location checked${captured ? ` at ${captured}` : ''}${dist ? ` (${dist} from site)` : ''}`;
    }
    if (status === 'off_site') {
        return `Device reported off-site${captured ? ` at ${captured}` : ''}${dist ? ` (${dist} away)` : ''}`;
    }
    return 'Location not confirmed';
}

export async function mintLocationCheckToken(
    sql: Sql | TransactionSql,
    params: {
        nodeId: number;
        memberId: number;
        bucketId: number;
        mode: LocationCheckMode;
        expectedProjectId: number | null;
        expectedTicketRevision: number | null;
        publicBaseUrl?: string;
        now?: Date;
    },
): Promise<{ token: string; url: string; expiresAt: string } | null> {
    try {
        const [tbl] = await sql<{ available: boolean }[]>`
            SELECT to_regclass('public.location_check_tokens') IS NOT NULL AS available
        `;
        if (!tbl?.available) return null;

        const now = params.now ?? new Date();
        const expiresAt = new Date(now.getTime() + LOCATION_TOKEN_TTL_MS).toISOString();
        const token = randomBytes(12).toString('base64url');
        await sql`
            INSERT INTO location_check_tokens (
                token, node_id, member_id, bucket_id, mode,
                expected_project_id, expected_ticket_revision, expires_at
            )
            VALUES (
                ${token}, ${params.nodeId}, ${params.memberId}, ${params.bucketId}, ${params.mode},
                ${params.expectedProjectId}, ${params.expectedTicketRevision}, ${expiresAt}::timestamptz
            )
        `;
        return { token, url: buildLocationCheckUrl(token, params.publicBaseUrl), expiresAt };
    } catch (err) {
        console.warn('[LocationCheck] Failed to mint token:', err);
        return null;
    }
}

/**
 * Retention sweep: purge raw latitude/longitude from buckets older than each node's
 * configured `location_retention_days` while preserving audit status, source, distance, and timestamp.
 */
export async function purgeExpiredRawCoordinates(sql: Sql, now = new Date()): Promise<number> {
    try {
        const [tbl] = await sql<{ available: boolean }[]>`
            SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'nodes' AND column_name = 'location_retention_days'
            ) AS available
        `;
        if (!tbl?.available) return 0;

        const res = await sql`
            UPDATE buckets b
            SET latitude = NULL,
                longitude = NULL
            FROM nodes n
            WHERE b.node_id = n.id
              AND (b.latitude IS NOT NULL OR b.longitude IS NOT NULL)
              AND COALESCE(b.location_captured_at, b.created_at) < (${now}::timestamptz - make_interval(days => GREATEST(1, COALESCE(n.location_retention_days, 90))))
        `;
        return res.count ?? 0;
    } catch (err) {
        console.warn('[LocationCheck] Raw coordinate retention purge skipped:', err);
        return 0;
    }
}

export function parseLocationConsentCommand(text: string): 'opt_in' | 'opt_out' | null {
    const clean = text.trim().toLowerCase().replace(/[.!?]+$/g, '');
    if (/^(?:location\s+on|gps\s+on|ubicaci[oó]n\s+on|activar\s+ubicaci[oó]n|enable\s+location)$/.test(clean)) {
        return 'opt_in';
    }
    if (/^(?:location\s+off|gps\s+off|ubicaci[oó]n\s+off|desactivar\s+ubicaci[oó]n|disable\s+location|stop\s+location)$/.test(clean)) {
        return 'opt_out';
    }
    return null;
}
