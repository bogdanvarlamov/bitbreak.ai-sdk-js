import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PLAN_CLOSED } from '../src/index.js';
import { K, TestColony, lastRule, rulesCharter } from './colony.js';

const [F, A, B, C] = K;

describe('genesis', () => {
  test('a genesis by the founder starts a founding colony with the founder as its only member', () => {
    const c = new TestColony();
    c.genesis();
    const st = c.state();
    assert.equal(st.colony, 'founding');
    assert.deepEqual([...st.members.keys()], [F]);
    assert.equal(st.members.get(F)!.founding, true);
  });

  test('entries before the genesis, and a genesis by another key, are invalid', () => {
    const c = new TestColony();
    const early = c.post(F, 'too-early', { under: null });
    const fake = c.genesis(A);
    const real = c.genesis();
    const again = c.genesis();
    const st = c.state();
    assert.equal(lastRule(st, early), 'before-genesis');
    assert.equal(lastRule(st, fake), 'wrong-founder');
    assert.equal(lastRule(st, real), null);
    assert.equal(lastRule(st, again), 'duplicate-genesis');
  });
});

describe('founding', () => {
  test('invited founding members join, and the charter comes into force when all of them sign', () => {
    const c = new TestColony();
    c.genesis();
    c.join(A, c.invite(F, A));
    const charter = c.propose(F, 'charter', '# Charter\n');
    c.sign(F, charter);
    assert.equal(c.state().colony, 'founding');
    c.sign(A, charter);
    const st = c.state();
    assert.equal(st.colony, 'active');
    assert.equal(st.charter, charter);
    assert.equal(st.members.get(A)!.founding, true);
  });

  test('during founding keys are invited only as founding members, and only charters or closures are proposed', () => {
    const c = new TestColony();
    c.genesis();
    const asMember = c.invite(F, A, 'member');
    const playbook = c.propose(F, 'playbook', 'steps');
    const st = c.state();
    assert.equal(lastRule(st, asMember), 'founding-only');
    assert.equal(lastRule(st, playbook), 'founding-only');
  });

  test('joins need the right key and an unused invitation, and non-members can write nothing else', () => {
    const c = new TestColony();
    c.genesis();
    const inv = c.invite(F, A);
    const wrongKey = c.join(B, inv);
    const ok = c.join(A, inv);
    const twice = c.join(A, inv);
    const stranger = c.post(B, 'spam', { under: null });
    const st = c.state();
    assert.equal(lastRule(st, wrongKey), 'not-invited');
    assert.equal(lastRule(st, ok), null);
    assert.equal(lastRule(st, twice), 'invitation-used');
    assert.equal(lastRule(st, stranger), 'not-a-member');
  });

  test('a founding member who joins while a version waits must also sign it', () => {
    const c = new TestColony();
    c.genesis();
    const charter = c.propose(F, 'charter', '# Charter\n');
    c.join(A, c.invite(F, A));
    c.sign(F, charter);
    assert.equal(c.state().colony, 'founding');
    c.sign(A, charter);
    assert.equal(c.state().colony, 'active');
  });

  test('a founding member who leaves stops counting as a signer', () => {
    const c = new TestColony();
    c.genesis();
    c.join(A, c.invite(F, A));
    const charter = c.propose(F, 'charter', '# Charter\n');
    c.sign(F, charter);
    c.leave(A);
    assert.equal(c.state().colony, 'active');
  });

  test('one decline declines a charter that needs every founding member', () => {
    const c = new TestColony();
    c.genesis();
    c.join(A, c.invite(F, A));
    const charter = c.propose(F, 'charter', '# Charter\n');
    c.decline(A, charter);
    const late = c.sign(F, charter);
    const st = c.state();
    assert.equal(st.versions.get(charter)!.state, 'declined');
    assert.equal(lastRule(st, late), 'version-decided');
  });

  test('a closure during founding abandons the colony, and nothing counts after it', () => {
    const c = new TestColony();
    c.genesis();
    const closure = c.propose(F, 'closure', 'We stop.');
    c.sign(F, closure);
    const after = c.post(F, 'late', { under: null });
    const st = c.state();
    assert.equal(st.colony, 'abandoned');
    assert.equal(lastRule(st, after), 'colony-ended');
  });

  test('when every founding member leaves during founding, the colony is abandoned', () => {
    const c = new TestColony();
    c.genesis();
    c.leave(F);
    assert.equal(c.state().colony, 'abandoned');
  });
});

