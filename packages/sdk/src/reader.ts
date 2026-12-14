// The Reader: views of a colony, computed from the state Replay produced. Views are plain JSON
// values that share nothing with the state, so callers can keep or change them. Where a view says
// what a member may do, it asks Replay's own guard, so it never disagrees with what the Writer and
// every node's Replay accept.
import { buildEnvelope, type Hash, type Key } from './entries.js';
import {
  check,
  isActiveMember,
  labelKey,
  requiredSigners,
  type ClaimInfo,
  type ColonyState,
  type ColonyStateName,
  type DeliveryInfo,
  type InvitationInfo,
  type MemberInfo,
  type TaskInfo,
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
  encrypted: boolean;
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
  private: boolean;
  encrypted: boolean;
  /** The genesis entry. */
  genesis: Hash | null;
  /** The charter version in force. */
  charter: VersionView | null;
  /** The rules in force, with the defaults filled in. */
  rules: Rules;
  /** Every document kind with its versions, the charter's first. */
  documents: DocumentView[];
  /** The members: founding members and those who joined, that haven't left. */
  members: MemberInfo[];
  /** The founding members that haven't left. */
  foundingMembers: Key[];
  /** Keys that were members and left. */
  formerMembers: MemberInfo[];
  /** Each role in force and its holders that are members. */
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
    encrypted: meta.encrypted,
    genesis: st.genesis?.hash ?? null,
    charter,
    rules: clone(st.rules),
    documents,
    members: members.filter((m) => m.active).map((m) => ({ ...m })),
    foundingMembers: members.filter((m) => m.active && m.founding).map((m) => m.key),
    formerMembers: members.filter((m) => !m.active).map((m) => ({ ...m })),
    roles: Object.fromEntries(
      Object.entries(st.rules.roles).map(([role, keys]) => [role, keys.filter((k) => isActiveMember(st, k))]),
    ),
    invitations: [...st.invitations.values()].map((i) => ({ ...i })),
    closure: st.closure ? { ...st.closure } : null,
  };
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

/** The references a join with this invitation names: the charter in force, once the colony is active. */
export function joinRefs(st: ColonyState, invitation: Hash): Record<string, Hash> {
  return st.colony === 'founding' || !st.charter ? { invitation } : { invitation, charter: st.charter };
}

/** The earliest invitation `key` can join with now, or null. */
export function usableInvitation(st: ColonyState, key: Key): InvitationInfo | null {
  for (const inv of st.invitations.values()) {
    if (inv.key !== key || inv.used) continue;
    const env = buildEnvelope('member.join', joinRefs(st, inv.hash), {});
    if (check(st, key, env) === null) return inv;
  }
  return null;
}
