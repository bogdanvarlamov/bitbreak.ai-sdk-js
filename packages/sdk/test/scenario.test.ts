// The founding-to-closure scenario on three nodes (18.1). A founder founds a colony and invites a
// co-founder, and the two draft the charter as a task and sign it into force. The co-founder
// invites a third member, who joins by accepting the charter. The members run a plan to completion
// with the worker and judge runtimes: the task's checks send one delivery back, the reviewer
// rejects another, and the founder replaces the task that got stuck. The founding members close the
// colony, and every node must report the same state.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { AcceptFn, BitbreakNode, Handler, Hash, TaskSpec } from '../src/index.js';
import { rulesCharter } from './colony.js';
import { refused, replayed, startNode, stateOf, stopNodes, until } from './peers.js';

const T = { timeout: 180000 };
/** Wait until each of the nodes has replayed an entry. */
const synced = (nodes: BitbreakNode[], hash: Hash, what: string) =>
  until(() => nodes.every((n) => replayed(n, hash)), 30000, what);

describe('founding to closure on three nodes', { concurrency: false }, () => {
  let f: BitbreakNode; // the founder
  let c: BitbreakNode; // the co-founder
  let m: BitbreakNode; // the member who joins once the charter is in force

  before(async () => {
    [f, c, m] = await Promise.all([startNode('scenario-f'), startNode('scenario-c'), startNode('scenario-m')]);
  });
  after(() => stopNodes(f, c, m));

  test('a founder founds a private colony and invites a co-founder, who opens it and joins', T, async () => {
    assert.equal((await c.status()).colony, null, "the co-founder's node made its key before any colony existed");
    await f.found({ name: 'essays', private: true, password: 'words we share' });
    const { invitation, details } = await f.invite(c.key);
    assert.equal((await c.open(details)).state, 'founding');
    await until(async () => (await c.needs()).invitation?.hash === invitation, 30000, 'C to see its invitation');
    await c.join({ name: 'Co-founder' });
    await until(async () => (await f.colony()).foundingMembers.includes(c.key), 30000, 'F to see C join');
    assert.deepEqual((await c.colony()).foundingMembers, [f.key, c.key]);
  });

  test('the founding members draft the charter as a task, and sign it into force', T, async () => {
    const text = rulesCharter({ roles: { reviewer: [c.key] } }, 'Essays');
    const drafting = await f.post({
      label: 'draft-charter',
      to: c.key,
      instructions: 'Draft our charter, with its rules block',
      checks: { contains: 'bitbreak-rules' },
    });
    assert.equal((await f.task(drafting))?.under, null, 'a task posted while founding runs under no charter');
    await synced([c], drafting, 'C to replay the drafting task');
    assert.deepEqual(
      (await c.needs()).tasks.map((t) => t.id),
      [drafting],
      'the task waits for C',
    );
    const draft = await c.deliver(await c.claim(drafting), text);
    await synced([f], draft, 'F to replay the draft');
    await f.judge(draft, { verdict: 'accept' });

    const charter = await f.propose({ kind: 'charter', text: (await f.result(drafting)).text! });
    await f.sign(charter);
    await synced([c], charter, 'C to replay the proposal');
    await c.sign(charter);
    for (const n of [f, c])
      await until(async () => (await n.colony()).state === 'active', 30000, 'the charter to come into force');
    const col = await c.colony();
    assert.equal(col.charter?.id, charter);
    assert.equal(col.charter?.text, text, 'the charter in force is the text C delivered');
    assert.deepEqual(col.roles, { reviewer: [c.key] });
  });

  test('the co-founder invites a third member, who joins by accepting the charter', T, async () => {
    // Tests run without LAN discovery, so a node connects only to the nodes its colony details name.
    // The co-founder's details name its own node and the founder's, so M connects to both.
    const { invitation, details } = await c.invite(m.key);
    await m.open(details);
    await until(async () => (await m.needs()).invitation?.hash === invitation, 30000, 'M to see its invitation');
    assert.equal((await m.needs()).invitation?.as, 'member', 'founding membership closed with the charter');
    const join = await m.join({ name: 'Member' });
    await synced([f, c], join, 'every node to replay the join');
    const charter = stateOf(f).charter;
    for (const n of [f, c, m]) {
      const col = await n.colony();
      assert.deepEqual(col.foundingMembers, [f.key, c.key]);
      assert.equal(col.members.find((x) => x.key === m.key)?.founding, false);
    }
    const [entry] = await f.entries({ kind: 'member.join', signer: m.key });
    assert.deepEqual(entry.refs, { invitation, charter }, 'the join accepts the charter in force');
  });

  test('the members run a plan to completion, and the founder replaces a task that got stuck', T, async () => {
    const calls: Array<{ label: string; attempt: number; reason: string | null; inputs: Hash[] }> = [];
    const handler: Handler = async (t, ctx) => {
      calls.push({ label: t.label, attempt: t.attempt, reason: t.last_reason, inputs: Object.keys(ctx.inputs) });
      const from = Object.values(ctx.inputs)
        .map((r) => r.text)
        .join('; ');
      switch (t.label) {
        case 'outline':
          return { output: t.attempt === 1 ? 'Bees.' : 'Outline: bees, hives and honey' };
        case 'draft':
          return { output: 'A draft about wasps' };
        case 'draft-2':
          return { output: `A draft about bees, from ${from}` };
        default:
          return { output: `Polished: ${from}` };
      }
    };
    // The reviewer rejects work that is off topic. The judge runtime runs the task's checks first.
    const accept: AcceptFn = (r) => (r.text?.includes('wasps') ? { verdict: 'reject', note: 'off topic' } : true);
    const serving = m.work({ types: ['writer'], handler });
    const judging = c.judgeWith({ types: ['writer'], accept });
    try {
      const writing = (label: string, instructions: string, inputs: string[] = []): TaskSpec => ({
        label,
        worker_type: 'writer',
        instructions,
        inputs,
        judge: 'role:reviewer',
      });
      const { tasks } = await f.postPlan({
        name: 'essay',
        tasks: [
          { ...writing('outline', 'Outline an essay on bees'), checks: { min_chars: 20 } },
          writing('draft', 'Draft the essay from the outline', ['outline']),
          writing('polish', 'Polish the draft', ['draft']),
        ],
      });
      const plan = async () => (await f.plans()).find((p) => p.name === 'essay')!;
      await until(async () => (await plan()).stuck.includes(tasks.draft), 120000, 'the reviewer to reject the draft');
      assert.deepEqual((await plan()).blocked, [tasks.polish], 'the polish waits on the stuck draft');

      const redo = await f.addToPlan('essay', {
        ...writing('draft-2', 'Draft the essay from the outline, on bees this time', ['outline']),
        replaces: tasks.draft,
      });
      await f.closePlan('essay');
      assert.deepEqual((await plan()).tasks, [tasks.outline, tasks.draft, tasks.polish, redo]);
      assert.equal((await plan()).complete, false, 'a closed plan completes only once its tasks are accepted');
      await until(async () => (await plan()).complete, 120000, 'the plan to complete');

      for (const n of [f, c, m])
        assert.equal(
          (await n.result(tasks.polish)).text,
          'Polished: A draft about bees, from Outline: bees, hives and honey',
        );
      const outline = (await f.task(tasks.outline))!;
      assert.deepEqual(
        outline.deliveries.map((d) => [d.by, d.verdict?.by, d.verdict?.verdict]),
        [
          [m.key, c.key, 'send-back'],
          [m.key, c.key, 'accept'],
        ],
      );
      assert.match(outline.deliveries[0].verdict!.note!, /min_chars/, "the task's checks sent the short outline back");
      const draft = (await f.task(tasks.draft))!;
      assert.deepEqual(
        [draft.state, draft.replacedBy, draft.deliveries[0].verdict?.note],
        ['rejected', redo, 'off topic'],
      );
      assert.deepEqual(
        calls.map((x) => [x.label, x.attempt]),
        [
          ['outline', 1],
          ['outline', 2],
          ['draft', 1],
          ['draft-2', 1],
          ['polish', 1],
        ],
      );
      assert.match(calls[1].reason ?? '', /min_chars/, 'the redo got the reason the first outline was sent back');
      assert.deepEqual(calls[4].inputs, [redo], 'the polish got the replacement draft as its input');
    } finally {
      await serving.stop();
      await judging.stop();
    }
  });

  test('the founding members close the colony, and nothing counts after it', T, async () => {
    const closure = await f.propose({ kind: 'closure', text: '# Closure\n\nThe essay is done.\n', reason: 'done' });
    await synced([c, m], closure, 'every node to replay the closure');
    const waiting = (await m.colony()).documents.find((d) => d.kind === 'closure')?.versions[0];
    assert.deepEqual(waiting?.signers?.keys, [f.key, c.key], 'the founding members sign a closure');
    await assert.rejects(m.sign(closure), refused('not_allowed', 'not-a-signer'));
    await f.sign(closure);
    await c.sign(closure);
    for (const n of [f, c, m])
      await until(async () => (await n.colony()).state === 'closed', 30000, 'every node to see the colony closed');
    assert.deepEqual((await m.colony()).closure, { version: closure, reason: 'done' });
    await assert.rejects(
      m.record('rec:essays/note', { text: 'one more thing' }),
      refused('wrong_state', 'colony-ended'),
    );
  });

  test('every node reports the same state', T, async () => {
    const held = (n: BitbreakNode) => [...stateOf(n).entries, ...stateOf(n).invalid].map((e) => e.hash).join(' ');
    await until(() => held(c) === held(f) && held(m) === held(f), 30000, 'every node to hold the same entries');
    const report = async (n: BitbreakNode) => ({
      colony: await n.colony(),
      tasks: await n.tasks(),
      plans: await n.plans(),
      entries: await n.entries(),
      invalid: await n.invalid(),
    });
    const [atF, atC, atM] = await Promise.all([f, c, m].map(report));
    assert.deepEqual(atC, atF, 'the co-founder reports what the founder does');
    assert.deepEqual(atM, atF, 'the member reports what the founder does');
    assert.deepEqual(atF.invalid, [], 'no node wrote an entry its signer was not allowed to');
    assert.deepEqual(stateOf(c), stateOf(f), 'Replay computed the same state on every node');
    assert.deepEqual(stateOf(m), stateOf(f), 'Replay computed the same state on every node');
  });
});
