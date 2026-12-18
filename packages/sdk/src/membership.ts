// The membership runtime: what a node does about membership on its own, after every replay and
// every second. In a private colony it keeps the main host's gate (Peer.allowed) at the peer ids
// the log binds to current members, and hangs up on peers that left the set, since the gate only
// judges new connections. And it runs the expiry duty: a member this node admitted whose `until`
// has passed by this node's clock is removed with `member.remove`, reason `expired`.
import type { Key } from './entries.js';
import type { ColonyLog } from './log.js';
import type { Peer } from './network.js';
import type { Logger } from './options.js';
import { isActiveMember, type ColonyState } from './replay.js';
import type { Writer } from './writer.js';

const TICK_MS = 1000;

/**
 * The peer ids a private colony's main host may connect to: those of admitted and joined members,
 * the founder's included, whose membership hasn't ended or passed its `until` by `now`. Before the
 * log holds its genesis, the ticket's bootstrap peers (`pins`), so a new node can sync the log.
 */
export function allowedPeers(st: ColonyState, now: number, pins: Iterable<string>): Set<string> {
  if (!st.genesis) return new Set(pins);
  const out = new Set<string>();
  for (const m of st.members.values()) {
    if (m.state !== 'admitted' && m.state !== 'member') continue;
    if (m.until !== null && m.until <= now) continue;
    out.add(m.peer);
  }
  return out;
}

/** The members `me` admitted whose membership passed its `until` by `now`. */
export function expiredByMe(st: ColonyState, me: Key, now: number): Key[] {
  if (!isActiveMember(st, me)) return [];
  return [...st.members.values()]
    .filter(
      (m) => m.inviter === me && (m.state === 'admitted' || m.state === 'member') && m.until !== null && m.until <= now,
    )
    .map((m) => m.key);
}

export interface MembershipOptions {
  peer: Peer;
  log: ColonyLog;
  writer: Writer;
  me: Key;
  /** The bootstrap peer ids from the ticket, allowed until the log holds its genesis. */
  pins: string[];
  logger: Logger;
  clock?: () => number;
}

export class MembershipRuntime {
  private readonly timer: NodeJS.Timeout;
  private readonly offReplay: () => void;
  /** Members whose expiry removal is being written, so each gets one write at a time. */
  private readonly removing = new Set<Key>();
  private stopped = false;

  constructor(private readonly o: MembershipOptions) {
    this.offReplay = o.log.onReplay((st) => this.update(st));
    this.timer = setInterval(() => this.update(o.log.state), TICK_MS);
    this.timer.unref();
    this.update(o.log.state);
  }

  private get now(): number {
    return (this.o.clock ?? Date.now)();
  }

  private update(st: ColonyState) {
    if (this.stopped) return;
    const now = this.now;
    this.gate(st, now);
    for (const key of expiredByMe(st, this.o.me, now)) this.expire(key);
  }

  private gate(st: ColonyState, now: number) {
    const set = this.o.peer.allowed;
    if (!set) return;
    const next = allowedPeers(st, now, this.o.pins);
    set.clear();
    for (const id of next) set.add(id);
    const libp2p = this.o.peer.ipfs.libp2p;
    const gone = new Map<string, any>();
    for (const c of libp2p.getConnections()) {
      const id = c.remotePeer.toString();
      if (!set.has(id)) gone.set(id, c.remotePeer);
    }
    for (const [id, peerId] of gone) {
      this.o.logger.info(`🚪 closing connections to ${id.slice(0, 6)}…${id.slice(-4)}: not a member`);
      libp2p.hangUp(peerId).catch(() => {});
    }
  }

  private expire(key: Key) {
    if (this.removing.has(key)) return;
    this.removing.add(key);
    this.o.writer
      .write({ kind: 'member.remove', body: { key, reason: 'expired' } })
      .then(
        () => this.o.logger.info(`⌛ removed ${key.slice(0, 8)}…: its membership expired`),
        (err) => {
          if (!this.stopped) this.o.logger.warn(`could not remove expired member ${key.slice(0, 8)}…: ${err.message}`);
        },
      )
      .finally(() => this.removing.delete(key));
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.offReplay();
  }
}
