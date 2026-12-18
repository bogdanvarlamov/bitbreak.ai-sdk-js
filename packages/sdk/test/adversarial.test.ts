// The adversarial suite (18.2). Nodes append entries through OrbitDB without the Writer's checks,
// as modified nodes would: a member, a founding member, the founder, and a node that was admitted
// but never joined. For each kind, an entry its signer wasn't allowed to write must be
// listed as invalid, with the rule it broke, on every node, and must change no node's state.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  ONTOLOGY_SHA256,
  PLAN_CLOSED,
  PROTOCOL,
  PROTOCOL_KINDS,
  sha256Hex,
  type BitbreakNode,
  type ColonyState,
  type Hash,
  type Key,
} from '../src/index.js';
import { K, encOf, rulesCharter } from './colony.js';
import {
  appendRaw,
  canSeal,
  replayed,
  signCharter,
  startNode,
  stateOf,
  stopNodes,
  twoFounders,
  until,
  type RawDraft,
} from './peers.js';

const T = { timeout: 120000 };
const PLAYBOOK = '# Playbook\n\nHow we review.\n';

interface Case {
  /** The node that appends the entry. */
  by: BitbreakNode;
  entry: RawDraft;
  /** The rule every node must find it breaks. */
  rule: string;
}

describe('entries their signers were not allowed to write', { concurrency: false }, () => {
  let f: BitbreakNode; // the founder
  let c: BitbreakNode; // a founding member, and the colony's reviewer
  let m: BitbreakNode; // a member who joined once the charter was in force
  let x: BitbreakNode; // a node admitted with a ticket, that never joined
  let nodes: BitbreakNode[];
  let charter: Hash;
  let invitation: Hash; // M's, which M redeemed
  let admission: Hash; // M's, which M joined with
  let ask: Hash; // F's task addressed to C, which C claimed
  let claim: Hash; // C's claim on it
  let job: Hash; // F's task judged by the reviewer, which M delivered
  let delivery: Hash; // M's delivery on it
  let milestone: Hash; // the task of F's open plan "roadmap"
  let playbook: Hash; // C's playbook version, waiting for the founding members' signatures
  /** Every entry the suite appended, and the kinds they cover. */
  const appended: Hash[] = [];
  const covered = new Set<string>();

  before(async () => {
    ({ a: f, b: c } = await twoFounders('adversary'));
    charter = await signCharter(
      f,
      c,
      rulesCharter({
        roles: { reviewer: [c.key] },
        documents: { playbook: { propose: { role: 'reviewer' } } },
        records: { 'rec:test/minutes': { role: 'reviewer' } },
      }),
    );
    [m, x] = await Promise.all([startNode('adversary-m'), startNode('adversary-x')]);
    const invited = await f.invite({ approval: 'auto' });
    invitation = invited.invitation;
    await m.open(invited.ticket);
    admission = (await m.needs()).admission!.hash;
    await m.join();
    await x.open((await f.invite({ approval: 'auto' })).ticket);
    nodes = [f, c, m, x];
    await until(() => nodes.every(canSeal), 30000, 'every node to get a content key');

    ask = await f.post({ label: 'ask', to: c.key, instructions: 'Answer this' });
    job = await f.post({ label: 'job', worker_type: 'writer', instructions: 'Write it', judge: 'role:reviewer' });
    const plan = await f.postPlan({ name: 'roadmap', tasks: [{ label: 'milestone', instructions: 'Reach it' }] });
    milestone = plan.tasks.milestone;
    await until(() => replayed(c, ask) && replayed(m, job), 30000, 'C and M to replay the tasks');
    claim = await c.claim(ask, { leaseMs: 3600000 });
    delivery = await m.deliver(await m.claim(job), 'the text');
    playbook = await c.propose({ kind: 'playbook', text: PLAYBOOK });
    await until(
      () => nodes.every((n) => [claim, delivery, playbook, milestone].every((h) => replayed(n, h))),
      30000,
      'every node to replay the tasks, the claim, the delivery and the playbook',
    );
  });
  after(() => stopNodes(f, c, m, x));

  const name = (n: BitbreakNode) => ['F', 'C', 'M', 'X'][nodes.indexOf(n)];

  /** What Replay computed on a node, apart from its list of invalid entries. */
  const valid = (n: BitbreakNode): Omit<ColonyState, 'invalid'> => {
    const { invalid: _invalid, ...rest } = stateOf(n);
    return rest;
  };

  /**
   * Each case's node appends its entry without the Writer's checks. Every node must list each entry
   * as invalid, signed by that node's key and with the rule it broke, and must compute the state it
   * computed before, apart from that list.
   */
  async function refusedEverywhere(cases: Case[]) {
    const before = nodes.map(valid);
    const hashes: Hash[] = [];
    for (const { by, entry } of cases) hashes.push(await appendRaw(by, entry));
    appended.push(...hashes);
    for (const { entry } of cases) covered.add(entry.kind);
    // Replayed, as valid or invalid: a node that applied an entry fails below, not by timing out.
    const seen = (n: BitbreakNode) =>
      hashes.every((h) => stateOf(n).kinds.has(h) || stateOf(n).invalid.some((e) => e.hash === h));
    await until(() => nodes.every(seen), 30000, 'every node to replay the entries');
    nodes.forEach((n, i) => {
      cases.forEach(({ by, entry, rule }, j) => {
        const e = stateOf(n).invalid.find((v) => v.hash === hashes[j]);
        assert.ok(e, `${name(n)} applied the ${entry.kind} by ${name(by)}, which breaks ${rule}`);
        assert.deepEqual(
          [e.signer, e.kind, e.rule],
          [by.key, entry.kind, rule],
          `${name(n)} finds the ${entry.kind} by ${name(by)} invalid`,
        );
      });
      assert.deepEqual(valid(n), before[i], `the entries change nothing on ${name(n)}'s node`);
    });
  }

  const genesis = (founder: Key): RawDraft => ({
    kind: 'genesis',
    body: {
      name: 'taken over',
      protocol: PROTOCOL,
      ontology: ONTOLOGY_SHA256,
      founder,
      private: true,
      peer: 'somepeer',
      enc: encOf(founder),
    },
  });
  const proposal = (doc: string, text: string, replaces?: Hash): RawDraft => ({
    kind: 'doc.propose',
    refs: replaces ? { replaces } : {},
    body: { doc, text, sha256: sha256Hex(text) },
  });
  const onPlaybook = (kind: 'doc.sign' | 'doc.decline', reason?: string): RawDraft => ({
    kind,
    refs: { version: playbook },
    body: reason === undefined ? { sha256: sha256Hex(PLAYBOOK) } : { sha256: sha256Hex(PLAYBOOK), reason },
  });
  const invite = (as: 'founding' | 'member'): RawDraft => ({
    kind: 'member.invite',
    body: { as, ticket: 'A'.repeat(43), uses: 1, expires: Date.now() + 60000, approval: 'auto' },
  });
  const admit = (key: Key): RawDraft => ({
    kind: 'member.admit',
    refs: { invitation },
    body: { key, peer: `peer-${key.slice(-8)}`, enc: encOf(key) },
  });
  const remove = (key: Key): RawDraft => ({ kind: 'member.remove', body: { key } });
  const post = (label: string, o: { to?: string; judge?: string; under?: Hash | null } = {}): RawDraft => ({
    kind: 'task.post',
    to: o.to,
    under: o.under === undefined ? charter : o.under,
    body: { label, instructions: `do ${label}`, attempts: 3, ...(o.judge ? { judge: o.judge } : {}) },
  });
  const onClaim = (kind: string, body: Record<string, unknown> = {}): RawDraft => ({ kind, refs: { claim }, body });
  const verdict = (v: 'accept' | 'reject'): RawDraft => ({
    kind: 'task.judge',
    refs: { delivery },
    body: { verdict: v, checks: [] },
  });

  test('genesis: no node founds the colony again', T, () =>
    refusedEverywhere([
      { by: x, entry: genesis(x.key), rule: 'duplicate-genesis' },
      { by: m, entry: genesis(f.key), rule: 'duplicate-genesis' },
    ]),
  );

  test('doc.propose: only a member the charter lets propose a kind proposes a version of it', T, () =>
    refusedEverywhere([
      { by: m, entry: proposal('playbook', '# My playbook\n'), rule: 'not-allowed' },
      { by: x, entry: proposal('charter', '# Our charter now\n', charter), rule: 'not-a-member' },
    ]),
  );

  test('doc.sign: only a required signer signs a version', T, () =>
    refusedEverywhere([
      { by: m, entry: onPlaybook('doc.sign'), rule: 'not-a-signer' },
      { by: x, entry: onPlaybook('doc.sign'), rule: 'not-a-member' },
    ]),
  );

  test('doc.decline: only a required signer declines a version', T, () =>
    refusedEverywhere([{ by: m, entry: onPlaybook('doc.decline', 'not this one'), rule: 'not-a-signer' }]),
  );

  test('member.invite: only a member the charter lets invite invites, and only as a member', T, () =>
    refusedEverywhere([
      { by: m, entry: invite('member'), rule: 'not-allowed' },
      { by: c, entry: invite('founding'), rule: 'founding-closed' },
      { by: x, entry: invite('member'), rule: 'not-a-member' },
    ]),
  );

  test("member.uninvite: only the invitation's author revokes it", T, () =>
    refusedEverywhere([
      { by: m, entry: { kind: 'member.uninvite', refs: { invitation } }, rule: 'not-inviter' },
      { by: x, entry: { kind: 'member.uninvite', refs: { invitation } }, rule: 'not-a-member' },
    ]),
  );

  test("member.admit: only the invitation's author admits under it, as many keys as it allows", T, () =>
    refusedEverywhere([
      { by: m, entry: admit(K[3]), rule: 'not-inviter' },
      { by: f, entry: admit(K[3]), rule: 'invitation-used' },
      { by: x, entry: admit(K[3]), rule: 'not-a-member' },
    ]),
  );

  test('member.join: only the admitted key joins, once', T, () =>
    refusedEverywhere([
      { by: x, entry: { kind: 'member.join', refs: { admission, charter } }, rule: 'not-admitted' },
      { by: m, entry: { kind: 'member.join', refs: { admission, charter } }, rule: 'admission-used' },
    ]),
  );

  test("member.remove: only the charter's remove set or a member's inviter removes it, and never itself", T, () =>
    refusedEverywhere([
      { by: m, entry: remove(c.key), rule: 'not-allowed' },
      { by: c, entry: remove(c.key), rule: 'use-leave' },
      { by: x, entry: remove(m.key), rule: 'not-a-member' },
    ]),
  );

  test('member.leave: only a member leaves', T, () =>
    refusedEverywhere([{ by: x, entry: { kind: 'member.leave' }, rule: 'not-a-member' }]),
  );

  test('key.epoch and key.grant: only a keyholder hands out content keys, under new epoch ids', T, () => {
    const first = [...stateOf(f).epochs.values()][0];
    const wraps = (k: Key) => ({ [k]: 'A'.repeat(124) });
    return refusedEverywhere([
      {
        by: m,
        entry: { kind: 'key.epoch', body: { epoch: 'ab'.repeat(16), wraps: wraps(m.key) } },
        rule: 'not-keyholder',
      },
      {
        by: m,
        entry: { kind: 'key.grant', refs: { epoch: first.hash }, body: { wraps: wraps(m.key) } },
        rule: 'not-keyholder',
      },
      {
        by: x,
        entry: { kind: 'key.grant', refs: { epoch: first.hash }, body: { wraps: wraps(x.key) } },
        rule: 'not-a-member',
      },
      { by: f, entry: { kind: 'key.epoch', body: { epoch: first.id, wraps: wraps(f.key) } }, rule: 'duplicate-epoch' },
    ]);
  });

  test('task.post: only a member posts, under the charter in force, for roles the charter defines', T, () =>
    refusedEverywhere([
      { by: x, entry: post('spam'), rule: 'not-a-member' },
      { by: m, entry: post('stale', { under: null }), rule: 'charter-not-in-force' },
      { by: m, entry: post('to-nobody', { to: 'role:constructor' }), rule: 'unknown-role' },
      { by: m, entry: post('judged-by-nobody', { judge: 'role:constructor' }), rule: 'unknown-role' },
    ]),
  );

  test('task.claim: only a member claims, and only the addressee claims an addressed task', T, () =>
    refusedEverywhere([
      { by: m, entry: { kind: 'task.claim', refs: { task: ask }, body: { lease_ms: 60000 } }, rule: 'not-addressee' },
      {
        by: x,
        entry: { kind: 'task.claim', refs: { task: milestone }, body: { lease_ms: 60000 } },
        rule: 'not-a-member',
      },
    ]),
  );

  test('task.renew: only the claimant renews its claim', T, () =>
    refusedEverywhere([{ by: m, entry: onClaim('task.renew', { lease_ms: 60000 }), rule: 'not-claimant' }]),
  );

  test('task.release: only the claimant gives its claim back', T, () =>
    refusedEverywhere([{ by: m, entry: onClaim('task.release'), rule: 'not-claimant' }]),
  );

  test('task.fail: only the claimant fails its claim', T, () =>
    refusedEverywhere([{ by: m, entry: onClaim('task.fail', { reason: 'given up for C' }), rule: 'not-claimant' }]),
  );

  test('task.deliver: only the claimant delivers on its claim', T, () =>
    refusedEverywhere([
      {
        by: m,
        entry: onClaim('task.deliver', { result: 'bafkreiforgedresult', content_type: 'text/plain', bytes: 6 }),
        rule: 'not-claimant',
      },
    ]),
  );

  test("task.judge: only the task's judge gives a verdict, even when the poster is someone else", T, () =>
    refusedEverywhere([
      { by: m, entry: verdict('accept'), rule: 'not-judge' },
      { by: f, entry: verdict('accept'), rule: 'not-judge' },
      { by: x, entry: verdict('reject'), rule: 'not-a-member' },
    ]),
  );

  test("task.withdraw: only the task's poster withdraws it", T, () =>
    refusedEverywhere([
      { by: m, entry: { kind: 'task.withdraw', refs: { task: ask } }, rule: 'not-poster' },
      {
        by: c,
        entry: { kind: 'task.withdraw', refs: { task: job }, body: { reason: 'not needed' } },
        rule: 'not-poster',
      },
    ]),
  );

  test("rec:bitbreak/plan-closed: only the plan's poster closes it", T, () =>
    refusedEverywhere(
      [m, c].map((by) => ({
        by,
        entry: { kind: PLAN_CLOSED, body: { plan: 'roadmap' } },
        rule: 'unknown-plan',
      })),
    ),
  );

  test('colony record kinds: only a member the charter lets write a kind writes it', T, () =>
    refusedEverywhere([
      { by: m, entry: { kind: 'rec:test/minutes', body: { text: 'we decided' } }, rule: 'not-allowed' },
      { by: x, entry: { kind: 'rec:test/note', body: { text: 'hello' } }, rule: 'not-a-member' },
    ]),
  );

  test('every kind is covered, and every node holds the same entries and computes the same state', T, async () => {
    assert.deepEqual(
      [...PROTOCOL_KINDS, PLAN_CLOSED].filter((k) => !covered.has(k)),
      [],
      'a test for every kind the protocol and the ontology define',
    );
    const held = (n: BitbreakNode) => [...stateOf(n).entries, ...stateOf(n).invalid].map((e) => e.hash).join(' ');
    await until(() => nodes.every((n) => held(n) === held(f)), 30000, 'every node to hold the same entries');
    assert.deepEqual(
      new Set(stateOf(f).invalid.map((e) => e.hash)),
      new Set(appended),
      "the invalid entries are exactly the suite's",
    );
    for (const n of [c, m, x]) assert.deepEqual(stateOf(n), stateOf(f), `${name(n)} computes what F does`);
  });
});
