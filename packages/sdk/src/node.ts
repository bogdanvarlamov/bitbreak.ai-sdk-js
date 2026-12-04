// The public node: one peer, a root group, optional working groups and a solicitation channel.
// Ported from the PoC's startAgent() in lib/agent.js. A node is both a requester and a worker:
// it executes only the types registered with work(), and it can always post.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { multiaddr } from '@multiformats/multiaddr';
import { pin, putRecord } from './blocks.js';
import { GroupRuntime, type Activity, type ExternalClaim, type WorkerRegistration } from './group.js';
import type { AcceptFn, HandlerResult, WorkOptions } from './handler.js';
import {
  addressesOf,
  announceHeads,
  bounded,
  createPeer,
  openGroupDb,
  redialBootstrap,
  stopPeer,
  waitForSync,
  type Peer,
} from './network.js';
import { resolveOptions, type NodeOptions, type ResolvedOptions } from './options.js';
import { isStuck, nextPlanAction, planProgress } from './plan.js';
import { fetchArtifact, loadResult } from './receipt.js';
import { loadOrCreateEncKey, seal, unseal, type EncKey } from './seal.js';
import { parseLogEntry, shortId } from './state.js';
import type { AcceptedResult, PlanDef, TaskDef, TaskState } from './types.js';

const randomHex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');

export interface WorkingGroupSpec {
  id: string;
  name: string;
  network: 'public' | 'private';
  write_access: 'admin' | 'open';
  admins: string[];
  swarm_key: string;
  password: string;
  auto_close: boolean;
  include_log?: boolean;
  purpose: string;
  address?: string;
  bootstrap?: string[];
  owner?: string;
}

export interface Invite extends WorkingGroupSpec {
  kind: 'poc-invite';
  v: 1;
  address: string;
  bootstrap: string[];
  parent: string;
  owner: string;
}

export interface OpenWorkingGroupOptions {
  id?: string;
  network?: 'public' | 'private';
  password?: string;
  auto_close?: boolean;
  include_log?: boolean;
  purpose?: string;
  solicit?: {
    title?: string;
    description?: string;
    worker_types?: string[];
    max_workers?: number;
    accept?: 'auto' | 'manual';
  };
}

interface Working {
  rt: GroupRuntime;
  spec: WorkingGroupSpec;
  role: 'owner' | 'member';
  ownPeer: Peer | null;
  addrs: () => string[];
}

export interface NodeIdentity {
  peerId: string;
  writeIdentity: string;
  encPublicKey: string;
  addresses: string[];
  group: string;
  dbAddress: string;
  isAdmin: boolean;
  canWrite: boolean;
  admins: string[];
}

export interface RunOptions {
  accept?: AcceptFn;
  /** Give up waiting after this long. Defaults to no limit. */
  timeoutMs?: number;
  /** Working group id. Defaults to the root group. */
  group?: string;
}

export class BitbreakNode extends EventEmitter {
  readonly opts: ResolvedOptions;
  peer!: Peer;
  root!: GroupRuntime;
  myId = '';
  private enc!: EncKey;
  private workers: WorkerRegistration[] = [];
  private acceptFns = new Map<string, AcceptFn>();
  private reviewers = new Map<string, AcceptFn>();
  private working = new Map<string, Working>();
  private registry: { groups: Record<string, any> } = { groups: {} };
  private channel: { db: any; state: Map<string, any> } | null = null;
  private timers: NodeJS.Timeout[] = [];
  private ticking = false;
  private stopped = false;
  private applied = new Set<string>();
  private opening = new Set<string>();
  private admitting = new Set<string>();
  private closing = new Set<string>();

  constructor(options: NodeOptions) {
    super();
    this.setMaxListeners(0);
    this.opts = resolveOptions(options);
  }

  override on(event: 'activity', fn: (a: Activity) => void): this;
  override on(event: 'state', fn: (group: string) => void): this;
  override on(event: 'stopped', fn: () => void): this;
  override on(event: string | symbol, fn: (...args: any[]) => void): this;
  override on(event: string | symbol, fn: (...args: any[]) => void): this {
    return super.on(event, fn);
  }

  private get logger() {
    return this.opts.logger;
  }

  private groupCtx() {
    return {
      opts: this.opts,
      myId: this.myId,
      logger: this.logger,
      workers: this.workers,
      acceptFns: this.acceptFns,
      reviewers: this.reviewers,
      activity: (a: Activity) => this.emit('activity', a),
      stateChanged: (g: string) => this.emit('state', g),
      wrote: (db: any) => this.announceSoon(db),
    };
  }

