// One group's runtime: replay its log, claim and run tasks, receive results, release plan waves.
// Ported from the PoC's attachGroup() in lib/agent.js. Logging goes to the node's logger and
// activity events instead of the console.
import { putRecord, pin } from './blocks.js';
import { deliver, normalizeDelivery, toOutput, type Output } from './delivery.js';
import type { AcceptFn, Handler, HandlerResult, WorkOptions } from './handler.js';
import { toHandlerTask } from './handler.js';
import { addressesOf, bounded, dialPeer, grantWrite, writeAccessInfo, type AccessInfo, type Peer } from './network.js';
import type { Logger, ResolvedOptions } from './options.js';
import { buildPlanEvent, nextPlanAction } from './plan.js';
import { buildTaskEvent } from './queue.js';
import { buildReceipt, fetchArtifact, loadResult, retainAccepted, validateResult } from './receipt.js';
import {
  applyEntry,
  effectiveMaxAttempts,
  evaluateTask,
  newGroupState,
  parseLogEntry,
  rebuildState,
  receiptAuthority,
  shortId,
} from './state.js';
import type { AcceptedResult, Check, GroupState, PlanDef, TaskDef, TaskState } from './types.js';

export interface WorkerRegistration extends Required<Omit<WorkOptions, 'handler'>> {
  handler: Handler;
  running: number;
}

/** Things a node reports as they happen. */
export interface Activity {
  kind:
    | 'queued'
    | 'claimed'
    | 'completed'
    | 'failed'
    | 'received'
    | 'rejected'
    | 'plan_queued'
    | 'plan_wave_released'
    | 'plan_completed'
    | 'plan_blocked'
    | 'write_access_granted'
    | 'replicated';
  group: string;
  task_id?: string;
  plan_id?: string;
  wave?: number;
  detail?: string;
}

export interface GroupContext {
  opts: ResolvedOptions;
  myId: string;
  logger: Logger;
  workers: WorkerRegistration[];
  acceptFns: Map<string, AcceptFn>;
  /** Acceptance functions for delegated receipt, by the confirm_by type this node reviews. */
  reviewers: Map<string, AcceptFn>;
  activity(a: Activity): void;
  stateChanged(group: string): void;
  /** Called after every local write, so the node can re-announce the log's heads. */
  wrote(db: any): void;
}

export interface GroupConfig {
  /** Group name, as used in task_queued.project. */
  group: string;
  encryptionPassword: string;
  label: string;
  /** This node posts work here (it is a requester in this group). */
  postsWork: boolean;
  /** This node executes tasks here. */
  executes: boolean;
  /** Whether trust.requesters applies. Working groups the node joined by invite trust their owner. */
  trustOwner?: string | null;
}

export interface ExternalClaim {
  task: TaskState;
  inputs: Record<string, AcceptedResult>;
  lease_expires: number;
}

const settledStatuses = new Set(['completed', 'acknowledged', 'rejected']);

export class GroupRuntime {
  state: GroupState = newGroupState();
  access!: AccessInfo;
  closed = false;
  private writeSeq = 0;
  private inFlight = new Set<string>();
  private receiptsInFlight = new Set<string>();
  private receiptsDone = new Set<string>();
  private loggedSkips = new Map<string, string>();
  private plansInFlight = new Set<string>();
  private loggedPlans = new Map<string, string>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private running = new Map<string, AbortController>();
  private trustCache = new Map<string, boolean | 'pending'>();
  private warnedOpenTrust = false;
  private loggedNoWrite = false;
  readonly external = new Map<string, { lease_expires: number }>();
  readonly password: string;

  constructor(
    readonly ctx: GroupContext,
    readonly peer: Peer,
    readonly db: any,
    readonly cfg: GroupConfig,
  ) {
    this.password = cfg.encryptionPassword || '';
  }

  get ipfs() {
    return this.peer.ipfs;
  }
  get name() {
    return this.cfg.group;
  }

  private log(level: 'info' | 'warn' | 'error' | 'debug', msg: string) {
    const line = this.cfg.label ? `[${this.cfg.label}] ${msg}` : msg;
    const l = this.ctx.logger;
    if (level === 'debug') l.debug?.(line);
    else l[level](line);
  }

