// Two-node integration tests of the views: the colony, tasks, claimable tasks, plans, results,
// what needs a member, entries with filters, invalid entries, status and the ontology.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  ONTOLOGY_SHA256,
  PROTOCOL,
  SDK_VERSION,
  buildEnvelope,
  ontologyHash,
  type BitbreakNode,
  type Hash,
} from '../src/index.js';
import { rulesCharter } from './colony.js';
import { refused, replayed, signCharter, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const synced = (n: BitbreakNode, hash: Hash, what = 'the entry') => until(() => replayed(n, hash), 30000, what);

describe('views', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  let charter: Hash;

  before(async () => {
    ({ a, b } = await twoFounders('views'));
    charter = await signCharter(a, b, rulesCharter({ roles: { reviewer: [b.key] } }));
  });
  after(() => stopNodes(a, b));

  test('the colony: its state, the charter with its rules, documents, members and roles', T, async () => {
    const col = await b.colony();
    assert.equal(col.name, 'views');
    assert.equal(col.state, 'active');
    assert.equal(col.founder, a.key);
    assert.equal(col.protocol, PROTOCOL);
    assert.equal(col.charter?.id, charter);
    assert.equal(col.charter?.state, 'in-force');
    assert.deepEqual(col.rules.roles, { reviewer: [b.key] });
    assert.equal(col.rules.invite, 'founders', 'the defaults are filled in');
    assert.deepEqual(col.roles, { reviewer: [b.key] });
    assert.deepEqual(
      col.documents.map((d) => [d.kind, d.inForce]),
      [['charter', charter]],
    );
    assert.deepEqual(new Set(col.foundingMembers), new Set([a.key, b.key]));
    assert.deepEqual(new Set(col.members.map((m) => m.key)), new Set([a.key, b.key]));
    assert.deepEqual(col, await a.colony(), 'both nodes compute the same colony');
  });

  test('tasks by id or label, task lists, claimable tasks and what needs a member', T, async () => {
    const job = await a.post({ label: 'job', worker_type: 'writer', instructions: 'Write', judge: 'role:reviewer' });
    const ask = await a.post({ label: 'ask', to: 'role:reviewer', instructions: 'Review the plan' });
    await synced(b, ask, 'B to replay the posts');
    assert.equal((await b.task(job))?.label, 'job');
    assert.equal((await b.task(`${a.key}/job`))?.id, job);
    assert.equal((await b.task({ poster: a.key, label: 'ask' }))?.id, ask);
    assert.equal(await b.task('zdpuNoSuchTask'), null);
    assert.deepEqual(
      (await b.tasks({ poster: a.key, state: 'queued' })).map((t) => t.id),
      [job, ask],
    );
    assert.deepEqual(
      (await b.tasks({ to: 'role:reviewer' })).map((t) => t.id),
      [ask],
    );
    assert.deepEqual(
      (await b.claimable(['writer'])).map((t) => t.id),
      [job],
    );
    assert.deepEqual(
      (await a.claimable()).map((t) => t.id),
      [job],
      'A holds no role the ask is addressed to',
    );
    assert.deepEqual(
      (await b.needs()).tasks.map((t) => t.id),
      [ask],
      'work addressed to its role',
    );

    const claim = await a.claim(job);
    await synced(b, claim, 'B to replay the claim');
    assert.deepEqual(await b.claimable(['writer']), [], "A's lease is live");
    const view = (await b.task(job))!;
    assert.equal(view.state, 'claimed');
    assert.equal(view.claims[0].by, a.key);
    assert.equal(view.claims[0].live, true);

    const delivery = await a.deliver(claim, 'the text');
    await synced(b, delivery, 'B to replay the delivery');
    const needs = await b.needs();
    assert.deepEqual(
      needs.verdicts.map((v) => v.delivery.id),
      [delivery],
      'the reviewer owes the verdict',
    );
    assert.deepEqual((await a.needs()).verdicts, [], 'nobody judges their own delivery on a task the role judges');
    assert.deepEqual((await b.needs(a.key)).verdicts, [], 'needs can be asked for any key');

    const read = await b.result(job, { delivery });
    assert.equal(read.text, 'the text', 'a judge reads a delivery before its verdict');
    await assert.rejects(b.result(job), refused('wrong_state', 'not-accepted'));
    await assert.rejects(b.result('zdpuNoSuchTask'), refused('not_found', 'unknown-task'));
    await b.judge(delivery, { verdict: 'accept' });
    await until(async () => (await a.task(job))?.state === 'accepted', 30000, 'A to see the task accepted');
    for (const n of [a, b]) {
      const r = await n.result(`${a.key}/job`);
      assert.equal(r.text, 'the text');
      assert.equal(r.contentType, 'text/plain');
      assert.equal(r.delivery, delivery);
      assert.equal(r.record.worker, a.key);
    }
    const verdict = (await a.task(job))!.deliveries[0].verdict!;
    assert.equal(verdict.by, b.key);
    assert.ok(verdict.checks.every((c) => c.ok));
  });

  test('plans with their progress', T, async () => {
    const { tasks } = await a.postPlan({
      name: 'small',
      tasks: [{ label: 'one', worker_type: 'writer', instructions: 'One' }],
    });
    await a.closePlan('small');
    await until(async () => (await b.plans()).some((p) => p.name === 'small' && p.closed), 30000, 'B to see the plan');
    const [plan] = (await b.plans()).filter((p) => p.name === 'small');
    assert.equal(plan.poster, a.key);
    assert.deepEqual(plan.tasks, [tasks.one]);
    assert.equal(plan.progress.queued, 1);
    assert.equal(plan.complete, false);
  });

  test('entries with filters, and invalid entries with their rules', T, async () => {
    const laws = await b.entries('laws');
    assert.equal(laws[0].kind, 'genesis');
    assert.ok(laws.some((e) => e.hash === charter));
    assert.ok((await b.entries('work')).every((e) => e.kind.startsWith('task.') || e.kind.startsWith('rec:')));
    const posts = await b.entries({ kind: 'task.post', signer: a.key, workerType: 'writer' });
    assert.ok(posts.length >= 2 && posts.every((e) => e.kind === 'task.post' && e.under === charter));
    assert.deepEqual(
      (await b.entries('addressed-to-me')).map((e) => [e.kind, e.body.label]),
      [['task.post', 'ask']],
      'the task addressed to a role it holds, as in its needs(); it joined with its admission already',
    );
    await assert.rejects(b.entries('everything' as any), refused('bad_request', 'invalid-filter'));

    // B appends an entry without the Writer's checks: an invitation as a founding member, after founding.
    const raw = await (b as any).held.log.append(
      buildEnvelope(
        'member.invite',
        {},
        { as: 'founding', ticket: 'A'.repeat(43), uses: 1, expires: 1, approval: 'auto' },
      ),
    );
    await until(async () => (await a.invalid()).some((e) => e.hash === raw), 30000, 'A to find the entry invalid');
    const bad = (await a.invalid()).find((e) => e.hash === raw)!;
    assert.deepEqual(
      [bad.signer, bad.kind, bad.code, bad.rule],
      [b.key, 'member.invite', 'wrong_state', 'founding-closed'],
    );
    assert.equal(
      (await a.entries()).some((e) => e.hash === raw),
      false,
      'views show only valid entries',
    );
    assert.equal(
      (await a.colony()).invitations.some((i) => i.hash === raw),
      false,
    );
  });

  test('status and the ontology', T, async () => {
    const s = await b.status();
    assert.equal(s.key, b.key);
    assert.equal(s.sdk, SDK_VERSION);
    assert.equal(s.protocol, PROTOCOL);
    assert.equal(s.colony?.name, 'views');
    assert.equal(s.colony?.state, 'active');
    assert.equal(s.colony?.private, true);
    assert.ok(s.peers >= 1, 'B syncs with A');
    assert.ok(s.lastUpdate !== null, 'B has received entries');
    assert.ok(s.entries > 10);
    assert.equal(s.invalid, 1);
    assert.ok(s.addresses.length > 0);
    assert.ok(s.admission!.addresses.every((x) => x.endsWith(`/p2p/${s.admission!.peer}`)));
    const o = b.ontology();
    assert.equal(o.sha256, ONTOLOGY_SHA256);
    assert.equal(ontologyHash(), o.sha256, 'the text is the version the hash names');
    assert.equal(o.colony, ONTOLOGY_SHA256, "the colony's genesis names the same version");
    assert.match(o.text, /colony/i);
  });
});