  async start() {
    const o = this.opts;
    this.peer = await createPeer({ dataDir: o.dataDir, network: o.network, logger: this.logger });
    this.myId = this.peer.ipfs.libp2p.peerId.toString();
    this.enc = loadOrCreateEncKey(o.dataDir, (m) => this.logger.warn(m));
    const db = await openGroupDb(this.peer, {
      group: o.group,
      writeAccess: o.writeAccess.mode,
      admins: o.writeAccess.admins,
      dbAddress: o.dbAddress,
      encryptionPassword: o.encryptionPassword,
    });
    this.root = new GroupRuntime(this.groupCtx(), this.peer, db, {
      group: o.group,
      encryptionPassword: o.encryptionPassword,
      label: '',
      postsWork: true,
      executes: true,
    });
    await this.root.init();
    const a = this.root.access;
    this.logger.info(
      `🟢 node ${this.myId} | group ${o.group} | ${o.network.swarmKey ? 'private (swarm key)' : o.network.mode}`,
    );
    this.logger.info(`   db address: ${db.address}`);
    this.logger.info(
      `   write identity: ${a.me} | ${a.mode === 'admin' ? (a.isAdmin ? 'ADMIN' : a.canWrite ? 'granted' : 'NOT granted') : 'open group'}`,
    );
    for (const addr of addressesOf(this.peer)) this.logger.info(`   listening: ${addr}`);
    if (a.mode === 'admin' && !a.canWrite) {
      this.logger.warn(
        `⚠️  this node can read the group but not write to it. Ask an admin to grant write identity ${a.me}`,
      );
    }
    this.peer.ipfs.libp2p.addEventListener('peer:connect', (evt: any) => {
      this.logger.debug?.(`🔗 connected to peer ${shortId(evt.detail?.toString?.())}`);
      this.scheduleAnnounce();
    });

    this.loadRegistry();
    if (o.channel) {
      const cdb = await openGroupDb(this.peer, {
        group: `channel-${o.channel.name}`,
        writeAccess: o.channel.writeAccess,
        admins: o.channel.admins,
        encryptionPassword: '',
      });
      this.channel = { db: cdb, state: new Map() };
      cdb.events.on('update', () => {
        this.channelTick().catch(() => {});
      });
      this.logger.info(`   channel: ${o.channel.name} | ${cdb.address}`);
    }
    for (const [id, entry] of Object.entries(this.registry.groups)) {
      if (entry.status !== 'open') continue;
      try {
        await this.attachWorking(entry.spec, entry.role);
        this.logger.info(`♻️  reopened working group ${id} (${entry.role})`);
      } catch (e: any) {
        this.logger.error(`could not reopen working group ${id}: ${e.message}`);
      }
    }
    this.timers.push(
      setInterval(() => this.tick().catch((e) => this.logger.error(`scan failed: ${e.message}`)), o.scanMs),
    );
    // Heals entries a peer failed to verify or never saw. One small pubsub message per log.
    this.timers.push(setInterval(() => this.announce(), 15000));
    if (o.network.bootstrap.length)
      this.timers.push(setInterval(() => redialBootstrap(this.peer).catch(() => {}), 10000));
    await this.tick();
    return this;
  }

  // ---- work and posting ------------------------------------------------------------------

  /** Claim and run tasks of these types. Can be called more than once with different types. */
  work(options: WorkOptions) {
    if (!options || !Array.isArray(options.types) || !options.types.length)
      throw new Error('work() needs a non-empty "types" array');
    if (typeof options.handler !== 'function') throw new Error('work() needs a "handler" function');
    const concurrency = options.concurrency ?? 4;
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('"concurrency" must be a positive integer');
    this.workers.push({ types: options.types.map(String), handler: options.handler, concurrency, running: 0 });
    this.logger.info(`👷 working types: ${options.types.join(', ')} (concurrency ${concurrency})`);
    this.scanAll();
    return this;
  }

  /**
   * Review results on the requester's behalf: this node takes the receipt of any task whose
   * delivery.confirm_by is `type`, and runs `accept` after the built-in checks. A node never
   * reviews results it produced itself.
   */
  review(options: { type: string; accept: AcceptFn }) {
    if (!options?.type || typeof options.accept !== 'function')
      throw new Error('review() needs a "type" and an "accept" function');
    this.reviewers.set(String(options.type), options.accept);
    this.logger.info(`🧐 reviewing type: ${options.type}`);
    this.scanAll();
    return this;
  }

  /** The worker types registered with work(), plus the types this node reviews. */
  types(): string[] {
    return [...new Set([...this.workers.flatMap((w) => w.types), ...this.reviewers.keys()])];
  }

  group(id?: string): GroupRuntime {
    if (!id || id === this.opts.group) return this.root;
    const w = this.working.get(id);
    if (!w) throw new Error(`no working group "${id}" open on this node`);
    return w.rt;
  }

