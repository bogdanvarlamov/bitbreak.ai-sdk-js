// Two-node integration tests of the judge runtime: acceptance functions giving verdicts on their
// own, on a loopback, in a private colony. The colony stays founding, where founding members post,
// work on and judge tasks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { acceptIfChecksPass, type BitbreakNode, type Hash } from '../src/index.js';
import { logLines, refused, replayed, startNode, stateOf, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const task = (n: BitbreakNode, id: Hash) => stateOf(n).tasks.get(id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The worker claims the task once it can and delivers the text; resolves once the judge's node replayed the delivery. */
async function deliver(worker: BitbreakNode, judge: BitbreakNode, id: Hash, text: string): Promise<Hash> {
  await until(
    () => task(worker, id)?.state === 'queued' || task(worker, id)?.state === 'failed',
    30000,
    'the task to be claimable',
  );
  const delivery = await worker.deliver(await worker.claim(id), text);
  await until(() => replayed(judge, delivery), 30000, 'the judge to replay the delivery');
  return delivery;
}

describe('judge runtime', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  let dirs: { a: string; b: string };

  before(async () => ({ a, b, dirs } = await twoFounders('judging')));
  after(() => stopNodes(a, b));

  test('judgeWith() and post() refuse acceptance functions they cannot use', async () => {
    assert.throws(() => a.judgeWith({} as any), refused('bad_request', 'invalid-options'));
    assert.throws(
      () => a.judgeWith({ types: [], accept: acceptIfChecksPass }),
      refused('bad_request', 'invalid-options'),
    );
    await assert.rejects(
      a.post({ label: 'bad-accept', instructions: 'x' }, { accept: 'yes' as any }),
      refused('bad_request', 'invalid-options'),
    );
  });

  test(
    "a task's acceptance function runs after its checks, which send back a delivery that fails them",
    T,
    async () => {
      const seen: Array<{ text: string | null; task: Hash; delivery: Hash }> = [];
      const id = await a.post(
        { label: 'say-yes', worker_type: 'answer', instructions: 'Say yes', checks: { min_chars: 3 } },
        {
          accept: (r, t) => {
            seen.push({ text: r.text, task: t.id, delivery: r.delivery });
            return r.text?.includes('yes') ? true : { verdict: 'send-back', note: 'say yes' };
          },
        },
      );
      await deliver(b, a, id, 'no');
      const v1 = await until(() => task(a, id)?.deliveries[0].verdict, 30000, 'the checks to send it back');
      assert.equal(v1.verdict, 'send-back');
      assert.match(v1.note ?? '', /^the task's checks failed: min_chars/);
      assert.equal(seen.length, 0, 'a delivery that fails the checks never reaches the function');

      const wrong = await deliver(b, a, id, 'nope');
      const v2 = await until(() => task(a, id)?.deliveries[1]?.verdict, 30000, 'the function to send it back');
      assert.deepEqual([v2.verdict, v2.note], ['send-back', 'say yes']);

      const right = await deliver(b, a, id, 'yes, indeed');
      await until(() => task(a, id)?.state === 'accepted', 30000, 'the function to accept it');
      const v3 = task(a, id)!.deliveries[2].verdict!;
      assert.equal(v3.by, a.key);
      assert.ok(
        v3.checks.some((c) => c.name === 'min_chars' && c.ok),
        'the verdict records the checks',
      );
      assert.deepEqual(seen, [
        { text: 'nope', task: id, delivery: wrong },
        { text: 'yes, indeed', task: id, delivery: right },
      ]);
    },
  );

  test(
    "judgeWith() judges its worker types after a task's own function, and without types judges every type",
    T,
    async () => {
      const reviews = a.judgeWith({ types: ['review'], accept: acceptIfChecksPass });
      const r1 = await a.post({ label: 'r1', worker_type: 'review', instructions: 'Review it' });
      const other = await a.post({ label: 'other', worker_type: 'other', instructions: 'Something else' });
      const r2 = await a.post(
        { label: 'r2', worker_type: 'review', instructions: 'Review it' },
        { accept: () => false },
      );
      for (const id of [r1, other, r2]) await deliver(b, a, id, 'looks fine');
      await until(() => task(a, r1)?.state === 'accepted', 30000, 'acceptIfChecksPass to accept r1');
      await until(() => task(a, r2)?.state === 'rejected', 30000, "r2's own function to reject it");
      assert.equal(task(a, other)?.state, 'delivered', 'no function judges other worker types');
      assert.ok(
        (await a.needs()).verdicts.some((v) => v.task.id === other),
        'the delivery waits for a person',
      );

      await reviews.stop();
      const r3 = await a.post({ label: 'r3', worker_type: 'review', instructions: 'Review it' });
      await deliver(b, a, r3, 'looks fine');
      const rest = a.judgeWith({ accept: () => ({ verdict: 'reject', note: 'not needed after all' }) });
      try {
        for (const id of [other, r3])
          await until(() => task(a, id)?.state === 'rejected', 30000, 'the function for every type to judge');
        assert.equal(task(a, other)!.deliveries[0].verdict!.note, 'not needed after all');
      } finally {
        await rest.stop();
      }
    },
  );

  test('a node judges only the deliveries its member judges', T, async () => {
    const byA = a.judgeWith({ accept: () => true });
    const byB = b.judgeWith({ accept: () => ({ verdict: 'accept', note: 'B approves' }) });
    try {
      const id = await a.post({ label: 'for-b', worker_type: 'x', instructions: 'For B to judge', judge: b.key });
      await a.deliver(await a.claim(id), 'done by A');
      await until(() => task(a, id)?.state === 'accepted', 30000, 'B to accept the delivery');
      const v = task(a, id)!.deliveries[0].verdict!;
      assert.deepEqual([v.by, v.note], [b.key, 'B approves']);
    } finally {
      await byA.stop();
      await byB.stop();
    }
  });

  test('a delivery whose function fails, or answers with no verdict, waits for a person', T, async () => {
    let calls = 0;
    const down = await a.post(
      { label: 'reviewer-down', worker_type: 'y', instructions: 'Y' },
      {
        accept: () => {
          calls++;
          throw new Error('the reviewer is down');
        },
      },
    );
    const odd = await a.post(
      { label: 'odd-answer', worker_type: 'y', instructions: 'Y' },
      {
        accept: () => {
          calls++;
          return 'yes' as any;
        },
      },
    );
    const d1 = await deliver(b, a, down, 'result');
    const d2 = await deliver(b, a, odd, 'result');
    await until(
      () => logLines(a).some((l) => l.includes('the reviewer is down')) && logLines(a).some((l) => l.includes('"yes"')),
      30000,
      'the runtime to report both',
    );
    await sleep(500);
    assert.deepEqual([task(a, down)?.state, task(a, odd)?.state], ['delivered', 'delivered']);
    const owed = (await a.needs()).verdicts.map((v) => v.delivery.id);
    assert.ok(owed.includes(d1) && owed.includes(d2), 'both wait in needs()');
    await a.judge(d1, { verdict: 'accept' });
    assert.equal(task(a, down)?.state, 'accepted', 'a person can judge it');
    assert.equal(calls, 2, 'the functions are not called again');
  });

  test('a node judges each delivery once, also across a restart', T, async () => {
    let calls = 0;
    let answer!: (verdict: boolean) => void;
    b.judgeWith({
      types: ['once'],
      accept: () => {
        calls++;
        return new Promise<boolean>((r) => (answer = r));
      },
    });
    const first = await a.post({ label: 'once-1', worker_type: 'once', instructions: 'Once', judge: b.key });
    const d1 = await a.deliver(await a.claim(first), 'first result');
    await until(() => calls === 1, 30000, "B's function to run");
    await b.stop();
    answer(true);
    const judged = fs.readFileSync(path.join(dirs.b, 'judged.txt'), 'utf8');
    assert.ok(judged.split('\n').includes(d1), 'B recorded the delivery before its function ran');

    b = await startNode('judging-b', dirs.b);
    let again = 0;
    b.judgeWith({
      types: ['once'],
      accept: () => {
        again++;
        return true;
      },
    });
    const second = await a.post({ label: 'once-2', worker_type: 'once', instructions: 'Once', judge: b.key });
    await a.deliver(await a.claim(second), 'second result');
    await until(() => task(b, second)?.state === 'accepted', 30000, 'the restarted node to judge a new delivery');
    assert.equal(again, 1, 'B judged only the new delivery');
    assert.equal(task(b, first)?.deliveries[0].verdict, null, 'the delivery B took up before it stopped waits');
    assert.ok((await b.needs()).verdicts.some((v) => v.delivery.id === d1));
    await b.judge(d1, { verdict: 'accept' });
    assert.equal(task(b, first)?.state, 'accepted');
  });
});
