// Two-node integration tests of the document calls: propose, sign and decline.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { sha256Hex, type BitbreakNode, type ColonyView, type Hash } from '../src/index.js';
import { rulesCharter } from './colony.js';
import { refused, startNode, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const version = (c: ColonyView, id: Hash) => c.documents.flatMap((d) => d.versions).find((v) => v.id === id);

describe('document calls', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  let bDir: string;
  let charter: Hash;

  before(async () => {
    const two = await twoFounders('docs');
    ({ a, b } = two);
    bDir = two.dirs.b;
  });
  after(() => stopNodes(a, b));

  test('founding members propose a charter and sign it into force, and the colony becomes active', T, async () => {
    // Notes need only A's signature, so B is no required signer of them.
    const text = rulesCharter({ documents: { notes: { sign: { of: { keys: [a.key] }, need: 1 } } } });
    charter = await a.propose({ kind: 'charter', text });
    await until(async () => version(await b.colony(), charter), 30000, 'B to receive the proposal');
    const proposed = version(await b.colony(), charter)!;
    assert.equal(proposed.state, 'proposed');
    assert.equal(proposed.sha256, sha256Hex(text));
    assert.deepEqual(new Set(proposed.signers?.undecided), new Set([a.key, b.key]));

    await a.sign(charter);
    await assert.rejects(a.sign(charter), refused('wrong_state', 'already-decided'));
    await b.sign(charter);
    for (const n of [a, b]) {
      await until(async () => (await n.colony()).state === 'active', 30000, 'the charter to come into force');
      const col = await n.colony();
      assert.equal(col.charter?.id, charter);
      assert.equal(col.charter?.text, text);
      assert.deepEqual(col.rules.documents.notes.sign, { of: { keys: [a.key] }, need: 1 });
    }
  });

  test('refuses unreadable rules, a version that skips the one in force, and a non-signer', T, async () => {
    const bad = '# Charter\n\n```json bitbreak-rules\n{ "invite": "everyone" }\n```\n';
    await assert.rejects(a.propose({ kind: 'charter', text: bad }), refused('invalid_rules', 'invalid-rules'));
    await assert.rejects(
      a.propose({ kind: 'charter', text: '# Charter 2\n', replaces: null }),
      refused('wrong_state', 'replaces-mismatch'),
    );
    await assert.rejects(
      a.propose({ kind: 'notes', text: 'x', reason: 'done' }),
      refused('bad_request', 'schema:reason'),
    );
    await assert.rejects(a.sign('zdpuNoSuchVersion'), refused('invalid_reference', 'invalid-reference'));
    const notes = await a.propose({ kind: 'notes', text: '# Notes\n' });
    await until(async () => version(await b.colony(), notes), 30000, 'B to receive the notes');
    await assert.rejects(b.sign(notes), refused('not_allowed', 'not-a-signer'));
  });

  test('a new charter version replaces the one in force by default', T, async () => {
    const text = rulesCharter({ invite: 'members' }, 'Charter, amended');
    const amended = await b.propose({ kind: 'charter', text });
    const col = await b.colony();
    assert.equal(version(col, amended)?.replaces, charter);
    await b.sign(amended);
    await until(async () => version(await a.colony(), amended), 30000, 'A to receive the amendment');
    await a.sign(amended);
    await until(async () => (await b.colony()).charter?.id === amended, 30000, 'the amendment to come into force');
    assert.equal(version(await b.colony(), charter)?.state, 'replaced');
    charter = amended;
  });

  test('one decline declines a version that every required signer must sign', T, async () => {
    const playbook = await a.propose({ kind: 'playbook', text: '# Playbook\n' });
    await until(async () => version(await b.colony(), playbook), 30000, 'B to receive the playbook');
    await assert.rejects(b.decline(playbook, ''), refused('bad_request', 'schema:reason'));
    await b.decline(playbook, 'not yet');
    await until(async () => version(await a.colony(), playbook)?.state === 'declined', 30000, 'A to see the decline');
    assert.deepEqual(version(await a.colony(), playbook)?.declines, [{ key: b.key, reason: 'not yet' }]);
    await assert.rejects(a.sign(playbook), refused('wrong_state', 'version-decided'));
  });

  test('a node reads the text of versions in force or waiting with no other node online', T, async () => {
    const waiting = await a.propose({ kind: 'playbook', text: '# Playbook, again\n' });
    await until(async () => version(await b.colony(), waiting), 30000, 'B to receive the waiting version');
    const seen = await b.colony();
    await a.stop();
    await b.stop();
    b = await startNode('docs-b', bDir);
    const col = await b.colony();
    assert.equal(col.charter?.id, charter);
    assert.equal(col.charter?.text, seen.charter?.text);
    assert.equal(version(col, waiting)?.text, '# Playbook, again\n');
    assert.equal(version(col, waiting)?.state, 'proposed');
  });
});
