// The Reader: views of a colony, computed from the state Replay produced. Views are plain JSON
// values that share nothing with the state, so callers can keep or change them. Where a view says
// what a member may do, it asks Replay's own guard, so it never disagrees with what the Writer and
// every node's Replay accept.
import type { AdmissionRequestView } from './admission.js';
import type { Check, ChecksSpec } from './checks.js';
import { BitbreakError } from './errors.js';
import { buildEnvelope, type Envelope, type Hash, type Key, type Verdict } from './entries.js';
import { DEFAULT_LEASE_MS, isLive, lapsesAt, leaseEnd } from './leases.js';
import {
  check,
  isActiveMember,
  isSettled,
  isStuck,
  labelKey,
  matchesAddressee,
  requiredSigners,
  roleMembers,
  rulesUnder,
  type ClaimInfo,
  type ColonyState,
  type ColonyStateName,
  type DeliveryInfo,
  type InvalidEntry,
  type InvitationInfo,
  type MemberInfo,
  type TaskInfo,
  type TaskStateName,
  type ValidEntry,
  type VersionInfo,
  type VersionStateName,
} from './replay.js';
import type { Rules } from './rules.js';

/** A task: its id (the hash of its post), `<poster key>/<label>`, or its poster and label. */
export type TaskRef = Hash | { poster: Key; label: string };

/** What a node records about the colony it holds, beyond its log: see ColonyFile. */
export interface ColonyMeta {
  address: string;
  name: string;
  private: boolean;
}

export interface VersionView {
  /** The version's id: the hash of its proposal. */
  id: Hash;
  /** The document kind: `charter`, `closure` or a colony document kind. */
  doc: string;
  text: string;
  sha256: string;
  /** The member that proposed it. */
  by: Key;
  replaces: Hash | null;
  state: VersionStateName;
  signs: Key[];
  declines: Array<{ key: Key; reason: string }>;
  /** The entry that decided it. */
  decidedAt: Hash | null;
  /** Charters only: the rules it puts in force, with the defaults filled in. */
  rules: Rules | null;
  /** Closures only: `done` or `dissolved`. */
  reason: 'done' | 'dissolved' | null;
  ts: number;
  /** An undecided version's required signers now, how many must sign, and those who haven't decided. */
  signers: { keys: Key[]; need: number; undecided: Key[] } | null;
}

export interface DocumentView {
  kind: string;
  /** The version in force. */
  inForce: Hash | null;
  /** Every version, in the order they were proposed. */
  versions: VersionView[];
}

export interface ColonyView {
  address: string;
  name: string;
  /** founding, active, closed or abandoned. */
  state: ColonyStateName | null;
  founder: Key;
  /** The protocol version the genesis names. */
  protocol: string | null;
  /** The SHA-256 of the ontology the genesis names. */
  ontology: string | null;
  /** Members only may connect to the colony's nodes. */
  private: boolean;
  /** The genesis entry. */
  genesis: Hash | null;
  /** The charter version in force. */
  charter: VersionView | null;
  /** The rules in force, with the defaults filled in. */
  rules: Rules;
  /** Every document kind with its versions, the charter's first. */
  documents: DocumentView[];
  /** The members: the founder and those who joined, that haven't left and weren't removed. */
  members: MemberInfo[];
  /** Keys an inviter admitted that haven't joined yet. */
  admitted: MemberInfo[];
  /** The founding members that haven't left. */
  foundingMembers: Key[];
  /** Keys that left or were removed. */
  formerMembers: MemberInfo[];
  /** Each role in force and its holders that are members: those the charter lists and those admitted with it. */
  roles: Record<string, Key[]>;
  invitations: InvitationInfo[];
  /** The closure in force, with its reason. */
  closure: { version: Hash; reason: 'done' | 'dissolved' | null } | null;
}

const clone = <T>(v: T): T => structuredClone(v);

