// Replay: computes a colony's state from its log. Every node folds the same entries in the log's
// order through the guards below, and applies an entry only if its signer was allowed to write it.
// An entry that breaks a rule changes nothing and is listed as invalid. Replay is a pure function of
// the entries, their signers and their references: no clock, no node settings and no network.
import type { Check, ChecksSpec } from './checks.js';
import {
  PLAN_CLOSED,
  REFS,
  decodeEntry,
  isProtocolKind,
  isRole,
  refList,
  sha256Hex,
  type Envelope,
  type Hash,
  type Key,
  type RawEntry,
  type Verdict,
} from './entries.js';
import {
  defaultRules,
  documentRule,
  parseRules,
  recordWriters,
  roleHolders,
  type MemberSet,
  type Rules,
} from './rules.js';

export type ColonyStateName = 'founding' | 'active' | 'closed' | 'abandoned';
export type TaskStateName = 'queued' | 'claimed' | 'delivered' | 'failed' | 'accepted' | 'rejected' | 'withdrawn';
export type VersionStateName = 'proposed' | 'in-force' | 'declined' | 'replaced';

/** The SDK error codes a broken rule maps to. */
export type ErrorCode = 'not_allowed' | 'wrong_state' | 'invalid_reference' | 'invalid_rules' | 'bad_request';

export interface Violation {
  code: ErrorCode;
  rule: string;
  message?: string;
}

export interface GenesisInfo {
  hash: Hash;
  name: string;
  founder: Key;
  protocol: string;
  ontology: string;
  ts: number;
}

export interface MemberInfo {
  key: Key;
  name: string | null;
  founding: boolean;
  /** The genesis for the founder, else the join. */
  joinedAt: Hash;
  invitation: Hash | null;
  leftAt: Hash | null;
  active: boolean;
}

export interface InvitationInfo {
  hash: Hash;
  by: Key;
  key: Key;
  as: 'founding' | 'member';
  used: Hash | null;
  ts: number;
}

export interface VersionInfo {
  id: Hash;
  doc: string;
  text: string;
  sha256: string;
  by: Key;
  replaces: Hash | null;
  state: VersionStateName;
  signs: Key[];
  declines: Array<{ key: Key; reason: string }>;
  decidedAt: Hash | null;
  /** Charters only: the rules it puts in force, with defaults filled in. */
  rules: Rules | null;
  /** Closures only. */
  reason: 'done' | 'dissolved' | null;
  ts: number;
}

export interface DocumentInfo {
  kind: string;
  inForce: Hash | null;
  versions: Hash[];
}

export interface ClaimInfo {
  id: Hash;
  task: Hash;
  by: Key;
  leaseMs: number;
  ts: number;
  /** The claim, or its last renewal: the writer's clock and lease length. Lease lapse is judged from it. */
  lastRenewal: { hash: Hash; ts: number; leaseMs: number };
  ended: 'released' | 'failed' | 'delivered' | null;
}

export interface VerdictInfo {
  id: Hash;
  by: Key;
  verdict: Verdict;
  checks: Check[];
  note: string | null;
  ts: number;
}

export interface DeliveryInfo {
  id: Hash;
  task: Hash;
  claim: Hash;
  by: Key;
  result: string;
  contentType: string;
  bytes: number;
  ts: number;
  verdict: VerdictInfo | null;
}

export interface TaskInfo {
  id: Hash;
  poster: Key;
  label: string;
  workerType: string | null;
  to: string | null;
  instructions: string;
  data: unknown;
  inputs: Hash[];
  checks: ChecksSpec;
  attempts: number;
  judge: string | null;
  plan: string | null;
  replaces: Hash | null;
  under: Hash | null;
  state: TaskStateName;
  attemptsUsed: number;
  claims: ClaimInfo[];
  deliveries: DeliveryInfo[];
  /** The delivery the judge judges: the earliest one without a verdict, or the accepted one. */
  current: Hash | null;
  /** Why the last attempt failed or the last delivery was sent back. */
  lastReason: string | null;
  everFailed: boolean;
  replacedBy: Hash | null;
  withdrawnAt: Hash | null;
  ts: number;
}

