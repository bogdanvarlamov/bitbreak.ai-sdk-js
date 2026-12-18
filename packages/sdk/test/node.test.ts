// Two-node integration tests of the Node API: real nodes in one process, on loopback, in a private
// colony. Each group of calls runs on a colony of two founding members.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { isKey, parseTicket, type BitbreakNode, type Hash } from '../src/index.js';
import { tmpDir } from './colony.js';
import { peerIdOf, refused, signCharter, startNode, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };

describe('colony and membership calls', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  const bDir = tmpDir('member-b');

  before(async () => {
    a = await startNode('member-a');
    b = await startNode('member-b', bDir);
  });
  after(() => stopNodes(a, b));

  test('a node has its member key before it holds a colony, and refuses colony calls until then', async () => {
    assert.ok(isKey(a.key));
    assert.ok(isKey(b.key));
    assert.notEqual(a.key, b.key);
    await assert.rejects(a.colony(), refused('no_colony', 'no-colony'));
    await assert.rejects(a.invite(), refused('no_colony'));
    await assert.rejects(b.join(), refused('no_colony'));
    await assert.rejects(a.tasks(), refused('no_colony'));
    await assert.rejects(a.follow().next(), refused('no_colony'));
    const status = await a.status();
    assert.equal(status.key, a.key);
    assert.equal(status.colony, null);
    assert.equal(status.admission, null);
    assert.equal(a.ontology().colony, null);
  });

  test(
    'a founder founds a private colony and invites a founding member, which redeems the ticket and joins',
    T,
    async () => {
      const founded = await a.found({ name: 'membership', private: true });
      assert.equal(founded.founder, a.key);
      assert.equal(founded.private, true);
      const col = await a.colony();
      assert.equal(col.state, 'founding');
      assert.equal(col.name, 'membership');
      assert.equal(col.private, true);
      assert.deepEqual(col.foundingMembers, [a.key]);
      await assert.rejects(a.found({ name: 'another' }), refused('colony_mismatch'));
      await assert.rejects(a.invite({ uses: 0 }), refused('bad_request', 'schema:uses'));
      await assert.rejects(a.invite({ role: 'lead' }), refused('invalid_reference', 'unknown-role'));
      await assert.rejects(a.invite({ publicAddrs: ['not an address'] }), refused('bad_request', 'invalid-address'));

      const { invitation, ticket } = await a.invite({
        approval: 'auto',
        publicAddrs: ['/dns4/example.invalid/tcp/443/wss'],
        publicAdmitAddrs: ['/dns4/admit.example.invalid/tcp/443/wss'],
      });
      const t = parseTicket(ticket);
      const status = await a.status();
      assert.equal(t.invitation, invitation);
      assert.equal(t.admitters[0].peer, status.admission!.peer);
      assert.ok(t.admitters[0].addrs.includes(`/dns4/admit.example.invalid/tcp/443/wss/p2p/${status.admission!.peer}`));
      assert.ok(t.bootstrap.includes(`/dns4/example.invalid/tcp/443/wss/p2p/${peerIdOf(a)}`));
      assert.ok(t.bootstrap.length > 1, "the ticket names the founder's addresses");
      const opened = await b.open(ticket, { timeoutMs: 30000 });
      assert.equal(opened.state, 'founding');
      assert.equal(opened.founder, a.key);
      const inv = opened.invitations.find((i) => i.hash === invitation)!;
      assert.deepEqual([inv.as, inv.uses, inv.approval, inv.admissions.length], ['founding', 1, 'auto', 1]);
      assert.equal(opened.admitted[0].key, b.key);
      assert.equal(opened.admitted[0].peer, peerIdOf(b));

      await b.join({ name: 'B' });
      await until(async () => (await a.colony()).foundingMembers.includes(b.key), 30000, 'A to replay B joining');
      const member = (await a.colony()).members.find((m) => m.key === b.key);
      assert.equal(member?.name, 'B');
      assert.equal(member?.founding, true);
      await assert.rejects(b.join(), refused('wrong_state', 'already-member'));
      assert.deepEqual(await b.open(ticket), await b.colony(), 'opening the colony it holds changes nothing');
    },
  );

  test('a restarted node opens the colony its data dir holds, with the same member key', T, async () => {
    const key = b.key;
    await b.stop();
    b = await startNode('member-b', bDir);
    assert.equal(b.key, key);
    const col = await b.colony();
    assert.equal(col.name, 'membership');
    assert.ok(col.foundingMembers.includes(key));
  });

  test('a member leaves, and the other node stops counting it', T, async () => {
    await b.leave();
    await until(async () => (await a.colony()).formerMembers.some((m) => m.key === b.key), 30000, 'A to see B leave');
    const col = await a.colony();
    assert.deepEqual(col.foundingMembers, [a.key]);
    assert.equal(col.state, 'founding');
    await assert.rejects(b.leave(), refused('not_allowed', 'not-a-member'));
  });
});

describe('joining an active colony', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  let charter: Hash;

  before(async () => {
    ({ a, b } = await twoFounders('joining'));
    charter = await signCharter(a, b, '# Charter\n\nPurpose: tests.\n');
  });
  after(() => stopNodes(a, b));

  test('a key admitted once the colony is active joins as a member by accepting the charter', T, async () => {
    const c = await startNode('joining-c');
    try {
      const { invitation, ticket } = await a.invite({ approval: 'auto' });
      const t = (await a.colony()).invitations.find((i) => i.hash === invitation)!;
      assert.equal(t.as, 'member');
      await c.open(ticket);
      const needs = await c.needs();
      assert.equal(needs.admission?.as, 'member');
      const admission = needs.admission!.hash;
      const join = await c.join({ name: 'C' });
      await until(async () => (await a.colony()).members.some((m) => m.key === c.key), 30000, 'A to see C join');
      const col = await a.colony();
      const member = col.members.find((m) => m.key === c.key)!;
      assert.deepEqual([member.founding, member.name, member.joinedAt], [false, 'C', join]);
      assert.deepEqual(
        col.foundingMembers.sort(),
        [a.key, b.key].sort(),
        'founding membership closed with the charter',
      );
      const entry = (await a.entries({ kind: 'member.join', signer: c.key })).at(-1)!;
      assert.deepEqual(entry.refs, { admission, charter }, 'the join names the charter in force');
      await c.leave();
      await until(async () => (await a.colony()).formerMembers.some((m) => m.key === c.key), 30000, 'A to see C leave');
      await assert.rejects(c.join(), refused('wrong_state', 'admission-used'));
    } finally {
      await stopNodes(c);
    }
  });
});
