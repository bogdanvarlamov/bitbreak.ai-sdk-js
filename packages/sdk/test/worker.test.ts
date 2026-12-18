// Integration tests of the worker runtime: nodes serving worker types with handlers, on a loopback
// private colony. The colonies stay founding, where founding members post and work on tasks.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { BitbreakNode, Handler, Hash, Task } from '../src/index.js';
import { tmpDir } from './colony.js';
import { refused, replayed, startNode, stateOf, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const task = (n: BitbreakNode, id: Hash) => stateOf(n).tasks.get(id);
const synced = (n: BitbreakNode, hash: Hash, what = 'the entry') => until(() => replayed(n, hash), 30000, what);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A handler that runs until its signal aborts, and records why, by the task's label. */
const untilAborted =
  (seen: Map<string, string>): Handler =>
  (t, ctx) =>
    new Promise((_, reject) => {
      const stop = () => {
        const why = ctx.signal.reason;
        seen.set(t.label, why instanceof Error ? why.message : String(why));
        reject(why);
      };
      if (ctx.signal.aborted) stop();
      else ctx.signal.addEventListener('abort', stop, { once: true });
    });

describe('worker runtime', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => ({ a, b } = await twoFounders('worker')));
  after(() => stopNodes(a, b));

  test(
    "a handler gets the task, its inputs' accepted results and the last reason, and its result is delivered",
    T,
    async () => {
      const calls: Array<{ task: Task; inputs: Record<Hash, { label: string; text: string | null }> }> = [];
      const serving = b.work({
        types: ['writer'],
        handler: async (t, ctx) => {
          assert.equal(ctx.member, b.key);
          const inputs = Object.fromEntries(
            Object.entries(ctx.inputs).map(([id, r]) => [id, { label: r.label, text: r.text }]),
          );
          calls.push({ task: t, inputs });
          return { output: `${t.label} by B${t.last_reason ? `, with ${t.last_reason}` : ''}` };
        },
      });
      try {
        const { tasks } = await a.postPlan({
          name: 'essay',
          tasks: [
            { label: 'outline', worker_type: 'writer', instructions: 'Outline it', data: { topic: 'bees' } },
            { label: 'draft', worker_type: 'writer', instructions: 'Draft it', inputs: ['outline'] },
          ],
        });
        const outline = await until(() => task(a, tasks.outline)?.current, 30000, 'the outline to be delivered');
        await a.judge(outline, { verdict: 'accept' });
        const first = await until(() => task(a, tasks.draft)?.current, 30000, 'the draft to be delivered');
        await a.judge(first, { verdict: 'send-back', note: 'more bees' });
        const second = await until(() => task(a, tasks.draft)?.deliveries[1]?.id, 30000, 'the draft to be redone');
        await a.judge(second, { verdict: 'accept' });
        assert.equal((await a.result(tasks.draft)).text, 'draft by B, with more bees');

        assert.equal(calls.length, 3);
        const [o, d1, d2] = calls;
        assert.deepEqual(
          [o.task.id, o.task.label, o.task.poster, o.task.worker_type, o.task.plan, o.task.data],
          [tasks.outline, 'outline', a.key, 'writer', 'essay', { topic: 'bees' }],
        );
        assert.deepEqual([o.task.attempt, o.task.attempts, o.task.last_reason, o.inputs], [1, 3, null, {}]);
        assert.deepEqual(d1.task.inputs, [tasks.outline]);
        assert.deepEqual(d1.inputs, { [tasks.outline]: { label: 'outline', text: 'outline by B' } });
        assert.deepEqual([d1.task.attempt, d1.task.last_reason], [1, null]);
        assert.deepEqual([d2.task.attempt, d2.task.last_reason], [2, 'more bees'], 'the redo gets the note');
      } finally {
        await serving.stop();
      }
    },
  );

  test("a handler's error, or a result without output, fails the task with the reason", T, async () => {
    const serving = b.work({
      types: ['broken'],
      handler: async (t) => {
        if (t.label === 'down') throw new Error('the model is down');
        return {} as any;
      },
    });
    try {
      const down = await a.post({ label: 'down', worker_type: 'broken', instructions: 'Try', attempts: 1 });
      const empty = await a.post({ label: 'empty', worker_type: 'broken', instructions: 'Try', attempts: 1 });
      for (const id of [down, empty]) await until(() => task(a, id)?.state === 'failed', 30000, 'the task to fail');
      assert.equal(task(a, down)?.lastReason, 'the model is down');
      assert.equal(task(a, empty)?.lastReason, 'a delivery needs its output, as text or bytes');
      assert.deepEqual(
        task(a, down)?.claims.map((c) => [c.by, c.ended]),
        [[b.key, 'failed']],
      );
    } finally {
      await serving.stop();
    }
  });

  test(
    'concurrency bounds the handlers running at once, and each claim is renewed every third of its lease',
    T,
    async () => {
      let running = 0;
      let most = 0;
      const serving = b.work({
        types: ['slow'],
        concurrency: 1,
        leaseMs: 1500,
        handler: async (t) => {
          most = Math.max(most, ++running);
          await sleep(2500);
          running--;
          return { output: `${t.label}, done` };
        },
      });
      try {
        const ids = [
          await a.post({ label: 'slow-1', worker_type: 'slow', instructions: 'Take your time' }),
          await a.post({ label: 'slow-2', worker_type: 'slow', instructions: 'Take your time' }),
        ];
        for (const id of ids) await until(() => task(a, id)?.state === 'delivered', 60000, 'the slow task');
        assert.equal(most, 1, 'one handler at a time');
        for (const id of ids) {
          const claim = task(a, id)!.claims[0];
          assert.equal(claim.leaseMs, 1500);
          const renewals = await a.entries({ kind: 'task.renew', ref: claim.id });
          assert.ok(renewals.length >= 2, `expected the claim to be renewed every 500 ms, got ${renewals.length}`);
        }
      } finally {
        await serving.stop();
      }
    },
  );

  test('a handler is stopped when its task settles or its claim ends', T, async () => {
    const seen = new Map<string, string>();
    const serving = b.work({ types: ['waiting'], handler: untilAborted(seen) });
    try {
      const gone = await a.post({ label: 'gone', worker_type: 'waiting', instructions: 'Wait' });
      await until(() => task(a, gone)?.state === 'claimed', 30000, 'B to claim the task');
      await a.withdraw(gone);
      await until(() => seen.get('gone'), 30000, 'the handler to stop');
      assert.match(seen.get('gone')!, /withdrawn/);
      assert.equal(task(b, gone)?.deliveries.length, 0);

      const held = await a.post({ label: 'held', worker_type: 'waiting', instructions: 'Wait' });
      const claim = await until(() => task(b, held)?.claims[0]?.id, 30000, 'B to claim the task');
      await b.release(claim);
      await until(() => seen.get('held'), 30000, 'the handler to stop');
      assert.match(seen.get('held')!, /claim has already ended/);
    } finally {
      await serving.stop();
    }
  });

  test('stopping serving aborts the handler and gives its task back', T, async () => {
    const seen = new Map<string, string>();
    const serving = b.work({ types: ['stoppable'], handler: untilAborted(seen) });
    const id = await a.post({ label: 'stoppable', worker_type: 'stoppable', instructions: 'Wait' });
    await until(() => task(b, id)?.state === 'claimed', 30000, 'B to claim the task');
    await serving.stop();
    assert.match(seen.get('stoppable')!, /stopped serving stoppable/);
    assert.deepEqual(
      [task(b, id)?.state, task(b, id)?.claims[0].ended, task(b, id)?.attemptsUsed],
      ['queued', 'released', 0],
    );
  });

  test(
    "once a lease lapses another node claims the task, and stops when the first claimant's delivery is current",
    T,
    async () => {
      const seen = new Map<string, string>();
      const id = await a.post({ label: 'lapsing', worker_type: 'lapse', instructions: 'Wait' });
      const claimA = await a.claim(id, { leaseMs: 1000 });
      await synced(b, claimA, "B to replay A's claim");
      const serving = b.work({ types: ['lapse'], scanMs: 500, handler: untilAborted(seen) });
      try {
        // A never renews, so B's node treats A's lease as lapsed 1 s and a grace of 30 s after the claim.
        await sleep(5000);
        assert.equal(task(b, id)?.claims.length, 1, "B leaves the task alone while A's lease is live");
        const claimB = await until(
          () => task(b, id)?.claims.find((c) => c.by === b.key)?.id,
          60000,
          'B to claim the task once the lease lapsed',
        );
        await synced(a, claimB, "A to replay B's claim");
        await a.deliver(claimA, 'done by A after all');
        await until(() => seen.get('lapsing'), 30000, "B's handler to stop");
        assert.match(seen.get('lapsing')!, /another delivery of the task is current/);
        await until(
          () => task(b, id)?.claims.find((c) => c.id === claimB)?.ended === 'released',
          30000,
          'B to give the task back',
        );
        assert.equal(task(b, id)?.state, 'delivered');
        assert.equal(task(b, id)?.attemptsUsed, 1, "B's claim doesn't count as an attempt");
      } finally {
        await serving.stop();
      }
    },
  );

  test('stopping the node gives back the tasks its handlers hold', T, async () => {
    b.work({ types: ['last'], handler: untilAborted(new Map()) });
    const id = await a.post({ label: 'last', worker_type: 'last', instructions: 'Wait' });
    const claim = await until(() => task(b, id)?.claims[0]?.id, 30000, 'B to claim the task');
    await b.stop();
    await until(
      () => task(a, id)?.claims.find((c) => c.id === claim)?.ended === 'released',
      30000,
      'A to see the release',
    );
    assert.equal(task(a, id)?.state, 'queued');
  });
});

