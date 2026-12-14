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
import type { ColonyState, Hash } from '../src/index.js';
import { K, TestColony } from './colony.js';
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
    const cursor = { heads: ['hashb002', 'hashc003'], pending: ['hasha001'] };
    assert.deepEqual(decodeCursor(encodeCursor(cursor)), cursor);
    assert.deepEqual(decodeCursor(undefined), { heads: [], pending: [] });
    assert.throws(() => decodeCursor('not a cursor'), refused('bad_request', 'invalid-cursor'));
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

  test('returns a delivery it passed over once the verdict on it is owed, waiting or from a cursor', async () => {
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
      { heads: [other], pending: [second] },
      'the cursor keeps what it passed over',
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
    assert.deepEqual(decodeCursor(later[0].cursor).pending, [], 'a delivery with a verdict leaves the cursor');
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