export function versionView(st: ColonyState, v: VersionInfo): VersionView {
  let signers: VersionView['signers'] = null;
  if (v.state === 'proposed') {
    const req = requiredSigners(st, v);
    const decided = new Set([...v.signs, ...v.declines.map((d) => d.key)]);
    signers = { keys: [...req.keys], need: req.need, undecided: req.keys.filter((k) => !decided.has(k)) };
  }
  return {
    id: v.id,
    doc: v.doc,
    text: v.text,
    sha256: v.sha256,
    by: v.by,
    replaces: v.replaces,
    state: v.state,
    signs: [...v.signs],
    declines: v.declines.map((d) => ({ ...d })),
    decidedAt: v.decidedAt,
    rules: v.rules ? clone(v.rules) : null,
    reason: v.reason,
    ts: v.ts,
    signers,
  };
}

/** The colony: its state, documents, members and roles. */
export function colonyView(st: ColonyState, meta: ColonyMeta): ColonyView {
  const members = [...st.members.values()];
  const documents = [...st.documents.values()]
    .sort((a, b) => (a.kind === 'charter' ? -1 : b.kind === 'charter' ? 1 : 0))
    .map((d) => ({
      kind: d.kind,
      inForce: d.inForce,
      versions: d.versions.map((id) => versionView(st, st.versions.get(id)!)),
    }));
  const charter = st.charter ? versionView(st, st.versions.get(st.charter)!) : null;
  return {
    address: meta.address,
    name: st.genesis?.name ?? meta.name,
    state: st.colony,
    founder: st.founder,
    protocol: st.genesis?.protocol ?? null,
    ontology: st.genesis?.ontology ?? null,
    private: meta.private,
    genesis: st.genesis?.hash ?? null,
    charter,
    rules: clone(st.rules),
    documents,
    members: members.filter((m) => m.state === 'member').map((m) => ({ ...m })),
    admitted: members.filter((m) => m.state === 'admitted').map((m) => ({ ...m })),
    foundingMembers: members.filter((m) => m.active && m.founding).map((m) => m.key),
    formerMembers: members.filter((m) => m.state === 'left' || m.state === 'removed').map((m) => ({ ...m })),
    roles: Object.fromEntries(Object.keys(st.rules.roles).map((role) => [role, roleMembers(st, st.rules, role)!])),
    invitations: [...st.invitations.values()].map((i) => ({ ...i, admissions: [...i.admissions] })),
    closure: st.closure ? { ...st.closure } : null,
  };
}

// ---- tasks ------------------------------------------------------------------------------------------

export interface ClaimView {
  id: Hash;
  task: Hash;
  by: Key;
  leaseMs: number;
  ts: number;
  /** The claim, or its last renewal: the claimant's clock and lease length. */
  lastRenewal: { hash: Hash; ts: number; leaseMs: number };
  ended: 'released' | 'failed' | 'delivered' | null;
  /** When the lease ends by the claimant's clock. */
  leaseEnd: number;
  /** Whether this node treats the claim as holding the task: open, and not past its end plus a grace of 30 s. */
  live: boolean;
}

export interface VerdictView {
  id: Hash;
  by: Key;
  verdict: Verdict;
  checks: Check[];
  note: string | null;
  ts: number;
}

export interface DeliveryView {
  id: Hash;
  task: Hash;
  claim: Hash;
  by: Key;
  /** The CID of the result record. */
  result: string;
  contentType: string;
  bytes: number;
  ts: number;
  verdict: VerdictView | null;
}

export interface TaskView {
  /** The task's id: the hash of its post. */
  id: Hash;
  poster: Key;
  label: string;
  /** Null for a task addressed to a member or role without a worker type. */
  workerType: string | null;
  /** A member key or `role:<name>`. */
  to: string | null;
  instructions: string;
  data: unknown;
  /** The tasks it takes as inputs, as posted. */
  inputs: Hash[];
  checks: ChecksSpec;
  attempts: number;
  /** A member key or `role:<name>`; null when its poster judges it. */
  judge: string | null;
  plan: string | null;
  replaces: Hash | null;
  /** The charter version it runs under, or null when it was posted during founding. */
  under: Hash | null;
  state: TaskStateName;
  attemptsUsed: number;
  claims: ClaimView[];
  deliveries: DeliveryView[];
  /** The delivery the judge judges: the earliest without a verdict, or the accepted one. */
  current: Hash | null;
  /** Why the last attempt failed or the last delivery was sent back. */
  lastReason: string | null;
  replacedBy: Hash | null;
  withdrawnAt: Hash | null;
  ts: number;
  /** Accepted, rejected or withdrawn. */
  settled: boolean;
  /** Rejected, or failed with no attempts left. */
  stuck: boolean;
}

