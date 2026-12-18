// Two-node integration tests of the task calls, the plan helpers, records and blocks.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { getBytes, putBytes } from '../src/blocks.js';
import { labelKey, planKey, type BitbreakNode, type Hash } from '../src/index.js';
import { refused, replayed, stateOf, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const CHARTER = '# Charter\n\nPurpose: tests.\n';
const synced = (n: BitbreakNode, hash: Hash, what = 'the entry') => until(() => replayed(n, hash), 30000, what);
const task = (n: BitbreakNode, id: Hash) => stateOf(n).tasks.get(id);

describe('task calls', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => ({ a, b } = await twoFounders('tasks', { charter: CHARTER })));
  after(() => stopNodes(a, b));

  test('a worker claims, renews and delivers, and the judge runs the checks before its verdict', T, async () => {
    const id = await a.post({
      label: 'write',
      worker_type: 'writer',
      instructions: 'Write a line',
      checks: { min_chars: 10 },
    });
    assert.equal(task(a, id)?.under, stateOf(a).charter, 'the task runs under the charter in force');
    await synced(b, id, 'B to replay the post');
    const claim = await b.claim(id, { leaseMs: 60000 });
    await synced(a, claim, 'A to replay the claim');
    await assert.rejects(a.claim(id), refused('claimed', 'lease-live'));
    await b.renew(claim);
    assert.equal(task(b, id)?.claims[0].lastRenewal.leaseMs, 60000, 'a renewal keeps the lease length');

    const short = await b.deliver(claim, 'too short');
    await synced(a, short, 'A to replay the delivery');
    await assert.rejects(a.judge(short, { verdict: 'accept' }), refused('checks_failed', 'checks-failed'));
    await assert.rejects(b.judge(short, { verdict: 'accept' }), refused('not_allowed', 'not-judge'));
    await a.judge(short, { verdict: 'send-back', note: 'longer, please' });
    await until(() => task(b, id)?.state === 'failed', 30000, 'B to see the send-back');
    assert.equal(task(b, id)?.lastReason, 'longer, please');
    const checks = task(b, id)!.deliveries[0].verdict!.checks;
    assert.equal(checks.find((c) => c.name === 'min_chars')?.ok, false, 'the verdict records the checks');

    const good = await b.deliver(await b.claim(id), 'a line that is long enough');
    await synced(a, good, 'A to replay the second delivery');
    await a.judge(good, { verdict: 'accept' });
    await until(() => task(b, id)?.state === 'accepted', 30000, 'B to see the task accepted');
    const resultCid = task(a, id)!.deliveries[1].result;
    const record = JSON.parse(new TextDecoder().decode(await a.getBlock(resultCid)));
    assert.equal(record.output, 'a line that is long enough', 'short text sits in the result record');
    assert.equal(record.worker, b.key);
    const pinned = (n: BitbreakNode) => (n as any).held.peer.ipfs.pins.isPinned(CID.parse(resultCid));
    assert.equal(await pinned(b), true, 'the worker keeps the result it delivered');
    assert.equal(await pinned(a), true, 'the judge keeps the result it accepted');
  });

  test('a worker releases a task without using the attempt, and fails it with a reason', T, async () => {
    const id = await a.post({ label: 'flaky', worker_type: 'writer', instructions: 'Try', attempts: 2 });
    await synced(b, id);
    await b.release(await b.claim(id));
    assert.equal(task(b, id)?.state, 'queued');
    assert.equal(task(b, id)?.attemptsUsed, 0);
    const claim = await b.claim(id);
    await b.fail(claim, 'the source is missing');
    assert.equal(task(b, id)?.state, 'failed');
    assert.equal(task(b, id)?.attemptsUsed, 1);
    assert.equal(task(b, id)?.lastReason, 'the source is missing');
    await assert.rejects(b.fail(claim, 'again'), refused('wrong_state', 'claim-ended'));
    await assert.rejects(b.renew('zdpuNoSuchClaim'), refused('invalid_reference', 'invalid-reference'));
  });

  test('only the poster withdraws a task, named by id or by poster and label', T, async () => {
    const id = await a.post({ label: 'unwanted', instructions: 'Never mind' });
    await synced(b, id);
    await assert.rejects(b.withdraw(id), refused('not_allowed', 'not-poster'));
    await a.withdraw(`${a.key}/unwanted`, 'changed my mind');
    assert.equal(task(a, id)?.state, 'withdrawn');
    await until(() => task(b, id)?.state === 'withdrawn', 30000, 'B to see the withdrawal');
    await assert.rejects(b.claim({ poster: a.key, label: 'unwanted' }), refused('wrong_state', 'wrong-state'));
  });

  test('only its addressee claims an addressed task', T, async () => {
    const id = await a.post({ label: 'ask-b', to: b.key, instructions: 'Answer this' });
    await assert.rejects(a.claim(id), refused('not_allowed', 'not-addressee'));
    await synced(b, id);
    await b.claim(id);
  });

  test('refuses a reused label, a post without instructions, an unknown task and an input that is no task', async () => {
    await assert.rejects(a.post({ label: 'write', instructions: 'again' }), refused('wrong_state', 'label-taken'));
    await assert.rejects(a.post({ label: 'empty' } as any), refused('bad_request', 'schema:instructions'));
    await assert.rejects(b.claim('zdpuNoSuchTask'), refused('invalid_reference', 'invalid-reference'));
    await assert.rejects(
      a.post({ label: 'orphan', instructions: 'x', inputs: ['nothing'] }),
      refused('invalid_reference', 'invalid-reference'),
    );
    await assert.rejects(b.deliver('zdpuNoSuchClaim', 'x'), refused('invalid_reference', 'invalid-reference'));
  });
});

