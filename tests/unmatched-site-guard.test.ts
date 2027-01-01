import { describe, expect, it } from 'vitest';
import { extractUnmatchedExplicitSiteMention } from '../src/harness/crew.js';

describe('extractUnmatchedExplicitSiteMention', () => {
    it('extracts explicit project/site phrases (EN & ES)', () => {
        expect(extractUnmatchedExplicitSiteMention('5 hours electrical work at City Mall project.')).toBe('City Mall');
        expect(extractUnmatchedExplicitSiteMention('3 horas concreto en el proyecto Oak Plaza')).toBe('Oak Plaza');
        expect(extractUnmatchedExplicitSiteMention('2h framing at Westside site')).toBe('Westside');
        expect(extractUnmatchedExplicitSiteMention('4h plumbing en la obra Sunset Towers')).toBe('Sunset Towers');
        expect(extractUnmatchedExplicitSiteMention('5 hours electrical work at City Mall')).toBe('City Mall');
    });

    it('ignores generic work locations, times, and bare descriptions', () => {
        expect(extractUnmatchedExplicitSiteMention('3 hours pouring concrete')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('2 hours at noon')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('4 hours on the slab')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('3 hours working at home')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('2 horas en el techo')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('3 horas en la losa')).toBeNull();
        expect(extractUnmatchedExplicitSiteMention('4 hours at the north wall')).toBeNull();
    });
});
