/** Deployments may limit intake and scheduled dispatch to a list of pilot nodes. */
export function isHarnessNodeEnabled(nodeId: number): boolean {
    const allowlist = process.env.HARNESS_NODE_IDS;
    if (allowlist === undefined || allowlist.trim() === '*') return true;
    return allowlist.split(',').some(value => value.trim() === String(nodeId));
}