  post(task: TaskDef, opts: { accept?: AcceptFn; group?: string } = {}) {
    return this.group(opts.group).post(task, opts.accept);
  }

  postPlan(plan: PlanDef, opts: { accept?: AcceptFn; group?: string } = {}) {
    return this.group(opts.group).postPlan(plan, opts.accept);
  }

  /** Post a task and wait until it is accepted. Rejects when it is rejected for good or runs out of attempts. */
  async run(task: TaskDef, opts: RunOptions = {}): Promise<AcceptedResult> {
    const { task_id } = await this.post(task, opts);
    return this.waitForResult(task_id, opts);
  }

  /** Wait for a task to be accepted and return its result. */
  async waitForResult(
    taskId: string,
    { timeoutMs, group }: { timeoutMs?: number; group?: string } = {},
  ): Promise<AcceptedResult> {
    const rt = this.group(group);
    const t = await this.waitFor(
      () => {
        const s = rt.state.get(taskId);
        if (!s) return undefined;
        if (s.status === 'acknowledged') return s;
        if (s.status === 'rejected' || isStuck(s, this.opts.maxAttempts))
          throw new Error(`task ${taskId} ${s.status}: ${s.error || 'no reason given'}`);
        return undefined;
      },
      timeoutMs,
      `task ${taskId}`,
    );
    return rt.getAccepted(t.task_id);
  }