export interface TaskQuery {
  state?: TaskStateName | TaskStateName[];
  poster?: Key;
  workerType?: string;
  /** The task's addressee: a member key or `role:<name>`. */
  to?: string;
  plan?: string;
}

const claimView = (c: ClaimInfo, now: number): ClaimView => ({
  id: c.id,
  task: c.task,
  by: c.by,
  leaseMs: c.leaseMs,
  ts: c.ts,
  lastRenewal: { ...c.lastRenewal },
  ended: c.ended,
  leaseEnd: leaseEnd(c),
  live: isLive(c, now),
});

export const deliveryView = (d: DeliveryInfo): DeliveryView => ({
  id: d.id,
  task: d.task,
  claim: d.claim,
  by: d.by,
  result: d.result,
  contentType: d.contentType,
  bytes: d.bytes,
  ts: d.ts,
  verdict: d.verdict ? { ...d.verdict, checks: clone(d.verdict.checks) } : null,
});

/** A task, with its claims' leases judged by this node's clock at `now`. */
export function taskView(t: TaskInfo, now: number): TaskView {
  return {
    id: t.id,
    poster: t.poster,
    label: t.label,
    workerType: t.workerType,
    to: t.to,
    instructions: t.instructions,
    data: clone(t.data),
    inputs: [...t.inputs],
    checks: clone(t.checks),
    attempts: t.attempts,
    judge: t.judge,
    plan: t.plan,
    replaces: t.replaces,
    under: t.under,
    state: t.state,
    attemptsUsed: t.attemptsUsed,
    claims: t.claims.map((c) => claimView(c, now)),
    deliveries: t.deliveries.map(deliveryView),
    current: t.current,
    lastReason: t.lastReason,
    replacedBy: t.replacedBy,
    withdrawnAt: t.withdrawnAt,
    ts: t.ts,
    settled: isSettled(t),
    stuck: isStuck(t),
  };
}

const oneOrMany = <T>(v: T | T[] | undefined): T[] | null => (v === undefined ? null : Array.isArray(v) ? v : [v]);

/** The tasks a query selects, in the order they were posted. */
export function listTasks(st: ColonyState, q: TaskQuery = {}, now: number): TaskView[] {
  const states = oneOrMany(q.state);
  return [...st.tasks.values()]
    .filter(
      (t) =>
        (!states || states.includes(t.state)) &&
        (q.poster === undefined || t.poster === q.poster) &&
        (q.workerType === undefined || t.workerType === q.workerType) &&
        (q.to === undefined || t.to === q.to) &&
        (q.plan === undefined || t.plan === q.plan),
    )
    .map((t) => taskView(t, now));
}

/**
 * Whether `key` can claim a task now: Replay's guard for a claim allows it, and, by this node's
 * clock, no other member's lease on it is live (10.4).
 */
export function canClaim(st: ColonyState, key: Key, t: TaskInfo, now: number): boolean {
  const env = buildEnvelope('task.claim', { task: t.id }, { lease_ms: DEFAULT_LEASE_MS });
  return check(st, key, env) === null && !t.claims.some((c) => c.by !== key && isLive(c, now));
}

/** The tasks of these worker types, or of any type, that `key` can claim now. */
export function claimableTasks(st: ColonyState, key: Key, types: string[] | undefined, now: number): TaskView[] {
  return [...st.tasks.values()]
    .filter((t) => (!types || (t.workerType !== null && types.includes(t.workerType))) && canClaim(st, key, t, now))
    .map((t) => taskView(t, now));
}

// ---- plans --------------------------------------------------------------------------------------------

