// Risk test 1 for 0.4 (02-scheme.md section 11): can an OrbitDB writer make an entry sort early by
// choosing its clock or its `next` references?
//
// Two real 0.3 nodes, A and B, in one private colony on loopback. A posts tasks with one attempt and
// claims them. B then writes entries the way a modified node would: it builds them with OrbitDB's
// own Entry.create, signs them with its member key, joins them to its log and publishes them, so A
// receives them through ordinary sync. The experiment prints where each entry lands in the log order
// that Replay reads (`db.log.values()`), what A's and B's Replay make of it, and whether the forged
// entries are in the causal past (the `next` closure) of the entries they try to sort before.
//
// Run: npx tsx packages/sdk/experiments/log-order.ts
import { Entry } from '@orbitdb/core';
import type { BitbreakNode, Hash } from '../src/index.js';
import { appendRaw, stateOf, stopNodes, twoFounders, until } from '../test/peers.js';

const CHARTER = '# Charter\n\nPurpose: risk test.\n';

const db = (n: BitbreakNode): any => (n as any).held.log.db;
const replayNow = (n: BitbreakNode) => (n as any).held.log.onUpdate();
const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;

/** Write an entry with a chosen clock and chosen `next`, as a modified node would, and publish it. */
async function forge(n: BitbreakNode, value: unknown, next: Hash[], clock: { id: string; time: number }) {
  const d = db(n);
  const log = d.log;
  const entry = await Entry.create(
    d.identity,
    log.id,
    { op: 'ADD', key: null, value },
    log.encryption?.data?.encrypt,
    clock,
    next,
    [],
  );
  const { hash } = await Entry.encode(entry, log.encryption?.replication?.encrypt, log.encryption?.data?.encrypt);
  const full = { ...entry, hash };
  const joined = await log.joinEntry(full);
  await d.sync.add(full);
  replayNow(n);
  return { hash: hash as Hash, joined };
}

const claimOf = (task: Hash) => ({
  v: 1,
  kind: 'task.claim',
  refs: { task },
  body: { lease_ms: 60000 },
  ts: Date.now(),
});

async function order(n: BitbreakNode): Promise<Hash[]> {
  return (await db(n).log.values()).map((e: any) => e.hash);
}

async function causalPast(n: BitbreakNode, hash: Hash): Promise<Set<Hash>> {
  const seen = new Set<Hash>();
  const stack = [...(await db(n).log.get(hash)).next];
  while (stack.length) {
    const h = stack.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    stack.push(...(await db(n).log.get(h)).next);
  }
  return seen;
}

function claimsOn(n: BitbreakNode, task: Hash) {
  const t = stateOf(n).tasks.get(task);
  return {
    state: t?.state,
    attemptsUsed: t?.attemptsUsed,
    claims: t?.claims.map((c) => `${c.by === n.key ? 'self' : 'other'}:${short(c.id)}`) ?? [],
  };
}

function invalidRule(n: BitbreakNode, hash: Hash) {
  return stateOf(n).invalid.find((e: any) => e.hash === hash)?.rule ?? null;
}

