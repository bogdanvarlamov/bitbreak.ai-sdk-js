// The judge runtime: a node giving verdicts on its own, with acceptance functions. On every replay
// of the log it looks at each task's current delivery that has no verdict and that this node's
// member may judge, by Replay's guard, and picks an acceptance function for it: the one given to
// post() for that task, else one registered with judgeWith() for the task's worker type, else one
// registered for every type. A delivery no function covers waits in Needs You for a person or an
// agent (16.4).
//
// With a function, the runtime fetches the result and runs the task's checks first. A delivery
// that fails them is sent back with the failed checks as the note, and the function isn't called;
// otherwise the function's answer is the verdict (11.1, 11.2). The runtime records each delivery it
// takes up in the data dir before it gives a verdict or calls the function, and never takes up a
// recorded delivery again, so it judges each delivery once, also across restarts. A delivery whose
// judging didn't finish, because the function failed or the node stopped, waits for a person.
import fs from 'node:fs';
import { checksPass, failedChecks, type Check } from './checks.js';
import { MAX_TEXT, VERDICTS, isHash, type Hash, type Key, type Verdict } from './entries.js';
import { BitbreakError } from './errors.js';
import {
  toHandlerTask,
  type AcceptFn,
  type AcceptVerdict,
  type JudgeWithOptions,
  type Registration,
} from './handler.js';
import type { Logger } from './options.js';
import { mayJudge } from './reader.js';
import { isSettled, type ColonyState, type TaskInfo } from './replay.js';
import type { Result } from './results.js';
import type { WatchedLog } from './worker.js';

/** A delivery's result, fetched, with its task's checks run on it, as a verdict records them. */
export interface Review {
  delivery: Hash;
  checks: Check[];
  /** The result, when it could be fetched. */
  result: Result | null;
  /** The blocks the node keeps when it accepts the delivery. */
  keep: Array<string | undefined>;
}

/** What the judge runtime asks of its node. */
export interface JudgeHost {
  readonly key: Key;
  readonly logger: Logger;
  /** The file that records the deliveries the runtime took up. */
  readonly judgedFile: string;
  /** Fetch a delivery's result and run its task's checks on it. */
  review(delivery: Hash): Promise<Review>;
  /** Give a reviewed delivery a verdict through the Writer, recording the review's checks. */
  verdict(review: Review, verdict: Verdict, note?: string): Promise<Hash>;
}

interface Judging {
  /** Null: every worker type. */
  types: Set<string> | null;
  accept: AcceptFn;
}

export class JudgeRuntime {
  private readonly judgings = new Set<Judging>();
  /** Acceptance functions given to post(), by task. */
  private readonly perTask = new Map<Hash, AcceptFn>();
  /** Deliveries this runtime took up since the node started, judged or not. */
  private readonly taken = new Set<Hash>();
  /** Verdicts being written, which stopping waits for. */
  private readonly writing = new Set<Promise<unknown>>();
  private judged: JudgedFile | null = null;
  private log: WatchedLog | null = null;
  private unwatch: (() => void) | null = null;
  private scanning = false;
  private again = false;
  private stopped = false;

  constructor(private readonly host: JudgeHost) {}

  /** Judge with an acceptance function, for some worker types or for all. Throws `bad_request` for options it can't use. */
  add(options: JudgeWithOptions): Registration {
    const j = judgeOptions(options);
    this.judgings.add(j);
    this.host.logger.info(`⚖️  judging ${j.types ? [...j.types].join(', ') : 'every worker type'} automatically`);
    this.scan();
    return {
      stop: async () => {
        this.judgings.delete(j);
      },
    };
  }

  /** Judge a task's deliveries with this function, ahead of those judgeWith() registered. */
  forTask(task: Hash, accept: AcceptFn): void {
    this.perTask.set(task, accept);
    this.scan();
  }

  /** Watch a colony's log, once the node holds one. */
  attach(log: WatchedLog): void {
    if (this.stopped) return;
    this.unwatch?.();
    this.log = log;
    this.unwatch = log.onReplay(() => this.scan());
    this.scan();
  }

  /** Stop judging, once the verdicts being written are written. A function still running gives no verdict. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unwatch?.();
    this.unwatch = null;
    await Promise.allSettled([...this.writing]);
  }

  private scan(): void {
    if (this.scanning) {
      this.again = true;
      return;
    }
    this.scanning = true;
    this.scanNow()
      .catch((err) => this.host.logger.warn(`⚠️  the judge runtime could not look for deliveries: ${err.message}`))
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
    if (!log || this.stopped || (this.judgings.size === 0 && this.perTask.size === 0)) return;
    const st = await log.refresh();
    if (this.stopped) return;
    for (const [id] of this.perTask) if (st.tasks.has(id) && isSettled(st.tasks.get(id)!)) this.perTask.delete(id);
    for (const t of st.tasks.values()) {
      const d = t.current ? t.deliveries.find((x) => x.id === t.current) : undefined;
      if (!d || d.verdict || this.taken.has(d.id)) continue;
      const accept = this.pick(t);
      if (!accept || !mayJudge(st, this.host.key, d.id) || this.judgedFile().has(d.id)) continue;
      this.taken.add(d.id);
      this.judge(t.id, d.id, accept).catch((err) =>
        this.host.logger.warn(`⚠️  could not judge the delivery ${d.id} of task ${t.label}: ${err.message}`),
      );
    }
  }

  /** The acceptance function for a task: its own, else one for its worker type, else one for every type. */
  private pick(t: TaskInfo): AcceptFn | undefined {
    const own = this.perTask.get(t.id);
    if (own) return own;
    let any: AcceptFn | undefined;
    for (const j of this.judgings) {
      if (j.types === null) any ??= j.accept;
      else if (t.workerType !== null && j.types.has(t.workerType)) return j.accept;
    }
    return any;
  }