export interface PlanView {
  poster: Key;
  name: string;
  /** Its tasks, in the order they were posted. */
  tasks: Hash[];
  /** The plan-closed record. */
  closed: Hash | null;
  complete: boolean;
  /** How many of its tasks are in each state. */
  progress: Record<TaskStateName, number>;
  /** Stuck tasks with no replacement. */
  stuck: Hash[];
  /** Tasks waiting on an input whose replacement chain ends in a stuck task. */
  blocked: Hash[];
}

export function planViews(st: ColonyState): PlanView[] {
  return [...st.plans.values()].map((p) => {
    const progress: Record<TaskStateName, number> = {
      queued: 0,
      claimed: 0,
      delivered: 0,
      failed: 0,
      accepted: 0,
      rejected: 0,
      withdrawn: 0,
    };
    for (const id of p.tasks) progress[st.tasks.get(id)!.state]++;
    return {
      poster: p.poster,
      name: p.name,
      tasks: [...p.tasks],
      closed: p.closed,
      complete: p.complete,
      progress,
      stuck: [...p.stuck],
      blocked: [...p.blocked],
    };
  });
}

// ---- what needs a member ------------------------------------------------------------------------------

export interface NeedsView {
  key: Key;
  /** Tasks addressed to the key or a role it holds, that it can claim now. */
  tasks: TaskView[];
  /** Current deliveries waiting for the key's verdict. */
  verdicts: Array<{ task: TaskView; delivery: DeliveryView }>;
  /** Versions waiting for the key's signature. */
  signatures: VersionView[];
  /** For a key that isn't a member: the admission it can join with. */
  admission: AdmissionView | null;
  /** At the node of the key it is for: the admission requests waiting for the key's approval. */
  admissions: AdmissionRequestView[];
}

/** An admission a key can join with: the member.admit entry, its invitation, the inviter, and what it grants. */
export interface AdmissionView {
  hash: Hash;
  invitation: Hash;
  by: Key;
  as: 'founding' | 'member';
  role: string | null;
}

/** Whether `key` may judge a delivery now: Replay's guard for a verdict allows it. */
export function mayJudge(st: ColonyState, key: Key, delivery: Hash): boolean {
  return check(st, key, buildEnvelope('task.judge', { delivery }, { verdict: 'send-back', checks: [] })) === null;
}

/** What needs `key` in the state, before it becomes views. needs(), entries() and follow share it. */
interface Needs {
  tasks: TaskInfo[];
  verdicts: Array<{ t: TaskInfo; d: DeliveryInfo }>;
  signatures: VersionInfo[];
  admission: AdmissionView | null;
}

function needsOf(st: ColonyState, key: Key, now: number): Needs {
  const tasks = [...st.tasks.values()];
  return {
    tasks: tasks.filter((t) => t.to !== null && canClaim(st, key, t, now)),
    verdicts: tasks.flatMap((t) => {
      const d = t.current ? t.deliveries.find((x) => x.id === t.current) : undefined;
      return d && mayJudge(st, key, d.id) ? [{ t, d }] : [];
    }),
    signatures: [...st.versions.values()].filter((v) => {
      if (v.state !== 'proposed') return false;
      return check(st, key, buildEnvelope('doc.sign', { version: v.id }, { sha256: v.sha256 })) === null;
    }),
    admission: isActiveMember(st, key) ? null : usableAdmission(st, key),
  };
}

/** What needs `key`: work addressed to it, verdicts it owes, versions it must sign, and its admission. */
export function needsView(st: ColonyState, key: Key, now: number): NeedsView {
  const n = needsOf(st, key, now);
  return {
    key,
    tasks: n.tasks.map((t) => taskView(t, now)),
    verdicts: n.verdicts.map(({ t, d }) => ({ task: taskView(t, now), delivery: deliveryView(d) })),
    signatures: n.signatures.map((v) => versionView(st, v)),
    admission: n.admission ? { ...n.admission } : null,
    admissions: [],
  };
}

/** The parts of Needs You. */
export type NeedsPart = 'tasks' | 'verdicts' | 'signatures' | 'admission';

