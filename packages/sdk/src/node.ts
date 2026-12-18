// The Node API: one member key, serving one colony. Every call that writes goes through the Writer,
// which checks the entry with Replay's guard before it appends; every read is a view of the state
// Replay computed from the log. The node makes its member key on first start, before any colony
// exists. Its networking starts with a colony: a main host for Helia and the log, gated to members
// in a private colony, and an admission host where ticket holders ask to be admitted. In a private
// colony the node seals entry bodies and blocks under the colony's content keys, and a keyholder's
// node hands the keys out.
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import {
  AdmissionDesk,
  requestAdmission,
  signedBytes,
  startAdmissionHost,
  ticketSignature,
  type AdmissionHost,
  type AdmissionRequest,
  type AdmissionRequestView,
} from './admission.js';
import { getBytes, getRecord, pin, putBytes, putRecord } from './blocks.js';
import { runChecks, type Check, type CheckInput, type ChecksSpec } from './checks.js';
import { blockCipher, keyDuties, sealPayload, type BlockCipher } from './content.js';
import { DataDir, type ColonyFile } from './datadir.js';
import { deliver as storeOutput, toOutput } from './delivery.js';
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
import { KeyRuntime } from './keyholder.js';
import { DEFAULT_LEASE_MS } from './leases.js';
import { ColonyLog } from './log.js';
import { MembershipRuntime, allowedPeers } from './membership.js';
import {
  addressesOf,
  createPeer,
  loadOrCreateLibp2pKey,
  peerIdIn,
  stopPeer,
  transportPeerId,
  type Peer,
} from './network.js';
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
  usableAdmission,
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
import { MAX_ADDRESSES, formatTicket, parseTicket, type Ticket } from './ticket.js';
import { PROTOCOL, SDK_VERSION } from './version.js';
import { WorkerRuntime } from './worker.js';
import { Writer, type Draft } from './writer.js';

/** How long open() waits for the colony's nodes, unless told otherwise. */
const OPEN_TIMEOUT_MS = 30_000;
/** How long open() waits for the inviter to approve the admission, unless told otherwise. */
const APPROVAL_TIMEOUT_MS = 600_000;
/** How often open() sends a pending admission request again. */
const RESEND_MS = 2000;
/** How long a ticket can be redeemed, unless the invitation says otherwise. */
const DEFAULT_TICKET_MS = 24 * 3600 * 1000;
/** How long fetching a block waits for the colony's nodes, unless told otherwise (14.2). */
const BLOCK_TIMEOUT_MS = 15_000;
/** Text results up to this size are stored inside the result record. */
const INLINE_MAX_BYTES = 32 * 1024;
const DEFAULT_ATTEMPTS = 3;
/** The longest check name a verdict's schema takes. */
const MAX_CHECK_NAME = 200;

export interface FoundOptions {
  name: string;
  /** Members only may connect to the colony's nodes. Defaults to false: anyone can connect and read. */
  private?: boolean;
}

export interface OpenOptions {
  /** How this member shows to the inviter while it waits for approval. */
  name?: string;
  /** How long to wait for the inviter to approve the admission. Defaults to 600000. */
  approvalTimeoutMs?: number;
  /** How long to wait for the colony's nodes to send its log, once admitted. Defaults to 30000. */
  timeoutMs?: number;
}

export interface InviteOptions {
  /** A role the charter defines, which the members admitted with the ticket hold. */
  role?: string;
  /** How many keys the ticket admits. Defaults to 1. */
  uses?: number;
  /** How long the ticket can be redeemed, by the inviter's clock. Defaults to 24 h. */
  expiresInMs?: number;
  /**
   * How long the membership lasts, counted from the invitation, not from the admission; the
   * inviter's node removes the member after it, and admits nobody under the ticket once it has
   * passed. Defaults to no end.
   */
  untilInMs?: number;
  /** `auto` admits every valid request at once; `manual` waits for admit(). Defaults to `manual`. */
  approval?: 'auto' | 'manual';
  /** Addresses where other nodes reach this node's main host, such as a tunnel's. Put in the ticket. */
  publicAddrs?: string[];
  /** Addresses where ticket holders reach this node's admission host. Put in the ticket. */
  publicAdmitAddrs?: string[];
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
  } | null;
  /** This node's admission host, while it holds a colony: its peer id and listen addresses. */
  admission: { peer: string; addresses: string[] } | null;
  /** How many of the colony's nodes this node syncs the log with. */
  peers: number;
  /** When this node last received entries from another node, by its clock. */
  lastUpdate: number | null;
  /** Entries the log holds, valid or not. */
  entries: number;
  /** How many of them are invalid. */
  invalid: number;
  /** How many of them are pending: sealed under a content key this node doesn't hold, or naming such an entry. */
  sealed: number;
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

