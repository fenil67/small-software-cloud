/**
 * egressIsolation — shared helper for deciding which egress policy body
 * to apply to a Fly app based on when the app was created.
 *
 * Background
 * ----------
 * Commit 90a2cc0 "Each SSC org gets its own Fly private network" first used
 * networkForOrg() in createFlyApp (3-arg form).  It is on main's first-parent chain
 * at 2026-11-11 07:06:44 -0600 (UTC: 2026-11-11 13:06:44), and identically
 * on staging's first-parent chain at the same commit and date.
 *
 * Cutoff = start of the following UTC day, to be conservative (apps created
 * early that same UTC day could have beaten the deploy).
 *
 *   main merge:    90a2cc0  2026-11-11 (directly on first-parent chain)
 *   staging merge: 90a2cc0  2026-11-11 (same commit, directly on first-parent chain)
 *   later date:    2026-11-11  →  following UTC day = 2026-11-12T00:00:00Z
 *
 * Apps created before the cutoff may be on the default Fly org network
 * (not the workspace-specific 6PN), so they must not receive DB egress ports.
 * Apps created on or after the cutoff were created with networkForOrg() and
 * ARE on the correct isolated 6PN network.
 */

export const NETWORK_ISOLATION_CUTOFF = new Date("2026-11-12T00:00:00Z");

/**
 * Returns true when createdAt is on or after NETWORK_ISOLATION_CUTOFF, meaning
 * the Fly app was created with the workspace-specific 6PN network via networkForOrg()
 * and DB egress ports are safe to open.
 */
export function isNetworkIsolated(createdAt: Date): boolean {
  return createdAt >= NETWORK_ISOLATION_CUTOFF;
}
