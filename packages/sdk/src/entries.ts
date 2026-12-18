// Entries: the envelope every log entry carries, the kinds the protocol and the ontology define,
// and their schemas. Replay decodes every entry with decodeEntry, and the Writer builds entries with
// buildEnvelope, which runs the same checks. The signer of an entry is never part of the envelope:
// it comes from the log entry's signature.
import { createHash } from 'node:crypto';
import { validateChecksSpec } from './checks.js';

/** An entry's hash in the log. Tasks, claims, deliveries, versions and invitations are named by it. */
export type Hash = string;
/** A member key: the identity that signs a member's entries. */
export type Key = string;

export const PROTOCOL_KINDS = [
  'genesis',
  'doc.propose',
  'doc.sign',
  'doc.decline',
  'member.invite',
  'member.uninvite',
  'member.admit',
  'member.join',
  'member.leave',
  'member.remove',
  'key.epoch',
  'key.grant',
  'task.post',
  'task.claim',
  'task.renew',
  'task.release',
  'task.fail',
  'task.deliver',
  'task.judge',
  'task.withdraw',
] as const;
export type ProtocolKind = (typeof PROTOCOL_KINDS)[number];

/**
 * The one record kind the ontology defines: it closes a plan, and names only the plan. The plan's tasks
 * are its poster's tasks under that name that come before the record in log order.
 */
export const PLAN_CLOSED = 'rec:bitbreak/plan-closed';
/** Record kinds in this namespace belong to the ontology; colonies use their own namespaces. */
export const RESERVED_NAMESPACE = 'bitbreak';