export interface PlanInfo {
  poster: Key;
  name: string;
  tasks: Hash[];
  closed: Hash | null;
  complete: boolean;
  accepted: number;
  /** Stuck tasks with no replacement. */
  stuck: Hash[];
  /** Tasks waiting on an input whose chain ends in a stuck task. */
  blocked: Hash[];
}

export interface RecordInfo {
  hash: Hash;
  kind: string;
  by: Key;
  to: string | null;
  refs: Envelope['refs'];
  body: Record<string, unknown>;
  ts: number;
}

export interface InvalidEntry {
  hash: Hash;
  signer: Key;
  kind: string | null;
  code: ErrorCode;
  rule: string;
}

export interface ValidEntry {
  hash: Hash;
  signer: Key;
  env: Envelope;
}

export interface ColonyState {
  founder: Key;
  genesis: GenesisInfo | null;
  colony: ColonyStateName | null;
  closure: { version: Hash; reason: 'done' | 'dissolved' | null } | null;
  members: Map<Key, MemberInfo>;
  invitations: Map<Hash, InvitationInfo>;
  documents: Map<string, DocumentInfo>;
  versions: Map<Hash, VersionInfo>;
  /** The charter version in force. */
  charter: Hash | null;
  /** The rules in force: the charter's, or the defaults. */
  rules: Rules;
  tasks: Map<Hash, TaskInfo>;
  /** `<poster>\n<label>` to task. */
  labels: Map<string, Hash>;
  claims: Map<Hash, Hash>;
  deliveries: Map<Hash, Hash>;
  /** `<poster>\n<plan name>` to plan. */
  plans: Map<string, PlanInfo>;
  records: RecordInfo[];
  invalid: InvalidEntry[];
  /** Valid entries, in log order. */
  entries: ValidEntry[];
  /** The kind of every valid entry so far, for reference checks. */
  kinds: Map<Hash, string>;
}

export function emptyState(founder: Key): ColonyState {
  return {
    founder,
    genesis: null,
    colony: null,
    closure: null,
    members: new Map(),
    invitations: new Map(),
    documents: new Map(),
    versions: new Map(),
    charter: null,
    rules: defaultRules(),
    tasks: new Map(),
    labels: new Map(),
    claims: new Map(),
    deliveries: new Map(),
    plans: new Map(),
    records: [],
    invalid: [],
    entries: [],
    kinds: new Map(),
  };
}

/** Replay a log, in the log's order, for the colony whose log was created for `founder`. */
export function replay(founder: Key, entries: Iterable<RawEntry>): ColonyState {
  const st = emptyState(founder);
  for (const e of entries) step(st, e);
  finish(st);
  return st;
}

/** Apply one entry, or record it as invalid. Call finish() after the last one. */
export function step(st: ColonyState, raw: RawEntry): void {
  const decoded = decodeEntry(raw.payload);
  if (!decoded.ok) {
    st.invalid.push({
      hash: raw.hash,
      signer: raw.signer,
      kind: kindOf(raw.payload),
      code: 'bad_request',
      rule: decoded.rule,
    });
    return;
  }
  const env = decoded.env;
  const v = check(st, raw.signer, env);
  if (v) {
    st.invalid.push({ hash: raw.hash, signer: raw.signer, kind: env.kind, code: v.code, rule: v.rule });
    return;
  }
  // Only valid entries can be referred to, so an invalid entry never changes what a later one means.
  st.kinds.set(raw.hash, env.kind);
  apply(st, raw.signer, env, raw.hash);
  st.entries.push({ hash: raw.hash, signer: raw.signer, env });
}

function kindOf(payload: unknown): string | null {
  const k = (payload as any)?.kind;
  return typeof k === 'string' ? k : null;
}