  /** The worker types this node executes in this group. */
  myTypes(): string[] {
    if (!this.cfg.executes) return [];
    return [...new Set([...this.ctx.workers.flatMap((w) => w.types), ...this.ctx.reviewers.keys()])];
  }

  async init() {
    this.access = await writeAccessInfo(this.db, this.peer.orbitdb);
    const first = await this.refresh();
    this.log(
      'info',
      `📚 replayed ${this.state.size} task(s) from ${first.entries} log entr${first.entries === 1 ? 'y' : 'ies'}`,
    );
    if (first.undecoded > 0) this.log('warn', `⚠️  ${first.undecoded} log entries were not understood as task events`);
    this.db.events.on('update', (entry: any) => {
      const evt = parseLogEntry(entry);
      if (evt?.task_id && (evt.type !== 'task_heartbeat' || this.ctx.opts.verbose)) {
        this.log(
          'debug',
          `📨 ${evt.type} for task ${evt.task_id}${evt.worker_id ? ` by ${shortId(evt.worker_id)}` : ''}`,
        );
      }
      this.scheduleRefresh();
    });
  }

  async refresh() {
    for (;;) {
      const seq = this.writeSeq;
      const r = await rebuildState(this.db);
      if (seq !== this.writeSeq) continue;
      this.state = r.state;
      this.ctx.stateChanged(this.name);
      return r;
    }
  }

  async refreshAccess() {
    if (this.closed) return;
    const before = this.access?.canWrite;
    try {
      this.access = await writeAccessInfo(this.db, this.peer.orbitdb);
    } catch (e: any) {
      this.log('warn', `could not read the access list: ${e.message}`);
      return;
    }
    if (this.access.canWrite && !before) {
      this.log('info', '🔓 write access granted');
      this.ctx.activity({ kind: 'write_access_granted', group: this.name });
    }
  }

  private scheduleRefresh() {
    if (this.refreshTimer || this.closed) return;
    this.refreshTimer = setTimeout(async () => {
      this.refreshTimer = null;
      if (this.closed) return;
      try {
        await this.refresh();
        await this.refreshAccess();
        this.scan();
      } catch (e: any) {
        if (!this.closed) this.log('error', `state refresh failed: ${e.message}`);
      }
    }, 250);
  }

  /** Append an event and apply it locally so this node's scan sees it before the next rebuild. */
  async append(evt: any): Promise<string> {
    // OrbitDB encodes entries as IPLD, which rejects `undefined` anywhere in the value.
    const clean = JSON.parse(JSON.stringify(evt));
    this.writeSeq++;
    const hash = await this.db.add(clean);
    this.writeSeq++;
    applyEntry(this.state, { hash, value: clean });
    this.ctx.stateChanged(this.name);
    this.ctx.wrote(this.db);
    return hash;
  }

  // ---- posting ---------------------------------------------------------------------------

  requesterId() {
    return this.ctx.opts.requesterId || this.ctx.myId;
  }

  async post(def: TaskDef, accept?: AcceptFn) {
    const { event, warnings } = buildTaskEvent(def, { group: this.name, requesterId: this.requesterId() });
    for (const w of warnings) this.log('warn', `⚠️  ${w}`);
    if (this.state.get(event.task_id)?.payload != null)
      throw new Error(`task_id "${event.task_id}" already exists in this group; use a new id`);
    if (accept) this.ctx.acceptFns.set(`task:${event.task_id}`, accept);
    await this.append(event);
    this.log('info', `📥 queued task ${event.task_id} (requester ${shortId(event.requester_id)})`);
    this.ctx.activity({ kind: 'queued', group: this.name, task_id: event.task_id });
    this.scan();
    return { task_id: event.task_id, requester_id: event.requester_id };
  }

  async postPlan(def: PlanDef, accept?: AcceptFn) {
    const evt = buildPlanEvent(def, { group: this.name, requesterId: this.requesterId(), state: this.state });
    if (accept) this.ctx.acceptFns.set(`plan:${evt.plan_id}`, accept);
    await this.append(evt);
    this.log('info', `🗺️  queued plan ${evt.plan_id}: ${evt.waves.length} wave(s), ${evt.waves.flat().length} task(s)`);
    this.ctx.activity({ kind: 'plan_queued', group: this.name, plan_id: evt.plan_id });
    this.scan();
    return { plan_id: evt.plan_id, waves: evt.waves.map((w) => w.map((t) => String(t.task_id))) };
  }

