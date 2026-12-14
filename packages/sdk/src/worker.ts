// The worker runtime: a node serving worker types with handlers, on its own. On every replay of the
// log, and every `scanMs` for leases that lapsed without an entry to say so, it looks for the tasks
// of those types that its member can claim and that members it trusts posted, and starts up to
// `concurrency` of them per registration. For each it fetches the accepted results of the task's
// inputs, claims the task, renews the claim every third of its lease while the handler runs, and
// delivers the handler's result or fails the task with the handler's error (10.11, 16.1, 16.2).
//
// It aborts the handler's signal when the claim can no longer be renewed (the task settled, the
// claim ended, the member left or the colony ended) or another delivery of the task became current,
// and when the registration or the node stops (16.3). A stopped handler's task is given back with a
// release where the claim still allows it, so the attempt isn't used. Every write goes through the
// node's Writer, so the runtime can do nothing its member couldn't do through the Node API.
import { MAX_LEASE_MS, MAX_TEXT, MIN_LEASE_MS, buildEnvelope, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import {
  toHandlerTask,
  type Handler,
  type HandlerContext,
  type HandlerResult,
  type Registration,
  type Task,
  type WorkOptions,
} from './handler.js';
import { DEFAULT_LEASE_MS } from './leases.js';
import { trusts, type Logger, type Trust } from './options.js';
import { canClaim, claimOf } from './reader.js';
import { chainEnd, check, type ColonyState, type TaskInfo } from './replay.js';
import type { AcceptedResult } from './results.js';

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SCAN_MS = 5000;
/**
 * How long the runtime leaves a task alone after it failed it, or couldn't fetch its inputs or
 * claim it: other workers get the first chance at it, and a fault on this node doesn't use up the
 * task's attempts at once.
 */
export const RETRY_MS = 30_000;

/** What the worker runtime asks of its node. Each call is the Node API call of the same name. */
export interface WorkerHost {
  readonly key: Key;
  readonly logger: Logger;
  readonly trust: Trust;
  claim(task: Hash, opts: { leaseMs: number }): Promise<Hash>;
  renew(claim: Hash, opts: { leaseMs: number }): Promise<Hash>;
  release(claim: Hash): Promise<Hash>;
  fail(claim: Hash, reason: string): Promise<Hash>;
  deliver(claim: Hash, output: HandlerResult): Promise<Hash>;
  /** A task's accepted result. */
  result(task: Hash): Promise<AcceptedResult>;
}

/** A colony log as the runtimes watch it. */
export interface WatchedLog {
  refresh(): Promise<ColonyState>;
  onReplay(fn: (st: ColonyState) => void): () => void;
}

interface Serving {
  types: Set<string>;
  handler: Handler;
  concurrency: number;
  leaseMs: number;
  timer: NodeJS.Timeout;
  jobs: Set<Job>;
}

interface Job {
  serving: Serving;
  task: Hash;
  /** Set once the claim is appended. */
  claim: Hash | null;
  abort: AbortController;
  renewing: boolean;
  done: Promise<void>;
}

type Outcome = { kind: 'result'; result: HandlerResult } | { kind: 'error'; error: unknown } | { kind: 'aborted' };

export class WorkerRuntime {
  private readonly servings = new Set<Serving>();
  /** Tasks a job of this runtime holds. */
  private readonly busy = new Set<Hash>();
  /** Tasks the runtime leaves alone until the time given, by this node's clock. */
  private readonly notBefore = new Map<Hash, number>();
  private log: WatchedLog | null = null;
  private unwatch: (() => void) | null = null;
  private scanning = false;
  private again = false;
  private stopped = false;

  constructor(private readonly host: WorkerHost) {}

  /** Serve worker types with a handler. Throws `bad_request` for options it can't use. */
  add(options: WorkOptions): Registration {
    const o = workOptions(options);
    const s: Serving = {
      types: new Set(o.types),
      handler: o.handler,
      concurrency: o.concurrency,
      leaseMs: o.leaseMs,
      timer: setInterval(() => this.scan(), o.scanMs),
      jobs: new Set(),
    };
    s.timer.unref();
    this.servings.add(s);
    this.host.logger.info(`👷 serving ${o.types.join(', ')} (concurrency ${o.concurrency})`);
    this.scan();
    return { stop: () => this.unserve(s, `this node stopped serving ${o.types.join(', ')}`) };
  }

  /** Watch a colony's log, once the node holds one. */
  attach(log: WatchedLog): void {
    if (this.stopped) return;
    this.unwatch?.();
    this.log = log;
    this.unwatch = log.onReplay(() => this.scan());
    this.scan();
  }

  /** Stop every registration: abort the handlers still running and give their tasks back. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unwatch?.();
    this.unwatch = null;
    await Promise.all([...this.servings].map((s) => this.unserve(s, 'the node is stopping')));
  }

  private async unserve(s: Serving, why: string): Promise<void> {
    if (this.servings.delete(s)) {
      clearInterval(s.timer);
      for (const job of s.jobs) job.abort.abort(new Error(why));
    }
    await Promise.all([...s.jobs].map((job) => job.done));
  }

  /** Look at the colony again. Scans run one at a time; a scan asked for meanwhile runs after. */
  private scan(): void {
    if (this.scanning) {
      this.again = true;
      return;
    }
    this.scanning = true;
    this.scanNow()
      .catch((err) => this.host.logger.warn(`⚠️  the worker runtime could not look for tasks: ${err.message}`))
      .finally(() => {
        this.scanning = false;
        if (this.again) {
          this.again = false;
          this.scan();
        }
      });
  }

  private async scanNow(): Promise<void> {
    const log = this.log;
    if (!log || this.stopped || this.servings.size === 0) return;
    const st = await log.refresh();
    if (this.stopped) return;
    const me = this.host.key;
    for (const s of this.servings) {
      for (const job of s.jobs) {
        const why = lost(st, me, job);
        if (why) job.abort.abort(new Error(why));
      }
    }
    const now = Date.now();
    for (const [task, at] of this.notBefore) if (at <= now) this.notBefore.delete(task);
    for (const s of this.servings) {
      for (const t of st.tasks.values()) {
        if (s.jobs.size >= s.concurrency) break;
        if (t.workerType === null || !s.types.has(t.workerType)) continue;
        if (this.busy.has(t.id) || this.notBefore.has(t.id) || !trusts(this.host.trust, t.poster)) continue;
        if (canClaim(st, me, t, now)) this.start(s, t.id);
      }
    }
  }

  private start(s: Serving, task: Hash): void {
    const job: Job = {
      serving: s,
      task,
      claim: null,
      abort: new AbortController(),
      renewing: false,
      done: Promise.resolve(),
    };
    s.jobs.add(job);
    this.busy.add(task);
    job.done = this.run(job)
      .catch((err) => this.host.logger.error(`the worker runtime failed on task ${task}: ${err.message}`))
      .finally(() => {
        s.jobs.delete(job);
        this.busy.delete(task);
        if (!this.stopped) this.scan();
      });
  }

  private async run(job: Job): Promise<void> {
    const { host } = this;
    const log = this.log!;
    let st = await log.refresh();
    let t = st.tasks.get(job.task);
    if (!t) return;
    // The inputs come first, so a task whose inputs can't be fetched now costs neither a claim nor an attempt.
    let inputs: Record<Hash, AcceptedResult>;
    try {
      inputs = await this.inputs(st, t);
    } catch (err: any) {
      this.wait(job.task);
      host.logger.warn(
        `⚠️  can't fetch the inputs of task ${t.label} (${err.message}); trying again in ${RETRY_MS / 1000} s`,
      );
      return;
    }
    if (job.abort.signal.aborted) return;
    try {
      job.claim = await host.claim(job.task, { leaseMs: job.serving.leaseMs });
    } catch (err: any) {
      // Another member claimed it first, or it stopped being claimable since the scan.
      this.wait(job.task);
      host.logger.debug?.(`task ${t.label} was not claimed: ${err.message}`);
      return;
    }
    const renewals = setInterval(() => void this.renew(job), Math.floor(job.serving.leaseMs / 3));
    try {
      st = await log.refresh();
      t = st.tasks.get(job.task) ?? t;
      host.logger.info(`🚀 claimed task ${t.label} (attempt ${t.attemptsUsed} of ${t.attempts})`);
      const why = lost(st, host.key, job);
      if (why) job.abort.abort(new Error(why));
      const ctx: HandlerContext = { inputs, signal: job.abort.signal, log: host.logger, member: host.key };
      const out = await runHandler(job.serving.handler, toHandlerTask(st, t), ctx);
      if (out.kind === 'aborted' || job.abort.signal.aborted) await this.giveBack(job, t.label);
      else if (out.kind === 'result') await this.deliver(job, t.label, out.result);
      else await this.fail(job, t.label, out.error);
    } finally {
      clearInterval(renewals);
    }
  }

  /** The accepted results of a task's inputs, by the id of the accepted task each input's replacements end in. */
  private async inputs(st: ColonyState, t: TaskInfo): Promise<Record<Hash, AcceptedResult>> {
    const out: Record<Hash, AcceptedResult> = {};
    for (const h of t.inputs) {
      const id = chainEnd(st, h)?.id ?? h;
      out[id] = await this.host.result(id);
    }
    return out;
  }

  private async renew(job: Job): Promise<void> {
    if (job.renewing || job.abort.signal.aborted || !job.claim) return;
    job.renewing = true;
    try {
      await this.host.renew(job.claim, { leaseMs: job.serving.leaseMs });
    } catch (err: any) {
      job.abort.abort(new Error(`the lease was lost: renewing it failed: ${err.message}`));
    } finally {
      job.renewing = false;
    }
  }

  private async deliver(job: Job, label: string, result: HandlerResult): Promise<void> {
    try {
      await this.host.deliver(job.claim!, result);
      this.host.logger.info(`📦 delivered task ${label}`);
    } catch (err: any) {
      if (isRefusal(err)) {
        this.host.logger.info(`task ${label} moved on before its delivery: ${err.message}`);
        return;
      }
      // The result couldn't be delivered: no output, or storing it failed.
      await this.fail(job, label, err);
    }
  }

  private async fail(job: Job, label: string, error: unknown): Promise<void> {
    const reason = reasonOf(error);
    this.wait(job.task);
    try {
      await this.host.fail(job.claim!, reason);
      this.host.logger.warn(`❌ failed task ${label}: ${reason}`);
    } catch (err: any) {
      this.host.logger.warn(
        `⚠️  task ${label} failed (${reason}), and the failure couldn't be written: ${err.message}`,
      );
    }
  }

  /** After the handler was stopped: give the task back where the claim still allows it. */
  private async giveBack(job: Job, label: string): Promise<void> {
    const reason = job.abort.signal.reason;
    this.host.logger.info(`⏹️  stopped working on task ${label}: ${reason instanceof Error ? reason.message : reason}`);
    try {
      await this.host.release(job.claim!);
    } catch {
      // The claim ended or the task settled, so there is nothing to give back.
    }
  }

  private wait(task: Hash): void {
    this.notBefore.set(task, Date.now() + RETRY_MS);
  }
}

/** Why a job's claim no longer holds its task, or null while it does. */
function lost(st: ColonyState, me: Key, job: Job): string | null {
  if (!job.claim) return null;
  const v = check(st, me, buildEnvelope('task.renew', { claim: job.claim }, { lease_ms: job.serving.leaseMs }));
  if (v) return v.message ?? v.rule;
  const t = claimOf(st, job.claim)?.t;
  const current = t?.current ? t.deliveries.find((d) => d.id === t.current) : undefined;
  return current && current.claim !== job.claim ? 'another delivery of the task is current' : null;
}

/** Run a handler until it settles or the signal aborts, whichever comes first. */
function runHandler(handler: Handler, task: Task, ctx: HandlerContext): Promise<Outcome> {
  const { signal } = ctx;
  return new Promise((resolve) => {
    const onAbort = () => resolve({ kind: 'aborted' });
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    let p: Promise<HandlerResult>;
    try {
      p = Promise.resolve(handler(task, ctx));
    } catch (error) {
      p = Promise.reject(error);
    }
    p.then(
      (result) => resolve({ kind: 'result', result }),
      (error) => resolve({ kind: 'error', error }),
    ).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** A refusal by the Writer's guard: the task or the claim moved on. */
function isRefusal(err: unknown): boolean {
  return (
    err instanceof BitbreakError &&
    (err.code === 'not_allowed' || err.code === 'wrong_state' || err.code === 'invalid_reference')
  );
}

/** A handler's error as a failure's reason. */
function reasonOf(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err ?? '')).trim() || 'the handler failed';
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

function workOptions(o: WorkOptions) {
  const bad = (why: string) => new BitbreakError('bad_request', `work() ${why}`, { rule: 'invalid-options' });
  if (typeof o !== 'object' || o === null) throw bad('takes { types, handler }');
  if (!Array.isArray(o.types) || o.types.length === 0 || !o.types.every((t) => typeof t === 'string' && t !== ''))
    throw bad('needs "types", a list of worker types');
  if (typeof o.handler !== 'function') throw bad('needs a "handler" function');
  const concurrency = o.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw bad('takes a "concurrency" of 1 or more');
  const leaseMs = o.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isInteger(leaseMs) || leaseMs < MIN_LEASE_MS || leaseMs > MAX_LEASE_MS)
    throw bad(`takes a "leaseMs" from ${MIN_LEASE_MS} to ${MAX_LEASE_MS}`);
  const scanMs = o.scanMs ?? DEFAULT_SCAN_MS;
  if (!Number.isInteger(scanMs) || scanMs < 100) throw bad('takes a "scanMs" of 100 or more');
  return { types: [...o.types], handler: o.handler, concurrency, leaseMs, scanMs };
}
