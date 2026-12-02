// Unit tests for the pure logic: replay, claim decisions, receipt authority, plans, queueing,
// delivery and validation. Ported from the PoC's scripts/test-delivery.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryBlockstore } from 'blockstore-core/memory';
import { applyEntry, evaluateTask, newGroupState, receiptAuthority } from '../src/state.js';
import { buildPlanEvent, nextPlanAction } from '../src/plan.js';
import { buildTaskEvent } from '../src/queue.js';
import { deliver, normalizeDelivery, toOutput } from '../src/delivery.js';
import { fetchArtifact, validateResult } from '../src/receipt.js';
import { getBytes, getRecord, putBytes, putRecord } from '../src/blocks.js';
import { seal, unseal, loadOrCreateEncKey } from '../src/seal.js';
import { resolveOptions } from '../src/options.js';
import { tmpDir } from './helpers.js';
import type { GroupState } from '../src/types.js';

const ctx = { group: 'g', requesterId: 'REQ' };
const queued = (id: string, extra: any = {}) => buildTaskEvent({ task_id: id, payload: { p: 1 }, ...extra }, ctx).event;
const apply = (s: GroupState, ...evts: any[]) => evts.forEach((e) => applyEntry(s, { value: e }));
const claim = (id: string, w: string, lease: number) => ({
  type: 'task_claimed',
  task_id: id,
  worker_id: w,
  worker_type: 'generic',
  lease_expires: lease,
});
const now = Date.now();
const evalCtx = (myId = 'W1', myTypes = ['generic']) => ({ myId, myTypes, now, maxAttempts: 3 });

test('replay: queued, claimed, completed, received', () => {
  const s = newGroupState();
  apply(s, queued('t1'));
  assert.equal(s.get('t1')!.status, 'queued');
  apply(s, claim('t1', 'W1', now + 1000));
  assert.equal(s.get('t1')!.status, 'claimed');
  apply(s, {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C1',
    delivery: { method: 'inline' },
  });
  assert.equal(s.get('t1')!.status, 'completed');
  apply(s, { type: 'result_received', task_id: 't1', by: 'REQ', role: 'requester', result_cid: 'C1', checks: [] });
  assert.equal(s.get('t1')!.status, 'acknowledged');
});

test('replay is monotonic: a late claim or failure does not undo a delivery', () => {
  const s = newGroupState();
  apply(s, queued('t1'), claim('t1', 'W1', now + 1000), {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C1',
    delivery: {},
  });
  apply(s, claim('t1', 'W2', now + 1000), { type: 'task_failed', task_id: 't1', worker_id: 'W2', error: 'x' });
  assert.equal(s.get('t1')!.status, 'completed');
  assert.equal(s.get('t1')!.result_cid, 'C1');
  // A second delivery is counted but the first stays canonical.
  apply(s, { type: 'task_completed', task_id: 't1', worker_id: 'W2', result_cid: 'C2', delivery: {} });
  assert.equal(s.get('t1')!.result_cid, 'C1');
  assert.equal(s.get('t1')!.completions, 2);
});

test('first task_queued wins', () => {
  const s = newGroupState();
  apply(s, queued('t1'), { ...queued('t1'), payload: { evil: true } });
  assert.deepEqual(s.get('t1')!.payload, { p: 1 });
});

test('a verdict about an older delivery changes nothing', () => {
  const s = newGroupState();
  apply(s, queued('t1'), claim('t1', 'W1', now + 1000), {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C1',
    delivery: {},
  });
  apply(s, { type: 'result_received', task_id: 't1', by: 'REQ', role: 'requester', result_cid: 'OTHER', checks: [] });
  assert.equal(s.get('t1')!.status, 'completed');
});

