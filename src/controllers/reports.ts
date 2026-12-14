import { Context } from 'hono';
import { Sql } from 'postgres';
import { User } from '../services/auth.js';

interface ProjectSummary {
    project_id: number;
    project_name: string;
    total_hours: number;
    member_count: number;
    transaction_count: number;
}

interface MemberSummary {
    member_id: number;
    member_name: string;
    member_phone: string;
    total_hours: number;
    project_count: number;
    transaction_count: number;
}

/**
 * GET /api/reports/summary
 * Get aggregated labor summary by project and member
 */
export async function getSummaryReport(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const startDate = c.req.query('startDate');
        const endDate = c.req.query('endDate');

        console.log('[Reports] Fetching summary for user:', user.email, 'role:', user.role);
        console.log('[Reports] Date range:', startDate, 'to', endDate);

        // Build node filter for OM users
        let nodeFilter = '';
        if (user.role === 'OM') {
            nodeFilter = `AND t.company_id = ${user.nodeId}`;
        }

        // Build WHERE clause for date filtering
        let dateWhere = '';
        if (startDate && endDate) {
            dateWhere = `AND t.created_at::date >= '${startDate}' AND t.created_at::date <= '${endDate}'`;
        }

        // Get summary by project
        const byProject = await sql.unsafe<ProjectSummary[]>(`
            SELECT 
                COALESCE(p.id, 0) as project_id,
                COALESCE(p.name, 'Unassigned') as project_name,
                COALESCE(SUM(t.time), 0)::float as total_hours,
                COUNT(DISTINCT t.user_id)::int as member_count,
                COUNT(t.id)::int as transaction_count
            FROM txns t
            LEFT JOIN projects p ON t.project_id = p.id
            WHERE 1=1 ${nodeFilter} ${dateWhere}
            GROUP BY p.id, p.name
            ORDER BY total_hours DESC
        `);

        console.log('[Reports] By project results:', byProject.length, 'projects');

        // Get summary by member
        const byMember = await sql.unsafe<MemberSummary[]>(`
            SELECT 
                m.id as member_id,
                m.full_name as member_name,
                m.phone_number as member_phone,
                COALESCE(SUM(t.time), 0)::float as total_hours,
                COUNT(DISTINCT t.project_id)::int as project_count,
                COUNT(t.id)::int as transaction_count
            FROM members m
            INNER JOIN txns t ON t.user_id = m.id
            WHERE 1=1 ${nodeFilter} ${dateWhere}
            ${user.role === 'OM' ? `AND m.company_id = ${user.nodeId}` : ''}
            GROUP BY m.id, m.full_name, m.phone_number
            HAVING COUNT(t.id) > 0
            ORDER BY total_hours DESC
        `);

        console.log('[Reports] By member results:', byMember.length, 'members');

        // Calculate overall stats
        const totalHours = byMember.reduce((sum, m) => sum + m.total_hours, 0);
        const activeProjects = byProject.length;
        const activeMembers = byMember.length;

        // Honest site-verification breakdown (direct vs carried-forward vs off-site vs not confirmed)
        const bucketNodeFilter = user.role === 'OM' ? `AND b.node_id = ${user.nodeId}` : '';
        const bucketDateWhere = startDate && endDate
            ? `AND b.created_at::date >= '${startDate}' AND b.created_at::date <= '${endDate}'`
            : '';
        let siteChecks = { directConfirmed: 0, carriedForward: 0, manualVerified: 0, offSite: 0, notConfirmed: 0 };
        try {
            const [locRow] = await sql.unsafe<{
                direct_confirmed: number;
                carried_forward: number;
                manual_verified: number;
                off_site: number;
                not_confirmed: number;
            }[]>(`
                SELECT
                    COUNT(*) FILTER (WHERE b.location_status = 'confirmed' AND COALESCE(b.location_source, 'direct') = 'direct')::int AS direct_confirmed,
                    COUNT(*) FILTER (WHERE b.location_status = 'confirmed' AND b.location_source = 'inherited')::int AS carried_forward,
                    COUNT(*) FILTER (WHERE b.location_status = 'confirmed' AND b.location_source = 'manual_override')::int AS manual_verified,
                    COUNT(*) FILTER (WHERE b.location_status = 'off_site')::int AS off_site,
                    COUNT(*) FILTER (WHERE COALESCE(b.location_status, 'not_confirmed') = 'not_confirmed')::int AS not_confirmed
                FROM buckets b
                WHERE b.status NOT IN ('rejected', 'cancelled') ${bucketNodeFilter} ${bucketDateWhere}
            `);
            if (locRow) {
                siteChecks = {
                    directConfirmed: locRow.direct_confirmed || 0,
                    carriedForward: locRow.carried_forward || 0,
                    manualVerified: locRow.manual_verified || 0,
                    offSite: locRow.off_site || 0,
                    notConfirmed: locRow.not_confirmed || 0,
                };
            }
        } catch {
            // Non-fatal if migration 0010 is not yet applied
        }

        console.log('[Reports] Summary stats:', { totalHours, activeProjects, activeMembers, siteChecks });

        return c.json({
            summary: {
                totalHours,
                activeProjects,
                activeMembers,
                siteChecks,
            },
            byProject,
            byMember,
        });
    } catch (error: any) {
        console.error('[Reports] Summary error:', error);
        return c.json({ error: 'Failed to fetch summary report' }, 500);
    }
}

/**
 * GET /api/reports/header-stats
 * Get header stats (e.g. running billable $ for current week)
 */
export async function getHeaderStats(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        
        const scope = user.role === 'OM';
        const result = await sql`
            SELECT COALESCE(SUM(t.time * n.default_hourly_rate), 0)::float as weekly_billable
            FROM txns t
            JOIN nodes n ON t.company_id = n.id
            WHERE t.created_at >= date_trunc('week', CURRENT_DATE)
            ${scope ? sql`AND t.company_id = ${user.nodeId}` : sql``}
        `;

        const [tickets] = await sql`
            SELECT COUNT(*)::int AS count
            FROM buckets b
            WHERE (b.is_flagged = true OR b.status IN ('flagged', 'pending_review'))
            ${scope ? sql`AND b.node_id = ${user.nodeId}` : sql``}
        `;

        const [members] = await sql`
            SELECT COUNT(*)::int AS count
            FROM members m
            WHERE m.status = 'pending'
            ${scope ? sql`AND (m.company_id = ${user.nodeId} OR m.pending_node_id = ${user.nodeId})` : sql``}
        `;

        let blockedGoals = 0;
        const [schema] = await sql`SELECT to_regclass('public.coordination_goals') IS NOT NULL AS available`;
        if (schema?.available) {
            const [goals] = await sql`
                SELECT COUNT(*)::int AS count
                FROM coordination_goals g
                WHERE g.status = 'blocked'
                ${scope ? sql`AND g.node_id = ${user.nodeId}` : sql``}
            `;
            blockedGoals = goals?.count || 0;
        }

        return c.json({
            weeklyBillable: result[0]?.weekly_billable || 0,
            unapprovedTickets: tickets?.count || 0,
            pendingMembers: members?.count || 0,
            blockedGoals,
        });
    } catch (error: any) {
        console.error('[Reports] Header stats error:', error);
        return c.json({ error: 'Failed to fetch header stats' }, 500);
    }
}