  private async judge(task: Hash, delivery: Hash, accept: AcceptFn): Promise<void> {
    const { host } = this;
    const review = await host.review(delivery);
    // Look again: a person may have judged the delivery, or the task moved on, while it was fetched.
    const st: ColonyState = await this.log!.refresh();
    const t = st.tasks.get(task);
    if (this.stopped || !t || !mayJudge(st, host.key, delivery)) {
      // Not judged: if it becomes current again, the runtime may still take it up.
      this.taken.delete(delivery);
      return;
    }
    // From here on the delivery counts as judged by this node, even if no verdict follows.
    this.judgedFile().add(delivery);
    let decision: { verdict: Verdict; note?: string } | null;
    if (review.result === null || !checksPass(review.checks)) {
      decision = { verdict: 'send-back', note: cut(`the task's checks failed: ${failedChecks(review.checks)}`) };
    } else {
      let answer: AcceptVerdict;
      try {
        answer = await accept(review.result, toHandlerTask(st, t));
      } catch (err: any) {
        host.logger.error(
          `⚠️  the acceptance function failed on task ${t.label} (${err?.message ?? err}); its delivery waits for a person`,
        );
        return;
      }
      decision = verdictOf(answer);
      if (!decision) {
        host.logger.error(
          `⚠️  the acceptance function for task ${t.label} returned ${String(JSON.stringify(answer))}, ` +
            'not true, false or { verdict, note? }; its delivery waits for a person',
        );
        return;
      }
    }
    if (this.stopped) {
      host.logger.warn(`⚠️  the node stopped before its verdict on task ${t.label}; the delivery waits for a person`);
      return;
    }
    const writing = host.verdict(review, decision.verdict, decision.note);
    this.writing.add(writing);
    try {
      await writing;
      host.logger.info(`⚖️  ${decision.verdict} on task ${t.label}${decision.note ? `: ${decision.note}` : ''}`);
    } catch (err: any) {
      host.logger.warn(`⚠️  the verdict ${decision.verdict} on task ${t.label} was not given: ${err.message}`);
    } finally {
      this.writing.delete(writing);
    }
  }

  private judgedFile(): JudgedFile {
    this.judged ??= new JudgedFile(this.host.judgedFile);
    return this.judged;
  }
}

/** The deliveries the runtime took up, one hash per line, appended as it takes each up. */
class JudgedFile {
  private readonly hashes: Set<Hash>;

  constructor(private readonly file: string) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err;
    }
    this.hashes = new Set(text.split('\n').filter((line) => isHash(line)));
  }

  has(delivery: Hash): boolean {
    return this.hashes.has(delivery);
  }

  add(delivery: Hash): void {
    if (this.hashes.has(delivery)) return;
    fs.appendFileSync(this.file, `${delivery}\n`, { mode: 0o600 });
    this.hashes.add(delivery);
  }
}

/** An acceptance function's answer as a verdict, or null when it isn't one. */
function verdictOf(a: unknown): { verdict: Verdict; note?: string } | null {
  if (a === true) return { verdict: 'accept' };
  if (a === false) return { verdict: 'reject' };
  if (typeof a !== 'object' || a === null) return null;
  const { verdict, note } = a as { verdict?: unknown; note?: unknown };
  if (!(VERDICTS as readonly unknown[]).includes(verdict)) return null;
  if (note !== undefined && typeof note !== 'string') return null;
  return { verdict: verdict as Verdict, note: note ? cut(note) : undefined };
}

const cut = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text);

function judgeOptions(o: JudgeWithOptions): Judging {
  const bad = (why: string) => new BitbreakError('bad_request', `judgeWith() ${why}`, { rule: 'invalid-options' });
  if (typeof o !== 'object' || o === null) throw bad('takes { types?, accept }');
  if (typeof o.accept !== 'function') throw bad('needs an "accept" function');
  if (
    o.types !== undefined &&
    (!Array.isArray(o.types) || o.types.length === 0 || !o.types.every((t) => typeof t === 'string' && t !== ''))
  )
    throw bad('takes "types", a list of worker types, or none for every type');
  return { types: o.types === undefined ? null : new Set(o.types), accept: o.accept };
}
