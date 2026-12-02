// Multi-node scenarios with real nodes (Helia + libp2p + OrbitDB) on loopback and the mock
// handler. Ported from the PoC's scripts/test-p2p.mjs, which checked the same behavior through
// process logs.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { generateSwarmKey, mock } from '../src/index.js';
import { dialAddr, startNode, stopAll, tmpDir, until } from './helpers.js';

const T = { timeout: 90000 };

describe('core flow', { concurrency: false }, () => {
  test('single node: a requester that also executes posts, works and accepts as self', T, async () => {
    const n = await startNode('single');
    try {
      n.work({ types: ['generic'], handler: mock({ output: 'haiku' }) });
      const r = await n.run({ task_id: 's1', payload: {} }, { timeoutMs: 20000 });
      assert.equal(r.text, 'haiku');
      assert.equal(n.task('s1')!.receipt!.role, 'self');
    } finally {
      await stopAll(n);
    }
  });

  test(
    'cross-node: worker delivers a large artifact over IPFS; requester keeps it after the worker leaves',
    T,
    async () => {
      const req = await startNode('req');
      const big = 'x'.repeat(50000);
      const w = await startNode('w', { network: { bootstrap: [dialAddr(req)] } });
      try {
        w.work({ types: ['generic'], handler: mock({ output: big }) });
        const r = await req.run({ task_id: 'c1', payload: {} }, { timeoutMs: 30000 });
        assert.equal(r.text!.length, 50000);
        assert.equal(req.task('c1')!.delivery!.method, 'ipfs');
        assert.equal(req.task('c1')!.receipt!.role, 'requester');
        await w.stop();
        const again = await req.getResult('c1');
        assert.equal(again.text!.length, 50000, 'requester should serve its pinned copy');
      } finally {
        await stopAll(req, w);
      }
    },
  );

  test('a non-requester cannot acknowledge; delegated receipt works for the named type', T, async () => {
    const req = await startNode('req2');
    const boot = { network: { bootstrap: [dialAddr(req)] } };
    const w = await startNode('w2', boot);
    // The reviewer only knows the requester. It reaches the producer through the addresses
    // recorded in task_completed, because a private network has no DHT to find it.
    const reviewer = await startNode('rev', boot);
    const stranger = await startNode('str', boot);
    try {
      w.work({ types: ['generic'], handler: mock({ output: 'done' }) });
      // A node that never runs work can still be the reviewer: it only needs the type.
      reviewer.work({ types: ['reviewer'], handler: mock() });
      // The requester is online but leaves receipt to the delegated reviewer.
      await req.post({ task_id: 'd1', payload: {}, delivery: { confirm_by: 'reviewer' } });
      await until(() => req.task('d1')?.status === 'acknowledged', 30000, 'delegated receipt');
      assert.equal(req.task('d1')!.receipt!.role, 'delegate');
      assert.equal(req.task('d1')!.receipt!.by, reviewer.myId);

      // review(): the reviewer's own acceptance function rejects with retry, then accepts.
      let seen = 0;
      reviewer.review({
        type: 'judge',
        accept: () => (++seen === 1 ? { ok: false, reason: 'try again', retry: true } : true),
      });
      await req.post({ task_id: 'j1', payload: {}, delivery: { confirm_by: 'judge' } });
      await until(() => req.task('j1')?.status === 'acknowledged', 30000, 'judge accepts');
      assert.equal(req.task('j1')!.claims.length, 2, 'the rejected first delivery was re-run');
      assert.equal(req.task('j1')!.receipt!.delegated_to, 'judge');

      // Owned by a requester that is not online, so nobody receives it on their own.
      await req.post({ task_id: 'd2', payload: {}, delivery: { requester: 'offline-requester' } });
      await until(() => stranger.task('d2')?.status === 'completed', 30000, 'd2 delivered');
      await assert.rejects(stranger.receive('d2', { accept: true }), /only the requester/);
      await assert.rejects(w.receive('d2', { accept: true }), /producer cannot acknowledge/);
    } finally {
      await stopAll(req, w, reviewer, stranger);
    }
  });

  test('a sync error from OrbitDB is logged, not thrown', T, async () => {
    const n = await startNode('sync-error');
    try {
      // Without an 'error' listener this emit would throw and crash the process.
      n.root.db.events.emit('error', new Error('CBOR decode error: too many terminals, data makes no sense'));
      n.work({ types: ['generic'], handler: mock({ output: 'still working' }) });
      const r = await n.run({ task_id: 'after-error', payload: {} }, { timeoutMs: 20000 });
      assert.equal(r.text, 'still working');
      assert.ok((n.opts.logger as any).lines.some((l: string) => /sync error in group test/.test(l)));
    } finally {
      await stopAll(n);
    }
  });

  test('restart: finished work is not re-run', T, async () => {
    const dir = await tmpDir('restart');
    let calls = 0;
    const handler = mock({ output: () => (calls++, 'once') });
    let n = await startNode('restart', {}, dir);
    try {
      n.work({ types: ['generic'], handler });
      await n.run({ task_id: 'r1', payload: {} }, { timeoutMs: 20000 });
      await n.stop();
      n = await startNode('restart', {}, dir);
      n.work({ types: ['generic'], handler });
      assert.equal(n.task('r1')!.status, 'acknowledged');
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(calls, 1);
    } finally {
      await stopAll(n);
    }
  });

  test('duplicate work: two workers deliver; the first delivery is canonical', T, async () => {
    const req = await startNode('dup-req');
    const boot = { bootstrap: [dialAddr(req)] };
    // Worker A never renews its short lease, so B reclaims while A is still working.
    const a = await startNode('dup-a', { network: boot, leaseMs: 1500, heartbeatMs: 60000 });
    try {
      a.work({ types: ['generic'], handler: mock({ output: 'from a', delayMs: 5000 }) });
      await req.post({ task_id: 'dup', payload: {} });
      await until(() => a.task('dup')?.status === 'claimed', 20000, 'a claims');
      const b = await startNode('dup-b', { network: boot });
      try {
        b.work({ types: ['generic'], handler: mock({ output: 'from b' }) });
        await until(() => (req.task('dup')?.completions || 0) >= 2, 30000, 'two deliveries');
        const t = req.task('dup')!;
        assert.equal(t.claims.length >= 2, true);
        assert.equal(t.worker_id, b.myId, 'B finished first and is canonical');
      } finally {
        await stopAll(b);
      }
    } finally {
      await stopAll(req, a);
    }
  });

  test('takeover: another worker reclaims a task after its worker dies mid-task', T, async () => {
    const req = await startNode('to-req');
    const boot = { bootstrap: [dialAddr(req)] };
    const a = await startNode('to-a', { network: boot, leaseMs: 2000 });
    const b = await startNode('to-b', { network: boot, leaseMs: 2000 });
    try {
      a.work({ types: ['slow'], handler: mock({ output: 'never', delayMs: 60000 }) });
      await req.post({ task_id: 'to', worker_type: 'slow', payload: {} });
      await until(() => req.task('to')?.claims.some((c) => c.worker_id === a.myId), 20000, 'a claims');
      await a.stop();
      b.work({ types: ['slow'], handler: mock({ output: 'b took over' }) });
      const r = await req.waitForResult('to', { timeoutMs: 30000 });
      assert.equal(r.text, 'b took over');
    } finally {
      await stopAll(req, a, b);
    }
  });
});

