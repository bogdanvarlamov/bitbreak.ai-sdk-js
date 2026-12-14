// Two-node integration tests of the Node API: real nodes in one process, on a loopback private
// network. Each group of calls runs on a colony of two founding members.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { isKey, parseColonyDetails, type BitbreakNode } from '../src/index.js';
import { tmpDir } from './colony.js';
import { refused, startNode, stopNodes, until } from './peers.js';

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
    await assert.rejects(a.invite(b.key), refused('no_colony'));
    await assert.rejects(b.join(), refused('no_colony'));
    await assert.rejects(a.tasks(), refused('no_colony'));
    await assert.rejects(a.follow().next(), refused('no_colony'));
    const status = await a.status();
    assert.equal(status.key, a.key);
    assert.equal(status.colony, null);
    assert.equal(a.ontology().colony, null);
  });

  test('a founder founds a private colony, invites a founding member, which opens it and joins', T, async () => {
    const founded = parseColonyDetails(await a.found({ name: 'membership', private: true }));
    assert.equal(founded.founder, a.key);
    assert.match(founded.networkKey ?? '', /^[0-9a-f]{64}$/);
    assert.ok(founded.bootstrap.length > 0, "the details name the founder's addresses");
    const col = await a.colony();
    assert.equal(col.state, 'founding');
    assert.equal(col.name, 'membership');
    assert.equal(col.private, true);
    assert.deepEqual(col.foundingMembers, [a.key]);
    await assert.rejects(a.found({ name: 'another' }), refused('colony_mismatch'));
    await assert.rejects(a.invite('not a key'), refused('bad_request', 'schema:key'));

    const { invitation, details } = await a.invite(b.key);
    assert.equal(parseColonyDetails(details).networkKey, founded.networkKey);
    const opened = await b.open(details, { timeoutMs: 30000 });
    assert.equal(opened.state, 'founding');
    assert.equal(opened.founder, a.key);
    assert.ok(opened.invitations.some((i) => i.hash === invitation && i.key === b.key && i.as === 'founding'));

    await b.join({ name: 'B' });
    await until(async () => (await a.colony()).foundingMembers.includes(b.key), 30000, 'A to replay B joining');
    const member = (await a.colony()).members.find((m) => m.key === b.key);
    assert.equal(member?.name, 'B');
    assert.equal(member?.founding, true);
    await assert.rejects(b.join(), refused('wrong_state', 'already-member'));
    assert.deepEqual(await b.open(details), await b.colony(), 'opening the colony it holds changes nothing');
  });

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
