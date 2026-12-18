// Replay: computes a colony's state from its log. Every node folds the same entries in the log's
// order through the guards below, and applies an entry only if its signer was allowed to write it.
// An entry that breaks a rule changes nothing and is listed as invalid. Replay is a pure function of
// the entries, their signers, their references and their OrbitDB links and logical clocks: no
// wall clock, no node settings and no network. Membership moves from an invitation to an admission
// by the inviter, then a join by the admitted key, and ends with a leave or a removal. In a private
// colony most bodies are sealed under content keys (D21): Replay opens them with the keys the node
// holds, and a body it holds no key for leaves its entry pending, neither applied nor invalid.
import type { Check, ChecksSpec } from './checks.js';
import {
  PLAN_CLOSED,
  REFS,
  checkBody,
  decodeEntry,
  isClearKind,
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
  /** Members only may connect to a private colony's nodes. */
  private: boolean;
  /** The founder's main libp2p peer id. */
  peer: string;
  /** The founder's X25519 public key, base64url. */
  enc: string;
  ts: number;
}

/** admitted: an inviter admitted the key and it hasn't joined; member: it joined (the founder at the genesis). */
export type MemberStateName = 'admitted' | 'member' | 'left' | 'removed';

export interface MemberInfo {
  key: Key;
  name: string | null;
  founding: boolean;
  state: MemberStateName;
  /** The genesis for the founder, else its member.admit. */
  admittedAt: Hash;
  /** The genesis for the founder, else its join; null until it joins. */
  joinedAt: Hash | null;
  /** Who admitted it: null for the founder. */
  inviter: Key | null;
  invitation: Hash | null;
  /** The role its invitation grants. */
  role: string | null;
  /** When its membership ends, in milliseconds since the epoch, by the clocks of the nodes that enforce it. */
  until: number | null;
  /** The libp2p peer id of its node's main host. */
  peer: string;
  /** Its X25519 public key, base64url. */
  enc: string;
  leftAt: Hash | null;
  removedAt: Hash | null;
  removedBy: Key | null;
  /** state is `member`. */
  active: boolean;
}

export interface InvitationInfo {
  hash: Hash;
  by: Key;
  as: 'founding' | 'member';
  role: string | null;
  /** The ticket's Ed25519 public key, base64url. */
  ticket: string;
  uses: number;
  /** Tickets are redeemed only before this time, by the inviter's clock. */
  expires: number;
  approval: 'auto' | 'manual';
  until: number | null;
  /** The member.admit entries written under it. */
  admissions: Hash[];
  /** The member.uninvite that revoked it. */
  revoked: Hash | null;
  ts: number;
}