const fail = (code: ErrorCode, rule: string, message?: string): Violation => ({ code, rule, message });
const notAllowed = (rule: string, message?: string) => fail('not_allowed', rule, message);
const wrongState = (rule: string, message?: string) => fail('wrong_state', rule, message);
const badRef = (rule: string, message?: string) => fail('invalid_reference', rule, message);

// ---- helpers -------------------------------------------------------------------------------------

export function isActiveMember(st: ColonyState, key: Key): boolean {
  return st.members.get(key)?.active === true;
}

function activeMembers(st: ColonyState): Key[] {
  return [...st.members.values()].filter((m) => m.active).map((m) => m.key);
}

/** The active members a set names. */
export function resolveSet(st: ColonyState, set: MemberSet, rules: Rules): Key[] {
  if (set === 'members') return activeMembers(st);
  if (set === 'founders') return [...st.members.values()].filter((m) => m.active && m.founding).map((m) => m.key);
  if ('role' in set) return (roleHolders(rules, set.role) ?? []).filter((k) => isActiveMember(st, k));
  return set.keys.filter((k) => isActiveMember(st, k));
}

/** The rules a task's later entries are checked under: those of the charter version it names. */
export function rulesUnder(st: ColonyState, under: Hash | null): Rules {
  if (!under) return defaultRules();
  return st.versions.get(under)?.rules ?? st.rules;
}

/** Whether `key` is `addressee`: the key itself, or a holder of the role under `rules`. */
export function matchesAddressee(st: ColonyState, key: Key, addressee: string, rules: Rules): boolean {
  if (isRole(addressee)) return (roleHolders(rules, addressee.slice(5)) ?? []).includes(key) && isActiveMember(st, key);
  return addressee === key;
}

export function isSettled(t: TaskInfo): boolean {
  return t.state === 'accepted' || t.state === 'rejected' || t.state === 'withdrawn';
}

export function isStuck(t: TaskInfo): boolean {
  return t.state === 'rejected' || (t.state === 'failed' && t.attemptsUsed >= t.attempts);
}

/** The last task in a task's replacement chain. */
export function chainEnd(st: ColonyState, id: Hash): TaskInfo | undefined {
  let t = st.tasks.get(id);
  const seen = new Set<Hash>();
  while (t?.replacedBy && !seen.has(t.id)) {
    seen.add(t.id);
    t = st.tasks.get(t.replacedBy);
  }
  return t;
}

/** Whether every input of a task, following replacements, is accepted. */
export function inputsReady(st: ColonyState, t: TaskInfo): boolean {
  return t.inputs.every((h) => chainEnd(st, h)?.state === 'accepted');
}

function activeClaims(t: TaskInfo): ClaimInfo[] {
  return t.claims.filter((c) => c.ended === null);
}

/** Who must sign a version now, and how many of them. */
export function requiredSigners(st: ColonyState, v: VersionInfo): { keys: Key[]; need: number } {
  if (st.colony === 'founding') {
    const keys = resolveSet(st, 'founders', st.rules);
    return { keys, need: keys.length };
  }
  const rule = documentRule(st.rules, v.doc).sign;
  const keys = resolveSet(st, rule.of, st.rules);
  return { keys, need: rule.need === 'all' ? keys.length : rule.need };
}

function decide(st: ColonyState, v: VersionInfo): 'in-force' | 'declined' | null {
  const { keys, need } = requiredSigners(st, v);
  const set = new Set(keys);
  const signs = v.signs.filter((k) => set.has(k)).length;
  const declines = v.declines.filter((d) => set.has(d.key)).length;
  const n = keys.length;
  if (n >= 1 && need >= 1 && need <= n && signs >= need) return 'in-force';
  if (n >= 1 && need <= n && declines > n - need) return 'declined';
  return null;
}

