// Content keys (D21) without a network: key wraps, sealed bodies and blocks, the replay rules on
// what is sealed and what is clear, pending entries, and the keyholder duties, on synthetic logs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  blockEpoch,
  currentEpochs,
  entryAad,
  keyDuties,
  newEpoch,
  openBlock,
  openBody,
  sealBlock,
  sealBody,
  unwrapKey,
  wrapKey,
  writeEpoch,
} from '../src/content.js';
import { sha256Hex as sha256 } from '../src/index.js';
import type { Draft } from '../src/writer.js';
import { K, TEST_ADDRESS, TestColony, encOf, key, lastRule, privOf, rulesCharter } from './colony.js';

const [F, A, B, M, N] = K;
const CHARTER = '# Charter\n\nPurpose: tests.\n';

/**
 * A private colony: F founds it and writes the first epoch, brings A in as a founding member and
 * grants A the epoch, and both sign the charter. Both are keyholders by default.
 */
function privateColony() {
  const c = new TestColony(F);
  c.genesis(F, true);
  const e1 = c.keyEpoch(F, [F]);
  c.member(F, A);
  c.keyGrant(F, e1.hash, [A]);
  const charter = c.propose(F, 'charter', CHARTER);
  c.sign(F, charter);
  c.sign(A, charter);
  return { c, e1, charter };
}

/** Append each draft as `by` wrote it. */
const write = (c: TestColony, by: string, drafts: Draft[]) => drafts.map((d) => c.draft(by, d));

describe('key wraps', () => {
  test('a wrap opens with its recipient key, for its colony, epoch and member only', () => {
    const { epoch, key } = newEpoch();
    const ctx = { address: TEST_ADDRESS, epoch, member: A };
    const wrap = wrapKey(key, encOf(A), ctx);
    assert.ok(wrap.length <= 200, 'a wrap fits the schema');
    assert.deepEqual(unwrapKey(wrap, privOf(A), ctx), key);
    assert.equal(unwrapKey(wrap, privOf(B), ctx), null, "another member's key opens nothing");
    assert.equal(unwrapKey(wrap, privOf(B), { ...ctx, member: B }), null);
    assert.equal(unwrapKey(wrap, privOf(A), { ...ctx, epoch: newEpoch().epoch }), null, 'another epoch');
    assert.equal(unwrapKey(wrap, privOf(A), { ...ctx, address: '/orbitdb/zdpuOther' }), null, 'another colony');
    assert.equal(unwrapKey(wrap, privOf(A), { ...ctx, member: B }), null, 'another member');
    const flipped = Buffer.from(wrap, 'base64url');
    flipped[50] ^= 1;
    assert.equal(unwrapKey(flipped.toString('base64url'), privOf(A), ctx), null, 'a changed byte');
    assert.equal(unwrapKey('AAAA', privOf(A), ctx), null);
  });
});

describe('sealed bodies and blocks', () => {
  const env = { v: 1 as const, kind: 'task.post', refs: { inputs: ['hashA', 'hashB'] }, under: 'hashC', ts: 1000 };
  const body = { label: 'secret', instructions: 'do it', attempts: 3 };

  test('a body opens under the envelope it was sealed with, and under no other', () => {
    const { epoch, key } = newEpoch();
    const sealed = sealBody(key, entryAad(TEST_ADDRESS, env, epoch), body);
    assert.ok(!Buffer.from(sealed, 'base64url').toString('latin1').includes('secret'));
    assert.deepEqual(openBody(key, entryAad(TEST_ADDRESS, env, epoch), sealed), body);
    // Key order in refs doesn't matter: a dag-cbor round trip may reorder them.
    const reordered = { ...env, refs: { inputs: ['hashA', 'hashB'] } };
    assert.deepEqual(openBody(key, entryAad(TEST_ADDRESS, reordered, epoch), sealed), body);
    const moved = [
      { ...env, kind: 'task.claim' },
      { ...env, refs: { inputs: ['hashA'] } },
      { ...env, under: null },
      { ...env, ts: 1001 },
      { ...env, to: `role:writers` },
    ];
    for (const other of moved) assert.equal(openBody(key, entryAad(TEST_ADDRESS, other, epoch), sealed), null);
    assert.equal(openBody(key, entryAad('/orbitdb/zdpuOther', env, epoch), sealed), null, 'another colony');
    assert.equal(openBody(key, entryAad(TEST_ADDRESS, env, newEpoch().epoch), sealed), null, 'another epoch');
    assert.equal(openBody(randomBytes(32), entryAad(TEST_ADDRESS, env, epoch), sealed), null, 'another key');
    const flipped = Buffer.from(sealed, 'base64url');
    flipped[20] ^= 1;
    assert.equal(openBody(key, entryAad(TEST_ADDRESS, env, epoch), flipped.toString('base64url')), null);
  });

  test('a block names its epoch and opens with its key, for its colony only', () => {
    const { epoch, key } = newEpoch();
    const plain = new TextEncoder().encode('block text');
    const sealed = sealBlock(key, TEST_ADDRESS, epoch, plain);
    assert.equal(Buffer.from(sealed.subarray(0, 16)).toString(), 'bitbreak-enc-v2:');
    assert.equal(blockEpoch(sealed), epoch);
    assert.deepEqual(openBlock(key, TEST_ADDRESS, sealed), plain);
    assert.equal(openBlock(randomBytes(32), TEST_ADDRESS, sealed), null);
    assert.equal(openBlock(key, '/orbitdb/zdpuOther', sealed), null);
    const flipped = Uint8Array.from(sealed);
    flipped[40] ^= 1;
    assert.equal(openBlock(key, TEST_ADDRESS, flipped), null);
    assert.equal(blockEpoch(plain), null, 'plain bytes are no sealed block');
  });
});