/** A colony this node holds, with its network, log, Writer, admission host and membership runtime. */
interface Held {
  peer: Peer;
  log: ColonyLog;
  writer: Writer;
  file: ColonyFile;
  admission: AdmissionHost;
  desk: AdmissionDesk;
  membership: MembershipRuntime;
  keys: KeyRuntime;
}

/** Start a node on a data dir. A data dir that holds a colony opens it again. */
export function createNode(options: NodeOptions): Promise<BitbreakNode> {
  return BitbreakNode.create(options);
}

export class BitbreakNode {
  private held: Held | null = null;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** Aborts when stop() is called, so an open() waiting for approval lets stop() go ahead at once. */
  private readonly stopping = new AbortController();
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
   * founder, its main peer id and its encryption key. A private colony's nodes connect only to
   * members. Returns the colony's state.
   */
  async found({ name, private: isPrivate = false }: FoundOptions): Promise<ColonyView> {
    return this.serial(async () => {
      this.dataDir.assertCanHold(null);
      if (typeof isPrivate !== 'boolean')
        throw new BitbreakError('bad_request', 'private is true or false', { rule: 'invalid-options' });
      const enc = this.dataDir.loadOrCreateEncryptionKey();
      const genesis: Draft = {
        kind: 'genesis',
        body: {
          name,
          protocol: PROTOCOL,
          ontology: ONTOLOGY_SHA256,
          founder: this.key,
          private: isPrivate,
          peer: await transportPeerId(this.dataDir, this.logger),
          enc: enc.publicKey,
        },
      };
      schemaCheck(genesis);
      const peer = await this.startPeer(isPrivate, []);
      let log: ColonyLog | null = null;
      try {
        log = await ColonyLog.create(peer);
        const writer = this.writerFor(log);
        await writer.write(genesis);
        // A private colony's first content key, so its members can write sealed entries from the start.
        for (const d of keyDuties(log.state, log.graph, this.key, log.keyring, log.address)) await writer.write(d);
        const file: ColonyFile = { address: log.address, name, founder: this.key, private: isPrivate, bootstrap: [] };
        this.dataDir.save(file);
        await this.hold(peer, log, writer, file);
        this.logger.info(`🟢 founded colony "${name}" at ${log.address}`);
        return colonyView(log.state, file);
      } catch (err) {
        await log?.close();
        await stopPeer(peer);
        throw err;
      }
    });
  }

