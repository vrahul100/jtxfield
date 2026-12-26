import { getProjectCoordination } from './controllers/projectCoordination.js'
import { getCrewOverview } from './controllers/crewOverview.js'
import { getSiteGoals, getSiteGoalRevisions, postSiteGoal, patchSiteGoal } from './controllers/siteGoals.js'
import { getDispatcherMessages, postDispatcherChat } from './controllers/dispatcherChat.js'
import { initHarnessScheduler, runHarnessTickFromSql } from './harness/runtime.js'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { Sql } from 'postgres'
import { serveStatic } from '@hono/node-server/serve-static'
import fs from 'fs'
import path from 'path'
import { handleTwilioWebhook } from './controllers/webhook.js'
import { handleTwilioStatus } from './controllers/twilioStatus.js'
import { TWILIO_STATUS_PATH } from './harness/channels.js'
import { login, logout, checkSession, acceptTerms, signup } from './controllers/auth.js'
import {
    createOfficeInvite,
    listOfficeInvites,
    revokeOfficeInvite,
    getOfficeInviteInfo,
    acceptOfficeInvite,
} from './controllers/invites.js'
import { getCurrentLegalMetadata } from './controllers/legal.js'
import { getWorklog, getWorklogById, approveBucket, updateBucket, rejectBucket } from './controllers/worklog.js'
import { getMembers, approveMember, inviteMember, updateMember, deleteMember, resendConfirmation } from './controllers/members.js'
import { updateSiteForeman, getProjects, createProject, updateProject, deleteProject, getProjectSummary, getProjectTimeline, generateProjectDailyRollup } from './controllers/projects.js'
import { getNodes, createNode, updateNode, deleteNode, getGpsSettings, updateGpsSettings, getPricingSettings, updatePricingSettings } from './controllers/nodes.js'
import { getUsersList, createNewUser, updateUserInfo, deleteUser } from './controllers/users.js'
import { getSummaryReport, getHeaderStats } from './controllers/reports.js'
import { getTransactions, updateTransaction } from './controllers/transactions.js'
import { submitIntegrationInterest } from './controllers/integrations.js'
import { getCOPackets, createCOPacket, generateCOPacketPDF } from './controllers/copackets.js'
import { getTimesheets, getTimesheetDetails, approveTimesheet, exportTimesheetsCSV } from './controllers/timesheets.js'
import { getRateCards, upsertRateCard, deleteRateCard, updateBaseRate } from './controllers/rateCards.js'
import {
    getLocationCheckInfo,
    submitLocationCheck,
    overrideBucketLocation,
    requestBucketLocationCheck,
} from './controllers/locationCheck.js'
import {
    getCostSummary,
    getCostConversations,
    getConversationCostDetail,
    getProviderRates,
    updateProviderRate,
    triggerTwilioReconcile,
} from './controllers/costs.js'
import { requireAuth, requireOM, requireSU } from './middleware/auth.js'