function putInForce(st: ColonyState, v: VersionInfo, at: Hash) {
  const doc = st.documents.get(v.doc)!;
  if (doc.inForce) {
    const old = st.versions.get(doc.inForce)!;
    old.state = 'replaced';
  }
  for (const id of doc.versions) {
    const other = st.versions.get(id)!;
    if (other.state === 'proposed' && other.id !== v.id) {
      other.state = 'replaced';
      other.decidedAt = at;
    }
  }
  v.state = 'in-force';
  v.decidedAt = at;
  doc.inForce = v.id;
  if (v.doc === 'charter') {
    st.charter = v.id;
    st.rules = v.rules ?? defaultRules();
    if (st.colony === 'founding') st.colony = 'active';
  } else if (v.doc === 'closure') {
    st.closure = { version: v.id, reason: st.colony === 'founding' ? null : v.reason };
    st.colony = st.colony === 'founding' ? 'abandoned' : 'closed';
  }
}

/** Decide every undecided version that can be decided, oldest proposal first, until nothing changes. */
function settle(st: ColonyState, at: Hash) {
  for (let changed = true; changed;) {
    changed = false;
    for (const v of st.versions.values()) {
      if (v.state !== 'proposed' || st.colony === 'closed' || st.colony === 'abandoned') continue;
      const outcome = decide(st, v);
      if (outcome === 'in-force') {
        putInForce(st, v, at);
        changed = true;
        break;
      }
      if (outcome === 'declined') {
        v.state = 'declined';
        v.decidedAt = at;
      }
    }
  }
}

export const labelKey = (poster: Key, label: string) => `${poster}\n${label}`;
export const planKey = (poster: Key, name: string) => `${poster}\n${name}`;

function checkAddressee(st: ColonyState, a: string | undefined, what: string): Violation | null {
  if (a === undefined) return null;
  if (isRole(a)) {
    if (!roleHolders(st.rules, a.slice(5)))
      return badRef('unknown-role', `${what} names a role the charter doesn't define`);
    return null;
  }
  if (!isActiveMember(st, a)) return badRef('unknown-member', `${what} names a key that isn't a member`);
  return null;
}

/** The claim an entry names, checked to be the signer's own claim, still open, on an unsettled task. */
function ownOpenClaim(st: ColonyState, signer: Key, env: Envelope): { v: Violation } | { c: ClaimInfo; t: TaskInfo } {
  const taskId = st.claims.get(env.refs.claim as Hash);
  const t = taskId ? st.tasks.get(taskId) : undefined;
  const c = t?.claims.find((x) => x.id === env.refs.claim);
  if (!t || !c) return { v: badRef('invalid-reference', 'unknown claim') };
  if (c.by !== signer) return { v: notAllowed('not-claimant', 'only the member that made the claim can act on it') };
  if (c.ended)
    return { v: wrongState('claim-ended', `the claim has already ${c.ended === 'delivered' ? 'delivered' : 'ended'}`) };
  if (isSettled(t)) return { v: wrongState('wrong-state', `the task is ${t.state}`) };
  return { c, t };
}

// ---- guards ------------------------------------------------------------------------------------------