describe('replaying a private colony', () => {
  test("members, key entries and the charter's entries are clear; other bodies are sealed and open for members", () => {
    const { c, e1 } = privateColony();
    const task = c.sealedPost(F, 'secret', e1.epoch);
    for (const me of [F, A]) {
      const st = c.stateFor(me);
      assert.deepEqual(st.invalid, []);
      assert.equal(st.tasks.get(task)?.instructions, 'do secret');
      assert.equal(st.colony, 'active');
      assert.deepEqual(st.sealed, new Set());
    }
    // A node without the key replays the same clear entries and holds the task as pending.
    const outside = c.state();
    assert.equal(outside.colony, 'active');
    assert.equal(outside.tasks.has(task), false);
    assert.deepEqual(outside.sealed, new Set([task]));
    assert.deepEqual(outside.invalid, []);
  });

  test('a clear body that the colony seals is invalid (must-be-sealed)', () => {
    const { c } = privateColony();
    const clear = c.post(F, 'in the open');
    assert.equal(lastRule(c.stateFor(F), clear), 'must-be-sealed');
    const record = c.record(F, 'rec:test/note');
    assert.equal(lastRule(c.stateFor(F), record), 'must-be-sealed');
  });

  test("a sealed body of a clear kind, or of the charter's entries, is invalid (must-be-clear)", () => {
    const c = new TestColony(F);
    c.genesis(F, true);
    const e1 = c.keyEpoch(F, [F]);
    const leave = c.sealed(F, 'member.leave', e1.epoch);
    const grant = c.sealed(F, 'key.grant', e1.epoch, { epoch: e1.hash }, { wraps: {} });
    const text = '# Sealed charter\n';
    const charter = c.sealed(F, 'doc.propose', e1.epoch, {}, { doc: 'charter', text, sha256: sha256(text) });
    const clearCharter = c.propose(F, 'charter', CHARTER);
    const sign = c.sealed(F, 'doc.sign', e1.epoch, { version: clearCharter }, { sha256: sha256(CHARTER) });
    const st = c.stateFor(F);
    for (const h of [leave, grant, charter, sign]) assert.equal(lastRule(st, h), 'must-be-clear');
    assert.equal(st.versions.get(clearCharter)?.state, 'proposed');
    // A closure is no charter: its proposal is sealed.
    const closure = c.sealed(F, 'doc.propose', e1.epoch, {}, { doc: 'closure', text, sha256: sha256(text) });
    assert.equal(lastRule(c.stateFor(F), closure), null);
  });

  test('a public colony has no key entries and no sealed bodies (not-encrypted)', () => {
    const c = new TestColony(F);
    c.genesis(F, false);
    const epoch = c.keyEpoch(F, [F]);
    const sealed = c.sealed(F, 'rec:test/note', epoch.epoch, {}, { note: 'hi' });
    const st = c.stateFor(F);
    assert.equal(lastRule(st, epoch.hash), 'not-encrypted');
    assert.equal(lastRule(st, sealed), 'not-encrypted');
  });

  test('a sealed body names a valid earlier epoch (unknown-epoch), and opens with its key (unopenable)', () => {
    const { c, e1 } = privateColony();
    const nowhere = c.sealedPost(F, 'nowhere', 'ab'.repeat(16));
    const wrongKey = c.sealed(F, 'rec:test/note', e1.epoch, {}, { note: 'hi' }, {}, randomBytes(32));
    const st = c.stateFor(F);
    assert.equal(lastRule(st, nowhere), 'unknown-epoch');
    assert.equal(lastRule(st, wrongKey), 'unopenable');
    assert.ok(c.state().sealed.has(wrongKey), 'a node without the key holds it as pending');
    // A sealed body that breaks its kind's schema is invalid once opened.
    const bad = c.sealed(F, 'task.post', e1.epoch, {}, { label: 'x' }, { under: c.charter() });
    assert.equal(lastRule(c.stateFor(F), bad), 'schema:instructions');
  });

  test('only keyholders write key entries, for keys admitted at some point, with new epoch ids', () => {
    const { c, e1, charter } = privateColony();
    c.member(F, M, 'member', charter);
    const notKeyholder = c.keyEpoch(M, [M]).hash;
    const notKeyholderGrant = c.keyGrant(M, e1.hash, [M]);
    const outsider = c.keyEpoch(N, [N]).hash;
    const duplicate = c.keyEpoch(A, [A], { epoch: e1.epoch }).hash;
    const unknown = c.keyGrant(F, e1.hash, [key(9)]);
    const st = c.stateFor(F);
    assert.equal(lastRule(st, notKeyholder), 'not-keyholder');
    assert.equal(lastRule(st, notKeyholderGrant), 'not-keyholder');
    assert.equal(lastRule(st, outsider), 'not-a-member');
    assert.equal(lastRule(st, duplicate), 'duplicate-epoch');
    assert.equal(lastRule(st, unknown), 'unknown-member');
    // The charter's `keys` set names the keyholders.
    const d = new TestColony(F);
    d.genesis(F, true);
    d.keyEpoch(F, [F]);
    d.member(F, A);
    const v = d.propose(F, 'charter', rulesCharter({ keys: { keys: [A] } }));
    d.sign(F, v);
    d.sign(A, v);
    const byF = d.keyEpoch(F, [F, A]).hash;
    const byA = d.keyEpoch(A, [F, A]).hash;
    assert.equal(lastRule(d.stateFor(F), byF), 'not-keyholder');
    assert.equal(lastRule(d.stateFor(F), byA), null);
  });

  test('an entry sealed under an epoch this node lacks is pending, and so is an entry naming it', () => {
    const { c, charter } = privateColony();
    c.member(F, M, 'member', charter);
    const e2 = c.keyEpoch(F, [F]);
    const task = c.sealedPost(F, 'for F', e2.epoch);
    const claim = c.sealed(F, 'task.claim', e2.epoch, { task }, { lease_ms: 60000 });
    let st = c.stateFor(M);
    assert.deepEqual(st.sealed, new Set([task, claim]));
    assert.deepEqual(st.invalid, []);
    assert.equal(st.tasks.size, 0);
    // A grant by someone who isn't a keyholder doesn't count: its key opens nothing.
    c.keyGrant(M, e2.hash, [M]);
    assert.deepEqual(c.stateFor(M).sealed, new Set([task, claim]));
    // A keyholder's grant, later in the log than the entries, opens them: the history.
    c.keyGrant(F, e2.hash, [M]);
    st = c.stateFor(M);
    assert.deepEqual(st.sealed, new Set());
    assert.equal(st.tasks.get(task)?.state, 'claimed');
    assert.deepEqual(st.entries, c.stateFor(F).entries, 'M computes what F does');
  });
});

