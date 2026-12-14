// The Node API: one member key, serving one colony. Every call that writes goes through the Writer,
// which checks the entry with Replay's guard before it appends; every read is a view of the state
// Replay computed from the log. The node makes its member key on first start, before any colony
// exists, so the operator can give it to an inviter. Its networking starts with a colony: a private
// colony's network key decides which nodes it can reach at all.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { getBytes, getRecord, pin, putBytes, putRecord } from './blocks.js';
import { runChecks, type Check, type CheckInput, type ChecksSpec } from './checks.js';
import { ColonyCipher } from './cipher.js';
import { DataDir, type ColonyFile, type ColonySecret } from './datadir.js';
import { deliver as storeOutput, toOutput } from './delivery.js';
import { formatColonyDetails, parseColonyDetails, type ColonyDetails } from './details.js';
import { follow as followLog, type FollowItem, type FollowOptions } from './follow.js';
import {
  PLAN_CLOSED,
  SchemaError,
  buildEnvelope,
  isRecordKind,
  sha256Hex,
  type Hash,
  type Key,
  type Verdict,
} from './entries.js';
import { BitbreakError } from './errors.js';
import type { AcceptFn, HandlerResult, JudgeWithOptions, Registration, WorkOptions } from './handler.js';
import { JudgeRuntime, type Review } from './judging.js';
import { DEFAULT_LEASE_MS } from './leases.js';
import { ColonyLog } from './log.js';
import { addressesOf, createPeer, stopPeer, type Peer } from './network.js';
import { ONTOLOGY_SHA256, ontologyText } from './ontology.js';
import { resolveOptions, type Logger, type NodeOptions, type ResolvedOptions } from './options.js';
import {
  claimOf,
  claimableTasks,
  colonyView,
  deliveryOf,
  entriesView,
  findTask,
  invalidView,
  joinRefs,
  listTasks,
  needsView,
  planViews,
  taskView,
  toFilter,
  usableInvitation,
  type ColonyView,
  type EntryFilter,
  type EntryView,
  type NamedFilter,
  type NeedsView,
  type PlanView,
  type TaskQuery,
  type TaskRef,
  type TaskView,
} from './reader.js';
import {
  isActiveMember,
  planKey,
  type ClaimInfo,
  type ColonyState,
  type ColonyStateName,
  type DeliveryInfo,
  type InvalidEntry,
  type TaskInfo,
  type VersionInfo,
} from './replay.js';
import { fetchArtifact, type Artifact, type Result, type ResultRecord } from './results.js';
import { PROTOCOL, SDK_VERSION } from './version.js';
import { WorkerRuntime } from './worker.js';
import { Writer, type Draft } from './writer.js';

/** How long open() waits for the colony's nodes, unless told otherwise. */
const OPEN_TIMEOUT_MS = 30_000;
/** How long fetching a block waits for the colony's nodes, unless told otherwise (14.2). */
const BLOCK_TIMEOUT_MS = 15_000;
/** Text results up to this size are stored inside the result record. */
const INLINE_MAX_BYTES = 32 * 1024;
const DEFAULT_ATTEMPTS = 3;
/** The longest check name a verdict's schema takes. */
const MAX_CHECK_NAME = 200;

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

/** A task to post. The node adds the charter in force, which the task runs under. */
export interface TaskSpec {
  /** Unique among the poster's tasks. */
  label: string;
  /** The kind of worker that does it. A task with neither a worker type nor an addressee is `generic`. */
  worker_type?: string;
  /** A member key or `role:<name>`: who may claim it. */
  to?: string;
  instructions: string;
  data?: unknown;
  /**
   * Tasks whose accepted results the worker receives: task ids, `<poster key>/<label>`, or labels of
   * this member's tasks; in postPlan, also labels of the call's other tasks.
   */
  inputs?: string[];
  checks?: ChecksSpec;
  /** How many claims it allows. Defaults to 3. */
  attempts?: number;
  /** A member key or `role:<name>`. Defaults to the poster. */
  judge?: string;
  plan?: string;
  /** One of this member's stuck tasks that this task replaces. */
  replaces?: TaskRef;
}

export interface PostOptions {
  /**
   * An acceptance function for this task's deliveries. This node runs it when its member judges the
   * task, ahead of the functions registered with judgeWith().
   */
  accept?: AcceptFn;
}

