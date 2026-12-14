// The colony's log, replayed. Reads the log in OrbitDB's order, oldest first, with each entry's
// signer, resolved from its OrbitDB identity and cached, and its payload, which OrbitDB decrypted
// with the colony cipher. Replay computes the state from all of it again after every update,
// debounced, so an entry that arrives late and belongs earlier in the log's order takes its place
// (4.5). Opening also checks what only the entries can tell: that the genesis names this protocol
// version, and that the password decrypts the log.
import type { ColonyCipher } from './cipher.js';
import type { Hash, Key, RawEntry } from './entries.js';
import { BitbreakError } from './errors.js';
import { createLog, openLog, type LogHandle, type OpenLogOptions, type Peer } from './network.js';
import type { Logger } from './options.js';
import { replay, type ColonyState } from './replay.js';
import { PROTOCOL } from './version.js';

const DEBOUNCE_MS = 50;
/** How long a node waits, after a message it couldn't decrypt and with nothing read, to report a wrong password. */
const WRONG_PASSWORD_AFTER_MS = 2000;

/** The causal links between a log's entries, which the follow feed walks. */
export interface LogGraph {
  /** Each entry's `next` entries: the log's heads when its writer wrote it. */
  next: Map<Hash, Hash[]>;
  /** The entries that no other entry names as `next`. */
  heads: Hash[];
}

export class ColonyLog {
  /** The state Replay computed the last time it ran. */
  state: ColonyState;
  /** The log's causal links at the last replay. Always from the same entries as `state`. */
  graph: LogGraph = { next: new Map(), heads: [] };
  /** How many times Replay has run. */
  replays = 0;
  /** What keeps this node from reading the colony, once found. */
  problem: BitbreakError | null = null;
  /** How many entries the log held at the last replay. */
  size = 0;
  private readonly signers = new Map<string, Key>();
  private readonly listeners = new Set<(st: ColonyState) => void>();
  private readonly waiters = new Set<() => void>();
  private dirty = true;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly onUpdate = () => {
    this.dirty = true;
    this.schedule();
  };

  private constructor(
    readonly handle: LogHandle,
    private readonly logger: Logger,
  ) {
    this.state = replay(handle.founder, []);
    handle.db.events.on('update', this.onUpdate);
    // Replay what the log already holds, as on a restart, without waiting for an update.
    this.schedule();
  }

  /** Create a new colony log, founded by this peer's member key. */
  static async create(peer: Peer, { cipher }: { cipher: ColonyCipher | null }): Promise<ColonyLog> {
    return new ColonyLog(await createLog(peer, { cipher }), peer.config.logger);
  }

  /** Open a colony's log by its address. See openLog for what it refuses. */
  static async open(peer: Peer, address: string, opts: OpenLogOptions): Promise<ColonyLog> {
    return new ColonyLog(await openLog(peer, address, opts), peer.config.logger);
  }

  get address(): string {
    return this.handle.address;
  }

  /** The founder the log's name commits to. */
  get founder(): Key {
    return this.handle.founder;
  }

  get db(): any {
    return this.handle.db;
  }

  /** How many of the colony's nodes this node syncs with, and when it last received entries. */
  status(): { peers: number; lastUpdate: number | null } {
    return this.handle.status();
  }

  /** Append an entry's payload, and resolve with its hash. The Writer checks entries before it calls this. */
  append(payload: unknown): Promise<Hash> {
    return this.handle.append(payload);
  }

  /**
   * The state, replayed again first if the log changed since the last replay. Replays run one at a
   * time, so the state returned includes every entry the log held when this was called.
   */
  refresh(): Promise<ColonyState> {
    const run = this.queue.then(async () => {
      if (this.dirty && !this.closed) {
        this.dirty = false;
        try {
          await this.replayNow();
        } catch (err) {
          this.dirty = true;
          throw err;
        }
      }
      return this.state;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Call `fn` with the state after every replay. Returns a function that stops it. */
  onReplay(fn: (st: ColonyState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Wait until Replay has run more than `after` times. Resolves true then, and false when the log
   * closes or `signal` aborts first.
   */
  changed(after: number, signal?: AbortSignal): Promise<boolean> {
    if (this.replays > after) return Promise.resolve(true);
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve(this.replays > after);
      };
      this.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Wait until the log holds its genesis, for up to `timeoutMs`. True once it does; false when the
   * time runs out with nothing to read. Throws `unsupported_protocol` when the genesis names another
   * protocol version, and `wrong_password` when the node can't decrypt what the colony's nodes send.
   */
  async ready(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.refresh();
      if (this.problem) throw this.problem;
      if (st.genesis) return true;
      const now = Date.now();
      const u = this.handle.undecryptable;
      if (u.count > 0 && this.size === 0 && (now - u.first >= WRONG_PASSWORD_AFTER_MS || now >= deadline)) {
        this.problem = new BitbreakError('wrong_password', "the password doesn't decrypt the colony's log", {
          rule: 'wrong-password',
        });
        throw this.problem;
      }
      if (now >= deadline) return false;
      await new Promise((r) => setTimeout(r, Math.min(100, deadline - now)));
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.handle.db.events.off('update', this.onUpdate);
    this.listeners.clear();
    for (const done of [...this.waiters]) done();
    await this.handle.close();
  }

  private schedule() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh().catch((err) => this.logger.warn(`replaying colony log ${this.address} failed: ${err.message}`));
    }, DEBOUNCE_MS);
  }

  private async replayNow() {
    const entries = await this.handle.db.log.values();
    const raw: RawEntry[] = [];
    const next = new Map<Hash, Hash[]>();
    const named = new Set<Hash>();
    for (const e of entries) {
      raw.push({
        hash: e.hash,
        signer: await this.signer(e.identity),
        payload: e.payload?.op === 'ADD' ? e.payload.value : undefined,
      });
      const n: Hash[] = Array.isArray(e.next) ? e.next : [];
      next.set(e.hash, n);
      for (const h of n) named.add(h);
    }
    // State and graph change together, so a reader that takes both at once sees one set of entries.
    this.size = entries.length;
    this.state = replay(this.founder, raw);
    this.graph = { next, heads: entries.filter((e: any) => !named.has(e.hash)).map((e: any) => e.hash) };
    this.replays++;
    for (const done of [...this.waiters]) done();
    const g = this.state.genesis;
    if (g && g.protocol !== PROTOCOL && !this.problem) {
      this.problem = new BitbreakError(
        'unsupported_protocol',
        `the colony's genesis names protocol ${g.protocol}, and this SDK implements ${PROTOCOL}`,
        { rule: 'unsupported-protocol', details: { found: g.protocol } },
      );
    }
    for (const fn of this.listeners) {
      try {
        fn(this.state);
      } catch (err: any) {
        this.logger.warn(`a replay listener failed: ${err.message}`);
      }
    }
  }

  /**
   * The member key that signed an entry: the id of the OrbitDB identity the entry names. OrbitDB
   * checked, before the entry joined the log, that the identity is valid and signed the entry.
   */
  private async signer(identityHash: string): Promise<Key> {
    const known = this.signers.get(identityHash);
    if (known !== undefined) return known;
    const identity = await this.handle.peer.orbitdb.identities.getIdentity(identityHash);
    // An identity that can't be read is no member's; Replay treats the entry as invalid.
    if (!identity?.id) return '';
    this.signers.set(identityHash, identity.id);
    return identity.id;
  }
}