/** An item in a member's Needs You: the entry that stands for it, and the key the follow feed keeps it by. */
export interface NeedsItem {
  part: NeedsPart;
  /** A task's post, a delivery, a version's proposal, or the admission. */
  entry: ValidEntry;
  key: string;
}

/**
 * The key a task's item is kept by: its id and how many of its claims ended. A failure, a release
 * or a delivery ends a claim, so a task that comes back into Needs You after a failure, a release or
 * a send-back has a new key, while the member's own claim and its renewals keep the key.
 */
export function taskItemKey(t: TaskInfo): string {
  return `${t.id}#${t.claims.filter((c) => c.ended !== null).length}`;
}

/** The items of these parts of `key`'s Needs You, in log order of their entries. */
export function needsItems(st: ColonyState, key: Key, now: number, parts: readonly NeedsPart[]): NeedsItem[] {
  const n = needsOf(st, key, now);
  const want = new Set(parts);
  const items: Array<{ part: NeedsPart; hash: Hash; key: string }> = [];
  if (want.has('tasks')) for (const t of n.tasks) items.push({ part: 'tasks', hash: t.id, key: taskItemKey(t) });
  if (want.has('verdicts')) for (const { d } of n.verdicts) items.push({ part: 'verdicts', hash: d.id, key: d.id });
  if (want.has('signatures')) for (const v of n.signatures) items.push({ part: 'signatures', hash: v.id, key: v.id });
  if (want.has('admission') && n.admission) {
    const h = n.admission.hash;
    items.push({ part: 'admission', hash: h, key: h });
  }
  const at = new Map(st.entries.map((e, i) => [e.hash, i]));
  return items
    .filter((i) => at.has(i.hash))
    .sort((x, y) => at.get(x.hash)! - at.get(y.hash)!)
    .map((i) => ({ part: i.part, entry: st.entries[at.get(i.hash)!], key: i.key }));
}

/**
 * The keys of every item that is still open, and so may be or come to be in a member's Needs You:
 * unsettled tasks, deliveries without a verdict on them, undecided versions and admissions no join has used.
 */
export function openItemKeys(st: ColonyState): Set<string> {
  const keys = new Set<string>();
  for (const t of st.tasks.values()) {
    if (isSettled(t)) continue;
    keys.add(taskItemKey(t));
    for (const d of t.deliveries) if (!d.verdict) keys.add(d.id);
  }
  for (const v of st.versions.values()) if (v.state === 'proposed') keys.add(v.id);
  for (const a of st.admissions.values()) if (!a.joined) keys.add(a.hash);
  return keys;
}

/**
 * When the next lease lapses, by this node's clock, that keeps a task addressed to `key` or a role
 * it holds out of its Needs You, or null when no lease does.
 */
export function nextLapse(st: ColonyState, key: Key, now: number): number | null {
  let next: number | null = null;
  for (const t of st.tasks.values()) {
    if (t.to === null || isSettled(t) || !matchesAddressee(st, key, t.to, rulesUnder(st, t.under))) continue;
    for (const c of t.claims) {
      if (c.by === key || !isLive(c, now)) continue;
      const at = lapsesAt(c);
      if (next === null || at < next) next = at;
    }
  }
  return next;
}

// ---- entries and filters ------------------------------------------------------------------------------

/**
 * The named filters. `laws` (the genesis, documents, membership and content keys) and `work` (tasks and records)
 * select entries by kind. `addressed-to-me` and `verdicts-i-owe` select what is in the member's
 * Needs You (see NEEDS_FILTERS).
 */
export const NAMED_FILTERS = ['laws', 'work', 'addressed-to-me', 'verdicts-i-owe'] as const;
export type NamedFilter = (typeof NAMED_FILTERS)[number];

/**
 * The named filters that select what needs the member, and the parts of Needs You each selects:
 * `addressed-to-me` the tasks it can claim that are addressed to it or a role it holds, the versions
 * waiting for its signature and its admission; `verdicts-i-owe` the deliveries waiting for its verdict.
 */
