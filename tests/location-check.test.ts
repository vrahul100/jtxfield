import { describe, expect, it } from 'vitest';
import {
    DEFAULT_GEOFENCE_RADIUS_M,
    MAX_ACCURACY_BUFFER_M,
    MAX_RELIABLE_ACCURACY_M,
    evaluateConfirmLocation,
    evaluatePickerLocation,
    formatLocationAuditLabel,
    formatLocationPromptLine,
    haversineMeters,
    parseLocationConsentCommand,
    rememberPublicBaseUrl,
    buildLocationCheckUrl,
    type GeofenceProject,
} from '../src/services/locationCheck.js';

const SITE_A: GeofenceProject = {
    id: 1,
    name: 'Westside Mall Expansion',
    latitude: 30.2672,
    longitude: -97.7431,
    radius: 250,
};

// ~1000m north of SITE_A
const SITE_B: GeofenceProject = {
    id: 2,
    name: 'Residential Complex Phase 2',
    latitude: 30.2762,
    longitude: -97.7431,
    radius: 250,
};

// Overlapping with SITE_A (~180m east)
const SITE_A_ADJACENT: GeofenceProject = {
    id: 3,
    name: 'Westside Parking Deck',
    latitude: 30.2672,
    longitude: -97.7412,
    radius: 250,
};