describe('worker runtime trust', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => {
    a = await startNode('trust-a');
    b = await startNode('trust-b', tmpDir('trust-b'), { trust: { members: [a.key] } });
    await a.found({ name: 'trust', private: true });
    await b.open((await a.invite({ approval: 'auto' })).ticket);
    await b.join();
    await until(async () => (await a.colony()).foundingMembers.includes(b.key), 30000, 'A to see B join');
  });
  after(() => stopNodes(a, b));

  test('a node trusting only listed members takes only their tasks', T, async () => {
    const serving = b.work({ types: ['writer'], handler: async (t) => ({ output: `${t.label}, done` }) });
    try {
      const mine = await b.post({ label: 'mine', worker_type: 'writer', instructions: "B's own" });
      const theirs = await a.post({ label: 'theirs', worker_type: 'writer', instructions: "A's" });
      await until(() => task(b, theirs)?.state === 'delivered', 30000, "B to deliver A's task");
      assert.equal(task(b, mine)?.state, 'queued', 'B trusts only A');
      assert.equal(task(b, mine)?.claims.length, 0);
    } finally {
      await serving.stop();
    }
  });

  test('a trust that names something other than member keys is refused', async () => {
    await assert.rejects(startNode('trust-bad', tmpDir('trust-bad'), { trust: { members: ['nobody'] } }), /"trust"/);
    await assert.rejects(startNode('trust-bad', tmpDir('trust-bad'), { trust: 'everyone' as any }), /"trust"/);
  });
});

describe('worker runtime registration', { concurrency: false }, () => {
  let n: BitbreakNode;

  before(async () => (n = await startNode('worker-early')));
  after(() => stopNodes(n));

  test('work() refuses options it cannot use', () => {
    const handler: Handler = async () => ({ output: 'x' });
    for (const bad of [
      { types: [], handler },
      { types: ['x'], handler: 'not a function' },
      { types: ['x'], handler, concurrency: 0 },
      { types: ['x'], handler, leaseMs: 10 },
      { types: ['x'], handler, scanMs: 1 },
    ])
      assert.throws(() => n.work(bad as any), refused('bad_request', 'invalid-options'));
  });

  test('a node serves the worker types registered before it holds a colony', T, async () => {
    const serving = n.work({ types: ['early'], handler: async () => ({ output: 'early result' }) });
    try {
      await n.found({ name: 'early', private: true });
      const id = await n.post({ label: 'first', worker_type: 'early', instructions: 'Go' });
      await until(async () => (await n.task(id))?.state === 'delivered', 30000, 'the node to deliver its task');
      const d = (await n.task(id))!.deliveries[0];
      assert.equal((await n.result(id, { delivery: d.id })).text, 'early result');
    } finally {
      await serving.stop();
    }
  });
});