export interface JudgeOptions {
  verdict: Verdict;
  note?: string;
  /** How long to wait for the result's blocks. Defaults to 15000. */
  timeoutMs?: number;
}

export interface RecordOptions {
  /** A member key or `role:<name>`. */
  to?: string;
  /** Earlier entries the record names, one or many under each name. */
  refs?: Record<string, Hash | Hash[]>;
}

export interface ResultOptions {
  /** A delivery of the task, accepted or not. Defaults to the accepted one. */
  delivery?: Hash;
  /** How long to wait for the result's blocks. Defaults to 15000. */
  timeoutMs?: number;
}

export interface NodeStatus {
  /** This node's member key. */
  key: Key;
  /** The SDK version. */
  sdk: string;
  /** The protocol version the SDK implements. */
  protocol: string;
  colony: {
    address: string;
    name: string;
    state: ColonyStateName | null;
    private: boolean;
    encrypted: boolean;
  } | null;
  /** How many of the colony's nodes this node syncs the log with. */
  peers: number;
  /** When this node last received entries from another node, by its clock. */
  lastUpdate: number | null;
  /** Entries the log holds, valid or not. */
  entries: number;
  /** How many of them are invalid. */
  invalid: number;
  /** This node's listen addresses. */
  addresses: string[];
}

export interface OntologyView {
  /** The ontology text this SDK bundles. */
  text: string;
  /** Its SHA-256. */
  sha256: string;
  /** The SHA-256 the colony's genesis names; null before the node holds a colony. Another value means the colony follows another ontology version. */
  colony: string | null;
}

/** What postPlan posted: each label's task id. */
export interface PostedPlan {
  plan: string;
  tasks: Record<string, Hash>;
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
  private readonly worker: WorkerRuntime;
  private readonly judging: JudgeRuntime;

  private constructor(
    private readonly opts: ResolvedOptions,
    private readonly dataDir: DataDir,
    /** This node's member key. It signs every entry the node writes. */
    readonly key: Key,
  ) {
    this.judging = new JudgeRuntime({
      key,
      logger: opts.logger,
      judgedFile: dataDir.judgedFile,
      review: (delivery) => this.review(delivery, BLOCK_TIMEOUT_MS),
      verdict: (review, verdict, note) => this.giveVerdict(review, verdict, note),
    });
    this.worker = new WorkerRuntime({
      key,
      logger: opts.logger,
      trust: opts.trust,
      claim: (task, o) => this.claim(task, o),
      renew: (claim, o) => this.renew(claim, o),
      release: (claim) => this.release(claim),
      fail: (claim, reason) => this.fail(claim, reason),
      deliver: (claim, output) => this.deliver(claim, output),
      result: (task) => this.result(task),
    });
  }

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
        this.hold({ peer, log, writer, cipher, file, secret });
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
        this.hold({ peer, log, writer: new Writer(log, this.key), cipher, file, secret });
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

  // ---- tasks ----------------------------------------------------------------------------------------

  /**
   * Post a task. Returns its id. The node names the charter in force, which the task runs under.
   * `accept` registers an acceptance function for the task's deliveries.
   */
  async post(task: TaskSpec, { accept }: PostOptions = {}): Promise<Hash> {
    if (accept !== undefined && typeof accept !== 'function')
      throw new BitbreakError('bad_request', 'accept is an acceptance function', { rule: 'invalid-options' });
    const id = await this.writer().write((st) => this.postDraft(st, task));
    if (accept) this.judging.forTask(id, accept);
    return id;
  }