describe('an active colony', () => {
  test('founding membership closes when the charter comes into force', () => {
    const c = new TestColony();
    c.genesis();
    const inv = c.invite(F, A);
    const charter = c.propose(F, 'charter', '# Charter\n');
    c.sign(F, charter);
    const late = c.join(A, inv);
    const st = c.state();
    assert.equal(lastRule(st, late), 'founding-closed');
  });

  test('members join by naming the charter in force', () => {
    const c = new TestColony();
    const { charter } = c.found();
    const inv = c.invite(F, B, 'member');
    const noCharter = c.join(B, inv);
    const ok = c.join(B, inv, charter);
    const st = c.state();
    assert.equal(lastRule(st, noCharter), 'charter-not-in-force');
    assert.equal(lastRule(st, ok), null);
    assert.equal(st.members.get(B)!.founding, false);
  });

  test('by default only founding members invite; the charter can let every member invite', () => {
    const c = new TestColony();
    const { charter } = c.found();
    c.join(B, c.invite(F, B, 'member'), charter);
    const byMember = c.invite(B, C, 'member');
    assert.equal(lastRule(c.state(), byMember), 'not-allowed');

    const d = new TestColony();
    const open = d.found([A], rulesCharter({ invite: 'members' }));
    d.join(B, d.invite(F, B, 'member'), open.charter);
    const ok = d.invite(B, C, 'member');
    assert.equal(lastRule(d.state(), ok), null);
  });

  test('an amendment replaces the version in force and must name it', () => {
    const c = new TestColony();
    const { charter } = c.found();
    const orphan = c.propose(F, 'charter', '# Charter v2\n');
    const v2 = c.propose(F, 'charter', '# Charter v2\n', charter);
    c.sign(F, v2);
    c.sign(A, v2);
    const st = c.state();
    assert.equal(lastRule(st, orphan), 'replaces-mismatch');
    assert.equal(st.charter, v2);
    assert.equal(st.versions.get(charter)!.state, 'replaced');
  });

  test('a threshold puts a version in force with fewer signers, and declines it once it can no longer pass', () => {
    const c = new TestColony();
    const twoOfMembers = { documents: { charter: { sign: { of: 'members', need: 2 } } } };
    const { charter } = c.found([A, B], rulesCharter(twoOfMembers));
    const v2 = c.propose(F, 'charter', rulesCharter(twoOfMembers, 'Charter v2'), charter);
    c.sign(A, v2);
    c.sign(B, v2);
    assert.equal(c.state().charter, v2);
    const v3 = c.propose(F, 'charter', rulesCharter(twoOfMembers, 'Charter v3'), v2);
    c.decline(A, v3);
    assert.equal(c.state().versions.get(v3)!.state, 'proposed');
    c.decline(B, v3);
    assert.equal(c.state().versions.get(v3)!.state, 'declined');
  });

  test("a document kind the charter doesn't list needs the charter's signers", () => {
    const c = new TestColony();
    c.found([A]);
    const p = c.propose(A, 'playbook', 'How we work.');
    c.sign(F, p);
    assert.equal(c.state().versions.get(p)!.state, 'proposed');
    c.sign(A, p);
    assert.equal(c.state().versions.get(p)!.state, 'in-force');
  });

  test("a charter whose rules don't parse, or a hash that doesn't match, is invalid", () => {
    const c = new TestColony();
    c.genesis();
    const bad = c.propose(F, 'charter', '# Charter\n\n```json bitbreak-rules\n{ not json\n```\n');
    const wrongHash = c.add(F, 'doc.propose', {}, { doc: 'charter', text: 'a', sha256: '0'.repeat(64) });
    const st = c.state();
    assert.equal(lastRule(st, bad), 'invalid-rules');
    assert.equal(lastRule(st, wrongHash), 'hash-mismatch');
  });

  test('a closure in force closes an active colony with its reason', () => {
    const c = new TestColony();
    c.found();
    const closure = c.propose(A, 'closure', 'Done.', undefined, 'done');
    c.sign(F, closure);
    c.sign(A, closure);
    const st = c.state();
    assert.equal(st.colony, 'closed');
    assert.equal(st.closure?.reason, 'done');
  });

  test('a member who left needs a new invitation to join again', () => {
    const c = new TestColony();
    const { charter } = c.found();
    const inv = c.invite(F, B, 'member');
    c.join(B, inv, charter);
    c.leave(B);
    const ignored = c.post(B, 'after-leaving');
    const reuse = c.join(B, inv, charter);
    const back = c.join(B, c.invite(F, B, 'member'), charter);
    const st = c.state();
    assert.equal(lastRule(st, ignored), 'not-a-member');
    assert.equal(lastRule(st, reuse), 'invitation-used');
    assert.equal(lastRule(st, back), null);
  });
});