/** Check whether `signer` may write `env` now. Null means the entry is valid. The Writer calls this too. */
export function check(st: ColonyState, signer: Key, env: Envelope): Violation | null {
  if (!st.genesis) {
    if (env.kind !== 'genesis') return wrongState('before-genesis', 'the colony has no genesis yet');
    if (signer !== st.founder || env.body.founder !== st.founder)
      return badRef('wrong-founder', 'the genesis must be signed by the founder the log was created for');
    return null;
  }
  if (env.kind === 'genesis') return wrongState('duplicate-genesis', 'the colony already has a genesis');
  if (st.colony === 'closed' || st.colony === 'abandoned')
    return wrongState('colony-ended', `the colony is ${st.colony}`);

  for (const { name, hash } of refList(env)) {
    const kind = st.kinds.get(hash);
    if (kind === undefined) return badRef('invalid-reference', `${name} names an entry that isn't earlier in the log`);
    const want = REFS[env.kind]?.[name]?.kind;
    if (want && kind !== want) return badRef('invalid-reference', `${name} must name a ${want} entry`);
  }

  if (env.kind === 'member.join') return checkJoin(st, signer, env);
  if (!isActiveMember(st, signer)) return notAllowed('not-a-member', 'only members can write this');

  const b = env.body;
  const founding = st.colony === 'founding';
  switch (env.kind) {
    case 'member.invite': {
      if (founding && b.as !== 'founding')
        return wrongState('founding-only', 'during founding, keys are invited as founding members');
      if (!founding && b.as !== 'member')
        return wrongState('founding-closed', 'founding membership closed when the charter came into force');
      if (!founding && !resolveSet(st, st.rules.invite, st.rules).includes(signer))
        return notAllowed('not-allowed', "the charter doesn't let this member invite");
      if (isActiveMember(st, b.key)) return wrongState('already-member', 'the key is already a member');
      return null;
    }
    case 'member.leave':
      return null;
    case 'doc.propose': {
      if (founding && b.doc !== 'charter' && b.doc !== 'closure')
        return wrongState('founding-only', 'during founding, only a charter or a closure can be proposed');
      if (!founding && !resolveSet(st, documentRule(st.rules, b.doc).propose, st.rules).includes(signer))
        return notAllowed('not-allowed', `the charter doesn't let this member propose a ${b.doc}`);
      if (sha256Hex(b.text) !== b.sha256) return badRef('hash-mismatch', 'sha256 is not the hash of the text');
      const doc = st.documents.get(b.doc);
      const replaces = (env.refs.replaces as Hash | undefined) ?? null;
      if ((doc?.inForce ?? null) !== replaces)
        return wrongState(
          'replaces-mismatch',
          doc?.inForce ? 'a new version must replace the version in force' : 'there is no version in force to replace',
        );
      if (b.doc === 'charter') {
        const parsed = parseRules(b.text);
        if (!parsed.ok) return fail('invalid_rules', 'invalid-rules', parsed.error);
      }
      return null;
    }
    case 'doc.sign':
    case 'doc.decline': {
      const v = st.versions.get(env.refs.version as Hash);
      if (!v) return badRef('invalid-reference', 'unknown version');
      if (v.state !== 'proposed') return wrongState('version-decided', `the version is ${v.state}`);
      if (b.sha256 !== v.sha256) return badRef('hash-mismatch', "sha256 is not the version's hash");
      if (!requiredSigners(st, v).keys.includes(signer))
        return notAllowed('not-a-signer', 'this member is not a required signer');
      if (v.signs.includes(signer) || v.declines.some((d) => d.key === signer))
        return wrongState('already-decided', 'this member has already decided on the version');
      return null;
    }
    case 'task.post': {
      if ((env.under ?? null) !== st.charter)
        return wrongState('charter-not-in-force', 'a task must name the charter version in force');
      if (st.labels.has(labelKey(signer, b.label)))
        return wrongState('label-taken', 'this member already has a task with that label');
      for (const h of (env.refs.inputs as Hash[] | undefined) ?? []) {
        if (!st.tasks.has(h)) return badRef('invalid-reference', 'an input is not a task');
      }
      const replaces = env.refs.replaces as Hash | undefined;
      if (replaces) {
        const old = st.tasks.get(replaces);
        if (!old) return badRef('invalid-reference', 'replaces is not a task');
        if (old.poster !== signer) return notAllowed('not-poster', "only a task's poster can replace it");
        if (!isStuck(old))
          return wrongState(
            'not-stuck',
            'only a rejected task, or a failed one with no attempts left, can be replaced',
          );
        if (old.replacedBy) return wrongState('already-replaced', 'the task already has a replacement');
        if ((b.plan ?? null) !== old.plan) return wrongState('plan-mismatch', 'a replacement belongs to the same plan');
      }
      if (b.plan !== undefined && st.plans.get(planKey(signer, b.plan))?.closed)
        return wrongState('plan-closed', 'the plan is closed');
      return checkAddressee(st, env.to, 'to') ?? checkAddressee(st, b.judge, 'judge');
    }
    case 'task.claim': {
      const t = st.tasks.get(env.refs.task as Hash);
      if (!t) return badRef('invalid-reference', 'unknown task');
      if (t.state !== 'queued' && t.state !== 'claimed' && t.state !== 'failed')
        return wrongState('wrong-state', `the task is ${t.state}`);
      if (t.attemptsUsed >= t.attempts) return wrongState('no-attempts', 'the task has no attempts left');
      if (!inputsReady(st, t)) return wrongState('inputs-not-ready', 'not every input is accepted');
      if (t.to && !matchesAddressee(st, signer, t.to, rulesUnder(st, t.under)))
        return notAllowed('not-addressee', 'the task is addressed to someone else');
      if (activeClaims(t).some((c) => c.by === signer))
        return wrongState('already-claimed', 'this member already holds a claim on the task');
      return null;
    }
    case 'task.renew':
    case 'task.release':
    case 'task.fail':
    case 'task.deliver': {
      const r = ownOpenClaim(st, signer, env);
      return 'v' in r ? r.v : null;
    }
    case 'task.judge': {
      const taskId = st.deliveries.get(env.refs.delivery as Hash);
      const t = taskId ? st.tasks.get(taskId) : undefined;
      const d = t?.deliveries.find((x) => x.id === env.refs.delivery);
      if (!t || !d) return badRef('invalid-reference', 'unknown delivery');
      if (isSettled(t)) return wrongState('wrong-state', `the task is ${t.state}`);
      if (t.current !== d.id || d.verdict)
        return wrongState('not-current', "only the task's current delivery can be judged");
      const judge = t.judge ?? t.poster;
      if (!matchesAddressee(st, signer, judge, rulesUnder(st, t.under)))
        return notAllowed('not-judge', "this member is not the task's judge");
      if (d.by === signer && signer !== t.poster)
        return notAllowed('own-delivery', "nobody judges their own delivery on another member's task");
      return null;
    }
    case 'task.withdraw': {
      const t = st.tasks.get(env.refs.task as Hash);
      if (!t) return badRef('invalid-reference', 'unknown task');
      if (t.poster !== signer) return notAllowed('not-poster', "only a task's poster can withdraw it");
      if (isSettled(t)) return wrongState('wrong-state', `the task is ${t.state}`);
      return null;
    }
    case PLAN_CLOSED: {
      const p = st.plans.get(planKey(signer, b.plan));
      if (!p) return badRef('unknown-plan', 'this member has no plan with that name');
      if (p.closed) return wrongState('plan-closed', 'the plan is already closed');
      const named = new Set(env.refs.tasks as Hash[]);
      if (named.size !== p.tasks.length || !p.tasks.every((h) => named.has(h)))
        return wrongState('plan-tasks-mismatch', "a plan-closed record names exactly the plan's tasks");
      return null;
    }
    default: {
      if (isProtocolKind(env.kind)) return null;
      if (!resolveSet(st, recordWriters(st.rules, env.kind), st.rules).includes(signer))
        return notAllowed('not-allowed', `the charter doesn't let this member write ${env.kind}`);
      return null;
    }
  }
}