async function main() {
  const { a, b } = await twoFounders('risk-order', { charter: CHARTER });
  const report: Record<string, unknown> = {};
  try {
    const bKey = db(b).identity.publicKey;
    const has = (n: BitbreakNode, h: Hash) => db(n).log.has(h);
    const synced = (n: BitbreakNode, h: Hash) => until(() => stateOf(n).kinds.has(h), 30000, `entry ${short(h)}`);
    const received = (n: BitbreakNode, h: Hash) => until(() => has(n, h), 30000, `entry ${short(h)} to arrive`);

    // Case 1: B's claim names A's claim in `next`, so B wrote it after seeing A's claim, but its clock
    // time is that of the task post. A sibling head (an honest entry from B) makes the order depend on
    // the clock rather than on the chain.
    const p1 = await a.post({ label: 'case1', worker_type: 'w', instructions: 'i', attempts: 1 });
    await synced(b, p1);
    const ca1 = await a.claim(p1);
    await synced(b, ca1);
    const headsBefore = (await db(b).log.heads()).map((e: any) => e.hash);
    const sibling = await appendRaw(b, { kind: 'experiment.noop' }); // honest clock, invalid kind
    const p1Entry = await db(b).log.get(p1);
    const f1 = await forge(b, claimOf(p1), headsBefore, { id: 'zz', time: p1Entry.clock.time });

    // Case 2: B's claim names only the post in `next` (it pretends it never saw A's claim). Its clock
    // time equals A's claim's, which an honest writer that had seen only the post could also have,
    // but its clock id is "" instead of B's key, so it wins the tie.
    const p2 = await a.post({ label: 'case2', worker_type: 'w', instructions: 'i', attempts: 1 });
    await synced(b, p2);
    const ca2 = await a.claim(p2);
    await synced(b, ca2);
    const ca2Entry = await db(b).log.get(ca2);
    const f2 = await forge(b, claimOf(p2), [p2], { id: '', time: ca2Entry.clock.time });

    // Case 3: the same as case 2 with B's real key as the clock id: only `next` is chosen.
    const p3 = await a.post({ label: 'case3', worker_type: 'w', instructions: 'i', attempts: 1 });
    await synced(b, p3);
    const ca3 = await a.claim(p3);
    await synced(b, ca3);
    const ca3Entry = await db(b).log.get(ca3);
    const f3 = await forge(b, claimOf(p3), [p3], { id: bKey, time: ca3Entry.clock.time });

    // Case 4: clock time 0 and no `next`: the entry claims to precede everything.
    const f4 = await forge(b, claimOf(p1), [], { id: '', time: 0 });

    for (const h of [sibling, f1.hash, f2.hash, f3.hash, f4.hash]) await received(a, h);
    replayNow(a);
    replayNow(b);
    await new Promise((r) => setTimeout(r, 1500));
    await a.colony();
    await b.colony();

    const oa = await order(a);
    const ob = await order(b);
    const pos = (h: Hash) => oa.indexOf(h);
    const genesis = stateOf(a).genesis!.hash;
    report.joinedByOrbitDB = { f1: f1.joined, f2: f2.joined, f3: f3.joined, f4: f4.joined };
    report.sameOrderOnBothNodes = JSON.stringify(oa) === JSON.stringify(ob);
    report.case1 = {
      note: "B's claim references A's claim in next, clock time = the post's",
      positions: { post: pos(p1), aClaim: pos(ca1), bForged: pos(f1.hash), sibling: pos(sibling) },
      bForgedSortsBeforeAClaim: pos(f1.hash) < pos(ca1),
      aClaimInCausalPastOfForged: (await causalPast(a, f1.hash)).has(ca1),
      onA: claimsOn(a, p1),
      onB: claimsOn(b, p1),
      aClaimInvalidOnA: invalidRule(a, ca1),
      aClaimInvalidOnB: invalidRule(b, ca1),
    };
    report.case2 = {
      note: 'next = [post] only, clock time = A claim time, clock id ""',
      positions: { post: pos(p2), aClaim: pos(ca2), bForged: pos(f2.hash) },
      bForgedSortsBeforeAClaim: pos(f2.hash) < pos(ca2),
      clocks: { aClaim: ca2Entry.clock, bForged: (await db(a).log.get(f2.hash)).clock },
      onA: claimsOn(a, p2),
      aClaimInvalidOnA: invalidRule(a, ca2),
    };
    report.case3 = {
      note: "next = [post] only, clock time = A claim time, clock id = B's key",
      positions: { post: pos(p3), aClaim: pos(ca3), bForged: pos(f3.hash) },
      bForgedSortsBeforeAClaim: pos(f3.hash) < pos(ca3),
      bKeySortsBelowAKey: bKey < db(a).identity.publicKey,
      onA: claimsOn(a, p3),
      aClaimInvalidOnA: invalidRule(a, ca3),
    };
    report.case4 = {
      note: 'clock time 0, next = []',
      positions: { genesis: pos(genesis), bForged: pos(f4.hash) },
      invalidOnA: invalidRule(a, f4.hash),
    };
    report.statesAgree =
      JSON.stringify([p1, p2, p3].map((t) => claimsOn(a, t).claims.length)) ===
        JSON.stringify([p1, p2, p3].map((t) => claimsOn(b, t).claims.length)) &&
      JSON.stringify(
        stateOf(a)
          .invalid.map((e: any) => e.hash)
          .sort(),
      ) ===
        JSON.stringify(
          stateOf(b)
            .invalid.map((e: any) => e.hash)
            .sort(),
        );
  } finally {
    await stopNodes(a, b);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