const NEEDS_FILTERS: Partial<Record<NamedFilter, readonly NeedsPart[]>> = {
  'addressed-to-me': ['tasks', 'signatures', 'admission'],
  'verdicts-i-owe': ['verdicts'],
};

/** The parts of Needs You a filter selects, or null for a filter that selects entries. */
export function needsParts(f: EntryFilter): readonly NeedsPart[] | null {
  return (f.named !== undefined && NEEDS_FILTERS[f.named]) || null;
}

/** Selects entries. Every field given must match; a list matches any of its values. */
export interface EntryFilter {
  kind?: string | string[];
  signer?: Key | Key[];
  /** The entry's addressee: a member key or `role:<name>`. */
  to?: string | string[];
  /** The worker type of the task the entry belongs to. */
  workerType?: string | string[];
  /** An entry this entry names in its references. */
  ref?: Hash | Hash[];
  named?: NamedFilter;
}

/** A valid entry, as readers see it. Its signer is the key that signed it. */
export interface EntryView {
  hash: Hash;
  signer: Key;
  kind: string;
  refs: Envelope['refs'];
  to: string | null;
  /** Task posts only: the charter version the task runs under. */
  under?: Hash | null;
  body: Record<string, unknown>;
  ts: number;
}

export function entryView(e: ValidEntry): EntryView {
  const v: EntryView = {
    hash: e.hash,
    signer: e.signer,
    kind: e.env.kind,
    refs: clone(e.env.refs),
    to: e.env.to ?? null,
    body: clone(e.env.body),
    ts: e.env.ts,
  };
  if (e.env.kind === 'task.post') v.under = e.env.under ?? null;
  return v;
}

const FILTER_FIELDS = new Set(['kind', 'signer', 'to', 'workerType', 'ref', 'named']);

/** Check a filter, or a named filter's name, and return it as a filter. Throws `bad_request`. */
export function toFilter(f: EntryFilter | NamedFilter | undefined): EntryFilter {
  const bad = (why: string) =>
    new BitbreakError('bad_request', `invalid entry filter: ${why}`, { rule: 'invalid-filter' });
  if (f === undefined) return {};
  if (typeof f === 'string') f = { named: f };
  if (typeof f !== 'object' || f === null || Array.isArray(f)) throw bad('a filter is an object or a named filter');
  for (const k of Object.keys(f)) if (!FILTER_FIELDS.has(k)) throw bad(`unknown field "${k}"`);
  for (const k of ['kind', 'signer', 'to', 'workerType', 'ref'] as const) {
    const v = f[k];
    if (v !== undefined && !(oneOrMany<unknown>(v) ?? []).every((x) => typeof x === 'string'))
      throw bad(`${k} must be text or a list of text`);
  }
  if (f.named !== undefined && !(NAMED_FILTERS as readonly string[]).includes(f.named))
    throw bad(`"${f.named}" is not one of ${NAMED_FILTERS.join(', ')}`);
  return f;
}

/** The task an entry belongs to: the task it posts, or the task of the claim or delivery it names. */
function taskOfEntry(st: ColonyState, e: ValidEntry): TaskInfo | undefined {
  const r = e.env.refs;
  switch (e.env.kind) {
    case 'task.post':
      return st.tasks.get(e.hash);
    case 'task.claim':
    case 'task.withdraw':
      return st.tasks.get(r.task as Hash);
    case 'task.renew':
    case 'task.release':
    case 'task.fail':
    case 'task.deliver':
      return claimOf(st, r.claim as Hash)?.t;
    case 'task.judge':
      return deliveryOf(st, r.delivery as Hash)?.t;
    default:
      return undefined;
  }
}

function matchesNamed(kind: string, name: NamedFilter): boolean {
  switch (name) {
    case 'laws':
      return kind === 'genesis' || kind.startsWith('doc.') || kind.startsWith('member.') || kind.startsWith('key.');
    case 'work':
      return kind.startsWith('task.') || kind.startsWith('rec:');
    default:
      throw new Error(`the named filter ${name} selects what needs a member: read it with needsItems()`);
  }
}

