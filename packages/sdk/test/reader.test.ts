import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LEASE_GRACE_MS } from '../src/leases.js';
import {
  claimableTasks,
  colonyView,
  entriesView,
  listTasks,
  needsView,
  planViews,
  taskView,
  toFilter,
  type EntryFilter,
  type NamedFilter,
} from '../src/reader.js';
import { K, TestColony, rulesCharter } from './colony.js';
import { refused } from './peers.js';

const [F, A, B] = K;
const meta = { address: '/orbitdb/zdpuTest', name: 'test colony', private: true };

describe('the reader', () => {
  test("a task is claimable again once other members' leases lapse by the node's clock, after the grace", () => {
    const c = new TestColony();
    c.found([A]);
    const t = c.post(F, 'job', { worker_type: 'writer' });
    let st = c.state();
    assert.deepEqual(
      claimableTasks(st, A, ['writer'], 0).map((x) => x.id),
      [t],
    );
    assert.deepEqual(claimableTasks(st, A, ['reader'], 0), []);
    assert.deepEqual(
      claimableTasks(st, A, undefined, 0).map((x) => x.id),
      [t],
      'without types, any type',
    );
    assert.deepEqual(claimableTasks(st, B, ['writer'], 0), [], 'a key that is no member claims nothing');

    c.claim(F, t, 60000);
    st = c.state();
    const end = st.tasks.get(t)!.claims[0].ts + 60000;
    assert.deepEqual(claimableTasks(st, A, ['writer'], end + LEASE_GRACE_MS), [], 'live until the grace runs out');
    assert.deepEqual(
      claimableTasks(st, A, ['writer'], end + LEASE_GRACE_MS + 1).map((x) => x.id),
      [t],
    );
    assert.deepEqual(
      claimableTasks(st, F, ['writer'], end + LEASE_GRACE_MS + 1),
      [],
      'its claimant holds an open claim',
    );
    const claim = taskView(st.tasks.get(t)!, end).claims[0];
    assert.equal(claim.leaseEnd, end);
    assert.equal(claim.live, true);
    assert.equal(taskView(st.tasks.get(t)!, end + LEASE_GRACE_MS + 1).claims[0].live, false);
  });

  test('what needs a member: addressed tasks, verdicts it owes, versions to sign, and its admission', () => {
    const c = new TestColony();
    c.found([A], rulesCharter({ roles: { reviewer: [A] } }));
    const ask = c.post(F, 'ask', { to: A });
    const toRole = c.post(F, 'review', { to: 'role:reviewer' });
    const byRole = c.post(F, 'judged-by-role', { worker_type: 'writer', judge: 'role:reviewer' });
    const owed = c.deliver(F, c.claim(F, byRole));
    const own = c.post(F, 'own', { worker_type: 'writer', judge: 'role:reviewer' });
    c.deliver(A, c.claim(A, own));
    const playbook = c.propose(F, 'playbook', '# Playbook\n');
    const invitation = c.invite(F, { as: 'member' });
    const admission = c.admit(F, invitation, B);
    const st = c.state();

    const a = needsView(st, A, 0);
    assert.deepEqual(
      a.tasks.map((t) => t.id),
      [ask, toRole],
    );
    assert.deepEqual(
      a.verdicts.map((v) => v.delivery.id),
      [owed],
      "not its own delivery on another member's task",
    );
    assert.equal(a.verdicts[0].task.id, byRole);
    assert.deepEqual(
      a.signatures.map((v) => v.id),
      [playbook],
    );
    assert.equal(a.admission, null);

    const f = needsView(st, F, 0);
    assert.deepEqual(f.tasks, []);
    assert.deepEqual(f.verdicts, [], 'the role judges, not the poster');
    assert.deepEqual(
      f.signatures.map((v) => v.id),
      [playbook],
    );

    const b = needsView(st, B, 0);
    assert.deepEqual(b.admission, { hash: admission, invitation, by: F, as: 'member', role: null });
    assert.deepEqual([b.tasks, b.verdicts, b.signatures], [[], [], []]);
  });

  test('filters select entries by kind, signer, addressee, worker type and reference, and by name', () => {
    const c = new TestColony();
    const { genesis } = c.found([A]);
    const job = c.post(F, 'job', { worker_type: 'writer' });
    const claim = c.claim(A, job);
    const delivery = c.deliver(A, claim);
    const ask = c.post(F, 'ask', { to: A });
    const note = c.record(A, 'rec:test/note', { text: 'hi' }, { about: job });
    const invited = c.admit(F, c.invite(F, { as: 'member' }), B);
    const st = c.state();
    const hashes = (f: EntryFilter | NamedFilter, me = F) => entriesView(st, toFilter(f), me, 0).map((e) => e.hash);

    assert.deepEqual(hashes({ kind: 'task.claim' }), [claim]);
    assert.deepEqual(hashes({ kind: ['task.claim', 'task.deliver'] }), [claim, delivery]);
    assert.deepEqual(hashes({ signer: A, kind: 'task.deliver' }), [delivery]);
    assert.deepEqual(hashes({ to: A }), [ask]);
    assert.deepEqual(hashes({ workerType: 'writer' }), [job, claim, delivery]);
    assert.deepEqual(hashes({ ref: job }), [claim, note]);
    const laws = entriesView(st, toFilter('laws'), F, 0);
    assert.equal(laws[0].hash, genesis);
    assert.ok(laws.every((e) => /^(genesis|doc\.|member\.|key\.)/.test(e.kind)));
    const work = hashes('work');
    assert.deepEqual(work, [job, claim, delivery, ask, note]);
    // The Needs You filters select what needs the member now: A joined with its admission already.
    assert.deepEqual(hashes('addressed-to-me', A), [ask]);
    assert.deepEqual(hashes('addressed-to-me', B), [invited], 'an admitted key is given its admission');
    assert.deepEqual(hashes({ named: 'addressed-to-me', kind: 'member.admit' }, A), []);
    assert.deepEqual(hashes('verdicts-i-owe', F), [delivery]);
    assert.deepEqual(hashes('verdicts-i-owe', A), []);
    assert.throws(() => toFilter('everything' as NamedFilter), refused('bad_request', 'invalid-filter'));
    assert.throws(() => toFilter({ colour: 'red' } as EntryFilter), refused('bad_request', 'invalid-filter'));
  });

  test('task lists and plans report states, progress, completion and stuck tasks', () => {
    const c = new TestColony();
    c.found([A]);
    const done = c.done(F, A, 'done', { plan: 'p', worker_type: 'writer' });
    const bad = c.post(F, 'bad', { plan: 'p', worker_type: 'writer' });
    c.judge(F, c.deliver(A, c.claim(A, bad)), 'reject');
    const waiting = c.post(F, 'waiting', { plan: 'p', inputs: [bad] });
    c.closePlan(F, 'p');
    const st = c.state();
    assert.deepEqual(
      listTasks(st, { state: 'rejected' }, 0).map((t) => t.id),
      [bad],
    );
    assert.deepEqual(
      listTasks(st, { plan: 'p', state: ['accepted', 'queued'] }, 0).map((t) => t.id),
      [done, waiting],
    );
    assert.deepEqual(listTasks(st, { workerType: 'writer', poster: A }, 0), []);
    const [p] = planViews(st);
    assert.equal(p.closed !== null && !p.complete, true);
    assert.deepEqual(p.progress, {
      queued: 1,
      claimed: 0,
      delivered: 0,
      failed: 0,
      accepted: 1,
      rejected: 1,
      withdrawn: 0,
    });
    assert.deepEqual(p.stuck, [bad]);
    assert.deepEqual(p.blocked, [waiting]);
    assert.equal(taskView(st.tasks.get(bad)!, 0).stuck, true);
  });

  test('views are JSON and share nothing with the state', () => {
    const c = new TestColony();
    c.found([A]);
    const t = c.post(F, 'job', { data: { n: 1 } });
    const st = c.state();
    const v = taskView(st.tasks.get(t)!, 0);
    (v.data as any).n = 2;
    v.inputs.push('x');
    assert.deepEqual(st.tasks.get(t)!.data, { n: 1 });
    assert.deepEqual(st.tasks.get(t)!.inputs, []);
    const col = colonyView(st, meta);
    col.members.pop();
    col.rules.invite = 'members';
    assert.equal(colonyView(st, meta).members.length, 2);
    assert.equal(st.rules.invite, 'founders');
    assert.deepEqual(JSON.parse(JSON.stringify(col)), col);
  });
});
