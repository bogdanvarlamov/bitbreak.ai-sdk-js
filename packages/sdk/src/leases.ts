// Leases: whether a claim still holds its task. There is no trusted clock, so each node judges a
// lease with its own clock, from the claimant's last claim or renewal, and allows a grace period for
// clocks that disagree. Replay never does: it stays free of clocks (4.1, 10.4).
import type { ClaimInfo } from './replay.js';

/** How long past a lease's end this node still treats the claim as live. */
export const LEASE_GRACE_MS = 30_000;

/** The lease a claim asks for when the caller names none. */
export const DEFAULT_LEASE_MS = 300_000;

/** When a claim's lease ends by its claimant's clock: its last claim or renewal, plus the lease length. */
export function leaseEnd(c: ClaimInfo): number {
  return c.lastRenewal.ts + c.lastRenewal.leaseMs;
}

/** When this node treats a claim's lease as lapsed: its end plus the grace period. */
export function lapsesAt(c: ClaimInfo): number {
  return leaseEnd(c) + LEASE_GRACE_MS;
}

/** Whether a claim still holds its task at `now`, by this node's clock. */
export function isLive(c: ClaimInfo, now: number): boolean {
  return c.ended === null && now <= lapsesAt(c);
}