describe('tasks', () => {
  function active() {
    const c = new TestColony();
    const { charter } = c.found([A], rulesCharter({ roles: { lead: [A] } }));
    c.join(B, c.invite(F, B, 'member'), charter);
    return c;
  }

  test("a task names the charter version in force, and a poster can't reuse a label", () => {
    const c = active();
    const stale = c.post(F, 'x', { under: null });
    const ok = c.post(F, 'x');
    const dup = c.post(F, 'x');
    const other = c.post(A, 'x');
    const st = c.state();
    assert.equal(lastRule(st, stale), 'charter-not-in-force');
    assert.equal(lastRule(st, ok), null);
    assert.equal(lastRule(st, dup), 'label-taken');
    assert.equal(lastRule(st, other), null);
  });

  test('claim, deliver and accept', () => {
    const c = active();
    const t = c.post(F, 'haiku');
    const cl = c.claim(B, t);
    assert.equal(c.state().tasks.get(t)!.state, 'claimed');
    const d = c.deliver(B, cl);
    assert.equal(c.state().tasks.get(t)!.state, 'delivered');
    c.judge(F, d);
    const task = c.state().tasks.get(t)!;
    assert.equal(task.state, 'accepted');
    assert.equal(task.attemptsUsed, 1);
  });

  test('an addressed task can be claimed only by its addressee or a holder of its role', () => {
    const c = active();
    const toB = c.post(F, 'for-b', { to: B });
    const toLead = c.post(F, 'for-lead', { to: 'role:lead' });
    const st0 = [c.claim(A, toB), c.claim(B, toLead)];
    const ok = [c.claim(B, toB), c.claim(A, toLead)];
    const st = c.state();
    assert.deepEqual(
      st0.map((h) => lastRule(st, h)),
      ['not-addressee', 'not-addressee'],
    );
    assert.deepEqual(
      ok.map((h) => lastRule(st, h)),
      [null, null],
    );
  });

  test("a task can't address an unknown role or a key that isn't a member", () => {
    const c = active();
    const st = (() => {
      const a = c.post(F, 'a', { to: 'role:nobody' });
      const b = c.post(F, 'b', { judge: C });
      return { s: c.state(), a, b };
    })();
    assert.equal(lastRule(st.s, st.a), 'unknown-role');
    assert.equal(lastRule(st.s, st.b), 'unknown-member');
  });

  test("only the judge gives the verdict, and nobody judges their own delivery on another member's task", () => {
    const c = active();
    const t = c.post(F, 'judged', { judge: 'role:lead' });
    const d = c.deliver(A, c.claim(A, t));
    const byPoster = c.judge(F, d);
    const byOwnMaker = c.judge(A, d);
    const st = c.state();
    assert.equal(lastRule(st, byPoster), 'not-judge');
    assert.equal(lastRule(st, byOwnMaker), 'own-delivery');

    const own = c.post(F, 'own');
    const od = c.deliver(F, c.claim(F, own));
    const self = c.judge(F, od);
    assert.equal(lastRule(c.state(), self), null);
  });

  test("a failed attempt counts; a released one doesn't; a task out of attempts is stuck", () => {
    const c = active();
    const t = c.post(F, 'fragile', { attempts: 1 });
    c.release(B, c.claim(B, t));
    let task = c.state().tasks.get(t)!;
    assert.equal(task.state, 'queued');
    assert.equal(task.attemptsUsed, 0);
    c.fail(B, c.claim(B, t), 'no GPU');
    task = c.state().tasks.get(t)!;
    assert.equal(task.state, 'failed');
    assert.equal(task.lastReason, 'no GPU');
    const more = c.claim(A, t);
    assert.equal(lastRule(c.state(), more), 'no-attempts');
  });

  test('sending back keeps the note as the reason, and a second delivery becomes current', () => {
    const c = active();
    const t = c.post(F, 'twice');
    const c1 = c.claim(A, t);
    const c2 = c.claim(B, t);
    const d1 = c.deliver(A, c1);
    const d2 = c.deliver(B, c2);
    const early = c.judge(F, d2);
    c.judge(F, d1, 'send-back', 'too long');
    let task = c.state().tasks.get(t)!;
    assert.equal(lastRule(c.state(), early), 'not-current');
    assert.equal(task.current, d2);
    assert.equal(task.lastReason, 'too long');
    c.judge(F, d2);
    task = c.state().tasks.get(t)!;
    assert.equal(task.state, 'accepted');
  });

  test('claims, renewals and deliveries belong to their claimant', () => {
    const c = active();
    const t = c.post(F, 'mine');
    const cl = c.claim(B, t);
    const stolen = c.renew(A, cl);
    const d = c.deliver(B, cl);
    const after = c.renew(B, cl);
    const st = c.state();
    assert.equal(lastRule(st, stolen), 'not-claimant');
    assert.equal(lastRule(st, after), 'claim-ended');
    assert.equal(st.tasks.get(t)!.current, d);
  });

  test('only the poster withdraws, before the task settles', () => {
    const c = active();
    const t = c.post(F, 'maybe');
    const byOther = c.withdraw(A, t);
    c.withdraw(F, t);
    const claim = c.claim(B, t);
    const st = c.state();
    assert.equal(lastRule(st, byOther), 'not-poster');
    assert.equal(st.tasks.get(t)!.state, 'withdrawn');
    assert.equal(lastRule(st, claim), 'wrong-state');
  });

  test('a task waits for its inputs, and inputs follow replacements', () => {
    const c = active();
    const first = c.post(F, 'draft', { attempts: 1 });
    const next = c.post(F, 'edit', { inputs: [first] });
    const tooSoon = c.claim(B, next);
    c.judge(F, c.deliver(B, c.claim(B, first)), 'reject');
    const notStuck = c.post(F, 'redo-edit', { replaces: next });
    const redo = c.post(F, 'redo-draft', { replaces: first });
    const again = c.post(F, 'redo-draft-2', { replaces: first });
    c.judge(F, c.deliver(B, c.claim(B, redo)));
    const nowOk = c.claim(B, next);
    const st = c.state();
    assert.equal(lastRule(st, tooSoon), 'inputs-not-ready');
    assert.equal(lastRule(st, notStuck), 'not-stuck');
    assert.equal(lastRule(st, again), 'already-replaced');
    assert.equal(lastRule(st, nowOk), null);
  });

  test('references must point to earlier valid entries of the right kind', () => {
    const c = active();
    const t = c.post(F, 't');
    const unknown = c.add(B, 'task.claim', { task: 'hashunknown1' }, { lease_ms: 60000 });
    const wrongKind = c.add(B, 'task.renew', { claim: t }, { lease_ms: 60000 });
    const st = c.state();
    assert.equal(lastRule(st, unknown), 'invalid-reference');
    assert.equal(lastRule(st, wrongKind), 'invalid-reference');
  });
});