  /** Claim a task under a lease, which uses one of its attempts. Returns the claim's id. */
  async claim(task: TaskRef, { leaseMs = DEFAULT_LEASE_MS }: { leaseMs?: number } = {}): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: 'task.claim',
      refs: { task: taskOf(st, task).id },
      body: { lease_ms: leaseMs },
    }));
  }

  /** Renew a claim's lease, by default for as long as it was last renewed. */
  async renew(claim: Hash, { leaseMs }: { leaseMs?: number } = {}): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: 'task.renew',
      refs: { claim },
      body: { lease_ms: leaseMs ?? claimInfo(st, claim).c.lastRenewal.leaseMs },
    }));
  }

  /** Give a claimed task back without using the attempt. */
  async release(claim: Hash): Promise<Hash> {
    return this.writer().write({ kind: 'task.release', refs: { claim } });
  }

  /** Give up a claimed task with a reason, which uses the attempt. */
  async fail(claim: Hash, reason: string): Promise<Hash> {
    return this.writer().write({ kind: 'task.fail', refs: { claim }, body: { reason } });
  }

  /**
   * Deliver a result on a claim. The node stores the result first, as a result record that holds
   * short text inline or names a separate block, and keeps it; then it appends the delivery, which
   * names the record. Returns the delivery's id.
   */
  async deliver(claim: Hash, output: string | Uint8Array | HandlerResult): Promise<Hash> {
    const h = this.need();
    const r: HandlerResult = typeof output === 'string' || output instanceof Uint8Array ? { output } : output;
    if (typeof r?.output !== 'string' && !(r?.output instanceof Uint8Array))
      throw new BitbreakError('bad_request', 'a delivery needs its output, as text or bytes', {
        rule: 'schema:output',
      });
    const out = toOutput(r.output, r.contentType);
    const draft = (result: string): Draft => ({
      kind: 'task.deliver',
      refs: { claim },
      body: { result, content_type: out.contentType, bytes: out.bytes.length },
    });
    // Refuse before storing anything when this member can't deliver on the claim.
    const { t } = claimInfo(await h.writer.check(draft('pending')), claim);
    const stored = await storeOutput({ label: t.label }, out, {
      ipfs: h.peer.ipfs,
      cipher: h.cipher,
      inlineMaxBytes: INLINE_MAX_BYTES,
      outputDir: path.join(this.dataDir.path, 'output'),
      warn: (m) => this.logger.warn(`⚠️  ${m}`),
    });
    const record: ResultRecord = {
      task: t.id,
      label: t.label,
      worker: this.key,
      worker_type: t.workerType,
      ...(stored.method === 'inline' && out.text !== null ? { output: out.text } : {}),
      content_type: out.contentType,
      delivery: stored,
      model: r.model,
      finish_reason: r.finishReason,
      usage: r.usage,
      meta: r.meta,
      completed_at: Date.now(),
    };
    const cid = await putRecord(h.peer.ipfs, record, { cipher: h.cipher });
    await this.keep([cid]);
    return h.writer.write(draft(cid));
  }

  /**
   * Give the verdict on a delivery: `accept`, `send-back` or `reject`, with an optional note. The
   * node fetches the result, runs the task's checks on it and records their results in the
   * verdict, and refuses to accept a delivery that fails them. It keeps the blocks it accepts.
   */
  async judge(delivery: Hash, { verdict, note, timeoutMs = BLOCK_TIMEOUT_MS }: JudgeOptions): Promise<Hash> {
    // Refuse before fetching anything when this member can't judge the delivery.
    await this.writer().check(verdictDraft(delivery, verdict, note, []));
    return this.giveVerdict(await this.review(delivery, timeoutMs), verdict, note);
  }

  /** Take back a task this member posted, before it is settled. */
  async withdraw(task: TaskRef, reason?: string): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: 'task.withdraw',
      refs: { task: taskOf(st, task).id },
      body: { reason },
    }));
  }

  // ---- plans ----------------------------------------------------------------------------------------

  /**
   * Post tasks under a plan name. Tasks may name each other as inputs by label. The node checks
   * every task as the Writer does, each against the state the tasks before it make, before it posts
   * any, so a mistake in one posts none; then it posts them in dependency order. Returns each
   * label's task id.
   */
  async postPlan({ name, tasks }: { name: string; tasks: TaskSpec[] }): Promise<PostedPlan> {
    const writer = this.writer();
    const order = planOrder(tasks);
    // planOrder puts each task after the call's tasks it names as inputs by label, so an input finds
    // its task among this member's: posted already, or in the check, already applied.
    const drafts = order.map((spec) => (st: ColonyState) => this.postDraft(st, { ...spec, plan: name }));
    const hashes = await writer.writeAll(drafts);
    return { plan: name, tasks: Object.fromEntries(order.map((t, i) => [t.label, hashes[i]])) };
  }

  /** Add a task to one of this member's open plans. Its inputs may name the plan's tasks by label. */
  async addToPlan(name: string, task: TaskSpec): Promise<Hash> {
    return this.writer().write((st) => {
      if (!st.plans.has(planKey(this.key, name)))
        throw new BitbreakError('invalid_reference', `this member has no plan named "${name}"`, {
          rule: 'unknown-plan',
        });
      return this.postDraft(st, { ...task, plan: name });
    });
  }

  /** Close one of this member's plans with a plan-closed record that names its tasks. */
  async closePlan(name: string): Promise<Hash> {
    return this.writer().write((st) => ({
      kind: PLAN_CLOSED,
      refs: { tasks: st.plans.get(planKey(this.key, name))?.tasks ?? [] },
      body: { plan: name },
    }));
  }

  // ---- records and blocks ---------------------------------------------------------------------------

  /** Write a record of a colony kind, `rec:<namespace>/<name>`, optionally addressed and naming earlier entries. */
  async record(kind: string, content: Record<string, unknown>, { to, refs }: RecordOptions = {}): Promise<Hash> {
    if (typeof kind !== 'string' || !isRecordKind(kind))
      throw new BitbreakError('bad_request', `"${kind}" is not a record kind: name it rec:<namespace>/<name>`, {
        rule: 'schema:unknown-kind',
      });
    return this.writer().write({ kind, refs: refs ?? {}, to, body: content });
  }

  /** Store bytes as a block, encrypted when the colony has a password, and keep it. Returns its CID. */
  async putBlock(bytes: Uint8Array | string): Promise<string> {
    const h = this.need();
    if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array))
      throw new BitbreakError('bad_request', 'a block holds bytes or text', { rule: 'schema:block' });
    const cid = await putBytes(h.peer.ipfs, bytes, { cipher: h.cipher });
    await this.keep([cid]);
    return cid;
  }

  /**
   * Fetch a block by its CID, from this node or another, checked against the CID and decrypted
   * when the colony has a password. Fails with `block_not_found` after `timeoutMs`, 15 s by default.
   */
  async getBlock(cid: string, { timeoutMs = BLOCK_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<Uint8Array> {
    const h = this.need();
    return getBytes(h.peer.ipfs, cid, { cipher: h.cipher, timeoutMs });
  }

  // ---- reading ------------------------------------------------------------------------------------
  // Views are computed from the state replayed from every entry the node holds, and show only valid
  // entries, except invalid(). The node's clock enters only where leases are judged.

  /** The colony: its state, the charter and the other documents, members and roles. */
  async colony(): Promise<ColonyView> {
    const h = this.need();
    return colonyView(await h.log.refresh(), h.file);
  }

  /** A task with its contract, claims, deliveries and verdicts, by its id or `<poster key>/<label>`; null when there is none. */
  async task(ref: TaskRef): Promise<TaskView | null> {
    const t = findTask(await this.state(), ref);
    return t ? taskView(t, Date.now()) : null;
  }

  /** The tasks a query selects, in the order they were posted. */
  async tasks(query: TaskQuery = {}): Promise<TaskView[]> {
    return listTasks(await this.state(), query, Date.now());
  }

  /**
   * The tasks this member can claim now, of the given worker types or of any type. A task whose
   * claims' leases have all lapsed by this node's clock, with a grace of 30 s, is claimable again.
   */
  async claimable(types?: string[]): Promise<TaskView[]> {
    return claimableTasks(await this.state(), this.key, types, Date.now());
  }

  /** Each plan with its progress, completion and stuck tasks. */
  async plans(): Promise<PlanView[]> {
    return planViews(await this.state());
  }

  /**
   * A task's accepted result: its output, fetched from this node or another, and its result
   * record. With `delivery`, that delivery's result instead, accepted or not, as a judge reads it.
   */
  async result(task: TaskRef, { delivery, timeoutMs = BLOCK_TIMEOUT_MS }: ResultOptions = {}): Promise<Result> {
    const h = this.need();
    const t = findTask(await h.log.refresh(), task);
    if (!t)
      throw new BitbreakError('not_found', `${JSON.stringify(task)} is not a task in this colony`, {
        rule: 'unknown-task',
      });
    let d: DeliveryInfo | undefined;
    if (delivery !== undefined) {
      d = t.deliveries.find((x) => x.id === delivery);
      if (!d)
        throw new BitbreakError('not_found', `${delivery} is not a delivery of the task`, { rule: 'unknown-delivery' });
    } else {
      d = t.deliveries.find((x) => x.verdict?.verdict === 'accept');
      if (!d) throw new BitbreakError('wrong_state', `the task is ${t.state}, not accepted`, { rule: 'not-accepted' });
    }
    const record = await getRecord<ResultRecord>(h.peer.ipfs, d.result, { cipher: h.cipher, timeoutMs });
    const artifact = await fetchArtifact(h.peer.ipfs, record, { cipher: h.cipher, timeoutMs });
    if (!artifact.ok)
      throw new BitbreakError('block_not_found', `the result of ${t.label} can't be read: ${artifact.error}`, {
        rule: 'block-not-found',
      });
    return toResult(t, d, record, artifact);
  }

  /**
   * What needs a member, this node's by default: tasks addressed to it or its roles that it can
   * claim, deliveries waiting for its verdict, versions waiting for its signature, and its invitation.
   */
  async needs(key: Key = this.key): Promise<NeedsView> {
    return needsView(await this.state(), key, Date.now());
  }

  /**
   * The valid entries that match a filter or a named filter, in log order. `addressed-to-me` and
   * `verdicts-i-owe` select the entries of what is in this member's needs() now.
   */
  async entries(filter?: EntryFilter | NamedFilter): Promise<EntryView[]> {
    const f = toFilter(filter);
    return entriesView(await this.state(), f, this.key, Date.now());
  }

  /** The entries Replay found invalid, each with the rule it broke. */
  async invalid(): Promise<InvalidEntry[]> {
    return invalidView(await this.state());
  }

  /** The node's versions, its colony, how many of the colony's nodes it syncs with, and when it last received entries. */
  async status(): Promise<NodeStatus> {
    if (this.stopped) throw new Error('the node has stopped');
    const base = { key: this.key, sdk: SDK_VERSION, protocol: PROTOCOL };
    const h = this.held;
    if (!h) return { ...base, colony: null, peers: 0, lastUpdate: null, entries: 0, invalid: 0, addresses: [] };
    const st = await h.log.refresh();
    const { peers, lastUpdate } = h.log.status();
    return {
      ...base,
      colony: {
        address: h.file.address,
        name: h.file.name,
        state: st.colony,
        private: h.file.private,
        encrypted: h.file.encrypted,
      },
      peers,
      lastUpdate,
      entries: h.log.size,
      invalid: st.invalid.length,
      addresses: addressesOf(h.peer),
    };
  }

  /**
   * Follow the colony's valid entries from a cursor, with a filter: first those the cursor's heads
   * don't reach, in log order, then new ones as they arrive, also when they belong earlier in the
   * log's order. With `addressed-to-me` or `verdicts-i-owe`, the feed returns each item of this
   * member's needs() when it comes into them and the cursor doesn't hold it: also after the member
   * joins, after a new charter gives it a role, or when a delivery becomes current. Each item
   * carries the cursor to resume from after it. `wait: false` ends the feed once the caller has
   * every matching entry; `signal` ends it when it aborts, as does stopping the node.
   */
  async *follow(opts: FollowOptions = {}): AsyncGenerator<FollowItem> {
    yield* followLog(this.need().log, this.key, opts);
  }

  /** The ontology this SDK implements, and the version the colony's genesis names. */
  ontology(): OntologyView {
    return { text: ontologyText(), sha256: ONTOLOGY_SHA256, colony: this.held?.log.state.genesis?.ontology ?? null };
  }

  // ---- work and verdicts the node runs on its own -----------------------------------------------

  /**
   * Serve worker types with a handler. On every update of the log, and every `scanMs` for leases
   * that lapsed, the node claims the claimable tasks of those types that members it trusts posted,
   * up to `concurrency` at once, and renews each claim every third of its lease while the handler
   * runs. The handler gets the task, the accepted results of its inputs and the last failure or
   * send-back reason; the node delivers its result, or fails the task with its error. The handler's
   * signal aborts when the task settles, another delivery becomes current, the claim can no longer be
   * renewed, or serving stops; the node then gives the task back where the claim still allows it.
   * Callable before the node holds a colony. Returns a handle whose stop() ends serving.
   */
  work(options: WorkOptions): Registration {
    if (this.stopped) throw new Error('the node has stopped');
    return this.worker.add(options);
  }

  /**
   * Judge deliveries automatically with an acceptance function: for the tasks of the given worker
   * types, or of every type. For each current delivery this node's member judges, the node uses the
   * function given to post() for the task, else one registered here for its worker type, else one
   * registered for every type. It fetches the result and runs the task's checks first, and sends
   * back a delivery that fails them with the failed checks as the note; otherwise the function's
   * answer is the verdict. It judges each delivery once, also across restarts: one whose function
   * fails, or whose judging the node's stop interrupts, waits in needs() for a person. Callable
   * before the node holds a colony. Returns a handle whose stop() ends this registration.
   */
  judgeWith(options: JudgeWithOptions): Registration {
    if (this.stopped) throw new Error('the node has stopped');
    return this.judging.add(options);
  }

  /** Stop the node: its handlers, which give back the tasks they hold, then its log, its network and its storage. */
  async stop(): Promise<void> {
    return this.serial(async () => {
      if (this.stopped) return;
      await this.worker.stop();
      await this.judging.stop();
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

  /** Hold a colony, and start the runtimes on its log. */
  private hold(h: Held) {
    this.held = h;
    this.worker.attach(h.log);
    this.judging.attach(h.log);
  }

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
      this.hold({ peer, log, writer: new Writer(log, this.key), cipher, file, secret });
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

  private postDraft(st: ColonyState, task: TaskSpec): Draft {
    if (typeof task !== 'object' || task === null)
      throw new BitbreakError('bad_request', 'a task is an object', { rule: 'schema:body' });
    if (task.inputs !== undefined && !Array.isArray(task.inputs))
      throw new BitbreakError('bad_request', 'inputs is a list of tasks', { rule: 'schema:ref:inputs' });
    const refs: Record<string, Hash | Hash[]> = {};
    const inputs = (task.inputs ?? []).map((ref) => this.inputOf(st, ref));
    if (inputs.length) refs.inputs = inputs;
    if (task.replaces !== undefined) refs.replaces = taskOf(st, task.replaces).id;
    return {
      kind: 'task.post',
      refs,
      to: task.to,
      body: {
        label: task.label,
        worker_type: task.worker_type,
        instructions: task.instructions,
        data: task.data,
        checks: task.checks,
        attempts: task.attempts ?? DEFAULT_ATTEMPTS,
        judge: task.judge,
        plan: task.plan,
      },
    };
  }

  /** An input: a task id, `<poster>/<label>`, or the label of one of this member's tasks. */
  private inputOf(st: ColonyState, ref: string): Hash {
    const t = (findTask(st, ref) ?? findTask(st, { poster: this.key, label: ref }))?.id;
    if (!t)
      throw new BitbreakError('invalid_reference', `the input "${ref}" is not a task in this colony`, {
        rule: 'invalid-reference',
      });
    return t;
  }

  /** Fetch a delivery's result and run its task's checks on it, as a verdict records them. */
  private async review(delivery: Hash, timeoutMs: number): Promise<Review> {
    const { t, d } = deliveryInfo(await this.state(), delivery);
    const { record, artifact, input } = await this.loadResult(d, timeoutMs);
    // A verdict names each check in at most 200 characters, so a long `contains` or `regex` is cut.
    const checks = runChecks(input, t.checks).map((c) =>
      c.name.length > MAX_CHECK_NAME ? { ...c, name: c.name.slice(0, MAX_CHECK_NAME) } : c,
    );
    return {
      delivery: d.id,
      checks,
      result: record && artifact?.ok ? toResult(t, d, record, artifact) : null,
      keep: [d.result, record?.delivery?.artifact_cid],
    };
  }

  /** Append a verdict on a reviewed delivery, with the review's checks, and keep the blocks it accepts. */
  private async giveVerdict(r: Review, verdict: Verdict, note?: string): Promise<Hash> {
    const hash = await this.writer().write(verdictDraft(r.delivery, verdict, note, r.checks));
    if (verdict === 'accept') await this.keep(r.keep);
    return hash;
  }

  /** Fetch a delivery's result record and output, and what the task's checks need to know of them. */
  private async loadResult(
    d: DeliveryInfo,
    timeoutMs: number,
  ): Promise<{ record: ResultRecord | null; artifact: Artifact | null; input: CheckInput }> {
    const h = this.need();
    let record: ResultRecord;
    try {
      record = await getRecord<ResultRecord>(h.peer.ipfs, d.result, { cipher: h.cipher, timeoutMs });
    } catch (err: any) {
      const error = `can't fetch the result record ${d.result}: ${err.message}`;
      return {
        record: null,
        artifact: null,
        input: { retrievable: false, error, text: null, bytes: 0, contentType: d.contentType },
      };
    }
    const artifact = await fetchArtifact(h.peer.ipfs, record, { cipher: h.cipher, timeoutMs });
    return {
      record,
      artifact,
      input: {
        retrievable: artifact.ok,
        error: artifact.error,
        text: artifact.text,
        bytes: artifact.bytes.length,
        contentType: artifact.contentType,
        finishReason: record.finish_reason,
      },
    };
  }

  /** Pin blocks, so this node keeps them (14.4). */
  private async keep(cids: Array<string | undefined>) {
    const h = this.need();
    for (const cid of cids) {
      if (!cid) continue;
      await pin(h.peer.ipfs, cid).catch((err) => this.logger.warn(`could not keep block ${cid}: ${err.message}`));
    }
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

  /** The state replayed from every entry the log holds now. */
  private state(): Promise<ColonyState> {
    return this.need().log.refresh();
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

/** Order a plan's tasks so that each comes after the tasks of the same call it names as inputs. */
function planOrder(tasks: TaskSpec[]): TaskSpec[] {
  if (!Array.isArray(tasks) || tasks.length === 0)
    throw new BitbreakError('bad_request', 'a plan needs at least one task', { rule: 'schema:plan' });
  const byLabel = new Map<string, TaskSpec>();
  for (const t of tasks) {
    if (typeof t !== 'object' || t === null || typeof t.label !== 'string')
      throw new BitbreakError('bad_request', "every one of a plan's tasks needs a label", { rule: 'schema:label' });
    if (byLabel.has(t.label))
      throw new BitbreakError('bad_request', `two of the plan's tasks are labeled "${t.label}"`, {
        rule: 'duplicate-label',
      });
    byLabel.set(t.label, t);
  }
  const order: TaskSpec[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (t: TaskSpec) => {
    if (done.has(t.label)) return;
    if (visiting.has(t.label))
      throw new BitbreakError('bad_request', `the plan's inputs form a cycle through "${t.label}"`, {
        rule: 'plan-cycle',
      });
    visiting.add(t.label);
    for (const input of Array.isArray(t.inputs) ? t.inputs : []) {
      const dep = byLabel.get(input);
      if (dep) visit(dep);
    }
    visiting.delete(t.label);
    done.add(t.label);
    order.push(t);
  };
  for (const t of tasks) visit(t);
  return order;
}

function verdictDraft(delivery: Hash, verdict: Verdict, note: string | undefined, checks: Check[]): Draft {
  return { kind: 'task.judge', refs: { delivery }, body: { verdict, checks, note } };
}

/** A delivery's result, as readers and acceptance functions see it. */
function toResult(t: TaskInfo, d: DeliveryInfo, record: ResultRecord, artifact: Artifact): Result {
  return {
    task: t.id,
    label: t.label,
    delivery: d.id,
    result: d.result,
    contentType: artifact.contentType,
    bytes: artifact.bytes,
    text: artifact.text,
    record,
  };
}

/** A task by its id or its poster and label, or `invalid_reference`. */
function taskOf(st: ColonyState, ref: TaskRef): TaskInfo {
  const t = findTask(st, ref);
  if (!t)
    throw new BitbreakError('invalid_reference', `${JSON.stringify(ref)} is not a task in this colony`, {
      rule: 'invalid-reference',
    });
  return t;
}

function claimInfo(st: ColonyState, id: Hash): { t: TaskInfo; c: ClaimInfo } {
  const found = claimOf(st, id);
  if (!found)
    throw new BitbreakError('invalid_reference', `${id} is not a claim in this colony`, { rule: 'invalid-reference' });
  return found;
}

function deliveryInfo(st: ColonyState, id: Hash): { t: TaskInfo; d: DeliveryInfo } {
  const found = deliveryOf(st, id);
  if (!found)
    throw new BitbreakError('invalid_reference', `${id} is not a delivery in this colony`, {
      rule: 'invalid-reference',
    });
  return found;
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