  async grant(ids: string[]) {
    if (!this.access.isAdmin)
      throw new Error(`only an admin can grant write access; this node (${shortId(this.access.me)}) is not one`);
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[0-9a-f]{66}$/i.test(id)) {
        throw new Error(`"${id}" is not a write identity (66 hex characters)`);
      }
    }
    for (const id of ids) await grantWrite(this.db, id);
    await this.refreshAccess();
    this.log('info', `🔑 granted write access to ${ids.map(shortId).join(', ')}`);
  }

  // ---- trust -----------------------------------------------------------------------------

  /** true, false, or undefined while the author of the task is being looked up. */
  private trusted(task: TaskState): boolean | undefined {
    if (task.requester_id && task.requester_id === this.ctx.myId) return true;
    const t = this.ctx.opts.trust;
    let mode = t.requesters;
    if (mode === 'admins' && this.access.mode !== 'admin' && !t.explicit) {
      if (!this.warnedOpenTrust) {
        this.warnedOpenTrust = true;
        this.log(
          'warn',
          '⚠️  open group: this node accepts tasks from anyone who can write. Set trust.requesters to restrict it.',
        );
      }
      mode = 'any';
    }
    if (mode === 'any') return true;
    const cached = this.trustCache.get(task.task_id);
    if (cached === true || cached === false) return cached;
    if (cached === 'pending') return undefined;
    this.trustCache.set(task.task_id, 'pending');
    this.authorOf(task)
      .then((author) => {
        const allowed = new Set<string>(mode === 'admins' ? this.access.admins : (mode as string[]));
        allowed.add(this.access.me);
        if (this.cfg.trustOwner) allowed.add(this.cfg.trustOwner);
        const ok = Boolean(author && allowed.has(author));
        this.trustCache.set(task.task_id, ok);
        if (!ok)
          this.log(
            'info',
            `⏭️  task ${task.task_id} skipped: posted by ${shortId(author)}, who is not in trust.requesters`,
          );
        else this.scan();
      })
      .catch((e) => {
        this.trustCache.delete(task.task_id);
        this.log('warn', `could not verify who posted task ${task.task_id}: ${e.message}`);
      });
    return undefined;
  }

  /** The write identity that signed the task_queued entry. */
  private async authorOf(task: TaskState): Promise<string | null> {
    if (!task.queued_entry) {
      await this.refresh();
      task = this.state.get(task.task_id) || task;
      if (!task.queued_entry) return null;
    }
    const entry = await this.db.log.get(task.queued_entry);
    if (!entry?.identity) return null;
    const identity = await this.peer.orbitdb.identities.getIdentity(entry.identity);
    return identity?.id || null;
  }

  /**
   * Bitswap only asks connected peers for a block, and a private network has no DHT to find the
   * producer. So dial the worker that delivered a result at the addresses it recorded.
   */
  private async dialProducer(task: TaskState) {
    if (!task.worker_id || task.worker_id === this.ctx.myId || !task.worker_addrs?.length) return;
    await dialPeer(this.peer, task.worker_id, task.worker_addrs);
  }

  // ---- working ---------------------------------------------------------------------------

  private registrationFor(workerType: string): WorkerRegistration | undefined {
    return this.ctx.workers.find(
      (w) => w.types.includes(workerType) || (w.types.includes('generic') && workerType === 'generic'),
    );
  }

  private inputsReady(task: TaskState): string | null {
    for (const dep of task.needs || []) {
      const d = this.state.get(dep);
      if (d?.status !== 'acknowledged') return `waiting for input "${dep}" (${d?.status || 'not replicated yet'})`;
    }
    return null;
  }

  /** Fetch the accepted results named in task.needs. */
  async loadInputs(task: TaskState): Promise<Record<string, AcceptedResult>> {
    const inputs: Record<string, AcceptedResult> = {};
    for (const dep of task.needs || []) {
      const d = this.state.get(dep);
      if (!d || d.status !== 'acknowledged')
        throw new Error(`input "${dep}" is not accepted (${d?.status || 'unknown'})`);
      inputs[dep] = await this.getAccepted(dep);
    }
    return inputs;
  }

  /** Fetch an accepted (or at least delivered) result by task id. */
  async getAccepted(taskId: string, { requireAccepted = true } = {}): Promise<AcceptedResult> {
    const t = this.state.get(taskId);
    if (!t) throw new Error(`no task "${taskId}" in group ${this.name}`);
    if (requireAccepted && t.status !== 'acknowledged')
      throw new Error(`task "${taskId}" is ${t.status}, not accepted`);
    if (!t.result_cid) throw new Error(`task "${taskId}" has no result yet`);
    await this.dialProducer(t);
    const record = await loadResult(this.ipfs, t, { password: this.password });
    const art = await fetchArtifact(this.ipfs, record, t.delivery, { password: this.password });
    if (!art.ok) throw new Error(`cannot fetch the artifact of task "${taskId}": ${art.error}`);
    return {
      task_id: taskId,
      result_cid: t.result_cid,
      contentType: art.contentType,
      bytes: art.bytes || new Uint8Array(),
      text: art.text ?? null,
      record,
    };
  }

  private async claim(task: TaskState): Promise<number> {
    const now = Date.now();
    const lease = now + this.ctx.opts.leaseMs;
    await this.append({
      type: 'task_claimed',
      task_id: task.task_id,
      worker_id: this.ctx.myId,
      worker_type: task.worker_type || 'generic',
      claimed_at: now,
      lease_ms: this.ctx.opts.leaseMs,
      lease_expires: lease,
    });
    this.log('info', `🚀 claimed task ${task.task_id}`);
    this.ctx.activity({ kind: 'claimed', group: this.name, task_id: task.task_id });
    return lease;
  }

  async heartbeat(taskId: string): Promise<number> {
    const lease = Date.now() + this.ctx.opts.leaseMs;
    await this.append({ type: 'task_heartbeat', task_id: taskId, worker_id: this.ctx.myId, lease_expires: lease });
    return lease;
  }

  private async processTask(task: TaskState, reg: WorkerRegistration) {
    const taskId = task.task_id;
    this.inFlight.add(taskId);
    reg.running++;
    const abort = new AbortController();
    this.running.set(taskId, abort);
    let lease: number;
    try {
      lease = await this.claim(task);
    } catch (e) {
      this.inFlight.delete(taskId);
      this.running.delete(taskId);
      reg.running--;
      throw e;
    }
    const hb = setInterval(async () => {
      const cur = this.state.get(taskId);
      if (cur && (cur.status === 'acknowledged' || cur.status === 'rejected')) {
        abort.abort(new Error(`task ${taskId} was ${cur.status} while this node was working on it`));
        return;
      }
      try {
        lease = await this.heartbeat(taskId);
      } catch (e: any) {
        this.log('warn', `heartbeat failed for ${taskId}: ${e.message}`);
        if (Date.now() > lease)
          abort.abort(new Error(`lease on task ${taskId} expired: heartbeats could not be written`));
      }
    }, this.ctx.opts.heartbeatMs);
    try {
      const inputs = await this.loadInputs(task);
      const result = await reg.handler(toHandlerTask(task, this.name), {
        inputs,
        signal: abort.signal,
        log: this.ctx.logger,
        workerId: this.ctx.myId,
      });
      if (abort.signal.aborted) throw abort.signal.reason || new Error('aborted');
      await this.complete(task, result);
    } catch (err: any) {
      if (!this.closed) await this.fail(task, err?.message || String(err));
    } finally {
      clearInterval(hb);
      this.inFlight.delete(taskId);
      this.running.delete(taskId);
      reg.running--;
    }
  }

  /** Deliver a result and record task_completed. Throws (before writing) on empty or oversized output. */
  async complete(task: TaskState, result: HandlerResult) {
    const taskId = task.task_id;
    if (result == null || result.output == null) throw new Error('handler returned no output');
    const out: Output = toOutput(result.output, result.contentType);
    if (out.bytes.length === 0 || (out.text !== null && !out.text.trim())) {
      throw new Error(`handler returned empty output (finish_reason=${result.finishReason ?? 'n/a'})`);
    }
    if (out.bytes.length > this.ctx.opts.maxOutputBytes) {
      throw new Error(
        `output is ${out.bytes.length} bytes, over the limit of ${this.ctx.opts.maxOutputBytes} bytes (maxOutputBytes)`,
      );
    }
    const current = this.state.get(taskId);
    if (current && settledStatuses.has(current.status)) {
      this.log(
        'info',
        `ℹ️  task ${taskId} was already ${current.status} by another worker; delivering ours as a duplicate`,
      );
    }
    const delivery = await deliver(task, out, {
      ipfs: this.ipfs,
      password: this.password,
      inlineMaxBytes: this.ctx.opts.inlineMaxBytes,
      outputDir: this.ctx.opts.outputDir,
      warn: (m) => this.log('warn', `⚠️  ${m}`),
    });
    for (const w of delivery.warnings || []) this.log('warn', `⚠️  task ${taskId} delivered with warning: ${w}`);
    const record = {
      task_id: taskId,
      worker_id: this.ctx.myId,
      worker_type: task.worker_type || 'generic',
      summary: out.text !== null ? out.text.slice(0, 300) : `${out.bytes.length} bytes of ${out.contentType}`,
      ...(delivery.method === 'inline' ? { output: out.text } : {}),
      model: result.model || 'custom',
      endpoint: 'handler',
      finish_reason: result.finishReason ?? null,
      usage: result.usage ?? null,
      completed_at: Date.now(),
      content_type: out.contentType,
      ...(result.meta ? { meta: result.meta } : {}),
      delivery,
    };
    const result_cid = await putRecord(this.ipfs, record, { password: this.password });
    await pin(this.ipfs, result_cid).catch(() => {});
    await this.append({
      type: 'task_completed',
      task_id: taskId,
      worker_id: this.ctx.myId,
      result_cid,
      delivery,
      requester_id: task.requester_id || null,
      worker_addrs: addressesOf(this.peer),
      ts: Date.now(),
    });
    const spec = normalizeDelivery(task.delivery_spec as any);
    this.log(
      'info',
      `✅ task ${taskId} completed | result_cid=${result_cid} | delivery=${delivery.method}` +
        (spec.confirm
          ? ` | awaiting receipt by ${spec.confirm_by ? `delegated "${spec.confirm_by}" worker` : `requester ${shortId(task.requester_id)}`}`
          : ' | receipt disabled'),
    );
    this.ctx.activity({ kind: 'completed', group: this.name, task_id: taskId });
    this.scan();
    return { result_cid };
  }

  async fail(task: TaskState, error: string) {
    const taskId = task.task_id;
    this.log('error', `❌ task ${taskId} failed: ${error}`);
    const attempts = this.state.get(taskId)?.claims?.length || 0;
    const cap = effectiveMaxAttempts(task, this.ctx.opts.maxAttempts);
    await this.append({
      type: 'task_failed',
      task_id: taskId,
      worker_id: this.ctx.myId,
      error,
      attempts_used: attempts,
      max_attempts: cap,
    }).catch((e) => this.log('error', `could not record failure: ${e.message}`));
    this.ctx.activity({ kind: 'failed', group: this.name, task_id: taskId, detail: error });
    if (cap > 0 && attempts >= cap) {
      this.log('error', `⛔ task ${taskId} reached the attempt cap (${attempts}/${cap}) and will not be retried`);
    }
  }

  // ---- external workers (daemon / MCP) ----------------------------------------------------

  /** Queued tasks a worker advertising `types` may claim now. */
  claimable(types: string[]): TaskState[] {
    const now = Date.now();
    const out: TaskState[] = [];
    for (const task of this.state.values()) {
      if (this.inFlight.has(task.task_id)) continue;
      const { action } = evaluateTask(task, {
        myTypes: types,
        myId: this.ctx.myId,
        requesterId: this.ctx.opts.requesterId,
        now,
        maxAttempts: this.ctx.opts.maxAttempts,
      });
      if (action !== 'claim') continue;
      if (this.inputsReady(task)) continue;
      if (this.trusted(task) !== true) continue;
      out.push(task);
    }
    return out;
  }

  async claimExternal(taskId: string, types: string[]): Promise<ExternalClaim> {
    if (!this.access.canWrite) throw new Error('this node cannot write to the group yet (waiting for a grant)');
    const task = this.state.get(taskId);
    if (!task) throw new Error(`no task "${taskId}"`);
    if (!this.claimable(types).some((t) => t.task_id === taskId)) {
      const { reason } = evaluateTask(task, {
        myTypes: types,
        myId: this.ctx.myId,
        requesterId: this.ctx.opts.requesterId,
        now: Date.now(),
        maxAttempts: this.ctx.opts.maxAttempts,
      });
      throw new Error(
        `task "${taskId}" cannot be claimed: ${this.inputsReady(task) || (this.trusted(task) === false ? 'not posted by a trusted requester' : reason)}`,
      );
    }
    this.inFlight.add(taskId);
    try {
      const lease = await this.claim(task);
      const inputs = await this.loadInputs(task);
      this.external.set(taskId, { lease_expires: lease });
      return { task: this.state.get(taskId) || task, inputs, lease_expires: lease };
    } catch (e) {
      this.inFlight.delete(taskId);
      throw e;
    }
  }

  private ownExternal(taskId: string) {
    const task = this.state.get(taskId);
    if (!task || !this.external.has(taskId)) throw new Error(`this node holds no claim on task "${taskId}"`);
    return task;
  }

  /** Forget an external claim without writing anything, e.g. when the task was settled by someone else. */
  dropExternal(taskId: string) {
    this.external.delete(taskId);
    this.inFlight.delete(taskId);
  }

  async heartbeatExternal(taskId: string) {
    this.ownExternal(taskId);
    const lease = await this.heartbeat(taskId);
    this.external.set(taskId, { lease_expires: lease });
    return lease;
  }

  async submitExternal(taskId: string, result: HandlerResult) {
    const task = this.ownExternal(taskId);
    try {
      return await this.complete(task, result);
    } catch (e: any) {
      await this.fail(task, e.message);
      throw e;
    } finally {
      this.external.delete(taskId);
      this.inFlight.delete(taskId);
    }
  }

  async failExternal(taskId: string, error: string) {
    const task = this.ownExternal(taskId);
    try {
      await this.fail(task, error);
    } finally {
      this.external.delete(taskId);
      this.inFlight.delete(taskId);
    }
  }

  async releaseExternal(taskId: string) {
    this.ownExternal(taskId);
    try {
      await this.append({ type: 'task_released', task_id: taskId, worker_id: this.ctx.myId, ts: Date.now() });
      this.log('info', `↩️  released task ${taskId}`);
    } finally {
      this.external.delete(taskId);
      this.inFlight.delete(taskId);
    }
  }

  // ---- receipt ---------------------------------------------------------------------------

  private async receiveResult(task: TaskState) {
    const taskId = task.task_id;
    if (this.receiptsInFlight.has(taskId)) return;
    this.receiptsInFlight.add(taskId);
    try {
      const auth = receiptAuthority(task, {
        myId: this.ctx.myId,
        requesterId: this.ctx.opts.requesterId,
        myTypes: this.myTypes(),
      });
      if (!auth.ok) {
        this.log('info', `⏭️  receipt for task ${taskId} not taken: ${auth.reason}`);
        return;
      }
      const base = { task, by: this.ctx.myId, role: auth.role, delegated_to: auth.delegated_to };
      const reject = async (checks: Check[], reason?: string, retry = true) => {
        await this.append(buildReceipt({ ...base, checks, accept: false, reason, retry }));
        this.log(
          'info',
          `❌ task ${taskId} REJECTED as ${auth.role}: ${
            reason ||
            checks
              .filter((c) => !c.ok)
              .map((c) => c.name)
              .join(', ')
          }`,
        );
        this.ctx.activity({ kind: 'rejected', group: this.name, task_id: taskId, detail: reason });
      };
      if (!task.result_cid) return reject([{ name: 'result_pointer', ok: false, detail: 'no result_cid' }]);
      let record;
      await this.dialProducer(task);
      try {
        record = await loadResult(this.ipfs, task, { password: this.password });
      } catch (err: any) {
        return reject([{ name: 'result_record_readable', ok: false, detail: err.message }]);
      }
      const artifact = await fetchArtifact(this.ipfs, record, task.delivery, { password: this.password });
      const checks = validateResult(record, task.delivery, artifact, task.delivery_spec?.expect || {});
      let blocking = checks.filter((c) => !c.ok && c.blocking !== false);

      // After the built-in checks: the requester's own acceptance function, or this reviewer's
      // for a delegated receipt.
      const fn =
        auth.role === 'delegate'
          ? this.ctx.reviewers.get(auth.delegated_to!)
          : this.ctx.acceptFns.get(`task:${taskId}`) ||
            (task.plan_id ? this.ctx.acceptFns.get(`plan:${task.plan_id}`) : undefined);
      let retry = true;
      let reason: string | undefined;
      if (!blocking.length && fn) {
        let verdict;
        try {
          verdict = await fn(
            {
              task_id: taskId,
              result_cid: task.result_cid,
              contentType: artifact.contentType,
              bytes: artifact.bytes || new Uint8Array(),
              text: artifact.text ?? null,
              record,
            },
            task,
          );
        } catch (e: any) {
          verdict = { ok: false, reason: `accept function threw: ${e.message}` };
        }
        const v = typeof verdict === 'boolean' ? { ok: verdict } : verdict;
        checks.push({
          name: 'accept_fn',
          ok: Boolean(v.ok),
          detail: v.reason || (v.ok ? 'accepted' : 'rejected'),
          blocking: true,
        });
        if (!v.ok) {
          retry = v.retry !== false;
          reason = `accept function: ${v.reason || 'rejected'}`;
        }
        blocking = checks.filter((c) => !c.ok && c.blocking !== false);
      }
      if (blocking.length) return reject(checks, reason, retry);
      checks.push(...(await retainAccepted(this.ipfs, task, task.delivery)));
      await this.append(buildReceipt({ ...base, checks, accept: true }));
      this.log(
        'info',
        `📬 task ${taskId} RECEIVED as ${auth.role}${auth.delegated_to ? ` (${auth.delegated_to})` : ''}`,
      );
      this.ctx.activity({ kind: 'received', group: this.name, task_id: taskId });
      this.scan();
    } finally {
      this.receiptsInFlight.delete(taskId);
    }
  }

  /** Accept or reject a delivered result by hand. */
  async receiveManually(
    taskId: string,
    { accept, reason, retry = true }: { accept: boolean; reason?: string; retry?: boolean },
  ) {
    const task = this.state.get(taskId);
    if (!task) throw new Error(`no task "${taskId}"`);
    const auth = receiptAuthority(task, {
      myId: this.ctx.myId,
      requesterId: this.ctx.opts.requesterId,
      myTypes: this.myTypes(),
    });
    if (!auth.ok) throw new Error(auth.reason);
    const checks: Check[] = [
      {
        name: 'manual',
        ok: accept,
        detail: reason || (accept ? 'accepted by hand' : 'rejected by hand'),
        blocking: true,
      },
    ];
    if (accept) checks.push(...(await retainAccepted(this.ipfs, task, task.delivery)));
    await this.append(
      buildReceipt({
        task,
        checks,
        by: this.ctx.myId,
        role: auth.role,
        delegated_to: (auth as any).delegated_to,
        accept,
        reason,
        retry,
      }),
    );
    this.ctx.activity({ kind: accept ? 'received' : 'rejected', group: this.name, task_id: taskId, detail: reason });
  }

  // ---- plans and the scan ----------------------------------------------------------------

  private isMine(requester: string | null | undefined) {
    return Boolean(
      requester &&
      (requester === this.ctx.myId || (this.ctx.opts.requesterId && requester === this.ctx.opts.requesterId)),
    );
  }

  private async advancePlan(plan: any) {
    this.plansInFlight.add(plan.plan_id);
    try {
      const next = nextPlanAction(plan, this.state, { maxAttempts: this.ctx.opts.maxAttempts });
      if (next.action === 'release') {
        const defs = plan.waves[next.wave - 1];
        let queued = 0;
        for (const def of defs) {
          const { event } = buildTaskEvent(def, {
            group: this.name,
            requesterId: plan.requester_id || this.requesterId(),
            plan: { plan_id: plan.plan_id, wave: next.wave },
          });
          if (this.state.get(event.task_id)?.payload != null) continue;
          await this.append(event);
          queued++;
        }
        await this.append({ type: 'plan_wave_released', plan_id: plan.plan_id, wave: next.wave, ts: Date.now() });
        this.log(
          'info',
          `🌊 plan ${plan.plan_id}: wave ${next.wave}/${plan.waves.length} released (${queued} task(s) in parallel)`,
        );
        this.ctx.activity({ kind: 'plan_wave_released', group: this.name, plan_id: plan.plan_id, wave: next.wave });
        this.scan();
      } else if (next.action === 'complete') {
        await this.append({ type: 'plan_completed', plan_id: plan.plan_id, ts: Date.now() });
        this.log('info', `🏁 plan ${plan.plan_id}: all ${plan.waves.length} wave(s) acknowledged`);
        this.ctx.activity({ kind: 'plan_completed', group: this.name, plan_id: plan.plan_id });
      } else if (next.action === 'blocked') {
        const msg = `⛔ plan ${plan.plan_id}: wave ${next.wave} is blocked; task(s) ${next.stuck.join(', ')} will not be retried. Later waves will not start.`;
        if (this.loggedPlans.get(plan.plan_id) !== msg) {
          this.loggedPlans.set(plan.plan_id, msg);
          this.log('error', msg);
          this.ctx.activity({
            kind: 'plan_blocked',
            group: this.name,
            plan_id: plan.plan_id,
            wave: next.wave,
            detail: next.stuck.join(', '),
          });
        }
      }
    } finally {
      this.plansInFlight.delete(plan.plan_id);
    }
  }

  scan() {
    if (this.closed || !this.access) return;
    const now = Date.now();
    if (!this.access.canWrite) {
      if (!this.loggedNoWrite) {
        this.loggedNoWrite = true;
        this.log('info', `⏭️  read-only: waiting for an admin to grant write identity ${shortId(this.access.me)}`);
      }
      return;
    }
    this.loggedNoWrite = false;
    if (this.cfg.postsWork) {
      for (const plan of this.state.plans.values()) {
        if (plan.completed || this.plansInFlight.has(plan.plan_id) || !this.isMine(plan.requester_id)) continue;
        this.advancePlan(plan).catch((e) => this.log('error', `plan ${plan.plan_id} error: ${e.message}`));
      }
    }
    const myTypes = this.myTypes();
    for (const task of this.state.values()) {
      // A task this node is working on can still be delivered by another worker, and then
      // this node may owe the receipt.
      if (this.inFlight.has(task.task_id) && task.status !== 'completed') continue;
      let { action, reason } = evaluateTask(task, {
        myTypes,
        myId: this.ctx.myId,
        requesterId: this.ctx.opts.requesterId,
        now,
        maxAttempts: this.ctx.opts.maxAttempts,
      });
      if (action === 'claim' && !this.cfg.executes) {
        action = 'skip';
        reason = 'waiting for a worker (this node does not execute tasks)';
      }
      if (action === 'claim') {
        const waiting = this.inputsReady(task);
        const reg = this.registrationFor(task.worker_type || 'generic');
        const trust = waiting ? undefined : this.trusted(task);
        if (waiting) reason = waiting;
        else if (trust === undefined) continue;
        else if (trust === false) continue;
        else if (!reg) reason = 'no handler registered for this type';
        else if (reg.running >= reg.concurrency) continue;
        else {
          this.loggedSkips.delete(task.task_id);
          this.processTask(task, reg).catch((e) => this.log('error', `processTask error: ${e.message}`));
          continue;
        }
      }
      if (action === 'receive') {
        const key = `${task.task_id}:${task.result_cid || ''}`;
        if (this.receiptsDone.has(key)) continue;
        this.receiptsDone.add(key);
        this.receiveResult(task).catch((e) => {
          this.receiptsDone.delete(key);
          this.log('error', `receiveResult error: ${e.message}`);
        });
        continue;
      }
      if (this.loggedSkips.get(task.task_id) !== reason) {
        this.loggedSkips.set(task.task_id, reason);
        this.log('debug', `⏭️  task ${task.task_id} skipped: ${reason}`);
      }
    }
  }

  async close() {
    this.closed = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const a of this.running.values()) a.abort(new Error('node stopping'));
    await bounded(this.db.close());
  }
}