export const VERDICTS = ['accept', 'send-back', 'reject'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_ATTEMPTS = 100;
export const MIN_LEASE_MS = 1000;
export const MAX_LEASE_MS = 7 * 24 * 3600 * 1000;
/** The longest reason or note an entry takes: a failure's or a decline's reason, a verdict's note. */
export const MAX_TEXT = 4000;
const MAX_NAME = 200;
const MAX_INSTRUCTIONS_BYTES = 1024 * 1024;
const MAX_REFS = 1000;

const RECORD_KIND = /^rec:([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9._-]*)$/;
export const DOC_KIND = /^[a-z][a-z0-9-]{0,63}$/;
export const ROLE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const KEY = /^[0-9a-fA-F]{32,256}$/;
const HASH = /^[A-Za-z0-9]{8,200}$/;
/** 32 bytes as base64url without padding: a ticket's Ed25519 public key, a member's X25519 key. */
const B64U32 = /^[A-Za-z0-9_-]{43}$/;
/** The most admissions one invitation allows. */
export const MAX_USES = 1000;
/** An epoch id: 16 bytes as hex. */
const EPOCH = /^[0-9a-f]{32}$/;
const B64U = /^[A-Za-z0-9_-]+$/;
const MAX_WRAPS = 1000;
const MAX_WRAP = 200;

export interface Envelope {
  /** Envelope version. */
  v: 1;
  kind: string;
  /** Named references to earlier entries. */
  refs: Record<string, Hash | Hash[]>;
  /** A member key or `role:<name>`. */
  to?: string;
  /** Tasks only: the charter version in force when the task was posted, or null during founding. */
  under?: Hash | null;
  body: Record<string, any>;
  /** The writer's clock, in milliseconds. Shown to people; no replay rule reads it. */
  ts: number;
  /**
   * A sealed entry as decoded, before Replay opens it: the epoch whose key sealed the body, and the
   * sealed body. `body` is empty until then. Absent once opened, and on clear entries.
   */
  sealed?: { epoch: string; data: string };
}

/**
 * A log entry as it reaches Replay: its hash, the key that signed it, and its payload. Entries read
 * from the log also carry what OrbitDB stores beside the payload: the entries the writer had seen
 * (`next`), the writer's logical clock, and the public key of the writer's identity, which is the
 * clock id an honest writer uses. The clock rule and removal read them; stand-ins without them skip both.
 */
export interface RawEntry {
  hash: Hash;
  signer: Key;
  payload: unknown;
  next?: Hash[];
  clock?: { id: string; time: number };
  identityKey?: string;
}

export type Decoded = { ok: true; env: Envelope } | { ok: false; rule: string };

/** For each kind, its references: the name, the kind it must point to (null for any), and its shape. */
export interface RefSpec {
  kind: string | null;
  many?: boolean;
  optional?: boolean;
}
export const REFS: Record<string, Record<string, RefSpec>> = {
  genesis: {},
  'doc.propose': { replaces: { kind: 'doc.propose', optional: true } },
  'doc.sign': { version: { kind: 'doc.propose' } },
  'doc.decline': { version: { kind: 'doc.propose' } },
  'member.invite': {},
  'member.uninvite': { invitation: { kind: 'member.invite' } },
  'member.admit': { invitation: { kind: 'member.invite' } },
  'member.join': { admission: { kind: 'member.admit' }, charter: { kind: 'doc.propose', optional: true } },
  'member.leave': {},
  'member.remove': {},
  'key.epoch': {},
  'key.grant': { epoch: { kind: 'key.epoch' } },
  'task.post': {
    inputs: { kind: 'task.post', many: true, optional: true },
    replaces: { kind: 'task.post', optional: true },
  },
  'task.claim': { task: { kind: 'task.post' } },
  'task.renew': { claim: { kind: 'task.claim' } },
  'task.release': { claim: { kind: 'task.claim' } },
  'task.fail': { claim: { kind: 'task.claim' } },
  'task.deliver': { claim: { kind: 'task.claim' } },
  'task.judge': { delivery: { kind: 'task.deliver' } },
  'task.withdraw': { task: { kind: 'task.post' } },
  [PLAN_CLOSED]: {},
};

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export const isKey = (v: unknown): v is Key => typeof v === 'string' && KEY.test(v);
export const isHash = (v: unknown): v is Hash => typeof v === 'string' && HASH.test(v);
export const isRole = (v: unknown): v is string =>
  typeof v === 'string' && v.startsWith('role:') && ROLE_NAME.test(v.slice(5));
/** A member key or `role:<name>`. */
export const isAddressee = (v: unknown): v is string => isKey(v) || isRole(v);
export const isB64U32 = (v: unknown): v is string => typeof v === 'string' && B64U32.test(v);
export const isRecordKind = (k: string) => RECORD_KIND.test(k);
export const recordNamespace = (k: string) => RECORD_KIND.exec(k)?.[1] ?? null;
export const isProtocolKind = (k: string): k is ProtocolKind => (PROTOCOL_KINDS as readonly string[]).includes(k);
/**
 * Kinds whose body is always in the clear, also in a private colony: what a node needs to read to
 * know who is a member and to get content keys. The charter's own entries are clear too (D21);
 * Replay decides those by the document.
 */
export const isClearKind = (k: string) => k === 'genesis' || k.startsWith('member.') || k.startsWith('key.');

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number, min = 1) => typeof v === 'string' && v.length >= min && v.length <= max;
const optStr = (v: unknown, max: number) => v === undefined || str(v, max);
const int = (v: unknown, min: number, max: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const oneLine = (v: unknown) => typeof v === 'string' && !/[\r\n]/.test(v);

function checkRefs(kind: string, refs: Record<string, unknown>): string | null {
  const spec = REFS[kind];
  if (!spec) {
    // Colony record kinds may refer to any earlier entries, one or many under each name.
    for (const [name, v] of Object.entries(refs)) {
      const list = Array.isArray(v) ? v : [v];
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) return `schema:ref-name:${name}`;
      if (list.length > MAX_REFS || !list.every(isHash)) return `schema:ref:${name}`;
    }
    return null;
  }
  // Only the kind's own reference names: `constructor` and the like are no reference of any kind.
  for (const name of Object.keys(refs)) if (!Object.hasOwn(spec, name)) return `schema:unexpected-ref:${name}`;
  for (const [name, s] of Object.entries(spec)) {
    const v = refs[name];
    if (v === undefined) {
      if (!s.optional) return `schema:missing-ref:${name}`;
      continue;
    }
    if (s.many) {
      if (!Array.isArray(v) || v.length > MAX_REFS || !v.every(isHash)) return `schema:ref:${name}`;
      if (new Set(v).size !== v.length) return `schema:duplicate-ref:${name}`;
    } else if (!isHash(v)) return `schema:ref:${name}`;
  }
  return null;
}

function checkWraps(w: unknown): string | null {
  if (!isObj(w)) return 'schema:wraps';
  const list = Object.entries(w);
  if (list.length > MAX_WRAPS) return 'schema:wraps';
  for (const [k, v] of list) if (!isKey(k) || !str(v, MAX_WRAP) || !B64U.test(v as string)) return 'schema:wraps';
  return null;
}

/**
 * Check a body against its kind's schema, or return the rule it breaks. `env` is the entry's
 * payload. Replay runs it on a sealed entry's body once it opens it.
 */