describe('plan helpers', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => ({ a, b } = await twoFounders('plans', { charter: CHARTER })));
  after(() => stopNodes(a, b));

  test('postPlan checks every task, then posts them in dependency order with inputs named by label', T, async () => {
    const t = (label: string, inputs: string[] = []) => ({ label, worker_type: 'writer', instructions: label, inputs });
    await assert.rejects(
      a.postPlan({ name: 'loop', tasks: [t('x', ['y']), t('y', ['x'])] }),
      refused('bad_request', 'plan-cycle'),
    );
    await assert.rejects(
      a.postPlan({ name: 'twice', tasks: [t('x'), t('x')] }),
      refused('bad_request', 'duplicate-label'),
    );
    await assert.rejects(
      a.postPlan({ name: 'partial', tasks: [t('fine'), { label: 'broken' } as any] }),
      refused('bad_request', 'schema:instructions'),
    );
    assert.equal(stateOf(a).labels.has(labelKey(a.key, 'fine')), false, 'a refused plan posts nothing');
    await assert.rejects(
      a.postPlan({ name: 'partial', tasks: [t('fine'), { ...t('judged', ['fine']), judge: 'role:nobody' }] }),
      refused('invalid_reference', 'unknown-role'),
    );
    assert.equal(stateOf(a).labels.has(labelKey(a.key, 'fine')), false, "nor does the guard's refusal of a later task");
    const fixed = await a.postPlan({ name: 'partial', tasks: [t('fine'), t('judged', ['fine'])] });
    assert.deepEqual(task(a, fixed.tasks.judged)?.inputs, [fixed.tasks.fine], 'the corrected plan posts');

    const posted = await a.postPlan({ name: 'essay', tasks: [t('draft', ['outline']), t('outline')] });
    const order = stateOf(a).entries.map((e) => e.hash);
    assert.ok(order.indexOf(posted.tasks.outline) < order.indexOf(posted.tasks.draft), 'inputs are posted first');
    assert.deepEqual(task(a, posted.tasks.draft)?.inputs, [posted.tasks.outline]);
    assert.equal(task(a, posted.tasks.draft)?.plan, 'essay');
    const polish = await a.addToPlan('essay', t('polish', ['draft']));
    assert.deepEqual(task(a, polish)?.inputs, [posted.tasks.draft], 'addToPlan names the plan tasks by label');
    await assert.rejects(a.addToPlan('no-such-plan', t('lost')), refused('invalid_reference', 'unknown-plan'));
    await a.closePlan('essay');
    await assert.rejects(a.addToPlan('essay', t('late')), refused('wrong_state', 'plan-closed'));
    const plan = stateOf(a).plans.get(planKey(a.key, 'essay'))!;
    assert.deepEqual(plan.tasks, [posted.tasks.outline, posted.tasks.draft, polish]);

    await synced(b, polish, 'B to replay the plan');
    await assert.rejects(b.claim(posted.tasks.draft), refused('wrong_state', 'inputs-not-ready'));
    for (const id of plan.tasks) {
      await until(
        () =>
          replayed(b, id) &&
          stateOf(b)
            .tasks.get(id)!
            .inputs.every((i) => task(b, i)?.state === 'accepted'),
      );
      const delivery = await b.deliver(await b.claim(id), `${task(b, id)!.label}, done`);
      await synced(a, delivery);
      await a.judge(delivery, { verdict: 'accept' });
      await until(() => task(b, id)?.state === 'accepted', 30000, 'B to see the task accepted');
    }
    await until(() => stateOf(b).plans.get(planKey(a.key, 'essay'))?.complete, 30000, 'the plan to complete');
  });
});

describe('records and blocks', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => ({ a, b } = await twoFounders('blocks', { charter: CHARTER })));
  after(() => stopNodes(a, b));

  test('a member writes a record of a colony kind, addressed to a member and naming an earlier entry', T, async () => {
    const genesis = stateOf(a).genesis!.hash;
    const note = await a.record('rec:test/note', { text: 'hello' }, { to: b.key, refs: { about: genesis } });
    await synced(b, note, 'B to replay the record');
    const rec = stateOf(b).records.find((r) => r.hash === note);
    assert.deepEqual(rec?.body, { text: 'hello' });
    assert.equal(rec?.to, b.key);
    assert.deepEqual(rec?.refs, { about: genesis });
    await assert.rejects(a.record('task.post', {}), refused('bad_request', 'schema:unknown-kind'));
    await assert.rejects(a.record('rec:bitbreak/note', {}), refused('bad_request', 'schema:reserved-namespace'));
    await assert.rejects(a.record('rec:test/note', 'text' as any), refused('bad_request', 'schema:body'));
  });

  test('blocks are fetched from another node by CID, sealed, and missing ones time out', T, async () => {
    const cid = await a.putBlock('block text');
    assert.equal(new TextDecoder().decode(await b.getBlock(cid)), 'block text');
    // The CID names the sealed bytes: a private colony's blockstore holds no plain text.
    const stored = Buffer.from(await getBytes((a as any).held.peer.ipfs, cid));
    assert.equal(stored.subarray(0, 16).toString(), 'bitbreak-enc-v2:');
    assert.ok(!stored.toString('latin1').includes('block text'));
    const plain = await putBytes((a as any).held.peer.ipfs, 'not sealed');
    await assert.rejects(b.getBlock(plain), refused('bad_request', 'must-be-sealed'));
    const missing = CID.create(1, raw.code, await sha256.digest(randomBytes(16))).toString();
    await assert.rejects(b.getBlock(missing, { timeoutMs: 1000 }), refused('block_not_found', 'block-not-found'));
    await assert.rejects(b.getBlock('not a cid'), refused('bad_request', 'invalid-cid'));
  });
});