test('rejection with retry reopens; without retry ends the task', () => {
  const s = newGroupState();
  apply(s, queued('t1'), claim('t1', 'W1', now + 1000), {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C1',
    delivery: {},
  });
  apply(s, {
    type: 'result_rejected',
    task_id: 't1',
    by: 'REQ',
    role: 'requester',
    result_cid: 'C1',
    checks: [],
    reason: 'bad',
    retry: true,
  });
  assert.equal(s.get('t1')!.status, 'failed');
  assert.equal(evaluateTask(s.get('t1'), evalCtx()).action, 'claim');
  apply(s, claim('t1', 'W1', now + 1000), {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C2',
    delivery: {},
  });
  apply(s, {
    type: 'result_rejected',
    task_id: 't1',
    by: 'REQ',
    role: 'requester',
    result_cid: 'C2',
    checks: [],
    reason: 'bad',
    retry: false,
  });
  assert.equal(s.get('t1')!.status, 'rejected');
  assert.equal(evaluateTask(s.get('t1'), evalCtx()).action, 'skip');
});

test('leases: a live lease held by another worker is skipped; an expired one is reclaimed', () => {
  const s = newGroupState();
  apply(s, queued('t1'), claim('t1', 'W2', now + 60000));
  assert.equal(evaluateTask(s.get('t1'), evalCtx()).action, 'skip');
  const s2 = newGroupState();
  apply(s2, queued('t1'), claim('t1', 'W2', now - 1));
  const e = evaluateTask(s2.get('t1'), evalCtx());
  assert.equal(e.action, 'claim');
  assert.match(e.reason, /expired/);
});