  /**
   * Redeem a ticket and open its colony: ask the inviter's node to admit this node's key, waiting
   * while the inviter approves (sending the request again every 2 s), then connect to the colony's
   * nodes, sync its log, and resolve with its state once the genesis has arrived. Still pending
   * after `approvalTimeoutMs`: `wrong_state` (`admission-pending`) with the request id in `details`;
   * calling open() again goes on waiting; stop() ends the wait. Opening the colony this node already
   * holds changes nothing.
   * Join with join() once the charter is read.
   */
  async open(ticket: string | Ticket, opts: OpenOptions = {}): Promise<ColonyView> {
    const { name, approvalTimeoutMs = APPROVAL_TIMEOUT_MS, timeoutMs = OPEN_TIMEOUT_MS } = opts;
    return this.serial(async () => {
      const t = parseTicket(typeof ticket === 'string' ? ticket : formatTicket(ticket));
      this.dataDir.assertCanHold(t.address);
      if (this.held) return colonyView(await this.held.log.refresh(), this.held.file);
      await this.redeem(t, name, approvalTimeoutMs, this.stopping.signal);
      // Admitted, but stopping: the next open() with the ticket finds the admission and goes on.
      if (this.stopping.signal.aborted) throw new Error('the node has stopped');
      const deadline = Date.now() + timeoutMs;
      const peer = await this.startPeer(t.private, t.bootstrap);
      let log: ColonyLog | null = null;
      try {
        log = await ColonyLog.open(peer, t.address, { timeoutMs });
        if (log.founder !== t.founder)
          throw new BitbreakError('bad_request', "the ticket names another founder than the colony's log does", {
            rule: 'invalid-ticket',
          });
        if (!(await log.ready(Math.max(1000, deadline - Date.now()))))
          throw new BitbreakError(
            'block_not_found',
            `no node of the colony sent its entries within ${timeoutMs} ms: check that a member's node is online`,
            { rule: 'colony-unreachable' },
          );
        const g = log.state.genesis!;
        if (g.private !== t.private)
          throw new BitbreakError(
            'bad_request',
            'the ticket says the colony is private, and its genesis does not agree',
            {
              rule: 'invalid-ticket',
            },
          );
        const file: ColonyFile = {
          address: log.address,
          name: g.name,
          founder: log.founder,
          private: g.private,
          bootstrap: t.bootstrap,
        };
        this.dataDir.save(file);
        await this.hold(peer, log, this.writerFor(log), file);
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
   * Invite: write an invitation with a new ticket key, and return the invitation and the ticket to
   * pass to the person invited. The ticket holds the key's secret, which this node doesn't keep:
   * treat it as a password. As a founding member while the colony is founding, as a member once it
   * is active, with the charter's `role` if given. Defaults: one use, redeemable for 24 h, manual
   * approval, no end to the membership.
   */
  async invite(opts: InviteOptions = {}): Promise<{ invitation: Hash; ticket: string }> {
    const h = this.need();
    const { role, uses = 1, approval = 'manual' } = opts;
    const expiresInMs = duration(opts.expiresInMs ?? DEFAULT_TICKET_MS, 'expiresInMs');
    const untilInMs = opts.untilInMs === undefined ? undefined : duration(opts.untilInMs, 'untilInMs');
    const bootstrap = withPeerId(opts.publicAddrs, h.peer.ipfs.libp2p.peerId.toString(), 'publicAddrs');
    const admitAddrs = withPeerId(opts.publicAdmitAddrs, h.admission.peerId, 'publicAdmitAddrs');
    const key = await generateKeyPair('Ed25519');
    const now = Date.now();
    // Of the addresses this node got with its own ticket, only current members' nodes are worth
    // passing on, and not their loopback or link-local addresses, which reach them only from their
    // own host. Without this, each generation of inviters would add its own to its inviter's.
    const members = allowedPeers(await h.log.refresh(), now, []);
    const inherited = h.file.bootstrap.filter((a) => members.has(peerIdIn(a) ?? '') && !LOCAL_ADDRESS.test(a));
    const ticketFor = (invitation: Hash): Ticket => ({
      protocol: PROTOCOL,
      address: h.file.address,
      name: h.file.name,
      founder: h.file.founder,
      private: h.file.private,
      invitation,
      admitters: [{ peer: h.admission.peerId, addrs: ticketAddresses(h.admission.addresses(), admitAddrs) }],
      bootstrap: ticketAddresses(addressesOf(h.peer), bootstrap, inherited),
      secret: Buffer.from(key.raw).toString('base64url'),
    });
    // Read the ticket back before the invitation is written, so an invitation is never written
    // whose ticket its holder couldn't redeem. The invitation's hash isn't known yet: a stand-in.
    parseTicket(formatTicket(ticketFor('invitationNotWrittenYet')));
    const invitation = await h.writer.write((st) => ({
      kind: 'member.invite',
      body: {
        as: st.colony === 'founding' ? 'founding' : 'member',
        role,
        ticket: Buffer.from(key.publicKey.raw).toString('base64url'),
        uses,
        expires: now + expiresInMs,
        approval,
        until: untilInMs === undefined ? undefined : now + untilInMs,
      },
    }));
    return { invitation, ticket: formatTicket(ticketFor(invitation)) };
  }

  /** Revoke one of this member's invitations, so its ticket admits nobody more. */
  async uninvite(invitation: Hash): Promise<Hash> {
    return this.writer().write({ kind: 'member.uninvite', refs: { invitation } });
  }

  /** The admission requests waiting for this member's approval, at this node. */
  admissions(): AdmissionRequestView[] {
    return this.need().desk.list();
  }

  /** Admit a waiting request: write its `member.admit`. Resolves with the entry's hash. */
  async admit(request: string): Promise<Hash> {
    return this.need().desk.admit(request);
  }

  /** Refuse a waiting request. */
  refuse(request: string): void {
    this.need().desk.refuse(request);
  }

  /**
   * Remove a member, or a key admitted that hasn't joined. The charter's `remove` set may, and a
   * member's inviter may. Its entries that the removal's writer hadn't seen stop counting, and
   * every member's node stops connecting to its node.
   */
  async remove(key: Key, { reason }: { reason?: string } = {}): Promise<Hash> {
    return this.writer().write({ kind: 'member.remove', body: { key, reason } });
  }

  /**
   * Join with this key's admission. Once the colony is active, the join accepts the charter in
   * force. `name` is how the member shows to others.
   */
  async join({ name }: { name?: string } = {}): Promise<Hash> {
    return this.writer().write((st) => {
      if (isActiveMember(st, this.key))
        throw new BitbreakError('wrong_state', 'this key is already a member', { rule: 'already-member' });
      // The admission it can join with, else its last one, so the guard says why it can't.
      const mine = [...st.admissions.values()].filter((a) => a.key === this.key);
      const adm = usableAdmission(st, this.key)?.hash ?? mine.at(-1)?.hash;
      if (!adm) throw new BitbreakError('not_allowed', 'no member has admitted this key', { rule: 'not-admitted' });
      return { kind: 'member.join', refs: joinRefs(st, adm), body: name === undefined ? {} : { name } };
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
    const cipher = await this.cipher(h);
    const stored = await storeOutput({ label: t.label }, out, {
      ipfs: h.peer.ipfs,
      cipher,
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
    const cid = await putRecord(h.peer.ipfs, record, { cipher });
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

  /** Close one of this member's plans. The plan keeps the tasks posted to it before the close, however many. */
  async closePlan(name: string): Promise<Hash> {
    return this.writer().write({ kind: PLAN_CLOSED, refs: {}, body: { plan: name } });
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

  /**
   * Store bytes as a block, and keep it. Returns its CID. In a private colony the block is sealed
   * under the write epoch's content key, and the CID names the sealed bytes.
   */
  async putBlock(bytes: Uint8Array | string): Promise<string> {
    const h = this.need();
    if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array))
      throw new BitbreakError('bad_request', 'a block holds bytes or text', { rule: 'schema:block' });
    const cid = await putBytes(h.peer.ipfs, bytes, { cipher: await this.cipher(h) });
    await this.keep([cid]);
    return cid;
  }

  /**
   * Fetch a block by its CID, from this node or another, checked against the CID. Fails with
   * `block_not_found` after `timeoutMs`, 15 s by default. In a private colony the block is
   * opened with the key of the epoch it names: `no_content_key` when this node holds none.
   */
  async getBlock(cid: string, { timeoutMs = BLOCK_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<Uint8Array> {
    const h = this.need();
    const bytes = await getBytes(h.peer.ipfs, cid, { timeoutMs });
    const cipher = await this.cipher(h);
    return cipher ? cipher.open(bytes) : bytes;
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
    const cipher = await this.cipher(h);
    const record = await getRecord<ResultRecord>(h.peer.ipfs, d.result, { timeoutMs, cipher });
    const artifact = await fetchArtifact(h.peer.ipfs, record, { timeoutMs, cipher });
    if (!artifact.ok)
      throw new BitbreakError('block_not_found', `the result of ${t.label} can't be read: ${artifact.error}`, {
        rule: 'block-not-found',
      });
    return toResult(t, d, record, artifact);
  }

  /**
   * What needs a member, this node's by default: tasks addressed to it or its roles that it can
   * claim, deliveries waiting for its verdict, versions waiting for its signature, its admission
   * while it hasn't joined, and, for this node's key, the admission requests waiting for its approval.
   */
  async needs(key: Key = this.key): Promise<NeedsView> {
    const view = needsView(await this.state(), key, Date.now());
    if (key === this.key) view.admissions = this.need().desk.list();
    return view;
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
    if (!h)
      return {
        ...base,
        colony: null,
        admission: null,
        peers: 0,
        lastUpdate: null,
        entries: 0,
        invalid: 0,
        sealed: 0,
        addresses: [],
      };
    const st = await h.log.refresh();
    const { peers, lastUpdate } = h.log.status();
    return {
      ...base,
      colony: {
        address: h.file.address,
        name: h.file.name,
        state: st.colony,
        private: h.file.private,
      },
      admission: { peer: h.admission.peerId, addresses: h.admission.addresses() },
      peers,
      lastUpdate,
      entries: h.log.size,
      invalid: st.invalid.length,
      sealed: st.sealed.size,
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
    this.stopping.abort();
    return this.serial(async () => {
      if (this.stopped) return;
      await this.worker.stop();
      await this.judging.stop();
      this.stopped = true;
      const h = this.held;
      this.held = null;
      if (h) {
        h.membership.stop();
        h.keys.stop();
        await h.admission.stop().catch(() => {});
        await h.log.close();
        await stopPeer(h.peer);
      }
    }, true);
  }

  // ---- internals ----------------------------------------------------------------------------------

  /** Hold a colony: start its admission host, membership and keyholder runtimes, and the runtimes on its log. */
  private async hold(peer: Peer, log: ColonyLog, writer: Writer, file: ColonyFile) {
    const net = this.opts.network;
    const admitKey = await loadOrCreateLibp2pKey(this.dataDir.admitKeyFile, this.logger);
    let desk: AdmissionDesk | null = null;
    const admission = await startAdmissionHost({
      privateKey: admitKey,
      listen: [`/ip4/${net.listenHost}/tcp/${net.admitTcpPort}`, `/ip4/${net.listenHost}/tcp/${net.admitWsPort}/ws`],
      onRequest: (request, remotePeer) => desk!.handle(request, remotePeer),
      logger: this.logger,
    });
    desk = new AdmissionDesk({
      state: () => log.refresh(),
      me: this.key,
      admitPeerId: admission.peerId,
      address: log.address,
      writeAdmit: (r: AdmissionRequest) =>
        writer.write({
          kind: 'member.admit',
          refs: { invitation: r.invitation },
          body: { key: r.key, peer: r.peer, enc: r.enc },
        }),
      verify: (sig, publicKey, data) => peer.orbitdb.identities.verify(sig, publicKey, data),
      logger: this.logger,
    });
    const pins = file.bootstrap.map(peerIdIn).filter((id): id is string => id !== null);
    const membership = new MembershipRuntime({ peer, log, writer, me: this.key, pins, logger: this.logger });
    const keys = new KeyRuntime({ log, writer, me: this.key, logger: this.logger });
    this.held = { peer, log, writer, file, admission, desk, membership, keys };
    this.worker.attach(log);
    this.judging.attach(log);
  }

  /** The Writer for a colony log: it seals what the colony seals, under the write epoch. */
  private writerFor(log: ColonyLog): Writer {
    return new Writer(log, this.key, Date.now, (env, st) => sealPayload(env, st, log.graph, log.keyring, log.address));
  }

  /** A private colony's block cipher, over the state replayed now; none for a public colony. */
  private async cipher(h: Held): Promise<BlockCipher | undefined> {
    if (!h.file.private) return undefined;
    const st = await h.log.refresh();
    return blockCipher(st, h.log.graph, h.log.keyring, h.log.address);
  }

  /** Open the colony the data dir holds, as on a restart. Its log is on this node's storage. */
  private async reopen() {
    const file = this.dataDir.colony();
    if (!file) return;
    const peer = await this.startPeer(file.private, file.bootstrap);
    let log: ColonyLog | null = null;
    try {
      log = await ColonyLog.open(peer, file.address);
      await log.refresh();
      if (log.problem) throw log.problem;
      await this.hold(peer, log, this.writerFor(log), file);
    } catch (err) {
      await log?.close();
      await stopPeer(peer);
      throw err;
    }
  }

  private startPeer(isPrivate: boolean, bootstrap: string[]): Promise<Peer> {
    return createPeer({
      dataDir: this.dataDir,
      network: this.opts.network,
      private: isPrivate,
      bootstrap,
      logger: this.logger,
    });
  }

  /**
   * Ask the ticket's admitters to admit this node's key, until one admits it. A pending request is
   * sent again every 2 s until `approvalTimeoutMs` has passed. The request is signed by the ticket's
   * secret and the member key, and sent from this node's transport key, whose peer id it binds.
   * Stops waiting when `signal` aborts.
   */
  private async redeem(
    t: Ticket,
    name: string | undefined,
    approvalTimeoutMs: number,
    signal: AbortSignal,
  ): Promise<Hash> {
    const stopped = () => new Error('the node has stopped');
    const enc = this.dataDir.loadOrCreateEncryptionKey();
    const privateKey = await loadOrCreateLibp2pKey(this.dataDir.transportKeyFile, this.logger);
    const peer = await transportPeerId(this.dataDir, this.logger);
    const bases = [...new Set(t.admitters.map((a) => a.peer))].map((admitter) => ({
      protocol: PROTOCOL,
      address: t.address,
      invitation: t.invitation,
      admitter,
      key: this.key,
      peer,
      enc: enc.publicKey,
      ...(name === undefined ? {} : { name }),
    }));
    const bytes = bases.map((b) => signedBytes(b));
    const member = await this.dataDir.signAsMember(bytes);
    const requests = new Map<string, AdmissionRequest>();
    for (let i = 0; i < bases.length; i++) {
      requests.set(bases[i].admitter, {
        ...bases[i],
        identity: member.identity,
        ticketSig: await ticketSignature(t.secret, bytes[i]),
        memberSig: member.signatures[i],
      });
    }
    const deadline = Date.now() + approvalTimeoutMs;
    let pending: string | null = null;
    for (;;) {
      if (signal.aborted) throw stopped();
      let answer;
      try {
        answer = await requestAdmission({ privateKey, ticket: t, requests, signal });
      } catch (err) {
        if (signal.aborted) throw stopped();
        // Once the admitter has the request, a lost connection waits like a pending answer.
        if (pending === null || Date.now() >= deadline) throw err;
      }
      if (answer?.status === 'admitted') {
        this.logger.info(`🎟️  admitted to colony "${t.name}"`);
        return answer.entry;
      }
      if (answer?.status === 'refused')
        throw new BitbreakError(answer.code, `the inviter's node refused the ticket: ${answer.message}`, {
          rule: answer.rule,
        });
      if (answer?.status === 'pending') pending = answer.request;
      if (Date.now() >= deadline)
        throw new BitbreakError('wrong_state', `the admission request ${pending} waits for the inviter's approval`, {
          rule: 'admission-pending',
          details: { request: pending },
        });
      await sleep(Math.min(RESEND_MS, Math.max(0, deadline - Date.now())), undefined, { signal }).catch(() => {});
    }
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
    const cipher = await this.cipher(h);
    let record: ResultRecord;
    try {
      record = await getRecord<ResultRecord>(h.peer.ipfs, d.result, { timeoutMs, cipher });
    } catch (err: any) {
      const error = `can't fetch the result record ${d.result}: ${err.message}`;
      return {
        record: null,
        artifact: null,
        input: { retrievable: false, error, text: null, bytes: 0, contentType: d.contentType },
      };
    }
    const artifact = await fetchArtifact(h.peer.ipfs, record, { timeoutMs, cipher });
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
      throw new BitbreakError('no_colony', 'this node holds no colony yet: found one, or open one with a ticket', {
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

/** A duration option in milliseconds, or `bad_request`. */
function duration(ms: unknown, name: string): number {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0)
    throw new BitbreakError('bad_request', `${name} is a whole number of milliseconds`, { rule: 'invalid-options' });
  return ms;
}

/** Loopback and link-local multiaddrs: they reach a node only from its own host or network link. */
const LOCAL_ADDRESS = /^\/(ip4\/(127\.|169\.254\.)|ip6\/(::1\/|fe80:)|ip6zone\/|dns[46]?\/localhost\/)/i;

/**
 * A ticket's list of addresses, at most MAX_ADDRESSES, each once: the host's own, the public ones
 * the inviter gave, then `more`. The public ones always fit, so the host's own make room for them.
 */
function ticketAddresses(own: string[], given: string[], more: string[] = []): string[] {
  const out = new Set<string>();
  for (const a of own) if (out.size < MAX_ADDRESSES - given.length && !given.includes(a)) out.add(a);
  for (const a of [...given, ...more]) if (out.size < MAX_ADDRESSES) out.add(a);
  return [...out];
}

/**
 * Multiaddrs for a ticket, each ending in `/p2p/<peer>` of the host they reach. An address without
 * a peer id gets it; one that names another peer, or isn't a multiaddr, is `bad_request`.
 */
function withPeerId(addrs: unknown, peer: string, name: string): string[] {
  if (addrs === undefined) return [];
  const bad = (why: string) => new BitbreakError('bad_request', `${name}: ${why}`, { rule: 'invalid-address' });
  if (!Array.isArray(addrs)) throw bad('expected a list of multiaddrs');
  if (addrs.length > MAX_ADDRESSES) throw bad(`a ticket holds at most ${MAX_ADDRESSES} addresses`);
  return addrs.map((a) => {
    if (typeof a !== 'string') throw bad('expected a list of multiaddrs');
    try {
      multiaddr(a);
    } catch {
      throw bad(`"${a}" is not a multiaddr`);
    }
    const id = peerIdIn(a);
    if (id === null) return `${a}/p2p/${peer}`;
    if (id !== peer) throw bad(`"${a}" names another peer than this node's`);
    return a;
  });
}
