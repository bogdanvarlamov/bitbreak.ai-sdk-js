// The colony's log, replayed. Reads the log in OrbitDB's order, oldest first, with each entry's
// signer and its identity's public key, resolved from its OrbitDB identity and cached, its payload,
// its `next` links and its clock. Replay computes the state from all of it again after every update,
// debounced, so an entry that arrives late and belongs earlier in the log's order takes its place
// (4.5). Before each replay it collects the content keys wrapped to this node's member key in the
// log's key entries, which Replay opens sealed bodies with. Opening also checks what only the
// entries can tell: that the genesis names this protocol version.
import type { KeyObject } from 'node:crypto';
import { Keyring, buildKeyring, hasKeyEntries, opener, type Unwrapped } from './content.js';
import type { Hash, Key, RawEntry } from './entries.js';
import { BitbreakError } from './errors.js';
import { createLog, openLog, type LogHandle, type OpenLogOptions, type Peer } from './network.js';
import type { Logger } from './options.js';
import { replay, type ColonyState } from './replay.js';
import { PROTOCOL } from './version.js';

const DEBOUNCE_MS = 50;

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
  /** The content keys this node held at the last replay. Always from the same entries as `state`. */
  keyring = new Keyring();
  /** What each key entry unwrapped to for this node, by hash. */
  private readonly unwraps = new Map<Hash, Unwrapped>();
  private encryptionKey: KeyObject | null = null;
  private readonly signers = new Map<string, { id: Key; publicKey: string }>();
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
  static async create(peer: Peer): Promise<ColonyLog> {
    return new ColonyLog(await createLog(peer), peer.config.logger);
  }

  /** Open a colony's log by its address. See openLog for what it refuses. */
  static async open(peer: Peer, address: string, opts: OpenLogOptions = {}): Promise<ColonyLog> {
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
   * protocol version.
   */
  async ready(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.refresh();
      if (this.problem) throw this.problem;
      if (st.genesis) return true;
      const now = Date.now();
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
      const n: Hash[] = Array.isArray(e.next) ? e.next : [];
      const who = await this.signer(e.identity);
      raw.push({
        hash: e.hash,
        signer: who.id,
        payload: e.payload?.op === 'ADD' ? e.payload.value : undefined,
        next: n,
        clock: { id: String(e.clock?.id), time: Number(e.clock?.time) },
        identityKey: who.publicKey,
      });
      next.set(e.hash, n);
      for (const h of n) named.add(h);
    }
    // State, graph and keyring change together, so a reader that takes them at once sees one set of entries.
    const keyring = hasKeyEntries(raw)
      ? buildKeyring(raw, this.handle.peer.orbitdb.identity.id, this.encKey(), this.address, this.unwraps)
      : new Keyring();
    this.size = entries.length;
    this.state = replay(this.founder, raw, { open: opener(keyring, this.address) });
    this.keyring = keyring;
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

  /** This node's X25519 private key, which content keys are wrapped to. Read from the data dir once. */
  private encKey(): KeyObject {
    this.encryptionKey ??= this.handle.peer.config.dataDir.loadOrCreateEncryptionKey().privateKey;
    return this.encryptionKey;
  }

  /**
   * The member key that signed an entry, the id of the OrbitDB identity the entry names, and that
   * identity's public key, which an honest writer's clock names. OrbitDB checked, before the entry
   * joined the log, that the identity is valid and signed the entry.
   */
  private async signer(identityHash: string): Promise<{ id: Key; publicKey: string }> {
    const known = this.signers.get(identityHash);
    if (known !== undefined) return known;
    const identity = await this.handle.peer.orbitdb.identities.getIdentity(identityHash);
    // An identity that can't be read is no member's; Replay treats the entry as invalid.
    if (!identity?.id) return { id: '', publicKey: '' };
    const who = { id: identity.id as Key, publicKey: String(identity.publicKey) };
    this.signers.set(identityHash, who);
    return who;
  }
}