describe('GPS Site Check geofence evaluation & helpers', () => {
    it('computes accurate Haversine distances', () => {
        expect(haversineMeters(30.2672, -97.7431, 30.2672, -97.7431)).toBe(0);
        const north1km = haversineMeters(30.2672, -97.7431, 30.2762, -97.7431);
        expect(north1km).toBeGreaterThan(990);
        expect(north1km).toBeLessThan(1010);
    });

    it('confirms when inside geofence with reliable GPS accuracy', () => {
        const res = evaluateConfirmLocation({
            latitude: 30.2675,
            longitude: -97.7431,
            accuracyMeters: 20,
            project: SITE_A,
        });
        expect(res.status).toBe('confirmed');
        expect(res.distanceMeters).toBeLessThan(60);
    });

    it('caps accuracy buffer at 50m and rejects weak fixes (>150m) as inconclusive', () => {
        // ~330m away with 400m accuracy MUST NOT confirm (would have passed under uncapped buffer)
        const weakFix = evaluateConfirmLocation({
            latitude: 30.2702,
            longitude: -97.7431,
            accuracyMeters: 400,
            project: SITE_A,
        });
        expect(MAX_RELIABLE_ACCURACY_M).toBe(150);
        expect(MAX_ACCURACY_BUFFER_M).toBe(50);
        expect(weakFix.status).toBe('not_confirmed');
        expect(weakFix.reason).toBe('low_gps_accuracy');

        // ~330m away with 120m accuracy: buffer is capped at 50m -> effective radius 300m -> off_site
        const cappedFix = evaluateConfirmLocation({
            latitude: 30.2702,
            longitude: -97.7431,
            accuracyMeters: 120,
            project: SITE_A,
        });
        expect(cappedFix.distanceMeters).toBeGreaterThan(300);
        expect(cappedFix.status).toBe('off_site');

        // ~285m away with 100m accuracy: buffer capped at 50m -> effective radius 300m -> confirmed
        const edgePass = evaluateConfirmLocation({
            latitude: 30.26975,
            longitude: -97.7431,
            accuracyMeters: 100,
            project: SITE_A,
        });
        expect(edgePass.distanceMeters).toBeGreaterThan(250);
        expect(edgePass.distanceMeters).toBeLessThanOrEqual(300);
        expect(edgePass.status).toBe('confirmed');
    });

    it('returns not_confirmed when project has no geofence coordinates', () => {
        const res = evaluateConfirmLocation({
            latitude: 30.2672,
            longitude: -97.7431,
            accuracyMeters: 15,
            project: { id: 9, name: 'No Coords', latitude: null, longitude: null, radius: DEFAULT_GEOFENCE_RADIUS_M },
        });
        expect(res.status).toBe('not_confirmed');
        expect(res.reason).toBe('no_project_geofence');
    });

    it('picker mode matches a single site cleanly, never guesses on overlapping sites, and rejects weak fixes', () => {
        // Clean single match
        const one = evaluatePickerLocation({
            latitude: 30.2761,
            longitude: -97.7431,
            accuracyMeters: 18,
            projects: [SITE_A, SITE_B],
        });
        expect(one.outcome).toBe('matched_one');
        if (one.outcome === 'matched_one') {
            expect(one.match.project.id).toBe(SITE_B.id);
        }

        // Overlapping geofences: midpoint between SITE_A and SITE_A_ADJACENT matches both
        const overlap = evaluatePickerLocation({
            latitude: 30.2672,
            longitude: -97.7421,
            accuracyMeters: 15,
            projects: [SITE_A, SITE_A_ADJACENT, SITE_B],
        });
        expect(overlap.outcome).toBe('ambiguous');
        if (overlap.outcome === 'ambiguous') {
            expect(overlap.matches.map((m) => m.project.id).sort()).toEqual([1, 3]);
        }

        // Weak fix (>150m) in picker mode -> low_accuracy
        const weak = evaluatePickerLocation({
            latitude: 30.2672,
            longitude: -97.7431,
            accuracyMeters: 220,
            projects: [SITE_A, SITE_B],
        });
        expect(weak.outcome).toBe('low_accuracy');

        // Far away -> off_site with nearest distance reported
        const far = evaluatePickerLocation({
            latitude: 30.3000,
            longitude: -97.7431,
            accuracyMeters: 20,
            projects: [SITE_A, SITE_B],
        });
        expect(far.outcome).toBe('off_site');
        if (far.outcome === 'off_site') {
            expect(far.nearest?.project.id).toBe(SITE_B.id);
            expect(far.nearest?.distanceMeters).toBeGreaterThan(2000);
        }
    });

    it('formats honest audit labels distinguishing direct checks from carried-forward checks', () => {
        const direct = formatLocationAuditLabel({
            location_status: 'confirmed',
            location_source: 'direct',
            location_distance_m: 42,
            location_captured_at: '2026-12-13T14:00:00Z',
        });
        expect(direct).toContain('Device location checked');
        expect(direct).toContain('42m from site');

        const inherited = formatLocationAuditLabel({
            location_status: 'confirmed',
            location_source: 'inherited',
            location_inherited_from_bucket_id: 12,
            location_captured_at: '2026-12-13T14:00:00Z',
        });
        expect(inherited).toContain('Prior job site check');
        expect(inherited).toContain('from #12');
        expect(inherited).not.toContain('Device location checked');

        const offSite = formatLocationAuditLabel({
            location_status: 'off_site',
            location_source: 'direct',
            location_distance_m: 1500,
            location_captured_at: '2026-12-13T14:00:00Z',
        });
        expect(offSite).toContain('Device reported off-site');
        expect(offSite).toContain('1.5 km away');

        expect(formatLocationAuditLabel({ location_status: 'not_confirmed' })).toBe('Location not confirmed');

        const manual = formatLocationAuditLabel({
            location_status: 'confirmed',
            location_source: 'manual_override',
            location_override_by_name: 'Sarah Williams',
            location_override_note: 'Basement no GPS signal',
            location_captured_at: '2026-12-13T14:00:00Z',
        });
        expect(manual).toContain('Manually verified on-site by Sarah Williams');
        expect(manual).toContain('Basement no GPS signal');
        expect(manual).not.toContain('Device location checked');
    });

    it('parses EN and ES consent opt-in/opt-out commands and formats bilingual prompts', () => {
        expect(parseLocationConsentCommand('LOCATION ON')).toBe('opt_in');
        expect(parseLocationConsentCommand('ubicacion on')).toBe('opt_in');
        expect(parseLocationConsentCommand('Ubicación on!')).toBe('opt_in');
        expect(parseLocationConsentCommand('LOCATION OFF')).toBe('opt_out');
        expect(parseLocationConsentCommand('desactivar ubicación')).toBe('opt_out');
        expect(parseLocationConsentCommand('4 hours drywall')).toBeNull();

        expect(formatLocationPromptLine({ mode: 'picker', url: 'https://app.test/loc/abc', language: 'en' }))
            .toContain('pick by location: https://app.test/loc/abc');
        expect(formatLocationPromptLine({ mode: 'confirm', url: 'https://app.test/loc/xyz', language: 'es' }))
            .toContain('confirmar que estás en obra: https://app.test/loc/xyz');
    });

    it('prefers remembered public webhook origin over localhost when env URLs are unset', () => {
        const prevFront = process.env.FRONTEND_URL;
        const prevPub = process.env.PUBLIC_URL;
        const prevApp = process.env.APP_URL;
        try {
            delete process.env.FRONTEND_URL;
            delete process.env.PUBLIC_URL;
            delete process.env.APP_URL;
            rememberPublicBaseUrl('https://demo.ngrok-free.dev');
            expect(buildLocationCheckUrl('tok123', 'http://localhost:3000')).toBe('https://demo.ngrok-free.dev/loc/tok123');
        } finally {
            if (prevFront !== undefined) process.env.FRONTEND_URL = prevFront;
            if (prevPub !== undefined) process.env.PUBLIC_URL = prevPub;
            if (prevApp !== undefined) process.env.APP_URL = prevApp;
        }
    });
});
