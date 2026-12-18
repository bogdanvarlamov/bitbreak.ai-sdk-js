// The generator for the Replay property tests. Each operation is mostly honest: it reads the state
// so far and picks a signer and targets the rules allow. About one in five is adversarial: a random
// key acting on random targets. So logs reach accepted tasks, amendments and finished plans, and
// still carry plenty of invalid entries.
import fc from 'fast-check';
import {
  inputsReady,
  isSettled,
  isStuck,
  matchesAddressee,
  replay,
  requiredSigners,
  rulesUnder,
  type ColonyState,
  type Hash,
  type Key,
  type RawEntry,
  type TaskInfo,
} from '../src/index.js';
import { K, TestColony, rulesCharter } from './colony.js';

export const RUNS = { numRuns: 100 };

const TEXTS = [
  rulesCharter({ roles: { lead: [K[1]] } }),
  rulesCharter({ roles: { lead: [K[1], K[2]] }, invite: 'members' }),
  rulesCharter({ roles: { lead: [K[2]] }, documents: { charter: { sign: { of: 'members', need: 2 } } } }),
  '```json bitbreak-rules\n{ broken\n```\n',
];

export type Op = { op: number; s: number; a: number; b: number; c: number };
const arbOp = fc.record({
  op: fc.integer({ min: 0, max: 22 }),
  s: fc.integer({ min: 0, max: 4 }),
  a: fc.nat(997),
  b: fc.nat(991),
  c: fc.nat(983),
});
export const arbLog = fc.tuple(fc.array(arbOp, { minLength: 3, maxLength: 60, size: 'max' }), fc.boolean());

const pick = <T>(xs: T[], i: number): T | undefined => (xs.length ? xs[i % xs.length] : undefined);

/** Every hash in the log so far whose payload has this kind, valid or not. */
function hashesOf(c: TestColony, kind: string): Hash[] {
  return c.entries.filter((e) => (e.payload as any).kind === kind).map((e) => e.hash);
}

function mayClaim(st: ColonyState, t: TaskInfo, k: Key): boolean {
  if (t.state !== 'queued' && t.state !== 'claimed' && t.state !== 'failed') return false;
  if (t.attemptsUsed >= t.attempts || !inputsReady(st, t)) return false;
  if (t.claims.some((x) => x.ended === null && x.by === k)) return false;
  return !t.to || matchesAddressee(st, k, t.to, rulesUnder(st, t.under));
}

