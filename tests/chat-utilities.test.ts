import { describe, expect, it } from 'vitest';
import {
    clampChatContextMessages,
    getExposedToolSchemasForRole,
    listChatTools,
    parseCrewRosterCommand,
    parseHelpCommand,
    parseLanguagePreferenceCommand,
    parseLegalInfoCommand,
    parseSiteDirectoryCommand,
    parseSiteManagementCommand,
    parseTranslateCommand,
    parseWorkerSelfServiceCommand,
} from '../src/services/chatTools/index.js';
import { normalizeTwilioPayload } from '../src/utils/normalize.js';
import { getMediaValidator } from '../src/validators/MediaValidator.js';

describe('Chat Tools Registry & Individual Tool Parsers', () => {
    it('registers every chat tool cleanly with unique IDs, explicit risk tiers, roles, and priority order', () => {
        const tools = listChatTools();
        expect(tools.length).toBe(11);
        const ids = tools.map((t) => t.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (let i = 1; i < tools.length; i++) {
            expect(tools[i].priority).toBeGreaterThanOrEqual(tools[i - 1].priority);
        }
        expect(ids).toEqual([
            'foreman.pending_action',
            'chat.location_consent',
            'chat.legal_info',
            'chat.translate',
            'chat.language_preference',
            'chat.worker_self_service',
            'chat.site_directory',
            'chat.help',
            'foreman.crew_onboarding',
            'foreman.crew_roster',
            'foreman.site_management',
        ]);
        const foremanOnly = tools.filter((t) => t.allowedRoles.length === 1 && t.allowedRoles[0] === 'foreman');
        expect(foremanOnly.map((t) => t.id)).toEqual([
            'foreman.crew_onboarding',
            'foreman.crew_roster',
            'foreman.site_management',
        ]);
    });

    it('parses Track 1 chat utility commands across separated tool modules without hijacking work logs', () => {
        // translate tool (including #ticket translation!)
        expect(parseTranslateCommand('translate #38 to english')).toEqual({ ticketId: 38, targetLanguage: 'en' });
        expect(parseTranslateCommand('traduce #38 al español')).toEqual({ ticketId: 38, targetLanguage: 'es' });
        expect(parseTranslateCommand('translate ticket 38')).toEqual({ ticketId: 38, targetLanguage: 'auto' });
        expect(parseTranslateCommand('translate to english #38')).toEqual({ ticketId: 38, targetLanguage: 'en' });
        expect(parseTranslateCommand('Translate to Spanish')).toEqual({ targetLanguage: 'es' });
        expect(parseTranslateCommand('Traduce al inglés')).toEqual({ targetLanguage: 'en' });
        expect(parseTranslateCommand('Translate')).toEqual({ targetLanguage: 'auto' });
        expect(parseTranslateCommand('Translate to Spanish: Move crew to east gate at 7am')).toEqual({
            targetLanguage: 'es',
            inlineText: 'Move crew to east gate at 7am',
        });
        expect(parseTranslateCommand('en español')).toEqual({ targetLanguage: 'es' });

        // language preference tool
        expect(parseLanguagePreferenceCommand('Speak Spanish')).toEqual({ language: 'es' });
        expect(parseLanguagePreferenceCommand('Habla inglés')).toEqual({ language: 'en' });

        // worker self-service tool
        expect(parseWorkerSelfServiceCommand('My hours')).toEqual({ kind: 'my_hours', period: 'today' });
        expect(parseWorkerSelfServiceCommand('TOTAL HOY')).toEqual({ kind: 'my_hours', period: 'today' });
        expect(parseWorkerSelfServiceCommand('TOTAL')).toEqual({ kind: 'my_hours', period: 'week' });
        expect(parseWorkerSelfServiceCommand('My hours this week')).toEqual({ kind: 'my_hours', period: 'week' });
        expect(parseWorkerSelfServiceCommand('Mis horas esta semana')).toEqual({ kind: 'my_hours', period: 'week' });
        expect(parseWorkerSelfServiceCommand('My tickets')).toEqual({ kind: 'my_tickets' });
        expect(parseWorkerSelfServiceCommand('Show #37')).toEqual({ kind: 'show_ticket', ticketId: 37 });
        expect(parseWorkerSelfServiceCommand('ver #12')).toEqual({ kind: 'show_ticket', ticketId: 12 });

        // site directory tool
        expect(parseSiteDirectoryCommand('My sites')).toEqual({ kind: 'list_sites' });
        expect(parseSiteDirectoryCommand('Address for Westside')).toEqual({ kind: 'site_address', query: 'Westside' });
        expect(parseSiteDirectoryCommand('Dirección de Oakridge')).toEqual({ kind: 'site_address', query: 'Oakridge' });
        expect(parseSiteDirectoryCommand('LOCATION ON')).toBeNull();
        expect(parseSiteDirectoryCommand('LOCATION OFF')).toBeNull();

        // help tool
        expect(parseHelpCommand('Help')).toBe(true);
        expect(parseHelpCommand('Ayuda')).toBe(true);

        // legal info tool
        expect(parseLegalInfoCommand('terms')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('Términos!')).toEqual({ topic: 'terms' });
        expect(parseLegalInfoCommand('privacy policy')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('Política de Privacidad')).toEqual({ topic: 'privacy' });
        expect(parseLegalInfoCommand('licencia')).toEqual({ topic: 'license' });
        expect(parseLegalInfoCommand('legal info')).toEqual({ topic: 'all' });
        expect(parseLegalInfoCommand('#12 terms agreed with client')).toBeNull();

        // Work logs must NOT match any utility parser
        for (const workLog of ['4 hours electrical work', 'Electric work 5 h', '1', 'UNDO']) {
            expect(parseTranslateCommand(workLog)).toBeNull();
            expect(parseLanguagePreferenceCommand(workLog)).toBeNull();
            expect(parseLegalInfoCommand(workLog)).toBeNull();
            expect(parseWorkerSelfServiceCommand(workLog)).toBeNull();
            expect(parseSiteDirectoryCommand(workLog)).toBeNull();
            expect(parseHelpCommand(workLog)).toBeNull();
        }
    });

    it('parses Track 2 foreman crew roster & site management commands without intercepting ticket moves', () => {
        // siteManagement tool
        expect(parseSiteManagementCommand('New site: Oakridge Plaza, 1200 Main St, Austin TX')).toEqual({
            kind: 'create_site',
            name: 'Oakridge Plaza',
            address: '1200 Main St, Austin TX',
        });
        expect(parseSiteManagementCommand('Nueva obra: Parque Norte')).toEqual({
            kind: 'create_site',
            name: 'Parque Norte',
        });
        expect(parseSiteManagementCommand('Update address for Oakridge: 500 Congress Ave')).toEqual({
            kind: 'update_site_address',
            siteQuery: 'Oakridge',
            address: '500 Congress Ave',
        });
        expect(parseSiteManagementCommand('Set Oakridge radius 350m')).toEqual({
            kind: 'update_site_radius',
            siteQuery: 'Oakridge',
            radiusMeters: 350,
        });
        expect(parseSiteManagementCommand('Add alias for Oakridge: oak, plaza')).toEqual({
            kind: 'add_site_aliases',
            siteQuery: 'Oakridge',
            aliases: ['oak', 'plaza'],
        });
        expect(parseSiteManagementCommand('Set pin for Oakridge')).toEqual({
            kind: 'arm_site_pin',
            siteQuery: 'Oakridge',
        });
        expect(parseSiteManagementCommand('Close site Oakridge Plaza')).toEqual({
            kind: 'close_site',
            siteQuery: 'Oakridge Plaza',
        });

        // crewRoster tool
        expect(parseCrewRosterCommand('Move Carlos to Oakridge')).toEqual({
            kind: 'move_worker',
            workerName: 'Carlos',
            toSite: 'Oakridge',
        });
        expect(parseCrewRosterCommand('Move everyone from Westside to Oakridge')).toEqual({
            kind: 'move_all_crew',
            fromSite: 'Westside',
            toSite: 'Oakridge',
        });
        expect(parseCrewRosterCommand('Remove Carlos Ruiz')).toEqual({
            kind: 'deactivate_worker',
            workerName: 'Carlos Ruiz',
        });

        // Must NOT intercept ticket-level commands or normal work logs
        expect(parseCrewRosterCommand('Move #21 to Westside')).toBeNull();
        expect(parseCrewRosterCommand('Move ticket 21 to Westside')).toBeNull();
        expect(parseSiteManagementCommand('Move #21 to Westside')).toBeNull();
        expect(parseCrewRosterCommand('4 hours framing at Westside')).toBeNull();
    });

    it('normalizes and validates native WhatsApp Location Pins with empty body and zero media', async () => {
        const payload = {
            From: 'whatsapp:+15551234567',
            Body: '',
            NumMedia: '0',
            MessageSid: 'SM_LOC_PIN_1',
            Latitude: '30.2672',
            Longitude: '-97.7431',
            Address: '100 Congress Ave, Austin, TX',
            Label: 'Oakridge Plaza',
        };
        const normalized = normalizeTwilioPayload(payload);
        expect(normalized.location).toEqual({
            latitude: 30.2672,
            longitude: -97.7431,
            address: '100 Congress Ave, Austin, TX',
            label: 'Oakridge Plaza',
        });

        const validator = getMediaValidator();
        expect(validator.quickValidate(payload).valid).toBe(true);
        expect((await validator.validate(payload)).valid).toBe(true);
    });

    it('clamps chat context message dial cleanly (0..30) and strictly filters LLM tool schemas by role', () => {
        expect(clampChatContextMessages(undefined)).toBe(8);
        expect(clampChatContextMessages(0)).toBe(0);
        expect(clampChatContextMessages(-5)).toBe(0);
        expect(clampChatContextMessages('12')).toBe(12);
        expect(clampChatContextMessages(99)).toBe(30);

        const workerNames = getExposedToolSchemasForRole('worker').map((t) => t.function.name);
        const foremanNames = getExposedToolSchemasForRole('foreman').map((t) => t.function.name);

        expect(workerNames).toContain('translate_ticket');
        expect(workerNames).toContain('get_ticket_details');
        expect(workerNames).not.toContain('onboard_crew_member');
        expect(workerNames).not.toContain('move_crew_member');
        expect(workerNames).not.toContain('create_site');
        expect(workerNames).not.toContain('request_remove_worker');
        expect(workerNames).not.toContain('request_close_site');

        expect(foremanNames).toContain('onboard_crew_member');
        expect(foremanNames).toContain('move_crew_member');
        expect(foremanNames).toContain('create_site');
        expect(foremanNames).toContain('request_remove_worker');
        expect(foremanNames).toContain('request_close_site');
    });
});
