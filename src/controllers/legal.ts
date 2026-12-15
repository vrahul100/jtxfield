import type { Context } from 'hono';
import {
    CURRENT_LICENSE_VERSION,
    CURRENT_PRIVACY_VERSION,
    CURRENT_TERMS_VERSION,
    LEGAL_EFFECTIVE_DATE,
} from '../services/legal.js';

/**
 * GET /api/legal/current
 * Returns active legal document versions and effective date (public).
 */
export function getCurrentLegalMetadata(c: Context) {
    return c.json({
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        licenseVersion: CURRENT_LICENSE_VERSION,
        effectiveDate: LEGAL_EFFECTIVE_DATE,
    });
}