/** A member.admit: the key an inviter admitted under one of its invitations. */
export interface AdmissionInfo {
  hash: Hash;
  invitation: Hash;
  by: Key;
  key: Key;
  peer: string;
  enc: string;
  /** The join that used it. */
  joined: Hash | null;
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

/** A content-key epoch: its key.epoch entry, and every key wrapped for it there or in a grant since. */
export interface EpochInfo {
  /** The epoch id: 16 bytes as hex. */
  id: string;
  /** Its key.epoch entry. */
  hash: Hash;
  by: Key;
  /** The member keys its key is wrapped to. */
  wraps: Set<Key>;
  /** The key.grant entries for it. */
  grants: Hash[];
}

/**
 * How Replay opens a sealed body: with the keys this node holds for `epoch` that the key entries in
 * `from` gave it. Returns the body; null when it holds no such key, so the entry waits; false when
 * every such key fails.
 */
export type Opener = (
  env: Envelope,
  epoch: string,
  sealed: string,
  from: ReadonlySet<Hash>,
) => Record<string, any> | null | false;

export interface ReplayOptions {
  /** Opens sealed bodies. Without it, every sealed entry is pending. */
  open?: Opener;
}

export interface ColonyState {
  founder: Key;
  genesis: GenesisInfo | null;
  colony: ColonyStateName | null;
  closure: { version: Hash; reason: 'done' | 'dissolved' | null } | null;
  /** Every key admitted at some point: admitted, members, and those that left or were removed. */
  members: Map<Key, MemberInfo>;
  invitations: Map<Hash, InvitationInfo>;
  admissions: Map<Hash, AdmissionInfo>;
  /** Every peer id the genesis or an admission bound, to its key. A peer id is bound once. */
  peers: Map<string, Key>;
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
  /** A private colony's content-key epochs, by epoch id. */
  epochs: Map<string, EpochInfo>;
  /**
   * Pending entries: sealed under an epoch this node holds no key for, or naming a pending entry.
   * Neither applied nor invalid; they count once a key for them arrives.
   */
  sealed: Set<Hash>;
}

export function emptyState(founder: Key): ColonyState {
  return {
    founder,
    genesis: null,
    colony: null,
    closure: null,
    members: new Map(),
    invitations: new Map(),
    admissions: new Map(),
    peers: new Map(),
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
    epochs: new Map(),
    sealed: new Set(),
  };
}

/**
 * Replay a log, in the log's order, for the colony whose log was created for `founder`.
 *
 * A removal counts by causal past, not by log position: a removed member's entries count only when
 * the removal's writer had seen them (they are in its `next` ancestry). Its other entries are invalid
 * (`removed`) wherever they sort, because a writer can make an entry sort before one it had seen.
 * Which removals are valid can depend on which entries are dropped, so the fold runs again with the
 * dropped entries until they stop changing, at most once more per removal in the log.
 *
 * A sealed body opens with the keys that valid key entries anywhere in the log wrapped to this node,
 * since a new member's grant comes after the history it opens. The first fold counts every key entry;
 * when some turn out invalid, the fold runs again with only the valid ones, so a key from an entry
 * no node counts never opens a body.
 */
export function replay(founder: Key, entries: Iterable<RawEntry>, opts: ReplayOptions = {}): ColonyState {
  const list = [...entries];
  const times = new Map<Hash, number>();
  const next = new Map<Hash, Hash[]>();
  for (const e of list) {
    if (e.clock) times.set(e.hash, e.clock.time);
    next.set(e.hash, e.next ?? []);
  }
  const removals = list.filter((e) => kindOf(e.payload) === 'member.remove').length;
  let from = new Set(list.filter((e) => isKeyEntry(e.payload)).map((e) => e.hash));
  const limit = 1 + removals + from.size;
  let dropped = new Set<Hash>();
  for (let folds = 1; ; folds++) {
    const st = fold(founder, list, { times, open: opts.open, from }, dropped);
    const after = droppedByRemovals(st, list, next);
    const counted = validKeyEntries(st);
    if ((sameSet(after, dropped) && sameSet(counted, from)) || folds >= limit) return st;
    dropped = after;
    from = counted;
  }
}

const isKeyEntry = (payload: unknown) => {
  const k = kindOf(payload);
  return k === 'key.epoch' || k === 'key.grant';
};

/** The key entries a state holds as valid: each epoch's key.epoch and its grants. */
function validKeyEntries(st: ColonyState): Set<Hash> {
  const out = new Set<Hash>();
  for (const e of st.epochs.values()) {
    out.add(e.hash);
    for (const g of e.grants) out.add(g);
  }
  return out;
}

function fold(founder: Key, list: RawEntry[], o: StepOptions, dropped: Set<Hash>): ColonyState {
  const st = emptyState(founder);
  for (const e of list) {
    if (dropped.has(e.hash)) {
      st.invalid.push({
        hash: e.hash,
        signer: e.signer,
        kind: kindOf(e.payload),
        code: 'not_allowed',
        rule: 'removed',
      });
      continue;
    }
    step(st, e, o);
  }
  finish(st);
  return st;
}

/** The entries of removed members that their removals' writers hadn't seen. */
function droppedByRemovals(st: ColonyState, list: RawEntry[], next: Map<Hash, Hash[]>): Set<Hash> {
  const out = new Set<Hash>();
  for (const e of st.entries) {
    if (e.env.kind !== 'member.remove') continue;
    const target = e.env.body.key as Key;
    const seen = ancestors(next, next.get(e.hash) ?? []);
    for (const x of list) if (x.signer === target && x.hash !== e.hash && !seen.has(x.hash)) out.add(x.hash);
  }
  return out;
}

/** The entries `from` reach through `next` links, `from` included. */
function ancestors(next: Map<Hash, Hash[]>, from: Hash[]): Set<Hash> {
  const seen = new Set<Hash>();
  const stack = [...from];
  while (stack.length) {
    const h = stack.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    for (const n of next.get(h) ?? []) if (!seen.has(n)) stack.push(n);
  }
  return seen;
}

const sameSet = <T>(a: Set<T>, b: Set<T>) => a.size === b.size && [...a].every((x) => b.has(x));

export interface StepOptions {
  /** The clock time of every entry of the log, for the clock rule; entries without a clock skip the rule. */
  times?: ReadonlyMap<Hash, number>;
  /** Opens sealed bodies. Without it, every sealed entry is pending. */
  open?: Opener;
  /** The key entries whose keys may open bodies. Defaults to every valid one so far. */
  from?: ReadonlySet<Hash>;
  /**
   * The Writer's stand-ins for a batch: clear envelopes it seals only when it appends them, so
   * the rule that a private colony's bodies are sealed doesn't apply.
   */
  standIn?: boolean;
}

/**
 * Whether an entry's body stays in the clear in a private colony: the genesis, membership and key
 * entries, and the charter's own entries (its proposals, and the signatures and declines of them).
 */
export function isClearEntry(st: ColonyState, env: Envelope): boolean {
  if (isClearKind(env.kind)) return true;
  if (env.kind === 'doc.propose') return env.body.doc === 'charter';
  if (env.kind === 'doc.sign' || env.kind === 'doc.decline')
    return st.versions.get(env.refs.version as Hash)?.doc === 'charter';
  return false;
}

/** Whether the colony seals this entry's body: every body but the clear ones, in a private colony. */
export const mustSeal = (st: ColonyState, env: Envelope): boolean =>
  st.genesis?.private === true && !isClearEntry(st, env);

/**
 * Apply one entry, record it as invalid, or hold it as pending. Call finish() after the last one.
 */
export function step(st: ColonyState, raw: RawEntry, o: StepOptions = {}): void {
  const invalid = (code: ErrorCode, rule: string, kind = kindOf(raw.payload)) =>
    st.invalid.push({ hash: raw.hash, signer: raw.signer, kind, code, rule });
  const clockRule = checkClock(raw, o.times ?? new Map());
  if (clockRule) return void invalid('bad_request', clockRule);
  const decoded = decodeEntry(raw.payload);
  if (!decoded.ok) return void invalid('bad_request', decoded.rule);
  let env = decoded.env;
  const pending = refList(env).some((r) => st.sealed.has(r.hash));
  if (env.sealed) {
    const opened = unseal(st, raw, env, o, pending);
    if (opened === 'pending') return void st.sealed.add(raw.hash);
    if ('code' in opened) return void invalid(opened.code, opened.rule, env.kind);
    env = opened;
  } else if (pending) {
    return void st.sealed.add(raw.hash);
  } else if (!o.standIn && mustSeal(st, env)) {
    return void invalid('bad_request', 'must-be-sealed', env.kind);
  }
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

/**
 * Open a sealed entry, checking the rules on its form: only kinds that may be sealed, only in a
 * private colony, under a valid earlier epoch, and a body that opens and meets its kind's schema.
 * 'pending' when this node holds no key for it, or it names a pending entry.
 */
function unseal(
  st: ColonyState,
  raw: RawEntry,
  env: Envelope,
  o: StepOptions,
  pending: boolean,
): Envelope | Violation | 'pending' {
  const { epoch, data } = env.sealed!;
  if (isClearKind(env.kind)) return fail('bad_request', 'must-be-clear', `a ${env.kind} body is never sealed`);
  if (!st.genesis) return wrongState('before-genesis', 'the colony has no genesis yet');
  if (!st.genesis.private) return fail('bad_request', 'not-encrypted', "a public colony's bodies are in the clear");
  const e = st.epochs.get(epoch);
  if (!e) return badRef('unknown-epoch', 'the entry names no earlier content-key epoch');
  if (pending) return 'pending';
  if ((env.kind === 'doc.sign' || env.kind === 'doc.decline') && isClearEntry(st, env))
    return fail('bad_request', 'must-be-clear', "the charter's entries are in the clear");
  const body = o.open?.(env, epoch, data, o.from ?? validKeyEntries(st)) ?? null;
  if (body === null) return 'pending';
  if (body === false) return fail('bad_request', 'unopenable', "the body doesn't open with the epoch's key");
  const rule = checkBody(env.kind, body, raw.payload as Record<string, any>);
  if (rule) return fail('bad_request', rule);
  const { sealed: _sealed, ...head } = env;
  const opened: Envelope = { ...head, body };
  if (env.kind === 'doc.propose' && body.doc === 'charter')
    return fail('bad_request', 'must-be-clear', "the charter's entries are in the clear");
  return opened;
}

function kindOf(payload: unknown): string | null {
  const k = (payload as any)?.kind;
  return typeof k === 'string' ? k : null;
}

/**
 * The clock rule. OrbitDB orders entries by their clocks and checks neither the clock id nor that
 * an entry's time is past what it had seen, so a writer could make an entry sort before entries it
 * had seen. An honest writer's clock id is its identity's public key, and its time is greater than
 * the time of every entry in its `next`; with both checked, log order follows causality.
 */
function checkClock(raw: RawEntry, times: ReadonlyMap<Hash, number>): string | null {
  if (!raw.clock) return null;
  if (raw.clock.id !== raw.identityKey) return 'clock-id';
  for (const h of raw.next ?? []) {
    const t = times.get(h);
    if (t !== undefined && !(raw.clock.time > t)) return 'clock-time';
  }
  return null;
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

/**
 * A role's holders that are active members: the keys `rules` list for it, and the members admitted
 * under an invitation that grants it. Undefined when `rules` don't define the role.
 */
export function roleMembers(st: ColonyState, rules: Rules, role: string): Key[] | undefined {
  const listed = roleHolders(rules, role);
  if (listed === undefined) return undefined;
  const granted = [...st.members.values()].filter((m) => m.role === role).map((m) => m.key);
  return [...new Set([...listed, ...granted])].filter((k) => isActiveMember(st, k));
}

/** The active members a set names. */
export function resolveSet(st: ColonyState, set: MemberSet, rules: Rules): Key[] {
  if (set === 'members') return activeMembers(st);
  if (set === 'founders') return [...st.members.values()].filter((m) => m.active && m.founding).map((m) => m.key);
  if ('role' in set) return roleMembers(st, rules, set.role) ?? [];
  return set.keys.filter((k) => isActiveMember(st, k));
}

/** The rules a task's later entries are checked under: those of the charter version it names. */
export function rulesUnder(st: ColonyState, under: Hash | null): Rules {
  if (!under) return defaultRules();
  return st.versions.get(under)?.rules ?? st.rules;
}

/** Whether `key` is `addressee`: the key itself, or a holder of the role under `rules`. */
export function matchesAddressee(st: ColonyState, key: Key, addressee: string, rules: Rules): boolean {
  if (isRole(addressee)) return (roleMembers(st, rules, addressee.slice(5)) ?? []).includes(key);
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
    if (!roleMembers(st, st.rules, a.slice(5)))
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
      if (b.role !== undefined && !roleHolders(st.rules, b.role))
        return badRef('unknown-role', "the invitation names a role the charter doesn't define");
      return null;
    }
    case 'member.uninvite': {
      const inv = st.invitations.get(env.refs.invitation as Hash)!;
      if (inv.by !== signer) return notAllowed('not-inviter', "only the invitation's author can revoke it");
      if (inv.revoked) return wrongState('invitation-revoked', 'the invitation is already revoked');
      return null;
    }
    case 'member.admit': {
      const inv = st.invitations.get(env.refs.invitation as Hash)!;
      if (inv.by !== signer) return notAllowed('not-inviter', "only the invitation's author admits under it");
      if (inv.revoked) return wrongState('invitation-revoked', 'the invitation is revoked');
      if (inv.admissions.length >= inv.uses) return wrongState('invitation-used', 'the invitation has no uses left');
      const m = st.members.get(b.key);
      if (m?.state === 'removed') return notAllowed('removed-key', 'the key was removed from the colony');
      if (m?.state === 'admitted' || m?.state === 'member')
        return wrongState('already-member', 'the key is already admitted or a member');
      if (st.peers.has(b.peer)) return wrongState('peer-taken', 'the peer id is already bound to a key');
      return null;
    }
    case 'member.leave':
      return null;
    case 'member.remove': {
      if (b.key === signer) return wrongState('use-leave', 'a member leaves with member.leave');
      const m = st.members.get(b.key);
      if (m?.state !== 'admitted' && m?.state !== 'member')
        return badRef('unknown-member', 'the key is not admitted or a member');
      if (m.inviter !== signer && !resolveSet(st, st.rules.remove, st.rules).includes(signer))
        return notAllowed('not-allowed', "the charter doesn't let this member remove others");
      return null;
    }
    case 'key.epoch':
    case 'key.grant': {
      if (!st.genesis.private) return fail('bad_request', 'not-encrypted', 'a public colony has no content keys');
      if (!resolveSet(st, st.rules.keys, st.rules).includes(signer))
        return notAllowed('not-keyholder', "the charter doesn't let this member hand out content keys");
      if (env.kind === 'key.epoch' && st.epochs.has(b.epoch))
        return wrongState('duplicate-epoch', 'an epoch with that id exists already');
      for (const k of Object.keys(b.wraps))
        if (!st.members.has(k)) return badRef('unknown-member', 'a wrap names a key that was never admitted');
      return null;
    }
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
  const adm = st.admissions.get(env.refs.admission as Hash)!;
  if (adm.key !== signer) return notAllowed('not-admitted', 'the admission is for another key');
  if (adm.joined) return wrongState('admission-used', 'the admission has been used');
  if (st.members.get(signer)?.state === 'removed') return notAllowed('removed', 'the key was removed from the colony');
  const inv = st.invitations.get(adm.invitation)!;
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

/** After a member leaves or is removed: a founding colony with no founders left is abandoned; else decide what its signers can now decide. */
function endMembership(st: ColonyState, at: Hash) {
  if (st.colony === 'founding' && resolveSet(st, 'founders', st.rules).length === 0) {
    st.colony = 'abandoned';
    return;
  }
  settle(st, at);
}

function apply(st: ColonyState, signer: Key, env: Envelope, hash: Hash): void {
  const b = env.body;
  switch (env.kind) {
    case 'genesis':
      st.genesis = {
        hash,
        name: b.name,
        founder: b.founder,
        protocol: b.protocol,
        ontology: b.ontology,
        private: b.private,
        peer: b.peer,
        enc: b.enc,
        ts: env.ts,
      };
      st.colony = 'founding';
      st.members.set(signer, {
        key: signer,
        name: null,
        founding: true,
        state: 'member',
        admittedAt: hash,
        joinedAt: hash,
        inviter: null,
        invitation: null,
        role: null,
        until: null,
        peer: b.peer,
        enc: b.enc,
        leftAt: null,
        removedAt: null,
        removedBy: null,
        active: true,
      });
      st.peers.set(b.peer, signer);
      return;
    case 'member.invite':
      st.invitations.set(hash, {
        hash,
        by: signer,
        as: b.as,
        role: b.role ?? null,
        ticket: b.ticket,
        uses: b.uses,
        expires: b.expires,
        approval: b.approval,
        until: b.until ?? null,
        admissions: [],
        revoked: null,
        ts: env.ts,
      });
      return;
    case 'member.uninvite':
      st.invitations.get(env.refs.invitation as Hash)!.revoked = hash;
      return;
    case 'member.admit': {
      const inv = st.invitations.get(env.refs.invitation as Hash)!;
      inv.admissions.push(hash);
      st.admissions.set(hash, {
        hash,
        invitation: inv.hash,
        by: signer,
        key: b.key,
        peer: b.peer,
        enc: b.enc,
        joined: null,
        ts: env.ts,
      });
      st.peers.set(b.peer, b.key);
      st.members.set(b.key, {
        key: b.key,
        name: null,
        founding: false,
        state: 'admitted',
        admittedAt: hash,
        joinedAt: null,
        inviter: signer,
        invitation: inv.hash,
        role: inv.role,
        until: inv.until,
        peer: b.peer,
        enc: b.enc,
        leftAt: null,
        removedAt: null,
        removedBy: null,
        active: false,
      });
      return;
    }
    case 'member.join': {
      const adm = st.admissions.get(env.refs.admission as Hash)!;
      adm.joined = hash;
      const m = st.members.get(signer)!;
      m.name = b.name ?? null;
      m.founding = st.colony === 'founding';
      m.state = 'member';
      m.joinedAt = hash;
      m.active = true;
      return;
    }
    case 'member.leave': {
      const m = st.members.get(signer)!;
      m.state = 'left';
      m.active = false;
      m.leftAt = hash;
      endMembership(st, hash);
      return;
    }
    case 'member.remove': {
      const m = st.members.get(b.key)!;
      m.state = 'removed';
      m.active = false;
      m.removedAt = hash;
      m.removedBy = signer;
      endMembership(st, hash);
      return;
    }
    case 'key.epoch':
      st.epochs.set(b.epoch, { id: b.epoch, hash, by: signer, wraps: new Set(Object.keys(b.wraps)), grants: [] });
      return;
    case 'key.grant': {
      const e = [...st.epochs.values()].find((x) => x.hash === env.refs.epoch)!;
      for (const k of Object.keys(b.wraps)) e.wraps.add(k);
      e.grants.push(hash);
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