/**
 * Whether a valid entry matches a filter that selects entries. The Needs You filters select items
 * instead (needsParts), so callers apply them with needsItems() and match the other fields here.
 */
export function entryMatches(st: ColonyState, e: ValidEntry, f: EntryFilter): boolean {
  const kinds = oneOrMany(f.kind);
  if (kinds && !kinds.includes(e.env.kind)) return false;
  const signers = oneOrMany(f.signer);
  if (signers && !signers.includes(e.signer)) return false;
  const to = oneOrMany(f.to);
  if (to && (e.env.to === undefined || !to.includes(e.env.to))) return false;
  const types = oneOrMany(f.workerType);
  if (types) {
    const wt = taskOfEntry(st, e)?.workerType;
    if (wt === undefined || wt === null || !types.includes(wt)) return false;
  }
  const refs = oneOrMany(f.ref);
  if (refs && !Object.values(e.env.refs).some((v) => (Array.isArray(v) ? v : [v]).some((h) => refs.includes(h))))
    return false;
  return f.named === undefined || matchesNamed(e.env.kind, f.named);
}

/**
 * The valid entries that match a filter, in log order. With a Needs You filter, the entries of the
 * items in the member's Needs You now.
 */
export function entriesView(st: ColonyState, f: EntryFilter, me: Key, now: number): EntryView[] {
  const parts = needsParts(f);
  const fields = { ...f, named: undefined };
  const entries = parts ? needsItems(st, me, now, parts).map((i) => i.entry) : st.entries;
  return entries.filter((e) => entryMatches(st, e, parts ? fields : f)).map(entryView);
}

export function invalidView(st: ColonyState): InvalidEntry[] {
  return st.invalid.map((e) => ({ ...e }));
}

/** Find a task by its id, or by its poster and label. A key holds no `/`, so `<poster>/<label>` splits at the first one. */
export function findTask(st: ColonyState, ref: TaskRef): TaskInfo | undefined {
  if (typeof ref === 'object' && ref !== null) return byLabel(st, ref.poster, ref.label);
  if (typeof ref !== 'string') return undefined;
  const t = st.tasks.get(ref);
  if (t) return t;
  const slash = ref.indexOf('/');
  return slash > 0 ? byLabel(st, ref.slice(0, slash), ref.slice(slash + 1)) : undefined;
}

function byLabel(st: ColonyState, poster: Key, label: string): TaskInfo | undefined {
  const id = st.labels.get(labelKey(poster, label));
  return id ? st.tasks.get(id) : undefined;
}

/** A claim and its task, by the claim's id. */
export function claimOf(st: ColonyState, id: Hash): { t: TaskInfo; c: ClaimInfo } | undefined {
  const t = st.tasks.get(st.claims.get(id) as Hash);
  const c = t?.claims.find((x) => x.id === id);
  return t && c ? { t, c } : undefined;
}

/** A delivery and its task, by the delivery's id. */
export function deliveryOf(st: ColonyState, id: Hash): { t: TaskInfo; d: DeliveryInfo } | undefined {
  const t = st.tasks.get(st.deliveries.get(id) as Hash);
  const d = t?.deliveries.find((x) => x.id === id);
  return t && d ? { t, d } : undefined;
}

/** The references a join with this admission names: the charter in force, once the colony is active. */
export function joinRefs(st: ColonyState, admission: Hash): Record<string, Hash> {
  return st.colony === 'founding' || !st.charter ? { admission } : { admission, charter: st.charter };
}

/** The admission `key` can join with now, or null. */
export function usableAdmission(st: ColonyState, key: Key): AdmissionView | null {
  for (const adm of st.admissions.values()) {
    if (adm.key !== key || adm.joined) continue;
    const env = buildEnvelope('member.join', joinRefs(st, adm.hash), {});
    if (check(st, key, env) !== null) continue;
    const inv = st.invitations.get(adm.invitation)!;
    return { hash: adm.hash, invitation: inv.hash, by: adm.by, as: inv.as, role: inv.role };
  }
  return null;
}