describe('access', { concurrency: false }, () => {
  test('private group: nodes without the swarm key, or with the wrong one, see nothing', T, async () => {
    const key = await generateSwarmKey();
    const owner = await startNode('pk-owner', { network: { swarmKey: key }, encryption: { password: 'pw' } });
    try {
      owner.work({ types: ['generic'], handler: mock({ output: 'members only' }) });
      await owner.run({ task_id: 'secret', payload: {} }, { timeoutMs: 20000 });
      const boot = [dialAddr(owner)];
      const member = await startNode('pk-member', {
        network: { swarmKey: key, bootstrap: boot },
        encryption: { password: 'pw' },
      });
      const outsider = await startNode('pk-out', { network: { bootstrap: boot } });
      const wrong = await startNode('pk-wrong', { network: { swarmKey: await generateSwarmKey(), bootstrap: boot } });
      try {
        await until(() => member.task('secret')?.status === 'acknowledged', 20000, 'member sync');
        assert.equal((await member.getResult('secret')).text, 'members only');
        await new Promise((r) => setTimeout(r, 2000));
        assert.equal(outsider.tasks().length, 0);
        assert.equal(wrong.tasks().length, 0);
        assert.equal(outsider.peer.ipfs.libp2p.getPeers().length, 0);
        // A private node uses no public HTTP services (delegated routing, gateways).
        assert.equal(owner.peer.ipfs.libp2p.services.delegatedRouting, undefined);
      } finally {
        await stopAll(member, outsider, wrong);
      }
    } finally {
      await stopAll(owner);
    }
  });

  test(
    'admin write access: an ungranted worker cannot claim until granted; an outsider can read but not post',
    T,
    async () => {
      const req = await startNode('adm-req', { writeAccess: { mode: 'admin' } });
      const admins = [req.identity().writeIdentity];
      const boot = { bootstrap: [dialAddr(req)] };
      const w = await startNode('adm-w', { writeAccess: { mode: 'admin', admins }, network: boot });
      const reader = await startNode('adm-r', { writeAccess: { mode: 'admin', admins }, network: boot });
      try {
        assert.equal(req.identity().isAdmin, true);
        assert.equal(w.identity().canWrite, false);
        w.work({ types: ['generic'], handler: mock({ output: 'granted work' }) });
        await req.post({ task_id: 'a1', payload: {} });
        await until(() => reader.task('a1')?.status === 'queued', 20000, 'reader sees the task');
        await new Promise((r) => setTimeout(r, 1500));
        assert.equal(req.task('a1')!.claims.length, 0, 'ungranted worker claimed a task');
        await assert.rejects(reader.post({ task_id: 'evil', payload: {} }));
        await req.grant([w.identity().writeIdentity]);
        const r = await req.waitForResult('a1', { timeoutMs: 30000 });
        assert.equal(r.text, 'granted work');
      } finally {
        await stopAll(req, w, reader);
      }
    },
  );

  test('trust: a worker ignores tasks from a granted requester that is not in its allowlist', T, async () => {
    const admin = await startNode('tr-admin', { writeAccess: { mode: 'admin' } });
    const admins = [admin.identity().writeIdentity];
    const boot = { bootstrap: [dialAddr(admin)] };
    const other = await startNode('tr-other', { writeAccess: { mode: 'admin', admins }, network: boot });
    const strict = await startNode('tr-strict', { writeAccess: { mode: 'admin', admins }, network: boot });
    try {
      await admin.grant([other.identity().writeIdentity, strict.identity().writeIdentity]);
      await until(() => other.identity().canWrite && strict.identity().canWrite, 20000, 'grants replicate');
      strict.work({ types: ['generic'], handler: mock({ output: 'trusted' }) });
      await other.post({ task_id: 'untrusted', payload: {} });
      await admin.post({ task_id: 'trusted', payload: {} });
      await until(() => strict.task('trusted')?.status === 'acknowledged', 30000, 'admin task done');
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(strict.task('untrusted')!.claims.length, 0, 'worker claimed an untrusted task');
      await strict.stop();
      const relaxed = await startNode(
        'tr-strict2',
        {
          writeAccess: { mode: 'admin', admins },
          network: boot,
          trust: { requesters: [other.identity().writeIdentity] },
        },
        strict.opts.dataDir,
      );
      try {
        relaxed.work({ types: ['generic'], handler: mock({ output: 'now trusted' }) });
        const r = await other.waitForResult('untrusted', { timeoutMs: 30000 });
        assert.equal(r.text, 'now trusted');
      } finally {
        await stopAll(relaxed);
      }
    } finally {
      await stopAll(admin, other, strict);
    }
  });
});

