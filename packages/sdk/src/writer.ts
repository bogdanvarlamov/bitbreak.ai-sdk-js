// The Writer: the only way a node appends to its colony's log. It builds the entry, checks it with
// the guard Replay uses against the state replayed from everything the log holds, adds the checks
// only the writer's node makes, seals the body in a private colony, appends, and waits for Replay
// to apply the entry. Its writes run one at a time, so two calls on one node can't pass the same
// guard together (4.8).
import { checksPass, failedChecks, type Check } from './checks.js';
import { SchemaError, buildEnvelope, type Envelope, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import { isLive, lapsesAt } from './leases.js';
import { check, finish, step, type ColonyState } from './replay.js';
import { parseRules } from './rules.js';

/** What the Writer needs from a log: the state replayed from all of it, and appending. */
export interface WritableLog {
  refresh(): Promise<ColonyState>;
  append(payload: unknown): Promise<Hash>;
}

/** An entry to write. The Writer adds the writer's clock, and for a task post the charter in force. */
export interface Draft {
  kind: string;
  refs?: Envelope['refs'];
  body?: Record<string, unknown>;
  /** A member key or `role:<name>`. */
  to?: string;
  /** Task posts only: the charter version the task is checked under. Defaults to the charter in force. */
  under?: Hash | null;
}

export class Writer {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly log: WritableLog,
    /** The member key this node signs with. */
    readonly key: Key,
    private readonly clock: () => number = Date.now,
    /**
     * Turns a checked envelope into the payload to append: in a private colony, the node seals
     * the body under its write epoch, or refuses with `no_content_key`. Without it, the envelope.
     */
    private readonly seal: (env: Envelope, st: ColonyState) => unknown = (env) => env,
  ) {}

  /**
   * Write an entry and resolve with its hash once Replay has applied it, or refuse with a
   * BitbreakError and append nothing. `draft` can be a function of the state, so that what the entry
   * names, such as the charter in force or this key's invitation, comes from the state it is checked against.
   */
  write(draft: Draft | ((st: ColonyState) => Draft)): Promise<Hash> {
    const run = this.tail.then(() => this.writeNow(draft));
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * Write several entries in order, or none of them. Every entry is checked as write() checks one,
   * against the state with the batch's earlier entries applied, before any is appended; then they
   * are appended one after another, with no other write of this node between them. A draft that is
   * a function of the state finds the batch's earlier entries in it. Resolves with their hashes. As
   * with write(), an entry from another node that arrives meanwhile can still make a later entry
   * refused after the earlier ones were appended.
   */
  writeAll(drafts: Array<Draft | ((st: ColonyState) => Draft)>): Promise<Hash[]> {
    const run = this.tail.then(() => this.writeAllNow(drafts));
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * Check an entry as write() would, against the state replayed now, without appending it. Throws
   * the error write() would throw. Callers use it before work that must not happen for a refused
   * entry, such as storing a result; write() checks again.
   */
  async check(draft: Draft | ((st: ColonyState) => Draft)): Promise<ColonyState> {
    const st = await this.log.refresh();
    this.seal(this.prepare(draft, st), st);
    return st;
  }

  private async writeNow(draft: Draft | ((st: ColonyState) => Draft)): Promise<Hash> {
    const st = await this.log.refresh();
    const hash = await this.log.append(this.seal(this.prepare(draft, st), st));
    const after = await this.log.refresh();
    const invalid = after.invalid.find((e) => e.hash === hash);
    if (invalid) {
      // An entry that arrived after the check, and sorts before this one, changed what it may do.
      throw new BitbreakError(
        invalid.code,
        `the entry was appended, but an entry that arrived meanwhile made it invalid: ${invalid.rule}`,
        { rule: invalid.rule, details: { entry: hash } },
      );
    }
    return hash;
  }

  private async writeAllNow(drafts: Array<Draft | ((st: ColonyState) => Draft)>): Promise<Hash[]> {
    // Replay each checked entry into a copy of the state, under a stand-in hash, so the next one is
    // checked against the state it will be appended to. Stand-ins carry no clock, so the clock rule
    // skips them: OrbitDB gives the real entries their clocks when they are appended. They stay in
    // the clear; each is sealed when it is appended, and sealing is tried here so none is appended
    // when one can't be.
    const st = structuredClone(await this.log.refresh());
    drafts.forEach((draft, i) => {
      const env = this.prepare(draft, st);
      this.seal(env, st);
      step(st, { hash: `batchEntry${i}NotAppended`, signer: this.key, payload: env }, { standIn: true });
      finish(st);
    });
    const hashes: Hash[] = [];
    for (const draft of drafts) hashes.push(await this.writeNow(draft));
    return hashes;
  }

  /** Build the entry and run every check on it: the schema, the charter's rules, the guard and the node's own. */
  private prepare(draft: Draft | ((st: ColonyState) => Draft), st: ColonyState): Envelope {
    const env = this.envelope(typeof draft === 'function' ? draft(st) : draft, st);
    if (env.kind === 'doc.propose' && env.body.doc === 'charter') {
      const rules = parseRules(env.body.text);
      if (!rules.ok)
        throw new BitbreakError('invalid_rules', `the charter's rules can't be read: ${rules.error}`, {
          rule: 'invalid-rules',
          details: { error: rules.error },
        });
    }
    const v = check(st, this.key, env);
    if (v) throw new BitbreakError(v.code, v.message ?? `the entry breaks ${v.rule}`, { rule: v.rule });
    this.nodeChecks(st, env);
    return env;
  }

  private envelope(d: Draft, st: ColonyState): Envelope {
    // Entries are stored as dag-cbor, which has no `undefined`: write exactly the JSON that is checked.
    let clean: { refs: Envelope['refs']; body: Record<string, any> };
    try {
      clean = JSON.parse(JSON.stringify({ refs: d.refs ?? {}, body: d.body ?? {} }));
    } catch (err: any) {
      throw new BitbreakError('bad_request', `the entry isn't JSON: ${err.message}`, {
        rule: 'schema:json',
        cause: err,
      });
    }
    const under = d.kind === 'task.post' && d.under === undefined ? st.charter : d.under;
    try {
      return buildEnvelope(d.kind, clean.refs, clean.body, { to: d.to, under, ts: this.clock() });
    } catch (err) {
      if (err instanceof SchemaError)
        throw new BitbreakError('bad_request', `the entry breaks ${err.rule}`, { rule: err.rule, cause: err });
      throw err;
    }
  }

  /** The checks that aren't replay rules, because they need this node's clock or what its member saw. */
  private nodeChecks(st: ColonyState, env: Envelope) {
    if (env.kind === 'task.claim') {
      const now = this.clock();
      const held = st.tasks.get(env.refs.task as Hash)?.claims.find((c) => c.by !== this.key && isLive(c, now));
      if (held) {
        const until = lapsesAt(held);
        throw new BitbreakError(
          'claimed',
          `${held.by} holds the task until ${new Date(until).toISOString()} by this node's clock`,
          { rule: 'lease-live', details: { claim: held.id, by: held.by, until } },
        );
      }
    }
    if (env.kind === 'task.judge' && env.body.verdict === 'accept') {
      const checks = env.body.checks as Check[];
      if (!checksPass(checks))
        throw new BitbreakError('checks_failed', `the delivery fails the task's checks: ${failedChecks(checks)}`, {
          rule: 'checks-failed',
          details: { checks: checks.filter((c) => !c.ok && c.blocking !== false) },
        });
    }
  }
}