export function checkBody(kind: string, b: Record<string, any>, env: Record<string, any>): string | null {
  switch (kind) {
    case 'genesis':
      if (!str(b.name, MAX_NAME) || !oneLine(b.name)) return 'schema:name';
      if (!str(b.protocol, 64)) return 'schema:protocol';
      if (typeof b.ontology !== 'string' || !HEX64.test(b.ontology)) return 'schema:ontology';
      if (!isKey(b.founder)) return 'schema:founder';
      if (typeof b.private !== 'boolean') return 'schema:private';
      if (!str(b.peer, MAX_NAME)) return 'schema:peer';
      return isB64U32(b.enc) ? null : 'schema:enc';
    case 'doc.propose':
      if (typeof b.doc !== 'string' || !DOC_KIND.test(b.doc)) return 'schema:doc';
      if (typeof b.text !== 'string' || bytes(b.text) > MAX_DOCUMENT_BYTES) return 'schema:text';
      if (typeof b.sha256 !== 'string' || !HEX64.test(b.sha256)) return 'schema:sha256';
      if (b.reason !== undefined && (b.doc !== 'closure' || !['done', 'dissolved'].includes(b.reason)))
        return 'schema:reason';
      return null;
    case 'doc.sign':
      return typeof b.sha256 === 'string' && HEX64.test(b.sha256) ? null : 'schema:sha256';
    case 'doc.decline':
      if (typeof b.sha256 !== 'string' || !HEX64.test(b.sha256)) return 'schema:sha256';
      return str(b.reason, MAX_TEXT) ? null : 'schema:reason';
    case 'member.invite':
      if (b.as !== 'founding' && b.as !== 'member') return 'schema:as';
      if (b.role !== undefined && (typeof b.role !== 'string' || !ROLE_NAME.test(b.role))) return 'schema:role';
      if (!isB64U32(b.ticket)) return 'schema:ticket';
      if (!int(b.uses, 1, MAX_USES)) return 'schema:uses';
      if (!int(b.expires, 0, Number.MAX_SAFE_INTEGER)) return 'schema:expires';
      if (b.approval !== 'auto' && b.approval !== 'manual') return 'schema:approval';
      return b.until === undefined || Number.isSafeInteger(b.until) ? null : 'schema:until';
    case 'member.admit':
      if (!isKey(b.key)) return 'schema:key';
      if (!str(b.peer, MAX_NAME)) return 'schema:peer';
      return isB64U32(b.enc) ? null : 'schema:enc';
    case 'member.join':
      return b.name === undefined || (str(b.name, MAX_NAME) && oneLine(b.name)) ? null : 'schema:name';
    case 'member.remove':
      if (!isKey(b.key)) return 'schema:key';
      return optStr(b.reason, MAX_TEXT) ? null : 'schema:reason';
    case 'member.uninvite':
    case 'member.leave':
      return null;
    case 'key.epoch':
      if (typeof b.epoch !== 'string' || !EPOCH.test(b.epoch)) return 'schema:epoch';
      return checkWraps(b.wraps);
    case 'key.grant':
      return checkWraps(b.wraps);
    case 'task.post':
      if (!str(b.label, MAX_NAME) || !oneLine(b.label)) return 'schema:label';
      if (b.worker_type !== undefined && (!str(b.worker_type, MAX_NAME) || !oneLine(b.worker_type)))
        return 'schema:worker_type';
      if (typeof b.instructions !== 'string' || bytes(b.instructions) > MAX_INSTRUCTIONS_BYTES)
        return 'schema:instructions';
      if (b.checks !== undefined && validateChecksSpec(b.checks)) return 'schema:checks';
      if (!int(b.attempts, 1, MAX_ATTEMPTS)) return 'schema:attempts';
      if (b.judge !== undefined && !isAddressee(b.judge)) return 'schema:judge';
      if (b.plan !== undefined && (!str(b.plan, MAX_NAME) || !oneLine(b.plan))) return 'schema:plan';
      if (!('under' in env) || (env.under !== null && !isHash(env.under))) return 'schema:under';
      return null;
    case 'task.claim':
    case 'task.renew':
      return int(b.lease_ms, MIN_LEASE_MS, MAX_LEASE_MS) ? null : 'schema:lease_ms';
    case 'task.release':
      return null;
    case 'task.fail':
      return str(b.reason, MAX_TEXT) ? null : 'schema:reason';
    case 'task.deliver':
      if (!str(b.result, 200)) return 'schema:result';
      if (!str(b.content_type, 200)) return 'schema:content_type';
      return int(b.bytes, 0, Number.MAX_SAFE_INTEGER) ? null : 'schema:bytes';
    case 'task.judge':
      if (!(VERDICTS as readonly string[]).includes(b.verdict)) return 'schema:verdict';
      if (
        !Array.isArray(b.checks) ||
        !b.checks.every((c: any) => isObj(c) && str(c.name, MAX_NAME) && typeof c.ok === 'boolean')
      )
        return 'schema:checks';
      return optStr(b.note, MAX_TEXT) ? null : 'schema:note';
    case 'task.withdraw':
      return optStr(b.reason, MAX_TEXT) ? null : 'schema:reason';
    case PLAN_CLOSED:
      return str(b.plan, MAX_NAME) && oneLine(b.plan) ? null : 'schema:plan';
    default:
      return null;
  }
}

