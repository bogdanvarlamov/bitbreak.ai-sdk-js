// Property-based tests for Replay (design Properties 1 to 9), over generated logs that mix valid
// and invalid entries from a small pool of keys.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fc from 'fast-check';
import {
  emptyState,
  finish,
  inputsReady,
  isActiveMember,
  isSettled,
  replay,
  step,
  type Hash,
  type RawEntry,
} from '../src/index.js';
import { K } from './colony.js';
import { RUNS, arbLog, build, snapshot, walk } from './generate.js';

describe('Replay properties', () => {
  test('Property 1: replay converges whatever order entries arrive in', () => {
    fc.assert(
      fc.property(arbLog, fc.integer(), ([ops, found], seed) => {
        const c = build(ops, found);
        const shuffled = fc.sample(fc.shuffledSubarray(c.entries, { minLength: c.entries.length }), {
          seed,
          numRuns: 1,
        })[0];
        // Every node sorts what it holds into the log's order; here the order is the writer's clock.
        const sorted = [...shuffled].sort((x, y) => (x.payload as any).ts - (y.payload as any).ts);
        const a = replay(K[0], c.entries);
        const b = replay(K[0], sorted);
        assert.deepEqual(snapshot(b), snapshot(a));
        assert.deepEqual(b.invalid, a.invalid);
      }),
      RUNS,
    );
  });

  test('Property 2: an invalid entry changes nothing', () => {
    fc.assert(
      fc.property(arbLog, fc.nat(), ([ops, found], k) => {
        const c = build(ops, found);
        const full = replay(K[0], c.entries);
        const invalid = full.invalid.filter((_, i) => i % 3 === k % 3).slice(0, 4);
        for (const bad of invalid) {
          const without = replay(
            K[0],
            c.entries.filter((e) => e.hash !== bad.hash),
          );
          assert.deepEqual(snapshot(without), snapshot(full), `removing ${bad.hash} (${bad.rule}) changed the state`);
        }
      }),
      RUNS,
    );
  });

  test('Property 3: settled tasks and decided versions stay settled', () => {
    const rank = { proposed: 0, 'in-force': 1, declined: 2, replaced: 3 } as const;
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const c = build(ops, found);
        walk(c.entries, (before, after) => {
          for (const [id, t] of before.tasks) if (isSettled(t)) assert.equal(after.tasks.get(id)!.state, t.state);
          for (const [id, v] of before.versions) {
            const w = after.versions.get(id)!;
            if (v.state === 'declined' || v.state === 'replaced') assert.equal(w.state, v.state);
            assert.ok(rank[w.state] >= rank[v.state], `${id} went from ${v.state} to ${w.state}`);
            if (v.state === 'in-force') assert.ok(w.state === 'in-force' || w.state === 'replaced');
          }
        });
      }),
      { numRuns: 40 },
    );
  });

  test('Property 4: an entry that names a later entry is invalid', () => {
    fc.assert(
      fc.property(arbLog, fc.nat(), ([ops, found], k) => {
        const c = build(ops, found);
        const st = replay(K[0], c.entries);
        const posts = st.entries.filter((e) => e.env.kind === 'task.post');
        if (!posts.length) return;
        const target = posts[k % posts.length].hash;
        const at = c.entries.findIndex((e) => e.hash === target);
        const forged: RawEntry = {
          hash: 'forged0001',
          signer: K[0],
          payload: { v: 1, kind: 'task.claim', refs: { task: target }, body: { lease_ms: 60000 }, ts: 0 },
        };
        const entries = [...c.entries.slice(0, at), forged, ...c.entries.slice(at)];
        const out = replay(K[0], entries);
        assert.equal(out.invalid.find((e) => e.hash === 'forged0001')?.rule, 'invalid-reference');
      }),
      RUNS,
    );
  });

  test("Property 5: only members' entries count, and nobody becomes a founding member after the charter", () => {
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const c = build(ops, found);
        walk(c.entries, (before, after, e, valid) => {
          const kind = (e.payload as any).kind;
          if (valid && kind !== 'genesis' && kind !== 'member.join')
            assert.ok(isActiveMember(before, e.signer), `${kind} by a non-member counted`);
          if (before.colony !== null && before.colony !== 'founding') {
            for (const [key, m] of after.members)
              if (m.founding && !before.members.get(key)?.founding)
                assert.fail(`${key} became a founding member after founding`);
          }
        });
      }),
      { numRuns: 40 },
    );
  });

  test('Property 6: versions come into force by their signers, one per document', () => {
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const c = build(ops, found);
        walk(c.entries, (before, after) => {
          for (const doc of after.documents.values()) {
            const inForce = doc.versions.filter((id) => after.versions.get(id)!.state === 'in-force');
            assert.ok(inForce.length <= 1, `${doc.kind} has ${inForce.length} versions in force`);
          }
          for (const v of after.versions.values()) if (v.state === 'in-force') assert.ok(v.signs.length >= 1);
          if (before.colony === 'founding' && after.colony === 'active') {
            const v = after.versions.get(after.charter!)!;
            for (const m of after.members.values())
              if (m.active && m.founding) assert.ok(v.signs.includes(m.key), 'a founding member had not signed');
          }
        });
      }),
      { numRuns: 40 },
    );
  });

  test("Property 7: a task's unreleased claims never exceed its attempts", () => {
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const st = build(ops, found).state();
        for (const t of st.tasks.values()) {
          const used = t.claims.filter((x) => x.ended !== 'released').length;
          assert.ok(used <= t.attempts, `${t.label}: ${used} claims, ${t.attempts} attempts`);
          assert.equal(t.attemptsUsed, used);
        }
      }),
      RUNS,
    );
  });

  test('Property 8: a task is claimed only once every input, through its replacements, is accepted', () => {
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const c = build(ops, found);
        const st = emptyState(K[0]);
        for (const e of c.entries) {
          const p = e.payload as any;
          const ready =
            p.kind === 'task.claim' && st.tasks.has(p.refs.task) ? inputsReady(st, st.tasks.get(p.refs.task)!) : null;
          const before = st.invalid.length;
          step(st, e);
          const valid = st.invalid.length === before;
          if (p.kind === 'task.claim' && valid) assert.equal(ready, true);
        }
      }),
      RUNS,
    );
  });

  test('Property 9: a plan is complete exactly when it is closed and each task ends accepted', () => {
    fc.assert(
      fc.property(arbLog, ([ops, found]) => {
        const st = build(ops, found).state();
        const end = (id: Hash) => {
          let t = st.tasks.get(id)!;
          while (t.replacedBy) t = st.tasks.get(t.replacedBy)!;
          return t;
        };
        for (const p of st.plans.values()) {
          const expect = p.closed !== null && p.tasks.every((id) => end(id).state === 'accepted');
          assert.equal(p.complete, expect, `plan ${p.name}`);
        }
        finish(st);
      }),
      RUNS,
    );
  });
});