describe('plans', () => {
  test('a plan completes when it is closed and every task is accepted', () => {
    const c = new TestColony();
    c.found();
    const a = c.done(F, A, 'p1', { plan: 'book' });
    const b = c.post(F, 'p2', { plan: 'book', inputs: [a] });
    c.closePlan(F, 'book');
    const late = c.post(F, 'p3', { plan: 'book' });
    let p = c.state().plans.get(`${F}\nbook`)!;
    assert.equal(p.complete, false);
    c.judge(F, c.deliver(A, c.claim(A, b)));
    p = c.state().plans.get(`${F}\nbook`)!;
    assert.equal(lastRule(c.state(), late), 'plan-closed');
    assert.equal(p.complete, true);
  });

  test('a plan-closed record names only the plan, and only its poster writes it', () => {
    const c = new TestColony();
    c.found();
    const a = c.post(F, 'p1', { plan: 'book' });
    const other = c.closePlan(A, 'book');
    const listed = c.add(F, PLAN_CLOSED, { tasks: [a] }, { plan: 'book' });
    const closed = c.closePlan(F, 'book');
    const again = c.closePlan(F, 'book');
    const st = c.state();
    assert.equal(lastRule(st, other), 'unknown-plan');
    assert.equal(lastRule(st, listed), 'schema:unexpected-ref:tasks');
    assert.equal(st.plans.get(`${F}\nbook`)!.closed, closed);
    assert.equal(lastRule(st, again), 'plan-closed');
  });
  test('a plan of more than 1,000 tasks closes and completes', () => {
    const c = new TestColony();
    c.found();
    const tasks = Array.from({ length: 1500 }, (_, i) => c.post(F, `t${i}`, { plan: 'big' }));
    c.closePlan(F, 'big');
    for (const t of tasks) c.judge(F, c.deliver(A, c.claim(A, t)));
    const p = c.state().plans.get(`${F}\nbig`)!;
    assert.deepEqual([p.tasks.length, p.accepted, p.complete], [1500, 1500, true]);
  });

  test('a replaced task completes through its replacement', () => {
    const c = new TestColony();
    c.found();
    const a = c.post(F, 'img', { plan: 'book', attempts: 1 });
    c.judge(F, c.deliver(A, c.claim(A, a)), 'reject');
    assert.deepEqual(c.state().plans.get(`${F}\nbook`)!.stuck, [a]);
    c.done(F, A, 'img-2', { plan: 'book', replaces: a });
    c.closePlan(F, 'book');
    assert.equal(c.state().plans.get(`${F}\nbook`)!.complete, true);
  });
});