describe('keyholder duties', () => {
  test('the first epoch wraps every admitted key and member, and then nothing is due', () => {
    const c = new TestColony(F);
    c.genesis(F, true);
    let st = c.stateFor(F);
    const [first, ...rest] = keyDuties(st, c.graph(), F, c.keyring(F), TEST_ADDRESS);
    assert.deepEqual(rest, []);
    assert.equal(first.kind, 'key.epoch');
    assert.deepEqual(Object.keys(first.body!.wraps as object), [F]);
    c.draft(F, first);
    st = c.stateFor(F);
    assert.equal(st.epochs.size, 1);
    assert.deepEqual(keyDuties(st, c.graph(), F, c.keyring(F), TEST_ADDRESS), []);
    assert.equal(writeEpoch(st, c.graph(), c.keyring(F))?.epoch, (first.body as any).epoch);
    // No duties in a public colony, or for a member outside the `keys` set.
    const pub = new TestColony(F);
    pub.genesis(F, false);
    assert.deepEqual(keyDuties(pub.stateFor(F), pub.graph(), F, pub.keyring(F), TEST_ADDRESS), []);
    const { c: p, charter } = privateColony();
    p.member(F, M, 'member', charter);
    assert.deepEqual(keyDuties(p.stateFor(M), p.graph(), M, p.keyring(M), TEST_ADDRESS), []);
  });

  test('a new member gets a grant of every epoch, and reads what was sealed before it came', () => {
    const { c, e1, charter } = privateColony();
    const e2 = c.keyEpoch(F, [F, A]);
    const old = c.sealedPost(F, 'old', e1.epoch);
    const newer = c.sealedPost(A, 'newer', e2.epoch);
    const invitation = c.invite(F, { as: 'member' });
    c.admit(F, invitation, N);
    const duties = keyDuties(c.stateFor(F), c.graph(), F, c.keyring(F), TEST_ADDRESS);
    assert.deepEqual(
      duties.map((d) => [d.kind, d.refs?.epoch, Object.keys(d.body!.wraps as object)]),
      [
        ['key.grant', e1.hash, [N]],
        ['key.grant', e2.hash, [N]],
      ],
    );
    write(c, F, duties);
    c.join(N, c.state().members.get(N)!.admittedAt, charter);
    const st = c.stateFor(N);
    assert.deepEqual(st.sealed, new Set());
    assert.deepEqual([st.tasks.get(old)?.label, st.tasks.get(newer)?.label], ['old', 'newer']);
    assert.deepEqual(keyDuties(c.stateFor(A), c.graph(), A, c.keyring(A), TEST_ADDRESS), []);
  });

  test('two concurrent epochs are both current, and both are filled for a new member', () => {
    const { c, e1 } = privateColony();
    const before = c.entries.at(-1)!.hash;
    const ef = c.keyEpoch(F, [F, A]);
    const ea = c.keyEpoch(A, [F, A], { forged: { next: [before] } });
    const st = c.stateFor(F);
    assert.deepEqual(
      currentEpochs(st, c.graph()).map((e) => e.hash),
      [ef.hash, ea.hash],
    );
    assert.equal(writeEpoch(st, c.graph(), c.keyring(F))?.epoch, ea.epoch, 'the latest in log order');
    c.admit(F, c.invite(F, { as: 'member' }), N);
    const duties = keyDuties(c.stateFor(A), c.graph(), A, c.keyring(A), TEST_ADDRESS);
    assert.deepEqual(
      duties.map((d) => [d.kind, d.refs?.epoch]),
      [
        ['key.grant', e1.hash],
        ['key.grant', ef.hash],
        ['key.grant', ea.hash],
      ],
    );
    write(c, A, duties);
    const ring = c.keyring(N);
    assert.equal(ring.candidates(ef.epoch).length, 1);
    assert.equal(ring.candidates(ea.epoch).length, 1);
  });

  test('after a removal, the keyholder that did not remove writes exactly one epoch without the removed key', () => {
    const { c, e1, charter } = privateColony();
    c.member(F, B, 'member', charter);
    write(c, F, keyDuties(c.stateFor(F), c.graph(), F, c.keyring(F), TEST_ADDRESS));
    assert.ok(c.stateFor(B).epochs.get(e1.epoch)?.wraps.has(B));
    c.remove(F, B);
    let st = c.stateFor(A);
    assert.equal(
      writeEpoch(st, c.graph(), c.keyring(A)),
      null,
      "no epoch to write under: the current one wraps B's key",
    );
    const duties = keyDuties(st, c.graph(), A, c.keyring(A), TEST_ADDRESS);
    assert.equal(duties.length, 1);
    assert.equal(duties[0].kind, 'key.epoch');
    assert.deepEqual(Object.keys(duties[0].body!.wraps as object).sort(), [F, A].sort());
    write(c, A, duties);
    st = c.stateFor(A);
    assert.deepEqual(keyDuties(st, c.graph(), A, c.keyring(A), TEST_ADDRESS), []);
    assert.deepEqual(keyDuties(c.stateFor(F), c.graph(), F, c.keyring(F), TEST_ADDRESS), []);
    const w = writeEpoch(st, c.graph(), c.keyring(A))!;
    assert.notEqual(w.epoch, e1.epoch);
    const body = { label: 'after', instructions: 'do after', attempts: 3 };
    const after = c.sealed(A, 'task.post', w.epoch, {}, body, { under: c.charter() }, w.key);
    assert.ok(c.stateFor(B).sealed.has(after), "B's keyring can't open what is sealed after its removal");
    assert.equal(c.stateFor(F).tasks.get(after)?.label, 'after');
  });
});