test('attempt cap: worker ceiling and the task budget, lower wins', () => {
  const s = newGroupState();
  apply(s, queued('t1', { max_attempts: 2 }));
  for (let i = 0; i < 2; i++)
    apply(s, claim('t1', 'W1', now - 1), { type: 'task_failed', task_id: 't1', worker_id: 'W1', error: 'boom' });
  const e = evaluateTask(s.get('t1'), evalCtx());
  assert.equal(e.action, 'skip');
  assert.match(e.reason, /attempt cap reached \(2\/2/);
});

test('type filter: generic matches only generic', () => {
  const s = newGroupState();
  apply(s, queued('t1', { worker_type: 'write' }));
  assert.equal(evaluateTask(s.get('t1'), evalCtx('W1', ['generic'])).action, 'skip');
  assert.equal(evaluateTask(s.get('t1'), evalCtx('W1', ['write'])).action, 'claim');
});

test('task_released drops the claim so it does not count as an attempt', () => {
  const s = newGroupState();
  apply(s, queued('t1', { max_attempts: 1 }), claim('t1', 'W1', now + 60000));
  apply(s, { type: 'task_released', task_id: 't1', worker_id: 'W1', ts: now });
  assert.equal(s.get('t1')!.status, 'queued');
  assert.equal(s.get('t1')!.claims.length, 0);
  assert.equal(evaluateTask(s.get('t1'), evalCtx('W2')).action, 'claim');
});

test('receipt authority: requester, self, delegate, and producer refusal', () => {
  const s = newGroupState();
  apply(s, queued('t1', { delivery: { confirm_by: 'reviewer' } }), {
    type: 'task_completed',
    task_id: 't1',
    worker_id: 'W1',
    result_cid: 'C',
    delivery: {},
  });
  const t = s.get('t1')!;
  assert.equal(receiptAuthority(t, { myId: 'REQ', myTypes: [] }).ok, true);
  const prod = receiptAuthority(t, { myId: 'W1', myTypes: ['reviewer'] });
  assert.equal(prod.ok, false);
  assert.match(prod.reason!, /producer cannot acknowledge/);
  assert.deepEqual(receiptAuthority(t, { myId: 'R2', myTypes: ['reviewer'] }), {
    ok: true,
    role: 'delegate',
    delegated_to: 'reviewer',
  });
  assert.equal(receiptAuthority(t, { myId: 'X', myTypes: [] }).ok, false);
  const s2 = newGroupState();
  apply(s2, queued('t2'), { type: 'task_completed', task_id: 't2', worker_id: 'REQ', result_cid: 'C', delivery: {} });
  assert.equal((receiptAuthority(s2.get('t2')!, { myId: 'REQ', myTypes: [] }) as any).role, 'self');
  assert.equal(evaluateTask(s2.get('t2'), evalCtx('REQ')).action, 'receive');
});

test('queue validation', () => {
  assert.throws(() => buildTaskEvent({ task_id: '', payload: 1 } as any, ctx), /task_id/);
  assert.throws(() => buildTaskEvent({ task_id: 'a', payload: 1, max_attempts: 0 }, ctx), /max_attempts/);
  assert.throws(
    () => buildTaskEvent({ task_id: 'a', payload: 1, delivery: { method: 'ftp' as any } }, ctx),
    /not one of/,
  );
  assert.throws(
    () => buildTaskEvent({ task_id: 'a', payload: 1, needs: ['b'] }, ctx),
    /only allowed on tasks inside a plan/,
  );
  const { warnings } = buildTaskEvent({ task_id: 'a', payload: 1, instructions: 'then commit it' }, ctx);
  assert.equal(warnings.length, 1);
});

test('plans: waves release in order, and a stuck task blocks the plan', () => {
  const s = newGroupState();
  const plan = buildPlanEvent(
    {
      plan_id: 'p',
      waves: [
        [
          { task_id: 'a', payload: 1 },
          { task_id: 'b', payload: 1 },
        ],
        { tasks: [{ task_id: 'c', payload: 1 }] },
      ],
    },
    ctx,
  );
  apply(s, plan);
  const p = s.plans.get('p')!;
  assert.deepEqual(nextPlanAction(p, s), { action: 'release', wave: 1 });
  apply(s, queued('a', {}), queued('b', {}));
  assert.equal(nextPlanAction(p, s).action, 'wait');
  apply(
    s,
    { type: 'task_completed', task_id: 'a', worker_id: 'W', result_cid: 'C', delivery: {} },
    { type: 'result_received', task_id: 'a', result_cid: 'C', checks: [] },
  );
  assert.equal(nextPlanAction(p, s).action, 'wait');
  apply(
    s,
    { type: 'task_completed', task_id: 'b', worker_id: 'W', result_cid: 'C', delivery: {} },
    { type: 'result_rejected', task_id: 'b', result_cid: 'C', checks: [], reason: 'no', retry: false },
  );
  assert.deepEqual(nextPlanAction(p, s), { action: 'blocked', wave: 1, stuck: ['b'] });
});

test('plans: needs must name tasks from earlier waves', () => {
  const ok = buildPlanEvent(
    { plan_id: 'p', waves: [[{ task_id: 'a', payload: 1 }], [{ task_id: 'b', payload: 1, needs: ['a'] }]] },
    ctx,
  );
  assert.equal(ok.waves.length, 2);
  assert.throws(
    () =>
      buildPlanEvent(
        {
          plan_id: 'p',
          waves: [
            [
              { task_id: 'a', payload: 1 },
              { task_id: 'b', payload: 1, needs: ['a'] },
            ],
          ],
        },
        ctx,
      ),
    /earlier waves/,
  );
  assert.throws(
    () =>
      buildPlanEvent(
        { plan_id: 'p', waves: [[{ task_id: 'a', payload: 1, needs: ['b'] }], [{ task_id: 'b', payload: 1 }]] },
        ctx,
      ),
    /earlier waves/,
  );
  assert.throws(
    () => buildPlanEvent({ plan_id: 'p', waves: [[{ task_id: 'a', payload: 1, needs: ['zzz'] }]] }, ctx),
    /not a task in plan/,
  );
  assert.throws(
    () =>
      buildPlanEvent(
        {
          plan_id: 'p',
          waves: [
            [
              { task_id: 'a', payload: 1 },
              { task_id: 'a', payload: 1 },
            ],
          ],
        },
        ctx,
      ),
    /appears twice/,
  );
});

// ---- storage, delivery and receipt with an in-memory blockstore ---------------------------

function memIpfs() {
  const blockstore = new MemoryBlockstore();
  const pinned = new Set<string>();
  return {
    blockstore,
    pins: {
      isPinned: async (c: any) => pinned.has(c.toString()),
      add: async function* (c: any) {
        pinned.add(c.toString());
        yield c;
      },
    },
  };
}

test('blocks: plain and encrypted round trips; encrypted blocks need the password', async () => {
  const ipfs = memIpfs();
  const cid = await putBytes(ipfs, 'hello');
  assert.equal(new TextDecoder().decode(await getBytes(ipfs, cid)), 'hello');
  const ecid = await putRecord(ipfs, { a: 1 }, { password: 'pw' });
  assert.deepEqual(await getRecord(ipfs, ecid, { password: 'pw' }), { a: 1 });
  await assert.rejects(getBytes(ipfs, ecid), /encrypted/);
});

test('seal: only the recipient can open an invite', async () => {
  const a = loadOrCreateEncKey(await tmpDir('seal-a'));
  const b = loadOrCreateEncKey(await tmpDir('seal-b'));
  const box = seal({ secret: 42 }, a.publicKey);
  assert.deepEqual(unseal(box, a.privateKey), { secret: 42 });
  assert.throws(() => unseal(box, b.privateKey));
});

const dctx = (ipfs: any, extra: any = {}) => ({
  ipfs,
  password: '',
  inlineMaxBytes: 32768,
  outputDir: '',
  warn: () => {},
  ...extra,
});

test('delivery: small text inline, large text and binary to an IPFS block', async () => {
  const ipfs = memIpfs();
  const small = await deliver({ task_id: 'a', delivery_spec: { method: 'auto' } }, toOutput('hi'), dctx(ipfs));
  assert.equal(small.method, 'inline');
  const big = await deliver({ task_id: 'b', delivery_spec: {} }, toOutput('x'.repeat(40000)), dctx(ipfs));
  assert.equal(big.method, 'ipfs');
  assert.equal(big.verified, true);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const bin = await deliver(
    { task_id: 'c', delivery_spec: { method: 'inline' } },
    toOutput(png, 'image/png'),
    dctx(ipfs),
  );
  assert.equal(bin.method, 'ipfs');
  assert.equal(bin.content_type, 'image/png');
  const art = await fetchArtifact(ipfs, null, bin);
  assert.equal(art.ok, true);
  assert.deepEqual(Buffer.from(art.bytes!), Buffer.from(png));
  assert.equal(art.text, null);
});

test('delivery: a failing mirror never fails the task', async () => {
  const ipfs = memIpfs();
  const out = await deliver({ task_id: 'a', delivery_spec: { method: 's3' } }, toOutput('hi'), dctx(ipfs));
  assert.equal(out.method, 'inline');
  assert.equal(out.mirror!.ok, false);
  assert.equal(out.warnings!.length, 1);
  const dir = await tmpDir('mirror');
  const loc = await deliver(
    { task_id: 'a', delivery_spec: { method: 'local' } },
    toOutput('hi'),
    dctx(ipfs, { outputDir: dir }),
  );
  assert.equal(loc.mirror!.ok, true);
});

test('validation: structural and expect checks; warnings are not blocking', () => {
  const art = {
    ok: true,
    text: 'line one\nline two',
    bytes: new Uint8Array(17),
    contentType: 'text/plain',
    source: 'inline',
  };
  const checks = validateResult(
    { finish_reason: 'stop' } as any,
    { method: 'inline', retrievable_by_peers: true, warnings: ['w'] },
    art,
    {
      min_chars: 5,
      contains: 'two',
      regex: '^line',
    },
  );
  assert.equal(checks.filter((c) => !c.ok && c.blocking !== false).length, 0);
  assert.equal(checks.find((c) => c.name === 'no_delivery_warnings')!.ok, false);
  const trunc = validateResult({ finish_reason: 'length' } as any, null, art);
  assert.equal(trunc.find((c) => c.name === 'not_truncated')!.ok, false);
  const empty = validateResult(null, null, { ...art, text: '', bytes: new Uint8Array() });
  assert.equal(empty.find((c) => c.name === 'output_present')!.ok, false);
  assert.equal(normalizeDelivery(undefined).confirm, true);
});

test('options: validation and defaults', () => {
  assert.throws(() => resolveOptions({} as any), /dataDir/);
  assert.throws(() => resolveOptions({ dataDir: 'x', network: { swarmKey: 'abc' } }), /64 hex/);
  assert.throws(() => resolveOptions({ dataDir: 'x', network: { tcpPort: 5, wsPort: 5 } }), /must differ/);
  const o = resolveOptions({ dataDir: 'x' });
  assert.equal(o.leaseMs, 300000);
  assert.equal(o.maxOutputBytes, 50 * 1024 * 1024);
  assert.equal(o.trust.requesters, 'admins');
});