describe('plans and results', { concurrency: false }, () => {
  test('plans: waves run in order and needs passes accepted outputs to later waves', T, async () => {
    const req = await startNode('plan-req');
    const w = await startNode('plan-w', { network: { bootstrap: [dialAddr(req)] } });
    try {
      w.work({
        types: ['generic'],
        handler: mock({
          output: (task, inputs) => {
            const ins = Object.values(inputs).map((r) => r.text);
            return ins.length ? `${task.task_id}<-[${ins.sort().join('+')}]` : `out-${task.task_id}`;
          },
        }),
      });
      await req.postPlan({
        plan_id: 'p1',
        waves: [
          [
            { task_id: 'a', payload: {} },
            { task_id: 'b', payload: {} },
          ],
          { tasks: [{ task_id: 'c', payload: {}, needs: ['a', 'b'] }] },
        ],
      });
      const seen: string[] = [];
      for await (const r of req.results({ planId: 'p1' })) seen.push(`${r.task_id}=${r.text}`);
      assert.deepEqual(seen.sort(), ['a=out-a', 'b=out-b', 'c=c<-[out-a+out-b]']);
      await until(() => req.plans().find((p) => p.plan_id === 'p1')?.completed, 10000, 'plan completed');
    } finally {
      await stopAll(req, w);
    }
  });

  test('plans: a stuck task blocks its wave and later waves never start', T, async () => {
    const n = await startNode('plan-block');
    try {
      n.work({ types: ['generic'], handler: mock() });
      await n.postPlan({
        plan_id: 'pb',
        waves: [
          [{ task_id: 'bad', payload: { mock_fail: 'always' }, max_attempts: 1 }],
          [{ task_id: 'later', payload: {} }],
        ],
      });
      await until(() => n.plans().find((p) => p.plan_id === 'pb')?.blocked, 20000, 'plan blocked');
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(n.task('later'), undefined, 'a later wave started past a blocked one');
    } finally {
      await stopAll(n);
    }
  });

  test('accept function: retry re-runs the task; retry false ends it as rejected', T, async () => {
    const n = await startNode('accept');
    try {
      let attempt = 0;
      n.work({
        types: ['generic'],
        handler: mock({ output: () => (++attempt === 1 ? 'one line' : 'line 1\nline 2\nline 3') }),
      });
      const threeLines = (r: any) =>
        r.text.split('\n').length === 3 ? true : { ok: false, reason: 'not three lines', retry: true };
      const r = await n.run({ task_id: 'h1', payload: {} }, { accept: threeLines, timeoutMs: 30000 });
      assert.equal(r.text!.split('\n').length, 3);
      assert.equal(n.task('h1')!.claims.length, 2);
      await assert.rejects(
        n.run(
          { task_id: 'h2', payload: {} },
          { accept: () => ({ ok: false, reason: 'never', retry: false }), timeoutMs: 30000 },
        ),
        /rejected/,
      );
    } finally {
      await stopAll(n);
    }
  });

  test('size limit: an oversized output fails the task with a reason naming the limit', T, async () => {
    const n = await startNode('size', { maxOutputBytes: 100 });
    try {
      n.work({ types: ['generic'], handler: mock({ output: 'y'.repeat(500) }) });
      await n.post({ task_id: 'big', payload: {}, max_attempts: 1 });
      await until(() => n.task('big')?.status === 'failed', 20000, 'task failed');
      assert.match(n.task('big')!.error!, /over the limit of 100 bytes/);
    } finally {
      await stopAll(n);
    }
  });

  test('external claim: claim, release without using an attempt, claim again and submit', T, async () => {
    const n = await startNode('ext');
    try {
      await n.post({ task_id: 'e1', worker_type: 'agent', payload: { q: 1 }, max_attempts: 1 });
      assert.deepEqual(
        n.claimable(['agent']).map((t) => t.task_id),
        ['e1'],
      );
      await n.claimExternal('e1', ['agent']);
      assert.equal(n.claimable(['agent']).length, 0);
      await n.releaseExternal('e1');
      await until(() => n.claimable(['agent']).length === 1, 5000, 'claimable again');
      await n.claimExternal('e1', ['agent']);
      await n.submitExternal('e1', { output: 'agent answer' });
      const r = await n.waitForResult('e1', { timeoutMs: 20000 });
      assert.equal(r.text, 'agent answer');
    } finally {
      await stopAll(n);
    }
  });
});

