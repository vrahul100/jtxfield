import type { Sql } from 'postgres';

export interface ProjectCoordinator {
    node_id: number;
    scope_ref: string;
    project_name: string;
    coordinator_id: number;
}

/** Resolve project goals to the active foreman member registered by phone in this node. */
export function listConstructionProjectCoordinators(sql: Sql, nodeId?: number) {
    const nodeFilter = nodeId === undefined ? sql`` : sql`AND g.node_id = ${nodeId}`;
    return sql<ProjectCoordinator[]>`
        SELECT DISTINCT g.node_id, g.scope_ref, p.name AS project_name, m.id AS coordinator_id
        FROM coordination_goals g
        JOIN projects p ON p.node_id = g.node_id AND p.id::text = g.scope_ref
        JOIN members m ON m.id = g.coordinator_id AND m.company_id = g.node_id
        WHERE g.pack_id = 'construction' AND g.scope_kind = 'project' AND g.status <> 'cancelled'
          AND COALESCE(p.is_active, true) AND NOT COALESCE(p.is_inbox, false)
          AND m.member_kind = 'foreman' AND m.status = 'active' AND btrim(m.phone_number) <> ''
          ${nodeFilter}
        ORDER BY g.node_id, g.scope_ref, m.id
    `;
}
