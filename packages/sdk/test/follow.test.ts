import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  advance,
  decodeCursor,
  encodeCursor,
  follow,
  reach,
  type FollowItem,
  type FollowSource,
} from '../src/follow.js';
import type { LogGraph } from '../src/log.js';
import { nextLapse } from '../src/reader.js';
import { LEASE_GRACE_MS, type ColonyState, type Hash } from '../src/index.js';
import { K, TestColony, rulesCharter } from './colony.js';
import { refused } from './peers.js';

const [F, A, B] = K;

/**
 * A log in memory for the feed: a TestColony's entries in log order, each linked by `next` to the
 * entry before it unless `links` names its own.
 */
class MemoryLog implements FollowSource {
  state!: ColonyState;
  graph!: LogGraph;
  replays = 0;
  readonly links = new Map<Hash, Hash[]>();
  private waiters = new Set<() => void>();
  constructor(readonly colony: TestColony) {
    this.update();
  }
  /** Replay, as a node does when entries arrive. */
  update() {
    const next = new Map<Hash, Hash[]>();
    const entries = this.colony.entries;
    entries.forEach((e, i) => next.set(e.hash, this.links.get(e.hash) ?? (i ? [entries[i - 1].hash] : [])));
    const named = new Set([...next.values()].flat());
    this.state = this.colony.state();
    this.graph = { next, heads: entries.map((e) => e.hash).filter((h) => !named.has(h)) };
    this.replays++;
    for (const w of [...this.waiters]) w();
  }
  async refresh() {
    return this.state;
  }
  changed(after: number, signal?: AbortSignal): Promise<boolean> {
    if (this.replays > after) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        resolve(this.replays > after);
      };
      this.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

async function collect(feed: AsyncGenerator<FollowItem>): Promise<FollowItem[]> {
  const out: FollowItem[] = [];
  for await (const item of feed) out.push(item);
  return out;
}

const note = (c: TestColony, text: string) => c.record(A, 'rec:test/note', { text });

describe('the follow feed', () => {
  test('cursors are the heads the caller has seen, and an entry reaches what its writer had seen', () => {
    const next = new Map<Hash, Hash[]>([
      ['hasha001', []],
      ['hashb002', ['hasha001']],
      ['hashc003', ['hasha001']],
      ['hashd004', ['hashb002', 'hashc003']],
    ]);
    const seen = reach(next, ['hashb002']);
    assert.deepEqual(seen, new Set(['hashb002', 'hasha001']));
    assert.deepEqual(
      advance(next, ['hashb002'], seen, 'hashc003'),
      { heads: ['hashb002', 'hashc003'], added: ['hashc003'] },
      'concurrent entries are both heads',
    );
    assert.deepEqual(advance(next, ['hashb002', 'hashc003'], seen, 'hashd004'), {
      heads: ['hashd004'],
      added: ['hashd004'],
    });
    assert.deepEqual(seen, reach(next, ['hashd004']), 'what the caller has seen grows with each entry');
    const cursor = { heads: ['hashb002', 'hashc003'], given: ['hasha001#2', 'hashd004'] };
    assert.deepEqual(decodeCursor(encodeCursor(cursor)), cursor);
    assert.deepEqual(decodeCursor(undefined), { heads: [], given: [] });
    assert.throws(() => decodeCursor('not a cursor'), refused('bad_request', 'invalid-cursor'));
    const old = Buffer.from(JSON.stringify({ heads: [], pending: [] })).toString('base64url');
    assert.throws(() => decodeCursor(old), refused('bad_request', 'invalid-cursor'));
  });

  test('returns the matching entries the cursor does not reach, in log order, and resumes after each', async () => {
    const c = new TestColony();
    c.found([A]);
    const one = note(c, 'one');
    const job = c.post(F, 'job');
    const two = note(c, 'two');
    const log = new MemoryLog(c);
    const all = await collect(follow(log, F, { wait: false }));
    assert.deepEqual(
      all.map((i) => i.entry.hash),
      c.state().entries.map((e) => e.hash),
      'from the genesis',
    );
    const notes = await collect(follow(log, F, { filter: { kind: 'rec:test/note' }, wait: false }));
    assert.deepEqual(
      notes.map((i) => i.entry.hash),
      [one, two],
    );
    assert.deepEqual(notes[0].entry.body, { text: 'one' });
    const resumed = await collect(follow(log, F, { cursor: notes[0].cursor, filter: 'work', wait: false }));
    assert.deepEqual(
      resumed.map((i) => i.entry.hash),
      [job, two],
      'resuming after an entry returns what follows it',
    );
    assert.deepEqual(await collect(follow(log, F, { cursor: all.at(-1)!.cursor, wait: false })), []);
  });

  test('returns an entry that arrives late, even when it sorts before entries the caller has seen', async () => {
    const c = new TestColony();
    c.found([A]);
    const x = note(c, 'x');
    const y = note(c, 'y');
    const log = new MemoryLog(c);
    const seen = await collect(follow(log, F, { filter: 'work', wait: false }));
    assert.deepEqual(
      seen.map((i) => i.entry.hash),
      [x, y],
    );

    // An entry written beside y, by a node that had seen only x, arrives now and sorts before y.
    const late = note(c, 'late');
    const entry = c.entries.pop()!;
    c.entries.splice(
      c.entries.findIndex((e) => e.hash === y),
      0,
      entry,
    );
    log.links.set(late, [x]);
    log.links.set(y, [x]);
    log.update();
    assert.ok(log.state.entries.findIndex((e) => e.hash === late) < log.state.entries.findIndex((e) => e.hash === y));
    const after = await collect(follow(log, F, { cursor: seen.at(-1)!.cursor, wait: false }));
    assert.deepEqual(
      after.map((i) => i.entry.hash),
      [late],
    );
  });

  test('returns a delivery once the verdict on it is owed, waiting or from a cursor', async () => {
    const c = new TestColony();
    c.found([A, B]);
    // Two claimants deliver on one task; the second delivery is owed only once the first is sent back.
    const task = c.post(F, 'twice');
    const claimA = c.claim(A, task);
    const claimB = c.claim(B, task);
    const first = c.deliver(A, claimA);
    const second = c.deliver(B, claimB);
    // Another task's delivery, whose writer had seen the second one.
    const other = c.deliver(A, c.claim(A, c.post(F, 'other')));
    const log = new MemoryLog(c);
    const feed = follow(log, F, { filter: 'verdicts-i-owe' });
    const given = [(await feed.next()).value!, (await feed.next()).value!];
    assert.deepEqual(
      given.map((i) => i.entry.hash),
      [first, other],
    );
    const cursor = given[1].cursor;
    assert.deepEqual(
      decodeCursor(cursor),
      { heads: [], given: [first, other] },
      'the cursor keeps the deliveries the feed returned',
    );

    c.judge(F, first, 'send-back');
    log.update();
    assert.equal((await feed.next()).value?.entry.hash, second, 'the waiting feed returns it once it is owed');
    await feed.return(undefined);
    const resumed = await collect(follow(log, F, { cursor, filter: 'verdicts-i-owe', wait: false }));
    assert.deepEqual(
      resumed.map((i) => i.entry.hash),
      [second],
      'so does a feed resumed from the cursor',
    );
    const fresh = await collect(follow(log, F, { filter: 'verdicts-i-owe', wait: false }));
    assert.deepEqual(
      fresh.map((i) => i.entry.hash),
      [second, other],
    );

    c.judge(F, second, 'accept');
    const third = c.deliver(B, c.claim(B, c.post(F, 'third')));
    log.update();
    const later = await collect(follow(log, F, { cursor, filter: 'verdicts-i-owe', wait: false }));
    assert.deepEqual(
      later.map((i) => i.entry.hash),
      [third],
    );
    assert.deepEqual(decodeCursor(later[0].cursor).given, [other, third], 'deliveries with a verdict leave the cursor');
  });

  test('returns a task addressed to a role once the member joins, and again after a send-back', async () => {
    const c = new TestColony();
    // The charter names B as a writer before B is a member.
    c.found([A], rulesCharter({ roles: { writer: [B] } }));
    const task = c.post(F, 'essay', { to: 'role:writer' });
    const log = new MemoryLog(c);
    const addressed = (cursor?: string) =>
      collect(follow(log, B, { cursor, filter: 'addressed-to-me', wait: false }, () => 0));
    assert.deepEqual(await addressed(), [], 'B is not a member yet');

    const admission = c.admit(F, c.invite(F, { as: 'member' }), B);
    log.update();
    const feed = follow(log, B, { filter: 'addressed-to-me' }, () => 0);
    assert.equal((await feed.next()).value?.entry.hash, admission, 'first its admission');
    c.join(B, admission, c.charter()!);
    log.update();
    const item = (await feed.next()).value!;
    assert.equal(item.entry.hash, task, 'then the task, once B holds the role as a member');

    const claim = c.claim(B, task);
    c.renew(B, claim);
    log.update();
    assert.deepEqual(await addressed(item.cursor), [], "B's own claim and renewal don't return the task again");
    const delivery = c.deliver(B, claim);
    log.update();
    assert.deepEqual(await addressed(item.cursor), [], 'a delivered task needs nobody to claim it');
    c.judge(F, delivery, 'send-back', 'shorter');
    log.update();
    assert.equal((await feed.next()).value?.entry.hash, task, 'the waiting feed returns it again after the send-back');
    await feed.return(undefined);
    assert.deepEqual(
      (await addressed(item.cursor)).map((i) => i.entry.hash),
      [task],
      'so does a feed resumed from before the send-back',
    );
  });

  test('returns a version once a new charter makes the member a required signer', async () => {
    const c = new TestColony();
    const editors = { playbook: { sign: { of: { role: 'editor' }, need: 1 } } };
    c.found([A], rulesCharter({ documents: editors }));
    const playbook = c.propose(F, 'playbook', '# Playbook\n');
    const log = new MemoryLog(c);
    const feed = follow(log, A, { filter: 'addressed-to-me' }, () => 0);
    const next = c.propose(F, 'charter', rulesCharter({ roles: { editor: [A] }, documents: editors }), c.charter()!);
    log.update();
    assert.equal(
      (await feed.next()).value?.entry.hash,
      next,
      'the new charter waits for A, a founding member; the playbook needs an editor, and there is none',
    );
    c.sign(F, next);
    c.sign(A, next);
    log.update();
    assert.equal((await feed.next()).value?.entry.hash, playbook, 'the new charter makes A an editor');
    await feed.return(undefined);
  });

  test("returns a task once its inputs are accepted, and once another holder's lease lapses", async () => {
    const c = new TestColony();
    c.found([A, B], rulesCharter({ roles: { writer: [A, B] } }));
    const input = c.post(F, 'input');
    const task = c.post(F, 'essay', { to: 'role:writer', inputs: [input] });
    const log = new MemoryLog(c);
    const at = async (now: number) =>
      (await collect(follow(log, B, { filter: 'addressed-to-me', wait: false }, () => now))).map((i) => i.entry.hash);
    assert.deepEqual(await at(0), [], 'its input is not accepted yet');
    c.judge(F, c.deliver(A, c.claim(A, input)), 'accept');
    log.update();
    assert.deepEqual(await at(0), [task]);

    c.claim(A, task, 60000);
    log.update();
    assert.deepEqual(await at(0), [], "A's lease holds it");
    const { lastRenewal } = log.state.tasks.get(task)!.claims[0];
    const lapse = nextLapse(log.state, B, 0);
    assert.equal(lapse, lastRenewal.ts + 60000 + LEASE_GRACE_MS, 'the feed knows when to look again');
    assert.deepEqual(await at(lapse!), [], 'the lease holds until its grace ends');
    assert.deepEqual(await at(lapse! + 1), [task], 'B can claim it once the lease lapsed, by its clock');
    assert.equal(nextLapse(log.state, A, 0), null, "A's own lease keeps nothing from A");
  });

  test('waits for new entries, and ends when its signal aborts', async () => {
    const c = new TestColony();
    c.found([A]);
    const log = new MemoryLog(c);
    const ac = new AbortController();
    const feed = follow(log, F, { filter: { kind: 'rec:test/note' }, signal: ac.signal });
    const first = feed.next();
    await new Promise((r) => setTimeout(r, 20));
    const fresh = note(c, 'fresh');
    log.update();
    assert.equal((await first).value?.entry.hash, fresh);
    const pending = feed.next();
    ac.abort();
    assert.equal((await pending).done, true);
  });
});