export const createApp = (sql: Sql) => {
    const app = new Hono()

    if (process.env.NODE_ENV !== 'test') {
        if (process.env.HARNESS_SCHEDULER_ENABLED === 'true' && process.env.VERCEL !== '1') {
            initHarnessScheduler(sql);
        }
    }

    // Global Request Logger
    app.use('*', async (c, next) => {
        const start = Date.now();
        const requestPath = c.req.path.replace(/(\/invites?\/)[^/]+/, '$1[redacted]');
        console.log(`[Request] Incoming: ${c.req.method} ${requestPath}`);
        await next();
        console.log(`[Request] Completed: ${c.req.method} ${requestPath} in ${Date.now() - start}ms`);
    })

    // Health Check (No DB)
    app.get('/api/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }))

    // 0. STATIC FILES (for test fixtures)
    // Only serve in development/test and if directory exists
    if (process.env.NODE_ENV !== 'production') {
        const fixturesPath = './tests/fixtures';
        if (fs.existsSync(fixturesPath)) {
            app.get('/test-fixtures/*', serveStatic({
                root: fixturesPath,
                rewriteRequestPath: (path) => path.replace(/^\/test-fixtures/, '')
            }))
        }
    }

    // 1. TWILIO WEBHOOK (public)
    app.post('/twhook', (c) => handleTwilioWebhook(c, sql))
    app.post(TWILIO_STATUS_PATH, (c) => handleTwilioStatus(c, sql))

    // 1b. ONE-TAP GPS SITE CHECK (opaque 128-bit single-use token, no login required)
    app.get('/api/loc/:token', (c) => getLocationCheckInfo(c, sql))
    app.post('/api/loc/:token', (c) => submitLocationCheck(c, sql))

    // 1c. PUBLIC LEGAL METADATA
    app.get('/api/legal/current', (c) => getCurrentLegalMetadata(c))

    // 2. AUTH API (public + authenticated terms acceptance)
    app.post('/api/auth/signup', (c) => signup(c, sql))
    app.post('/api/auth/login', (c) => login(c, sql))
    app.post('/api/auth/logout', (c) => logout(c, sql))
    app.get('/api/auth/session', (c) => checkSession(c, sql))
    app.post('/api/auth/accept-terms', requireAuth(sql), (c) => acceptTerms(c, sql))

    // 2b. OFFICE MANAGER INVITES (admin-managed creation/revocation + public token inspection/accept)
    app.get('/api/invites', requireOM(sql), (c) => listOfficeInvites(c, sql))
    app.post('/api/invites', requireOM(sql), (c) => createOfficeInvite(c, sql))
    app.delete('/api/invites/:id', requireOM(sql), (c) => revokeOfficeInvite(c, sql))
    app.get('/api/invites/:token', (c) => getOfficeInviteInfo(c, sql))
    app.post('/api/invites/:token/accept', (c) => acceptOfficeInvite(c, sql))

    app.get('/api/worklog', requireOM(sql), (c) => getWorklog(c, sql))
    app.get('/api/worklog/:id', requireOM(sql), (c) => getWorklogById(c, sql))
    app.post('/api/worklog/:id/approve', requireOM(sql), (c) => approveBucket(c, sql))
    app.post('/api/worklog/:id/reject', requireOM(sql), (c) => rejectBucket(c, sql))
    app.post('/api/worklog/:id/location-override', requireOM(sql), (c) => overrideBucketLocation(c, sql))
    app.post('/api/worklog/:id/request-location-check', requireOM(sql), (c) => requestBucketLocationCheck(c, sql))
    app.put('/api/worklog/:id', requireOM(sql), (c) => updateBucket(c, sql))

    // 4. MEMBERS API (OM & SU)
    app.get('/api/dispatcher/messages', requireOM(sql), (c) => getDispatcherMessages(c, sql))
    app.post('/api/dispatcher/chat', requireOM(sql), (c) => postDispatcherChat(c, sql))
    app.get('/api/crew/overview', requireOM(sql), (c) => getCrewOverview(c, sql))
    app.get('/api/site-goals', requireOM(sql), (c) => getSiteGoals(c, sql))
    app.get('/api/site-goals/:id/revisions', requireOM(sql), (c) => getSiteGoalRevisions(c, sql))
    app.post('/api/site-goals', requireOM(sql), (c) => postSiteGoal(c, sql))
    app.patch('/api/site-goals/:id', requireOM(sql), (c) => patchSiteGoal(c, sql))
    app.get('/api/members', requireOM(sql), (c) => getMembers(c, sql))
    app.post('/api/members/:id/approve', requireOM(sql), (c) => approveMember(c, sql))
    app.post('/api/members/:id/resend-confirmation', requireOM(sql), (c) => resendConfirmation(c, sql))
    app.post('/api/members', requireOM(sql), (c) => inviteMember(c, sql))
    app.put('/api/members/:id', requireOM(sql), (c) => updateMember(c, sql))
    app.delete('/api/members/:id', requireOM(sql), (c) => deleteMember(c, sql))


    // 5. PROJECTS API (OM & SU)
    app.get('/api/projects', requireOM(sql), (c) => getProjects(c, sql))
    app.post('/api/projects', requireOM(sql), (c) => createProject(c, sql))
    app.put('/api/projects/:id/foreman', requireOM(sql), (c) => updateSiteForeman(c, sql))
    app.get('/api/projects/:id/coordination', requireOM(sql), (c) => getProjectCoordination(c, sql))
    app.get('/api/projects/:id/summary', requireOM(sql), (c) => getProjectSummary(c, sql))
    app.get('/api/projects/:id/timeline', requireOM(sql), (c) => getProjectTimeline(c, sql))
    app.post('/api/projects/:id/daily-summary', requireOM(sql), (c) => generateProjectDailyRollup(c, sql))
    app.put('/api/projects/:id', requireOM(sql), (c) => updateProject(c, sql))
    app.delete('/api/projects/:id', requireOM(sql), (c) => deleteProject(c, sql))

    // 6. TRANSACTIONS API (OM & SU)
    app.get('/api/transactions', requireOM(sql), (c) => getTransactions(c, sql))
    app.put('/api/transactions/:id', requireOM(sql), (c) => updateTransaction(c, sql))

    // 7. NODES API (SU only) & COMPANY GPS SETTINGS (OM & SU)
    app.get('/api/nodes', requireSU(sql), (c) => getNodes(c, sql))
    app.post('/api/nodes', requireSU(sql), (c) => createNode(c, sql))
    app.put('/api/nodes/:id', requireSU(sql), (c) => updateNode(c, sql))
    app.delete('/api/nodes/:id', requireSU(sql), (c) => deleteNode(c, sql))
    app.get('/api/settings/gps', requireOM(sql), (c) => getGpsSettings(c, sql))
    app.put('/api/settings/gps', requireOM(sql), (c) => updateGpsSettings(c, sql))
    app.get('/api/settings/pricing', requireOM(sql), (c) => getPricingSettings(c, sql))
    app.put('/api/settings/pricing', requireOM(sql), (c) => updatePricingSettings(c, sql))

    // 7. USERS API (SU only)
    app.get('/api/users', requireSU(sql), (c) => getUsersList(c, sql))
    app.post('/api/users', requireSU(sql), (c) => createNewUser(c, sql))
    app.put('/api/users/:id', requireSU(sql), (c) => updateUserInfo(c, sql))
    app.delete('/api/users/:id', requireSU(sql), (c) => deleteUser(c, sql))

    // 8. REPORTS API (OM & SU)
    app.get('/api/reports/summary', requireOM(sql), (c) => getSummaryReport(c, sql))
    app.get('/api/reports/header-stats', requireOM(sql), (c) => getHeaderStats(c, sql))

    // 9. INTEGRATIONS API
    app.post('/api/integrations/interest', requireOM(sql), (c) => submitIntegrationInterest(c, sql))

    // 12. CO PACKETS API
    app.get('/api/copackets', requireOM(sql), (c) => getCOPackets(c, sql))
    app.post('/api/copackets', requireOM(sql), (c) => createCOPacket(c, sql))
    app.post('/api/copackets/:id/generate', requireOM(sql), (c) => generateCOPacketPDF(c, sql))

    // 13. TIMESHEETS API
    app.get('/api/timesheets', requireOM(sql), (c) => getTimesheets(c, sql))
    app.get('/api/timesheets/export/csv', requireOM(sql), (c) => exportTimesheetsCSV(c, sql))
    app.get('/api/timesheets/:memberId/details', requireOM(sql), (c) => getTimesheetDetails(c, sql))
    app.post('/api/timesheets/approve', requireOM(sql), (c) => approveTimesheet(c, sql))

    // 14. RATE CARDS API (OM & SU)
    app.get('/api/rate-cards', requireOM(sql), (c) => getRateCards(c, sql))
    app.post('/api/rate-cards', requireOM(sql), (c) => upsertRateCard(c, sql))
    app.delete('/api/rate-cards/:id', requireOM(sql), (c) => deleteRateCard(c, sql))
    app.put('/api/rate-cards/base-rate', requireOM(sql), (c) => updateBaseRate(c, sql))

    // 14b. USAGE & COST ANALYTICS API (SU only — internal COGS & margins)
    app.get('/api/costs/summary', requireSU(sql), (c) => getCostSummary(c, sql))
    app.get('/api/costs/conversations', requireSU(sql), (c) => getCostConversations(c, sql))
    app.get('/api/costs/conversations/:conversationId', requireSU(sql), (c) => getConversationCostDetail(c, sql))
    app.get('/api/costs/rates', requireSU(sql), (c) => getProviderRates(c, sql))
    app.put('/api/costs/rates/:id', requireSU(sql), (c) => updateProviderRate(c, sql))
    app.post('/api/costs/reconcile-twilio', requireSU(sql), (c) => triggerTwilioReconcile(c, sql))

    // 15. CRON TRIGGER API (for external schedulers / tests)
    const runHarnessTickRoute = async (c: Context) => {
        if (!process.env.CRON_SECRET || c.req.header('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
            return c.json({ error: 'Unauthorized' }, 401)
        }
        try {
            const result = await runHarnessTickFromSql(sql)
            return c.json(result)
        } catch (error) {
            console.error('[HarnessTick] Failed', error)
            return c.json({ error: 'Tick failed' }, 500)
        }
    }
    app.get('/api/internal/harness/tick', runHarnessTickRoute)
    app.post('/api/internal/harness/tick', runHarnessTickRoute)

    // 16. LOCAL DEV / SINGLE-TUNNEL SPA SERVING FOR PUBLIC /loc/:token & /legal/* PAGES
    // On Vercel, vercel.json serves frontend/dist directly. Locally (e.g., via ngrok to port 3000),
    // serving frontend/dist here lets workers tap https://<ngrok>/loc/:token or /legal/* directly from WhatsApp.
    if (process.env.VERCEL !== '1') {
        const frontendDist = path.resolve(process.cwd(), 'frontend/dist');
        const serveSpaIndex = (c: Context) => {
            const indexPath = path.join(frontendDist, 'index.html');
            if (!fs.existsSync(indexPath)) {
                return c.text('Frontend build missing. Run: npm run build --prefix frontend', 503);
            }
            return c.html(fs.readFileSync(indexPath, 'utf-8'));
        };
        app.use('/assets/*', serveStatic({ root: './frontend/dist' }));
        app.get('/', (c) => c.html(fs.readFileSync(path.resolve('index.html'), 'utf-8')));
        app.get('/logo.jpg', serveStatic({ root: './frontend/public' }));
        app.get('/jlogo.png', serveStatic({ root: './frontend/public' }));
        app.get('/login', serveSpaIndex);
        app.get('/signup', serveSpaIndex);
        app.get('/crew', serveSpaIndex);
        app.get('/invite/:token', serveSpaIndex);
        app.get('/loc/:token', serveSpaIndex);
        app.get('/legal', serveSpaIndex);
        app.get('/legal/:doc', serveSpaIndex);
    }

    return app
}