/**
 * Check an entry's payload and return its envelope, or the schema rule it breaks. A sealed payload
 * (an `epoch` and a `sealed` body instead of `body`) decodes to an envelope with `sealed` set and
 * an empty body: its body is checked once Replay opens it.
 */
export function decodeEntry(payload: unknown): Decoded {
  if (!isObj(payload)) return { ok: false, rule: 'schema:envelope' };
  const p = payload as Record<string, any>;
  if (p.v !== 1) return { ok: false, rule: 'schema:v' };
  if (typeof p.kind !== 'string') return { ok: false, rule: 'schema:kind' };
  const kind = p.kind;
  if (!isProtocolKind(kind)) {
    if (!isRecordKind(kind)) return { ok: false, rule: 'schema:unknown-kind' };
    if (recordNamespace(kind) === RESERVED_NAMESPACE && kind !== PLAN_CLOSED)
      return { ok: false, rule: 'schema:reserved-namespace' };
  }
  const refs = p.refs === undefined ? {} : p.refs;
  if (!isObj(refs)) return { ok: false, rule: 'schema:refs' };
  const sealed = p.sealed !== undefined || p.epoch !== undefined;
  if (sealed) {
    if (p.body !== undefined) return { ok: false, rule: 'schema:body' };
    if (typeof p.epoch !== 'string' || !EPOCH.test(p.epoch)) return { ok: false, rule: 'schema:epoch' };
    if (typeof p.sealed !== 'string' || !B64U.test(p.sealed)) return { ok: false, rule: 'schema:sealed' };
  } else if (!isObj(p.body)) return { ok: false, rule: 'schema:body' };
  if (typeof p.ts !== 'number' || !Number.isFinite(p.ts)) return { ok: false, rule: 'schema:ts' };
  if (p.to !== undefined && !isAddressee(p.to)) return { ok: false, rule: 'schema:to' };
  if (p.under !== undefined && kind !== 'task.post') return { ok: false, rule: 'schema:under' };
  if (kind === 'task.post' && (!('under' in p) || (p.under !== null && !isHash(p.under))))
    return { ok: false, rule: 'schema:under' };
  const refRule = checkRefs(kind, refs);
  if (refRule) return { ok: false, rule: refRule };
  if (!sealed) {
    const bodyRule = checkBody(kind, p.body, p);
    if (bodyRule) return { ok: false, rule: bodyRule };
  }
  const env: Envelope = { v: 1, kind, refs: refs as Envelope['refs'], body: sealed ? {} : p.body, ts: p.ts };
  if (p.to !== undefined) env.to = p.to;
  if (kind === 'task.post') env.under = p.under;
  if (sealed) env.sealed = { epoch: p.epoch, data: p.sealed };
  return { ok: true, env };
}

export interface EnvelopeOptions {
  to?: string;
  under?: Hash | null;
  ts?: number;
}

/** Build an envelope and check it with the same rules Replay applies. Throws on a schema error. */
export function buildEnvelope(
  kind: string,
  refs: Envelope['refs'],
  body: Record<string, any>,
  opts: EnvelopeOptions = {},
): Envelope {
  const env: Record<string, any> = { v: 1, kind, refs, body, ts: opts.ts ?? Date.now() };
  if (opts.to !== undefined) env.to = opts.to;
  if (kind === 'task.post') env.under = opts.under ?? null;
  const d = decodeEntry(env);
  if (!d.ok) throw new SchemaError(d.rule);
  return d.env;
}

export class SchemaError extends Error {
  constructor(readonly rule: string) {
    super(`entry breaks ${rule}`);
    this.name = 'SchemaError';
  }
}

/** Every hash an envelope refers to, with the reference's name. */
export function refList(env: Envelope): Array<{ name: string; hash: Hash }> {
  const out: Array<{ name: string; hash: Hash }> = [];
  for (const [name, v] of Object.entries(env.refs)) {
    for (const h of Array.isArray(v) ? v : [v]) out.push({ name, hash: h });
  }
  return out;
}