function checkJoin(st: ColonyState, signer: Key, env: Envelope): Violation | null {
  const inv = st.invitations.get(env.refs.invitation as Hash);
  if (!inv) return badRef('invalid-reference', 'unknown invitation');
  if (inv.key !== signer) return notAllowed('not-invited', 'the invitation is for another key');
  if (inv.used) return wrongState('invitation-used', 'the invitation has been used');
  if (isActiveMember(st, signer)) return wrongState('already-member', 'the key is already a member');
  if (st.colony === 'founding') {
    if (env.refs.charter !== undefined) return badRef('invalid-reference', 'there is no charter in force to accept');
    return null;
  }
  if (inv.as !== 'member')
    return wrongState('founding-closed', 'founding membership closed when the charter came into force');
  if (env.refs.charter !== st.charter)
    return wrongState('charter-not-in-force', 'a join must name the charter in force');
  return null;
}

// ---- transitions -------------------------------------------------------------------------------------

function apply(st: ColonyState, signer: Key, env: Envelope, hash: Hash): void {
  const b = env.body;
  switch (env.kind) {
    case 'genesis':
      st.genesis = { hash, name: b.name, founder: b.founder, protocol: b.protocol, ontology: b.ontology, ts: env.ts };
      st.colony = 'founding';
      st.members.set(signer, {
        key: signer,
        name: null,
        founding: true,
        joinedAt: hash,
        invitation: null,
        leftAt: null,
        active: true,
      });
      return;
    case 'member.invite':
      st.invitations.set(hash, { hash, by: signer, key: b.key, as: b.as, used: null, ts: env.ts });
      return;
    case 'member.join': {
      const inv = st.invitations.get(env.refs.invitation as Hash)!;
      inv.used = hash;
      st.members.set(signer, {
        key: signer,
        name: b.name ?? null,
        founding: st.colony === 'founding',
        joinedAt: hash,
        invitation: inv.hash,
        leftAt: null,
        active: true,
      });
      return;
    }
    case 'member.leave': {
      const m = st.members.get(signer)!;
      m.active = false;
      m.leftAt = hash;
      if (st.colony === 'founding' && resolveSet(st, 'founders', st.rules).length === 0) {
        st.colony = 'abandoned';
        return;
      }
      settle(st, hash);
      return;
    }
    case 'doc.propose': {
      let doc = st.documents.get(b.doc);
      if (!doc) {
        doc = { kind: b.doc, inForce: null, versions: [] };
        st.documents.set(b.doc, doc);
      }
      doc.versions.push(hash);
      const parsed = b.doc === 'charter' ? parseRules(b.text) : null;
      st.versions.set(hash, {
        id: hash,
        doc: b.doc,
        text: b.text,
        sha256: b.sha256,
        by: signer,
        replaces: (env.refs.replaces as Hash | undefined) ?? null,
        state: 'proposed',
        signs: [],
        declines: [],
        decidedAt: null,
        rules: parsed && parsed.ok ? parsed.rules : null,
        reason: b.doc === 'closure' ? (b.reason ?? null) : null,
        ts: env.ts,
      });
      return;
    }
    case 'doc.sign':
    case 'doc.decline': {
      const v = st.versions.get(env.refs.version as Hash)!;
      if (env.kind === 'doc.sign') v.signs.push(signer);
      else v.declines.push({ key: signer, reason: b.reason });
      settle(st, hash);
      return;
    }
    case 'task.post': {
      const inputs = (env.refs.inputs as Hash[] | undefined) ?? [];
      const replaces = (env.refs.replaces as Hash | undefined) ?? null;
      const t: TaskInfo = {
        id: hash,
        poster: signer,
        label: b.label,
        workerType: b.worker_type ?? (env.to ? null : 'generic'),
        to: env.to ?? null,
        instructions: b.instructions,
        data: b.data ?? null,
        inputs,
        checks: b.checks ?? {},
        attempts: b.attempts,
        judge: b.judge ?? null,
        plan: b.plan ?? null,
        replaces,
        under: env.under ?? null,
        state: 'queued',
        attemptsUsed: 0,
        claims: [],
        deliveries: [],
        current: null,
        lastReason: null,
        everFailed: false,
        replacedBy: null,
        withdrawnAt: null,
        ts: env.ts,
      };
      st.tasks.set(hash, t);
      st.labels.set(labelKey(signer, b.label), hash);
      if (replaces) st.tasks.get(replaces)!.replacedBy = hash;
      if (t.plan) {
        const key = planKey(signer, t.plan);
        let p = st.plans.get(key);
        if (!p) {
          p = {
            poster: signer,
            name: t.plan,
            tasks: [],
            closed: null,
            complete: false,
            accepted: 0,
            stuck: [],
            blocked: [],
          };
          st.plans.set(key, p);
        }
        p.tasks.push(hash);
      }
      return;
    }
    case 'task.claim': {
      const t = st.tasks.get(env.refs.task as Hash)!;
      t.claims.push({
        id: hash,
        task: t.id,
        by: signer,
        leaseMs: b.lease_ms,
        ts: env.ts,
        lastRenewal: { hash, ts: env.ts, leaseMs: b.lease_ms },
        ended: null,
      });
      t.attemptsUsed++;
      t.state = 'claimed';
      st.claims.set(hash, t.id);
      return;
    }
    case 'task.renew': {
      const { c } = ownOpenClaim(st, signer, env) as { c: ClaimInfo; t: TaskInfo };
      c.lastRenewal = { hash, ts: env.ts, leaseMs: b.lease_ms };
      return;
    }
    case 'task.release': {
      const { c, t } = ownOpenClaim(st, signer, env) as { c: ClaimInfo; t: TaskInfo };
      c.ended = 'released';
      t.attemptsUsed--;
      if (t.state === 'claimed' && activeClaims(t).length === 0) t.state = t.everFailed ? 'failed' : 'queued';
      return;
    }
    case 'task.fail': {
      const { c, t } = ownOpenClaim(st, signer, env) as { c: ClaimInfo; t: TaskInfo };
      c.ended = 'failed';
      t.lastReason = b.reason;
      t.everFailed = true;
      if (t.state === 'claimed' && activeClaims(t).length === 0) t.state = 'failed';
      return;
    }
    case 'task.deliver': {
      const { c, t } = ownOpenClaim(st, signer, env) as { c: ClaimInfo; t: TaskInfo };
      c.ended = 'delivered';
      t.deliveries.push({
        id: hash,
        task: t.id,
        claim: c.id,
        by: signer,
        result: b.result,
        contentType: b.content_type,
        bytes: b.bytes,
        ts: env.ts,
        verdict: null,
      });
      st.deliveries.set(hash, t.id);
      if (t.current === null) {
        t.current = hash;
        t.state = 'delivered';
      }
      return;
    }
    case 'task.judge': {
      const t = st.tasks.get(st.deliveries.get(env.refs.delivery as Hash)!)!;
      const d = t.deliveries.find((x) => x.id === env.refs.delivery)!;
      d.verdict = { id: hash, by: signer, verdict: b.verdict, checks: b.checks, note: b.note ?? null, ts: env.ts };
      if (b.verdict === 'accept') t.state = 'accepted';
      else if (b.verdict === 'reject') t.state = 'rejected';
      else {
        t.lastReason = b.note ?? 'the delivery was sent back';
        t.everFailed = true;
        const next = t.deliveries.find((x) => !x.verdict);
        t.current = next ? next.id : null;
        t.state = next ? 'delivered' : activeClaims(t).length ? 'claimed' : 'failed';
      }
      return;
    }
    case 'task.withdraw': {
      const t = st.tasks.get(env.refs.task as Hash)!;
      t.state = 'withdrawn';
      t.withdrawnAt = hash;
      return;
    }
    case PLAN_CLOSED: {
      st.plans.get(planKey(signer, b.plan))!.closed = hash;
      return;
    }
    default:
      st.records.push({ hash, kind: env.kind, by: signer, to: env.to ?? null, refs: env.refs, body: b, ts: env.ts });
  }
}

/** Work out the derived parts of the state: plan progress, completion and stuck tasks. */
export function finish(st: ColonyState): void {
  for (const p of st.plans.values()) {
    const tasks = p.tasks.map((h) => st.tasks.get(h)!);
    p.accepted = tasks.filter((t) => t.state === 'accepted').length;
    p.stuck = tasks.filter((t) => isStuck(t) && !t.replacedBy).map((t) => t.id);
    p.blocked = tasks
      .filter(
        (t) =>
          !isSettled(t) &&
          t.inputs.some((h) => {
            const end = chainEnd(st, h);
            return !!end && isStuck(end) && !end.replacedBy;
          }),
      )
      .map((t) => t.id);
    p.complete = p.closed !== null && tasks.every((t) => chainEnd(st, t.id)?.state === 'accepted');
  }
}
