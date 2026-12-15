import type { Sql } from 'postgres';

export interface ProjectCoordinator {
    node_id: number;
    scope_ref: string;
    project_name: string;
    coordinator_id: number;
}

/** Resolve each site to the active foreman member registered by phone in this node. */
export function listConstructionProjectCoordinators(sql: Sql, nodeId?: number) {
    const nodeFilter = nodeId === undefined ? sql`` : sql`AND p.node_id = ${nodeId}`;
    return sql<ProjectCoordinator[]>`
        SELECT p.node_id, p.id::text AS scope_ref, p.name AS project_name, m.id AS coordinator_id
        FROM projects p JOIN members m ON m.id = p.foreman_id AND m.company_id = p.node_id
        WHERE COALESCE(p.is_active, true) AND NOT COALESCE(p.is_inbox, false)
          AND m.member_kind = 'foreman' AND m.status = 'active' AND btrim(m.phone_number) <> ''
          ${nodeFilter}
        ORDER BY p.node_id, p.id, m.id
    `;
}