describe('working groups and channels', { concurrency: false }, () => {
  test('working group: a member joins by invite, works, and accepted results are copied up on close', T, async () => {
    const owner = await startNode('wg-owner');
    const member = await startNode('wg-member', { network: { bootstrap: [dialAddr(owner)] } });
    try {
      member.work({ types: ['generic'], handler: mock({ output: 'wg result' }) });
      await owner.openWorkingGroup({ id: 'wg1', network: 'public' });
      const invite = owner.invite('wg1');
      await member.joinWorkingGroup(invite);
      await owner.grant([member.identity().writeIdentity], 'wg1');
      await owner.post({ task_id: 'n1', payload: {} }, { group: 'wg1' });
      await owner.waitForResult('n1', { group: 'wg1', timeoutMs: 30000 });
      const line = await owner.closeWorkingGroup({ id: 'wg1', include_log: true });
      assert.match(line, /1\/1 accepted result/);
      const closed = owner.root.state.groups.get('wg1')!.closed!;
      assert.equal(closed.results![0].status, 'acknowledged');
      assert.ok(closed.log_cid);
      await until(() => member.workingGroups().length === 0, 20000, 'member leaves');
    } finally {
      await stopAll(owner, member);
    }
  });

  test(
    'channel: a worker of the wanted type applies and joins; the wrong type does not',
    { timeout: 150000 },
    async () => {
      const channel = { name: 'jobs' };
      const owner = await startNode('ch-owner', { channel });
      const boot = { bootstrap: [dialAddr(owner)] };
      const good = await startNode('ch-good', { channel, network: boot });
      const other = await startNode('ch-other', { channel, network: boot });
      try {
        good.work({ types: ['translate'], handler: mock({ output: 'bonjour' }) });
        other.work({ types: ['code'], handler: mock() });
        // An entry written while peers are still connecting is sometimes dropped by a new peer's sync.
        // The node re-announces its heads every 15 seconds, so the solicitation can take that long.
        await until(() => owner.peer.ipfs.libp2p.getPeers().length >= 2, 20000, 'peers connect');
        await owner.openWorkingGroup({
          id: 'wg2',
          network: 'private',
          solicit: { title: 'translate', worker_types: ['translate'], max_workers: 1 },
        });
        await until(() => good.workingGroups().some((g) => g.id === 'wg2'), 75000, 'good worker joins');
        await owner.post({ task_id: 'tr1', worker_type: 'translate', payload: {} }, { group: 'wg2' });
        const r = await owner.waitForResult('tr1', { group: 'wg2', timeoutMs: 30000 });
        assert.equal(r.text, 'bonjour');
        assert.equal(other.workingGroups().length, 0);
        assert.equal(
          owner.solicitations().some((s) => s.applications.some((a: any) => a.applicant === other.myId)),
          false,
          'a worker of the wrong type applied',
        );
      } finally {
        await stopAll(owner, good, other);
      }
    },
  );
});