/** Interpret generated operations as entries. */
export function build(ops: Op[], found: boolean): TestColony {
  const c = new TestColony();
  if (found) {
    const { charter } = c.found([K[1]], TEXTS[0]);
    c.member(K[0], K[2], 'member', charter);
  } else c.genesis();

  for (const o of ops) {
    const st = c.state();
    const members = [...st.members.values()].filter((m) => m.active).map((m) => m.key);
    const honest = o.s !== 0;
    const anyKey = K[o.a % K.length];
    const member = pick(members, o.a) ?? K[0];
    const signer = honest ? member : anyKey;
    const tasks = [...st.tasks.values()];
    const founding = st.colony === 'founding';

    switch (o.op) {
      case 0: {
        const by = honest
          ? (pick(
              [...st.members.values()].filter((m) => m.active && m.founding).map((m) => m.key),
              o.c,
            ) ?? signer)
          : signer;
        const as = honest ? (founding ? 'founding' : 'member') : o.c % 2 ? 'founding' : 'member';
        c.invite(by, { as, uses: 1 + (o.b % 2) });
        break;
      }
      case 1: {
        const outsiders = K.filter((k) => !st.members.has(k));
        const waiting = [...st.admissions.values()].filter(
          (x) => !x.joined && st.members.get(x.key)?.state === 'admitted',
        );
        if (honest && waiting.length && o.c % 2) {
          const adm = pick(waiting, o.b)!;
          c.join(adm.key, adm.hash, founding ? undefined : (st.charter ?? undefined));
        } else if (honest) {
          const open = [...st.invitations.values()].filter((i) => !i.revoked && i.admissions.length < i.uses);
          const inv = pick(open, o.b);
          const target = pick(outsiders, o.a);
          if (inv && target) c.admit(inv.by, inv.hash, target);
        } else if (o.c % 2) {
          const h = pick(hashesOf(c, 'member.admit'), o.b);
          if (h) c.join(anyKey, h, o.c % 4 === 1 ? (st.charter ?? undefined) : undefined);
        } else {
          const h = pick(hashesOf(c, 'member.invite'), o.b);
          if (h) c.admit(signer, h, K[o.b % K.length], `peer-${o.a}`);
        }
        break;
      }
      case 2:
        if (o.b % 6 === 0) c.leave(signer);
        break;
      case 3: {
        const docs = founding
          ? ['charter', 'charter', 'charter', 'closure']
          : ['charter', 'charter', 'playbook', 'playbook', 'closure'];
        const doc = honest ? docs[o.b % docs.length] : ['charter', 'closure', 'playbook'][o.b % 3];
        if (honest && doc === 'closure' && o.c % 8 !== 0) break;
        const inForce = st.documents.get(doc)?.inForce ?? undefined;
        c.propose(
          signer,
          doc,
          `${TEXTS[o.c % TEXTS.length]}\nv${o.a}`,
          honest ? inForce : o.c % 2 ? inForce : undefined,
          doc === 'closure' && !founding ? 'done' : undefined,
        );
        break;
      }
      case 4:
      case 5:
      case 6: {
        const pending = [...st.versions.values()].filter((v) => v.state === 'proposed');
        const v = honest ? pick(pending, o.b) : undefined;
        if (v) {
          const undecided = requiredSigners(st, v).keys.filter(
            (k) => !v.signs.includes(k) && !v.declines.some((d) => d.key === k),
          );
          const k = pick(undecided, o.c);
          if (k) {
            if (o.op === 6 && o.a % 3 === 0) c.decline(k, v.id);
            else c.sign(k, v.id);
          }
        } else {
          const h = pick(hashesOf(c, 'doc.propose'), o.b);
          if (h && o.op === 6) c.decline(anyKey, h);
          else if (h) c.sign(anyKey, h);
        }
        break;
      }
      case 7:
      case 8:
      case 9: {
        const inputs = tasks
          .filter((t, i) => (o.a >> (i % 9)) % 5 === 1)
          .map((t) => t.id)
          .slice(0, 2);
        const roleOk = !founding;
        const to = honest
          ? o.b % 10 === 0 && roleOk
            ? 'role:lead'
            : o.b % 10 === 1
              ? pick(members, o.c)
              : undefined
          : [undefined, anyKey, 'role:lead'][o.b % 3];
        const judge = honest
          ? o.c % 10 === 0 && roleOk
            ? 'role:lead'
            : o.c % 10 === 1
              ? pick(members, o.b)
              : undefined
          : [undefined, anyKey, 'role:lead'][o.c % 3];
        const stuckMine = tasks.filter((t) => t.poster === signer && isStuck(t) && !t.replacedBy);
        const replace =
          honest && o.c % 3 === 0 ? pick(stuckMine, o.a) : !honest && o.c % 4 === 0 ? pick(tasks, o.a) : undefined;
        const plan = replace ? (replace.plan ?? undefined) : o.a % 3 === 0 ? `plan-${o.b % 2}` : undefined;
        c.post(signer, `t${c.entries.length}-${o.a % 7}`, {
          inputs,
          to,
          judge,
          plan,
          replaces: replace?.id,
          attempts: 1 + (o.b % 3),
          under: honest ? st.charter : o.c % 2 ? null : undefined,
        });
        break;
      }
      case 10:
      case 11:
      case 12: {
        if (honest) {
          const options = tasks.flatMap((t) => members.filter((k) => mayClaim(st, t, k)).map((k) => ({ t, k })));
          const choice = pick(options, o.b);
          if (choice) c.claim(choice.k, choice.t.id);
        } else {
          const h = pick(hashesOf(c, 'task.post'), o.b);
          if (h) c.claim(anyKey, h);
        }
        break;
      }
      case 13:
      case 14:
      case 15:
      case 16:
      case 17: {
        const open = tasks.filter((t) => !isSettled(t)).flatMap((t) => t.claims.filter((x) => x.ended === null));
        const cl = honest ? pick(open, o.b) : undefined;
        const by = cl?.by ?? anyKey;
        const id = cl?.id ?? pick(hashesOf(c, 'task.claim'), o.b);
        if (!id) break;
        if (o.op === 13 && o.c % 3 === 0) c.renew(by, id);
        else if (o.op === 13) c.release(by, id);
        else if (o.op === 14) c.fail(by, id, `reason ${o.c}`);
        else c.deliver(by, id);
        break;
      }
      case 18:
      case 19:
      case 20: {
        const current = tasks.filter((t) => !isSettled(t) && t.current);
        const t = honest ? pick(current, o.b) : undefined;
        const verdict = (['accept', 'accept', 'accept', 'send-back', 'send-back', 'reject'] as const)[o.c % 6];
        if (t) {
          const judges = members.filter((k) => matchesAddressee(st, k, t.judge ?? t.poster, rulesUnder(st, t.under)));
          const k = pick(judges, o.a);
          if (k) c.judge(k, t.current!, verdict, `note ${o.c}`);
        } else {
          const h = pick(hashesOf(c, 'task.deliver'), o.b);
          if (h) c.judge(anyKey, h, verdict);
        }
        break;
      }
      case 21: {
        if (o.b % 3 === 0) {
          const t = pick(
            tasks.filter((x) => !isSettled(x)),
            o.a,
          );
          if (t) c.withdraw(honest ? t.poster : anyKey, t.id);
        } else {
          const plans = [...st.plans.values()].filter((p) => !p.closed);
          const p = pick(plans, o.a);
          if (p) c.closePlan(honest ? p.poster : anyKey, p.name);
        }
        break;
      }
      default:
        c.record(signer, `rec:test/k${o.b % 2}`, { n: o.c });
    }
  }
  return c;
}

/** The state without the invalid list, as plain data. */
export function snapshot(st: ColonyState): unknown {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(st)) {
    if (k === 'invalid' || k === 'kinds') continue;
    rest[k] = v instanceof Map ? [...v.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))) : v;
  }
  return JSON.parse(JSON.stringify(rest));
}

/** Step through a log, calling `fn` with the state before and after each entry. */
export function walk(
  entries: RawEntry[],
  fn: (before: ColonyState, after: ColonyState, e: RawEntry, valid: boolean) => void,
) {
  for (let i = 0; i < entries.length; i++) {
    const before = replay(K[0], entries.slice(0, i));
    const after = replay(K[0], entries.slice(0, i + 1));
    const valid = !after.invalid.some((x) => x.hash === entries[i].hash);
    fn(before, after, entries[i], valid);
  }
}
