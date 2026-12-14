// The Node API: one member key, serving one colony. Every call that writes goes through the Writer,
// which checks the entry with Replay's guard before it appends; every read is a view of the state
// Replay computed from the log. The node makes its member key on first start, before any colony
// exists, so the operator can give it to an inviter. Its networking starts with a colony: a private
// colony's network key decides which nodes it can reach at all.
import { randomBytes } from 'node:crypto';
import { ColonyCipher } from './cipher.js';
import { DataDir, type ColonyFile, type ColonySecret } from './datadir.js';
import { formatColonyDetails, parseColonyDetails, type ColonyDetails } from './details.js';
import { SchemaError, buildEnvelope, sha256Hex, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import { ColonyLog } from './log.js';
import { addressesOf, createPeer, stopPeer, type Peer } from './network.js';
import { ONTOLOGY_SHA256 } from './ontology.js';
import { resolveOptions, type Logger, type NodeOptions, type ResolvedOptions } from './options.js';
import { colonyView, joinRefs, usableInvitation, type ColonyView } from './reader.js';
import { isActiveMember, type ColonyState, type VersionInfo } from './replay.js';
import { PROTOCOL } from './version.js';
import { Writer, type Draft } from './writer.js';

/** How long open() waits for the colony's nodes, unless told otherwise. */
const OPEN_TIMEOUT_MS = 30_000;

export interface FoundOptions {
  name: string;
  /** Admit only nodes that hold the colony's network key. Defaults to false: the public network. */
  private?: boolean;
  /** Encrypt the colony's entries and blocks with this password. */
  password?: string;
}

export interface OpenOptions {
  /** How long to wait for the colony's nodes to send its log. Defaults to 30000. */
  timeoutMs?: number;
}

export interface ProposeOptions {
  /** The document kind: `charter`, `closure`, or a kind the colony names, such as `playbook`. */
  kind: string;
  text: string;
  /** The version it replaces. Defaults to the version in force; `null` for none. */
  replaces?: Hash | null;
  /** Closures only: whether the colony is `done` or `dissolved`. */
  reason?: 'done' | 'dissolved';
}

/** A colony this node holds, with its network, log and Writer. */
interface Held {
  peer: Peer;
  log: ColonyLog;
  writer: Writer;
  cipher: ColonyCipher | null;
  file: ColonyFile;
  secret: ColonySecret;
}

/** Start a node on a data dir. A data dir that holds a colony opens it again. */
export function createNode(options: NodeOptions): Promise<BitbreakNode> {
  return BitbreakNode.create(options);
}

export class BitbreakNode {
  private held: Held | null = null;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private stopped = false;

  private constructor(
    private readonly opts: ResolvedOptions,
    private readonly dataDir: DataDir,
    /** This node's member key. It signs every entry the node writes. */
    readonly key: Key,
  ) {}

  static async create(options: NodeOptions): Promise<BitbreakNode> {
    const opts = resolveOptions(options);
    const dataDir = DataDir.open(opts.dataDir);
    const node = new BitbreakNode(opts, dataDir, await dataDir.memberKey());
    await node.reopen();
    return node;
  }

  private get logger(): Logger {
    return this.opts.logger;
  }

  // ---- colony and membership -----------------------------------------------------------------

  /**
   * Found a colony: a new log whose first entry is the genesis, with this node's key as the
   * founder. Returns the colony details to pass to the keys the founder invites.
   */
  async found({ name, private: isPrivate = false, password }: FoundOptions): Promise<string> {
    return this.serial(async () => {
      this.dataDir.assertCanHold(null);
      const genesis: Draft = {
        kind: 'genesis',
        body: { name, protocol: PROTOCOL, ontology: ONTOLOGY_SHA256, founder: this.key },
      };
      schemaCheck(genesis);
      checkPassword(password);
      const networkKey = isPrivate ? randomBytes(32).toString('hex') : null;
      const peer = await this.startPeer(networkKey, []);
      let log: ColonyLog | null = null;
      try {
        const cipher = password ? new ColonyCipher(password) : null;
        log = await ColonyLog.create(peer, { cipher });
        const writer = new Writer(log, this.key);
        await writer.write(genesis);
        const file: ColonyFile = {
          address: log.address,
          name,
          founder: this.key,
          private: isPrivate,
          encrypted: !!password,
          bootstrap: [],
        };
        const secret: ColonySecret = {};
        if (networkKey) secret.networkKey = networkKey;
        if (password) secret.password = password;
        this.dataDir.save(file, secret);
        this.held = { peer, log, writer, cipher, file, secret };
        this.logger.info(`🟢 founded colony "${name}" at ${log.address}`);
        return this.details();
      } catch (err) {
        await log?.close();
        await stopPeer(peer);
        throw err;
      }
    });
  }

  /**
   * Open a colony from its details: connect to its nodes, sync its log, and resolve with its state
   * once the genesis has arrived. Opening the colony this node already holds changes nothing.
   */
  async open(details: string | ColonyDetails, { timeoutMs = OPEN_TIMEOUT_MS }: OpenOptions = {}): Promise<ColonyView> {
    return this.serial(async () => {
      const d = parseColonyDetails(typeof details === 'string' ? details : formatColonyDetails(details));
      this.dataDir.assertCanHold(d.address);
      if (this.held) return colonyView(await this.held.log.refresh(), this.held.file);
      const deadline = Date.now() + timeoutMs;
      const peer = await this.startPeer(d.networkKey ?? null, d.bootstrap);
      let log: ColonyLog | null = null;
      try {
        const cipher = d.password ? new ColonyCipher(d.password) : null;
        log = await ColonyLog.open(peer, d.address, { cipher, timeoutMs });
        if (log.founder !== d.founder)
          throw new BitbreakError('bad_request', "the details name another founder than the colony's log does", {
            rule: 'invalid-details',
          });
        if (!(await log.ready(Math.max(1000, deadline - Date.now()))))
          throw new BitbreakError(
            'block_not_found',
            `no node of the colony sent its entries within ${timeoutMs} ms: check that a member's node is online`,
            { rule: 'colony-unreachable' },
          );
        const file: ColonyFile = {
          address: log.address,
          name: log.state.genesis!.name,
          founder: log.founder,
          private: d.networkKey !== undefined,
          encrypted: d.password !== undefined,
          bootstrap: d.bootstrap,
        };
        const secret: ColonySecret = {};
        if (d.networkKey) secret.networkKey = d.networkKey;
        if (d.password) secret.password = d.password;
        this.dataDir.save(file, secret);
        this.held = { peer, log, writer: new Writer(log, this.key), cipher, file, secret };
        this.logger.info(`🟢 opened colony "${file.name}" at ${log.address}`);
        return colonyView(log.state, file);
      } catch (err) {
        await log?.close();
        await stopPeer(peer);
        throw err;
      }
    });
  }

  /**
   * Invite a key: as a founding member while the colony is founding, and as a member once it is
   * active. Returns the invitation, and the colony details to pass to the key's operator.
   */
  async invite(key: Key): Promise<{ invitation: Hash; details: string }> {
    const invitation = await this.writer().write((st) => ({
      kind: 'member.invite',
      body: { key, as: st.colony === 'founding' ? 'founding' : 'member' },
    }));
    return { invitation, details: this.details() };
  }

  /**
   * Join with this key's invitation. Once the colony is active, the join accepts the charter in
   * force. `name` is how the member shows to others.
   */
  async join({ name }: { name?: string } = {}): Promise<Hash> {
    return this.writer().write((st) => {
      if (isActiveMember(st, this.key))
        throw new BitbreakError('wrong_state', 'this key is already a member', { rule: 'already-member' });
      // The earliest invitation it can join with, else its last one, so the guard says why it can't.
      const mine = [...st.invitations.values()].filter((i) => i.key === this.key);
      const inv = usableInvitation(st, this.key) ?? mine.at(-1);
      if (!inv) throw new BitbreakError('not_allowed', 'no member has invited this key', { rule: 'not-invited' });
      return { kind: 'member.join', refs: joinRefs(st, inv.hash), body: name === undefined ? {} : { name } };
    });
  }

  /** Stop being a member. */
  async leave(): Promise<Hash> {
    return this.writer().write({ kind: 'member.leave' });
  }

  // ---- documents ----------------------------------------------------------------------------------
  // A proposal carries its version's whole text, and OrbitDB keeps every entry it adds to the log on
  // this node's storage, pinned. So the text of every version, in force, waiting or decided, is read
  // from this node alone, also after a restart with no other node online (6.11).

  /**
   * Propose a version of a document. `replaces` defaults to the version in force, which a new
   * version must replace; `null` proposes a first version. A closure carries its `reason`.
   */
  async propose({ kind, text, replaces, reason }: ProposeOptions): Promise<Hash> {
    return this.writer().write((st) => {
      const old = replaces === undefined ? (st.documents.get(kind)?.inForce ?? null) : replaces;
      const refs: Record<string, Hash> = old ? { replaces: old } : {};
      return {
        kind: 'doc.propose',
        refs,
        body: { doc: kind, text, sha256: typeof text === 'string' ? sha256Hex(text) : undefined, reason },
      };
    });
  }

  /** Sign a version, which also signs the SHA-256 of its text. */
  async sign(version: Hash): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: 'doc.sign',
      refs: { version },
      body: { sha256: versionOf(st, version).sha256 },
    }));
  }

  /** Decline a version, with a reason. */
  async decline(version: Hash, reason: string): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: 'doc.decline',
      refs: { version },
      body: { sha256: versionOf(st, version).sha256, reason },
    }));
  }

  // ---- reading ------------------------------------------------------------------------------------

  /** The colony: its state, the charter and the other documents, members and roles. */
  async colony(): Promise<ColonyView> {
    const h = this.need();
    return colonyView(await h.log.refresh(), h.file);
  }

  /** Stop the node: its log, its network and its storage. */
  async stop(): Promise<void> {
    return this.serial(async () => {
      if (this.stopped) return;
      this.stopped = true;
      const h = this.held;
      this.held = null;
      if (h) {
        await h.log.close();
        await stopPeer(h.peer);
      }
    }, true);
  }

  // ---- internals ----------------------------------------------------------------------------------

  /** Open the colony the data dir holds, as on a restart. Its log is on this node's storage. */
  private async reopen() {
    const file = this.dataDir.colony();
    if (!file) return;
    const secret = this.dataDir.secret();
    if (file.private && !secret.networkKey)
      throw new Error(`the data dir ${this.dataDir.path} holds a private colony but not its network key`);
    if (file.encrypted && !secret.password)
      throw new Error(`the data dir ${this.dataDir.path} holds a colony with a password but not the password`);
    const peer = await this.startPeer(file.private ? secret.networkKey! : null, file.bootstrap);
    let log: ColonyLog | null = null;
    try {
      const cipher = file.encrypted ? new ColonyCipher(secret.password!) : null;
      log = await ColonyLog.open(peer, file.address, { cipher });
      await log.refresh();
      if (log.problem) throw log.problem;
      this.held = { peer, log, writer: new Writer(log, this.key), cipher, file, secret };
    } catch (err) {
      await log?.close();
      await stopPeer(peer);
      throw err;
    }
  }

  private startPeer(networkKey: string | null, bootstrap: string[]): Promise<Peer> {
    return createPeer({
      dataDir: this.dataDir,
      network: this.opts.network,
      networkKey,
      bootstrap,
      logger: this.logger,
    });
  }

  /** The colony this node holds, or `no_colony`. */
  private need(): Held {
    if (this.stopped) throw new Error('the node has stopped');
    if (!this.held)
      throw new BitbreakError('no_colony', 'this node holds no colony yet: found one, or open one from its details', {
        rule: 'no-colony',
      });
    return this.held;
  }

  private writer(): Writer {
    return this.need().writer;
  }

  /** The held colony's details, with this node's addresses first. */
  private details(): string {
    const h = this.need();
    return formatColonyDetails({
      protocol: PROTOCOL,
      address: h.file.address,
      name: h.file.name,
      founder: h.file.founder,
      bootstrap: [...new Set([...addressesOf(h.peer), ...h.file.bootstrap])],
      networkKey: h.secret.networkKey,
      password: h.secret.password,
    });
  }

  /** Run founding, opening and stopping one at a time. */
  private serial<T>(fn: () => Promise<T>, evenIfStopped = false): Promise<T> {
    const run = this.lifecycle.then(() => {
      if (this.stopped && !evenIfStopped) throw new Error('the node has stopped');
      return fn();
    });
    this.lifecycle = run.catch(() => {});
    return run;
  }
}

/** A version by its id, or `invalid_reference`. */
function versionOf(st: ColonyState, id: Hash): VersionInfo {
  const v = typeof id === 'string' ? st.versions.get(id) : undefined;
  if (!v)
    throw new BitbreakError('invalid_reference', `${id} is not a document version in this colony`, {
      rule: 'invalid-reference',
    });
  return v;
}

/** Check an entry's schema before anything is created for it. */
function schemaCheck(d: Draft) {
  try {
    buildEnvelope(d.kind, d.refs ?? {}, d.body ?? {}, { to: d.to, under: d.under });
  } catch (err) {
    if (err instanceof SchemaError)
      throw new BitbreakError('bad_request', `the entry breaks ${err.rule}`, { rule: err.rule, cause: err });
    throw err;
  }
}

function checkPassword(password: unknown) {
  if (password !== undefined && (typeof password !== 'string' || !password))
    throw new BitbreakError('bad_request', 'a colony password is a non-empty string', { rule: 'invalid-password' });
}