  /** Wait until fn returns a value. fn may throw to give up. */
  waitFor<T>(fn: () => T | undefined, timeoutMs?: number, what = 'condition'): Promise<T> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const poll = setInterval(check, 1000);
      const done = () => {
        this.off('state', check);
        clearInterval(poll);
        if (timer) clearTimeout(timer);
      };
      function check() {
        try {
          const v = fn();
          if (v !== undefined) {
            done();
            resolve(v);
          }
        } catch (e) {
          done();
          reject(e);
        }
      }
      if (timeoutMs)
        timer = setTimeout(
          () => (done(), reject(new Error(`timed out after ${timeoutMs}ms waiting for ${what}`))),
          timeoutMs,
        );
      this.on('state', check);
      check();
    });
  }

  /**
   * Accepted results as they arrive, for a plan or a list of task ids. Ends when every task is
   * accepted; throws when a task is stuck.
   */
  async *results(sel: { planId?: string; taskIds?: string[]; group?: string }): AsyncGenerator<AcceptedResult> {
    const rt = this.group(sel.group);
    const seen = new Set<string>();
    for (;;) {
      let ids = sel.taskIds || [];
      if (sel.planId) {
        const plan = rt.state.plans.get(sel.planId);
        if (!plan?.waves) throw new Error(`no plan "${sel.planId}" in group ${rt.name}`);
        ids = plan.waves.flat().map((t) => String(t.task_id));
      }
      for (const id of ids) {
        const t = rt.state.get(id);
        if (t?.status === 'acknowledged' && !seen.has(id)) {
          seen.add(id);
          yield await rt.getAccepted(id);
        } else if (t && (t.status === 'rejected' || isStuck(t, this.opts.maxAttempts))) {
          throw new Error(`task ${id} ${t.status}: ${t.error || 'no reason given'}`);
        }
      }
      if (ids.length && ids.every((id) => seen.has(id))) return;
      await new Promise<void>((r) => {
        const done = () => {
          clearTimeout(t);
          this.off('state', done);
          r();
        };
        const t = setTimeout(done, 1000);
        this.once('state', done);
      });
    }
  }

  /** A task's result. By default only accepted results; `requireAccepted: false` also returns delivered ones. */
  getResult(taskId: string, opts: { group?: string; requireAccepted?: boolean } = {}) {
    return this.group(opts.group).getAccepted(taskId, { requireAccepted: opts.requireAccepted ?? true });
  }

  task(taskId: string, group?: string): TaskState | undefined {
    return this.group(group).state.get(taskId);
  }

  tasks(group?: string): TaskState[] {
    return [...this.group(group).state.values()];
  }

  plans(group?: string) {
    const rt = this.group(group);
    return [...rt.state.plans.values()].map((p) => {
      const progress = planProgress(p, rt.state, { maxAttempts: this.opts.maxAttempts });
      const next = nextPlanAction(p, rt.state, { maxAttempts: this.opts.maxAttempts });
      return {
        plan_id: p.plan_id,
        requester_id: p.requester_id,
        completed: p.completed,
        blocked: next.action === 'blocked',
        waves: progress.waves,
      };
    });
  }

  grant(ids: string[], group?: string) {
    return this.group(group).grant(ids);
  }

  receive(taskId: string, verdict: { accept: boolean; reason?: string; retry?: boolean }, group?: string) {
    return this.group(group).receiveManually(taskId, verdict);
  }

  identity(): NodeIdentity {
    const a = this.root.access;
    return {
      peerId: this.myId,
      writeIdentity: this.peer.orbitdb.identity.id,
      encPublicKey: this.enc.publicKey,
      addresses: addressesOf(this.peer),
      group: this.opts.group,
      dbAddress: this.root.db.address,
      isAdmin: a.isAdmin,
      canWrite: a.canWrite,
      admins: a.admins,
    };
  }

  /** Wait until a peer has joined the root group and updates have gone quiet. */
  sync(maxMs = this.opts.syncWaitMs) {
    return waitForSync(this.root.db, { maxMs }).then(async (r) => {
      await this.root.refresh();
      await this.root.refreshAccess();
      return r;
    });
  }

  // ---- external workers (daemon / MCP) ----------------------------------------------------

  claimable(types: string[], group?: string) {
    return this.group(group).claimable(types);
  }
  claimExternal(taskId: string, types: string[], group?: string): Promise<ExternalClaim> {
    return this.group(group).claimExternal(taskId, types);
  }
  dropExternal(taskId: string, group?: string) {
    return this.group(group).dropExternal(taskId);
  }
  heartbeatExternal(taskId: string, group?: string) {
    return this.group(group).heartbeatExternal(taskId);
  }
  submitExternal(taskId: string, result: HandlerResult, group?: string) {
    return this.group(group).submitExternal(taskId, result);
  }
  failExternal(taskId: string, error: string, group?: string) {
    return this.group(group).failExternal(taskId, error);
  }
  releaseExternal(taskId: string, group?: string) {
    return this.group(group).releaseExternal(taskId);
  }

  // ---- inbox-style items -----------------------------------------------------------------

  /**
   * Handle one inbox item: a task, a plan ({ plan_id, waves }), a grant ({ grant: [...] }),
   * { open_group }, { close_group }, { accept: { solicitation, applicant } }, or any of these
   * wrapped as { group: "<working group id>", ... }.
   */
  async handle(def: any): Promise<string> {
    if (def && typeof def === 'object') {
      if (def.open_group) return this.openWorkingGroup(def.open_group);
      if (def.close_group) return this.closeWorkingGroup(def.close_group);
      if (def.accept && def.accept.solicitation) return this.acceptApplicant(def.accept);
      if (def.group) {
        const w = this.working.get(String(def.group));
        if (!w || w.role !== 'owner') throw new Error(`no open working group "${def.group}" owned by this node`);
        const { group: _g, ...rest } = def;
        return this.handleIn(w.rt, rest);
      }
    }
    return this.handleIn(this.root, def);
  }

  private async handleIn(rt: GroupRuntime, def: any): Promise<string> {
    const pre = rt.cfg.label ? `[${rt.cfg.label}] ` : '';
    if (def && typeof def === 'object' && ('grant' in def || 'revoke' in def)) {
      if ('revoke' in def) {
        throw new Error(
          'revoking write access is not supported: OrbitDB re-checks old entries against the current list, so revoking a ' +
            'writer who already wrote breaks sync for the whole group. Create a new group instead.',
        );
      }
      const ids = Array.isArray(def.grant) ? def.grant : [def.grant];
      await rt.grant(ids);
      return `${pre}🔑 granted write access to ${ids.map(shortId).join(', ')}`;
    }
    if (def && typeof def === 'object' && 'waves' in def) {
      const p = await rt.postPlan(def);
      return `${pre}🗺️  queued plan ${p.plan_id}`;
    }
    const t = await rt.post(def);
    return `${pre}📥 queued task ${t.task_id}`;
  }

  // ---- working groups --------------------------------------------------------------------

  private registryFile() {
    return path.join(this.opts.dataDir, 'groups.json');
  }
  private loadRegistry() {
    try {
      this.registry = JSON.parse(fs.readFileSync(this.registryFile(), 'utf8'));
    } catch {
      this.registry = { groups: {} };
    }
  }
  private saveRegistry() {
    fs.mkdirSync(this.opts.dataDir, { recursive: true });
    fs.writeFileSync(this.registryFile(), JSON.stringify(this.registry, null, 2), { mode: 0o600 });
  }

  private async attachWorking(spec: WorkingGroupSpec, role: 'owner' | 'member'): Promise<Working> {
    let p = this.peer;
    let ownPeer: Peer | null = null;
    if (spec.network === 'private') {
      // A swarm key applies to a whole libp2p node, so a private working group needs its own.
      ownPeer = await createPeer({
        dataDir: path.join(this.opts.dataDir, 'groups', spec.id),
        network: {
          ...this.opts.network,
          mode: 'private',
          swarmKey: spec.swarm_key,
          mdns: false,
          bootstrap: role === 'member' ? spec.bootstrap || [] : [],
          tcpPort: 0,
          wsPort: 0,
        },
        logger: this.logger,
      });
      p = ownPeer;
    } else if (role === 'member') {
      for (const a of spec.bootstrap || []) {
        try {
          await this.peer.ipfs.libp2p.dial(multiaddr(a));
        } catch {}
      }
    }
    const db = await openGroupDb(p, {
      group: spec.name,
      writeAccess: spec.write_access,
      admins: spec.admins || [],
      encryptionPassword: spec.password || '',
    });
    if (spec.address && db.address !== spec.address) {
      this.logger.warn(
        `⚠️  [wg:${spec.id}] opened ${db.address} but the invite names ${spec.address}; the invite may be stale`,
      );
    }
    const rt = new GroupRuntime(this.groupCtx(), p, db, {
      group: spec.name,
      encryptionPassword: spec.password || '',
      label: `wg:${spec.id}`,
      postsWork: role === 'owner',
      executes: true,
      trustOwner: role === 'member' ? spec.admins?.[0] || null : null,
    });
    await rt.init();
    const w: Working = { rt, spec, role, ownPeer, addrs: () => addressesOf(p) };
    this.working.set(spec.id, w);
    return w;
  }

  private inviteFor(w: Working): Invite {
    return {
      kind: 'poc-invite',
      v: 1,
      ...w.spec,
      address: w.rt.db.address,
      swarm_key: w.spec.swarm_key || '',
      password: w.spec.password || '',
      bootstrap: w.addrs(),
      parent: this.opts.group,
      owner: this.myId,
    };
  }

  /** Open a short-lived working group. Returns a line describing it; the invite is written to <dataDir>/invites. */
  async openWorkingGroup(cmd: OpenWorkingGroupOptions = {}): Promise<string> {
    const id = String(cmd.id || `wg-${randomHex(3)}`);
    if (!/^[\w.-]{1,64}$/.test(id))
      throw new Error(`working group id "${id}" must be 1-64 letters, digits, ".", "_" or "-"`);
    if (this.registry.groups[id])
      throw new Error(`working group "${id}" already exists (${this.registry.groups[id].status}); use a new id`);
    const network = cmd.network === 'private' ? 'private' : 'public';
    const spec: WorkingGroupSpec = {
      id,
      name: `wg-${this.opts.group}-${id}-${randomHex(4)}`,
      network,
      // Private: the swarm key is the membership, so writing is open inside the network.
      write_access: network === 'private' ? 'open' : 'admin',
      admins: network === 'private' ? [] : [this.peer.orbitdb.identity.id],
      swarm_key: network === 'private' ? randomHex(32) : '',
      password: network === 'private' ? randomHex(16) : cmd.password || '',
      auto_close: Boolean(cmd.auto_close),
      include_log: Boolean(cmd.include_log),
      purpose: cmd.purpose || '',
    };
    const w = await this.attachWorking(spec, 'owner');
    this.registry.groups[id] = {
      spec: { ...spec, address: w.rt.db.address },
      role: 'owner',
      status: 'open',
      opened_at: Date.now(),
    };
    this.saveRegistry();
    await this.root.append({
      type: 'group_opened',
      group_id: id,
      address: w.rt.db.address,
      network,
      purpose: spec.purpose,
      by: this.myId,
      ts: Date.now(),
    });
    const inviteDir = path.join(this.opts.dataDir, 'invites');
    fs.mkdirSync(inviteDir, { recursive: true });
    const inviteFile = path.join(inviteDir, `${id}.json`);
    fs.writeFileSync(inviteFile, JSON.stringify(this.inviteFor(w), null, 2), { mode: 0o600 });
    let line = `🏗️  opened ${network} working group ${id} | ${w.rt.db.address} | out-of-band invite: ${inviteFile}`;
    if (cmd.solicit) line += `\n${await this.postSolicitation(id, cmd.solicit)}`;
    return line;
  }

  /** The invite for a working group this node owns. Contains its keys: share it only with members. */
  invite(id: string): Invite {
    const w = this.working.get(id);
    if (!w || w.role !== 'owner') throw new Error(`no open working group "${id}" owned by this node`);
    return this.inviteFor(w);
  }

  private async copyResultsUp(w: Working) {
    const out: Array<{ task_id: string; status: string; result_cid?: string }> = [];
    for (const task of w.rt.state.values()) {
      if (task.status !== 'acknowledged') {
        out.push({ task_id: task.task_id, status: task.status });
        continue;
      }
      const rec = await loadResult(w.rt.ipfs, task, { password: w.rt.password });
      const art = await fetchArtifact(w.rt.ipfs, rec, task.delivery, { password: w.rt.password });
      const copy = {
        task_id: task.task_id,
        from_group: w.spec.id,
        output: art.ok ? (art.text ?? null) : null,
        output_base64: art.ok && art.text == null && art.bytes ? Buffer.from(art.bytes).toString('base64') : undefined,
        content_type: art.contentType,
        summary: rec.summary || null,
        model: rec.model || null,
        finish_reason: rec.finish_reason || null,
        usage: rec.usage || null,
        source_result_cid: task.result_cid,
        worker_id: task.worker_id || null,
      };
      const cid = await putRecord(this.peer.ipfs, JSON.parse(JSON.stringify(copy)), {
        password: this.opts.encryptionPassword,
      });
      await pin(this.peer.ipfs, cid).catch(() => {});
      out.push({ task_id: task.task_id, status: 'acknowledged', result_cid: cid });
    }
    return out;
  }

  async closeWorkingGroup(cmd: { id: string; include_log?: boolean }): Promise<string> {
    const id = String(cmd.id || '');
    const w = this.working.get(id);
    if (!w || w.role !== 'owner') throw new Error(`no open working group "${id}" owned by this node`);
    const results = await this.copyResultsUp(w);
    await w.rt.append({ type: 'group_closed', group_id: id, by: this.myId, ts: Date.now() });
    const heads = (await w.rt.db.log.heads()).map((e: any) => e.hash);
    let log_cid: string | undefined;
    if (cmd.include_log) {
      const entries = (await w.rt.db.all()).map((e: any) => ({ hash: e.hash, value: e.value }));
      log_cid = await putRecord(
        this.peer.ipfs,
        { group_id: id, address: w.rt.db.address, heads, entries },
        { password: this.opts.encryptionPassword },
      );
      await pin(this.peer.ipfs, log_cid).catch(() => {});
    }
    await this.root.append({
      type: 'group_closed',
      group_id: id,
      address: w.rt.db.address,
      heads,
      results,
      ...(log_cid ? { log_cid } : {}),
      by: this.myId,
      ts: Date.now(),
    });
    if (this.channel) {
      for (const sol of this.channel.state.values()) {
        if (sol.group_id === id && sol.by === this.myId && !sol.closed)
          await this.channelAppend({ type: 'solicitation_closed', sol_id: sol.sol_id, ts: Date.now() });
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    await this.retire(id, 'closed');
    const acked = results.filter((r) => r.status === 'acknowledged').length;
    return `🔒 closed working group ${id} | ${acked}/${results.length} accepted result(s) copied to "${this.opts.group}"${log_cid ? ` | log ${log_cid}` : ''}`;
  }

  private async retire(id: string, status: string) {
    const w = this.working.get(id);
    if (!w) return;
    this.working.delete(id);
    await w.rt.close();
    if (w.ownPeer) await stopPeer(w.ownPeer).catch(() => {});
    if (this.registry.groups[id]) {
      this.registry.groups[id].status = status;
      this.registry.groups[id].closed_at = Date.now();
      this.saveRegistry();
    }
  }

  /** Join a working group from an invite. Returns null when already joined. */
  async joinWorkingGroup(invite: Invite, how = 'invite'): Promise<string | null> {
    if (!invite || invite.kind !== 'poc-invite' || !invite.id || !invite.name)
      throw new Error('not a working-group invite');
    const known = this.registry.groups[invite.id];
    if (known && known.spec?.name === invite.name) return null;
    const w = await this.attachWorking({ ...invite }, 'member');
    this.registry.groups[invite.id] = { spec: { ...invite }, role: 'member', status: 'open', joined_at: Date.now() };
    this.saveRegistry();
    const a = w.rt.access;
    return `🤝 joined working group ${invite.id} (${how}) | ${invite.network} | write identity ${shortId(a.me)}: ${a.canWrite ? 'can write' : 'waiting for a grant'}`;
  }

  workingGroups() {
    return [...this.working.values()].map((w) => ({
      id: w.spec.id,
      role: w.role,
      network: w.spec.network,
      address: w.rt.db.address,
    }));
  }

  private async lifecycleTick() {
    for (const [id, w] of [...this.working]) {
      const st = w.rt.state;
      if (w.role === 'member') {
        if (st.groups.get(id)?.closed) {
          await this.retire(id, 'left');
          this.logger.info(`👋 left working group ${id}: closed by its orchestrator`);
        }
        continue;
      }
      if (!w.spec.auto_close || this.closing.has(id)) continue;
      const tasks = [...st.values()];
      if (!tasks.length) continue;
      const settled = (t: TaskState) =>
        t.status === 'acknowledged' || t.status === 'rejected' || isStuck(t, this.opts.maxAttempts);
      const plansDone = [...st.plans.values()].every(
        (p) => p.completed || nextPlanAction(p, st, { maxAttempts: this.opts.maxAttempts }).action === 'blocked',
      );
      if (tasks.every(settled) && plansDone) {
        this.closing.add(id);
        try {
          this.logger.info(await this.closeWorkingGroup({ id, include_log: w.spec.include_log }));
        } catch (e: any) {
          this.logger.error(`could not auto-close working group ${id}: ${e.message}`);
        } finally {
          this.closing.delete(id);
        }
      }
    }
  }

  // ---- channel ---------------------------------------------------------------------------

  private async channelAppend(evt: any) {
    await this.channel!.db.add(JSON.parse(JSON.stringify(evt)));
    this.announceSoon(this.channel!.db);
    await this.channelRefresh();
  }

  private async channelRefresh() {
    const sols = new Map<string, any>();
    const get = (id: string) => {
      if (!sols.has(id)) sols.set(id, { sol_id: id, applications: [], invitations: [], closed: false });
      return sols.get(id);
    };
    for (const e of await this.channel!.db.all()) {
      const v = parseLogEntry(e);
      if (!v?.sol_id) continue;
      const s = get(v.sol_id);
      if (v.type === 'solicitation' && !s.by)
        Object.assign(s, v, { applications: s.applications, invitations: s.invitations, closed: s.closed });
      else if (v.type === 'application' && !s.applications.some((a: any) => a.write_identity === v.write_identity))
        s.applications.push(v);
      else if (v.type === 'invitation') s.invitations.push(v);
      else if (v.type === 'solicitation_closed') s.closed = true;
    }
    this.channel!.state = sols;
  }

  solicitations() {
    return [...(this.channel?.state.values() || [])];
  }

  private async postSolicitation(groupId: string, solicit: NonNullable<OpenWorkingGroupOptions['solicit']>) {
    if (!this.channel) throw new Error('"solicit" needs a channel: set the channel option');
    const evt = {
      type: 'solicitation',
      sol_id: `${groupId}-${randomHex(3)}`,
      group_id: groupId,
      title: solicit.title || groupId,
      description: solicit.description || '',
      worker_types: Array.isArray(solicit.worker_types) ? solicit.worker_types : [],
      max_workers: Number.isInteger(solicit.max_workers) && solicit.max_workers! > 0 ? solicit.max_workers : 1,
      accept: solicit.accept === 'manual' ? 'manual' : 'auto',
      by: this.myId,
      enc_pub: this.enc.publicKey,
      ts: Date.now(),
    };
    await this.channelAppend(evt);
    return `📣 solicitation ${evt.sol_id} posted to channel ${this.opts.channel!.name} (${evt.max_workers} worker(s), ${evt.accept} accept)`;
  }

  private async admit(sol: any, app: any) {
    const key = `${sol.sol_id}:${app.write_identity}`;
    if (this.admitting.has(key)) return;
    this.admitting.add(key);
    try {
      const w = this.working.get(sol.group_id);
      if (!w) throw new Error(`working group ${sol.group_id} is not open`);
      if (w.spec.write_access === 'admin') await w.rt.grant([app.write_identity]);
      const sealed = seal(this.inviteFor(w), app.enc_pub);
      await this.channelAppend({
        type: 'invitation',
        sol_id: sol.sol_id,
        to: app.write_identity,
        sealed,
        ts: Date.now(),
      });
      this.logger.info(
        `✉️  admitted ${shortId(app.applicant)} to working group ${sol.group_id} (solicitation ${sol.sol_id})`,
      );
    } finally {
      this.admitting.delete(key);
    }
  }

  async acceptApplicant(cmd: { solicitation: string; applicant: string }) {
    if (!this.channel) throw new Error('no channel configured');
    await this.channelRefresh();
    const sol = this.channel.state.get(String(cmd.solicitation || ''));
    if (!sol || sol.by !== this.myId) throw new Error(`no solicitation "${cmd.solicitation}" posted by this node`);
    const app = sol.applications.find((a: any) => a.write_identity === cmd.applicant || a.applicant === cmd.applicant);
    if (!app) throw new Error(`no application from "${cmd.applicant}" on ${sol.sol_id}`);
    await this.admit(sol, app);
    return `✅ accepted ${shortId(app.applicant)} on ${sol.sol_id}`;
  }

  private channelTicking = false;
  private async channelTick() {
    if (!this.channel || this.stopped || this.channelTicking) return;
    this.channelTicking = true;
    try {
      await this.channelTickOnce();
    } finally {
      this.channelTicking = false;
    }
  }

  private async channelTickOnce() {
    await this.channelRefresh();
    const meWrite = this.peer.orbitdb.identity.id;
    const myTypes = this.types();
    for (const sol of this.channel!.state.values()) {
      if (!sol.by) continue;
      if (sol.by === this.myId) {
        if (sol.closed) continue;
        const invited = new Set(sol.invitations.map((i: any) => i.to));
        if (sol.accept === 'auto') {
          for (const app of sol.applications) {
            if (invited.size >= sol.max_workers) break;
            if (invited.has(app.write_identity)) continue;
            await this.admit(sol, app);
            invited.add(app.write_identity);
          }
        }
        if (invited.size >= sol.max_workers) {
          await this.channelAppend({ type: 'solicitation_closed', sol_id: sol.sol_id, ts: Date.now() });
          this.logger.info(`📪 solicitation ${sol.sol_id} filled (${invited.size}/${sol.max_workers})`);
        }
        continue;
      }
      if (!myTypes.length) continue;
      for (const inv of sol.invitations) {
        if (inv.to !== meWrite || this.opening.has(sol.sol_id)) continue;
        if (this.registry.groups[sol.group_id]) continue;
        this.opening.add(sol.sol_id);
        try {
          const line = await this.joinWorkingGroup(
            unseal(inv.sealed, this.enc.privateKey),
            `invited via ${sol.sol_id}`,
          );
          if (line) this.logger.info(line);
        } catch (e: any) {
          this.logger.error(`could not open invitation on ${sol.sol_id}: ${e.message}`);
        } finally {
          this.opening.delete(sol.sol_id);
        }
      }
      if (!this.opts.channel!.autoApply || sol.closed || this.applied.has(sol.sol_id)) continue;
      if (sol.applications.some((a: any) => a.write_identity === meWrite)) {
        this.applied.add(sol.sol_id);
        continue;
      }
      const wants: string[] = sol.worker_types || [];
      if (wants.length && !wants.some((t) => myTypes.includes(t))) continue;
      this.applied.add(sol.sol_id);
      await this.channelAppend({
        type: 'application',
        sol_id: sol.sol_id,
        applicant: this.myId,
        write_identity: meWrite,
        enc_pub: this.enc.publicKey,
        worker_types: myTypes,
        ts: Date.now(),
      });
      this.logger.info(`🙋 applied to solicitation ${sol.sol_id}: ${sol.title}`);
    }
  }

  private announceTimer: NodeJS.Timeout | null = null;
  private scheduleAnnounce() {
    if (this.announceTimer || this.stopped) return;
    // Give gossipsub a moment to form the mesh with the new peer.
    this.announceTimer = setTimeout(() => {
      this.announceTimer = null;
      this.announce();
    }, 2000);
  }

  private pendingAnnounce = new Map<any, NodeJS.Timeout>();
  /** Re-announce one log's heads a few seconds after a write, in case the first publish found no mesh. */
  private announceSoon(db: any) {
    if (this.stopped || this.pendingAnnounce.has(db)) return;
    this.pendingAnnounce.set(
      db,
      setTimeout(() => {
        this.pendingAnnounce.delete(db);
        if (!this.stopped) announceHeads(db);
      }, 3000),
    );
  }

  private announce() {
    if (this.stopped || !this.root) return;
    announceHeads(this.root.db);
    for (const w of this.working.values()) announceHeads(w.rt.db);
    if (this.channel) announceHeads(this.channel.db);
  }

  // ---- loop ------------------------------------------------------------------------------

  private scanAll() {
    if (!this.root) return;
    this.root.scan();
    for (const w of this.working.values()) w.rt.scan();
  }

  private async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      await this.root.refreshAccess();
      for (const w of this.working.values()) await w.rt.refreshAccess();
      await this.channelTick().catch((e) => this.logger.error(`channel error: ${e.message}`));
      await this.lifecycleTick();
      this.scanAll();
    } finally {
      this.ticking = false;
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    if (this.announceTimer) clearTimeout(this.announceTimer);
    for (const t of this.pendingAnnounce.values()) clearTimeout(t);
    for (const w of this.working.values()) {
      await w.rt.close();
      if (w.ownPeer) await stopPeer(w.ownPeer).catch(() => {});
    }
    if (this.channel) await bounded(this.channel.db.close());
    if (this.root) await this.root.close();
    if (this.peer) await stopPeer(this.peer);
    this.emit('stopped');
  }
}

/** Create and start a node. */
export async function createNode(options: NodeOptions): Promise<BitbreakNode> {
  const node = new BitbreakNode(options);
  try {
    await node.start();
  } catch (e) {
    await node.stop().catch(() => {});
    throw e;
  }
  return node;
}