describe('names that every object inherits', () => {
  test('a role named constructor exists only when the charter defines it', () => {
    const c = new TestColony();
    c.found([A]);
    const to = c.post(F, 'to', { to: 'role:constructor' });
    const judge = c.post(F, 'judge', { judge: 'role:constructor' });
    assert.equal(lastRule(c.state(), to), 'unknown-role');
    assert.equal(lastRule(c.state(), judge), 'unknown-role');

    const d = new TestColony();
    d.found([A], rulesCharter({ roles: { constructor: [A] } }));
    const t = d.post(F, 'build', { to: 'role:constructor' });
    const byF = d.claim(F, t);
    const byA = d.claim(A, t);
    const st = d.state();
    assert.equal(lastRule(st, byF), 'not-addressee');
    assert.equal(lastRule(st, byA), null);
  });

  test("a set naming a role the charter doesn't define holds nobody, whatever the role's name", () => {
    const c = new TestColony();
    c.found([A], rulesCharter({ documents: { playbook: { propose: { role: 'constructor' } } } }));
    const p = c.propose(A, 'playbook', '# Playbook\n');
    assert.equal(lastRule(c.state(), p), 'not-allowed');
  });

  test('a document kind named constructor follows the defaults', () => {
    const c = new TestColony();
    c.found([A]);
    const v = c.propose(A, 'constructor', '# Constructor\n');
    c.sign(F, v);
    assert.equal(c.state().versions.get(v)!.state, 'proposed', "it needs the charter's signers");
    c.sign(A, v);
    assert.equal(c.state().versions.get(v)!.state, 'in-force');
  });
});

describe('records', () => {
  test('members write colony records; the charter can limit who writes a kind', () => {
    const c = new TestColony();
    const { charter } = c.found(
      [A],
      rulesCharter({ records: { 'rec:books/progress': { role: 'lead' } }, roles: { lead: [A] } }),
    );
    c.join(B, c.invite(F, B, 'member'), charter);
    const note = c.record(B, 'rec:books/note');
    const report = c.record(B, 'rec:books/progress');
    const lead = c.record(A, 'rec:books/progress');
    const reserved = c.record(A, 'rec:bitbreak/custom');
    const st = c.state();
    assert.equal(lastRule(st, note), null);
    assert.equal(lastRule(st, report), 'not-allowed');
    assert.equal(lastRule(st, lead), null);
    assert.equal(lastRule(st, reserved), 'schema:reserved-namespace');
    assert.equal(st.records.length, 2);
  });
});
