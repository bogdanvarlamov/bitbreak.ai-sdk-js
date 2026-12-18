// Synthetic colony logs for Replay tests: entries are built in log order, with made-up hashes and
// keys, and signed by whichever key a test names. Each entry links to the one before it and carries
// an honest clock unless a test forges one. Nothing here checks rules; Replay does. Each key has a
// real X25519 key pair, so a test can wrap content keys to members and seal bodies as nodes do.
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildKeyring, newEpoch, opener, sealEnvelope, wrapKey, type Keyring } from '../src/content.js';
import type { LogGraph } from '../src/log.js';
import type { Draft } from '../src/writer.js';
import {
  ONTOLOGY_SHA256,
  PLAN_CLOSED,
  PROTOCOL,
  replay,
  sha256Hex,
  type ColonyState,
  type Envelope,
  type Hash,
  type Key,
  type RawEntry,
} from '../src/index.js';

export const key = (i: number): Key => `02${i.toString(16).padStart(64, '0')}`;
export const K = [key(1), key(2), key(3), key(4), key(5)];

const b64u = (text: string) => createHash('sha256').update(text).digest('base64url');
/** A made-up main peer id for a key's node. */
export const peerOf = (k: Key) => `12D3KooWtest${k.slice(-12)}`;
const pairs = new Map<Key, { privateKey: KeyObject; publicKey: string }>();
function pairOf(k: Key) {
  let p = pairs.get(k);
  if (!p) {
    const { privateKey } = generateKeyPairSync('x25519');
    p = { privateKey, publicKey: privateKey.export({ format: 'jwk' }).x as string };
    pairs.set(k, p);
  }
  return p;
}
/** A key's X25519 public key, base64url: made on first use, the same for the rest of the run. */
export const encOf = (k: Key) => pairOf(k).publicKey;
/** A key's X25519 private key. */
export const privOf = (k: Key) => pairOf(k).privateKey;
/** The address TestColony binds wraps and sealed bodies to. */
export const TEST_ADDRESS = '/orbitdb/zdpuTestColony';

/** What Replay reads beside the payload, for a forged entry. */
export type Forged = Partial<Pick<RawEntry, 'next' | 'clock' | 'identityKey'>>;

export interface InviteOptions {
  as?: 'founding' | 'member';
  role?: string;
  uses?: number;
  expires?: number;
  approval?: 'auto' | 'manual';
  until?: number;
}

export function tmpDir(name: string) {
  const dir = path.join(
    os.tmpdir(),
    'bitbreak-tests',
    `${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface PostOptions {
  worker_type?: string;
  to?: string;
  inputs?: Hash[];
  replaces?: Hash;
  attempts?: number;
  judge?: string;
  plan?: string;
  checks?: Record<string, unknown>;
  under?: Hash | null;
  data?: unknown;
}

export class TestColony {
  entries: RawEntry[] = [];
  texts = new Map<Hash, string>();
  private n = 0;
  constructor(readonly founder: Key = K[0]) {}

  add(
    signer: Key,
    kind: string,
    refs: Record<string, Hash | Hash[]> = {},
    body: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    forged: Forged = {},
  ): Hash {
    const prev = this.entries.at(-1)?.hash;
    const hash = `hash${String(++this.n).padStart(6, '0')}`;
    this.entries.push({
      hash,
      signer,
      payload: { v: 1, kind, refs, body, ts: this.n * 1000, ...extra },
      next: prev ? [prev] : [],
      clock: { id: signer, time: this.n },
      identityKey: signer,
      ...forged,
    });
    return hash;
  }

  /** The state a node without content keys computes: every sealed entry is pending. */
  state(): ColonyState {
    return replay(this.founder, this.entries);
  }

  /** The keyring of member `me`, from the wraps the log holds for it. */
  keyring(me: Key): Keyring {
    return buildKeyring(this.entries, me, privOf(me), TEST_ADDRESS);
  }

  /** The state `me`'s node computes, opening sealed bodies with the keys wrapped to it. */
  stateFor(me: Key): ColonyState {
    return replay(this.founder, this.entries, { open: opener(this.keyring(me), TEST_ADDRESS) });
  }

  /** The log's causal links, as ColonyLog gives them. */
  graph(): LogGraph {
    const next = new Map(this.entries.map((e) => [e.hash, e.next ?? []]));
    const named = new Set([...next.values()].flat());
    return { next, heads: this.entries.map((e) => e.hash).filter((h) => !named.has(h)) };
  }

  /** Append a Writer draft as `signer` wrote it, unchecked and in the clear. */
  draft(signer: Key, d: Draft, forged: Forged = {}): Hash {
    const extra: Record<string, unknown> = {};
    if (d.to !== undefined) extra.to = d.to;
    if (d.kind === 'task.post') extra.under = d.under === undefined ? this.charter() : d.under;
    return this.add(signer, d.kind, d.refs ?? {}, d.body ?? {}, extra, forged);
  }

  /** Content keys by epoch id, for every epoch this colony made. */
  readonly contentKeys = new Map<string, Buffer>();

  /** Wraps of `epoch`'s key to each of `keys`. */
  wraps(epoch: string, keys: Key[], key = this.contentKeys.get(epoch)!): Record<string, string> {
    return Object.fromEntries(
      keys.map((k) => [k, wrapKey(key, encOf(k), { address: TEST_ADDRESS, epoch, member: k })]),
    );
  }

  /** A key.epoch by `by` with a new content key wrapped to `keys`; `epoch` reuses an id. */
  keyEpoch(by: Key, keys: Key[], o: { epoch?: string; forged?: Forged } = {}): { hash: Hash; epoch: string } {
    const made = newEpoch();
    const epoch = o.epoch ?? made.epoch;
    if (!this.contentKeys.has(epoch)) this.contentKeys.set(epoch, made.key);
    const hash = this.add(by, 'key.epoch', {}, { epoch, wraps: this.wraps(epoch, keys) }, {}, o.forged);
    return { hash, epoch };
  }

  /** A key.grant by `by` of the epoch of key.epoch `epochHash` to `keys`. */
  keyGrant(by: Key, epochHash: Hash, keys: Key[]): Hash {
    const e = this.entries.find((x) => x.hash === epochHash)!;
    return this.add(by, 'key.grant', { epoch: epochHash }, { wraps: this.wraps((e.payload as any).body.epoch, keys) });
  }

  /**
   * An entry with its body sealed under `epoch`, as a node writes it; `key` seals it with another
   * key than the epoch's.
   */
  sealed(
    signer: Key,
    kind: string,
    epoch: string,
    refs: Record<string, Hash | Hash[]> = {},
    body: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    key: Buffer = this.contentKeys.get(epoch) ?? Buffer.alloc(32),
  ): Hash {
    const prev = this.entries.at(-1)?.hash;
    const hash = `hash${String(++this.n).padStart(6, '0')}`;
    const env = { v: 1, kind, refs, body, ts: this.n * 1000, ...extra } as Envelope;
    this.entries.push({
      hash,
      signer,
      payload: sealEnvelope(env, epoch, key, TEST_ADDRESS),
      next: prev ? [prev] : [],
      clock: { id: signer, time: this.n },
      identityKey: signer,
    });
    return hash;
  }

  /** A task post sealed under `epoch`, under the charter in force unless told otherwise. */
  sealedPost(by: Key, label: string, epoch: string, under: Hash | null = this.charter()) {
    return this.sealed(by, 'task.post', epoch, {}, { label, instructions: `do ${label}`, attempts: 3 }, { under });
  }

  /** The charter in force now, by replaying the log so far. */
  charter(): Hash | null {
    return this.state().charter;
  }

  /** The genesis: of a public colony unless told otherwise, so bodies stay in the clear. */
  genesis(signer: Key = this.founder, isPrivate = false, peer = peerOf(signer), enc = encOf(signer)) {
    return this.add(
      signer,
      'genesis',
      {},
      {
        name: 'test colony',
        protocol: PROTOCOL,
        ontology: ONTOLOGY_SHA256,
        founder: signer,
        private: isPrivate,
        peer,
        enc,
      },
    );
  }
  /** An invitation with a made-up ticket key: founding, one use, a day, manual approval unless told otherwise. */
  invite(by: Key, o: InviteOptions = {}) {
    const body: Record<string, unknown> = {
      as: o.as ?? 'founding',
      ticket: b64u(`ticket ${this.n}`),
      uses: o.uses ?? 1,
      expires: o.expires ?? 86_400_000,
      approval: o.approval ?? 'manual',
    };
    if (o.role !== undefined) body.role = o.role;
    if (o.until !== undefined) body.until = o.until;
    return this.add(by, 'member.invite', {}, body);
  }
  uninvite(by: Key, invitation: Hash) {
    return this.add(by, 'member.uninvite', { invitation });
  }
  admit(by: Key, invitation: Hash, target: Key, peer = peerOf(target)) {
    return this.add(by, 'member.admit', { invitation }, { key: target, peer, enc: encOf(target) });
  }
  join(signer: Key, admission: Hash, charter?: Hash) {
    return this.add(signer, 'member.join', charter ? { admission, charter } : { admission }, {
      name: `member ${signer.slice(-2)}`,
    });
  }
  /** Invite, admit and join: y brings 	arget in, as a founding member unless told otherwise. */
  member(by: Key, target: Key, as: 'founding' | 'member' = 'founding', charter?: Hash, o: InviteOptions = {}) {
    const invitation = this.invite(by, { ...o, as });
    const admission = this.admit(by, invitation, target);
    const join = this.join(target, admission, charter);
    return { invitation, admission, join };
  }
  leave(signer: Key) {
    return this.add(signer, 'member.leave');
  }
  remove(by: Key, target: Key, reason?: string, forged: Forged = {}) {
    return this.add(by, 'member.remove', {}, reason ? { key: target, reason } : { key: target }, {}, forged);
  }
  propose(by: Key, doc: string, text: string, replaces?: Hash, reason?: string) {
    const h = this.add(by, 'doc.propose', replaces ? { replaces } : {}, {
      doc,
      text,
      sha256: sha256Hex(text),
      ...(reason ? { reason } : {}),
    });
    this.texts.set(h, text);
    return h;
  }
  sign(by: Key, version: Hash) {
    return this.add(by, 'doc.sign', { version }, { sha256: sha256Hex(this.texts.get(version) ?? '') });
  }
  decline(by: Key, version: Hash, reason = 'not yet') {
    return this.add(by, 'doc.decline', { version }, { sha256: sha256Hex(this.texts.get(version) ?? ''), reason });
  }
  post(by: Key, label: string, o: PostOptions = {}) {
    const refs: Record<string, Hash | Hash[]> = {};
    if (o.inputs?.length) refs.inputs = o.inputs;
    if (o.replaces) refs.replaces = o.replaces;
    const body: Record<string, unknown> = { label, instructions: `do ${label}`, attempts: o.attempts ?? 3 };
    if (o.worker_type) body.worker_type = o.worker_type;
    if (o.judge) body.judge = o.judge;
    if (o.plan) body.plan = o.plan;
    if (o.checks) body.checks = o.checks;
    if (o.data !== undefined) body.data = o.data;
    const extra: Record<string, unknown> = { under: o.under === undefined ? this.charter() : o.under };
    if (o.to) extra.to = o.to;
    return this.add(by, 'task.post', refs, body, extra);
  }
  claim(by: Key, task: Hash, lease_ms = 60000) {
    return this.add(by, 'task.claim', { task }, { lease_ms });
  }
  renew(by: Key, claim: Hash, lease_ms = 60000) {
    return this.add(by, 'task.renew', { claim }, { lease_ms });
  }
  release(by: Key, claim: Hash) {
    return this.add(by, 'task.release', { claim });
  }
  fail(by: Key, claim: Hash, reason = 'it broke') {
    return this.add(by, 'task.fail', { claim }, { reason });
  }
  deliver(by: Key, claim: Hash) {
    return this.add(
      by,
      'task.deliver',
      { claim },
      { result: `bafyresult${this.n}`, content_type: 'text/plain', bytes: 5 },
    );
  }
  judge(by: Key, delivery: Hash, verdict: 'accept' | 'send-back' | 'reject' = 'accept', note?: string) {
    return this.add(by, 'task.judge', { delivery }, { verdict, checks: [], ...(note ? { note } : {}) });
  }
  withdraw(by: Key, task: Hash) {
    return this.add(by, 'task.withdraw', { task });
  }
  closePlan(by: Key, plan: string) {
    return this.add(by, PLAN_CLOSED, {}, { plan });
  }
  record(
    by: Key,
    kind: string,
    body: Record<string, unknown> = { note: 'hello' },
    refs: Record<string, Hash | Hash[]> = {},
  ) {
    return this.add(by, kind, refs, body);
  }

  /** Genesis, then the founder brings `others` in as founding members, and all sign `charterText`. */
  found(others: Key[] = [K[1]], charterText = '# Charter\n\nPurpose: tests.\n') {
    const g = this.genesis();
    for (const k of others) this.member(this.founder, k);
    const charter = this.propose(this.founder, 'charter', charterText);
    for (const k of [this.founder, ...others]) this.sign(k, charter);
    return { genesis: g, charter };
  }

  /** Post, claim, deliver and accept a task. Returns the task's id. */
  done(poster: Key, worker: Key, label: string, o: PostOptions = {}) {
    const t = this.post(poster, label, o);
    const c = this.claim(worker, t);
    const d = this.deliver(worker, c);
    this.judge(poster, d, 'accept');
    return t;
  }
}

export function rulesCharter(rules: unknown, title = 'Charter'): string {
  return `# ${title}\n\nPurpose: tests.\n\n\`\`\`json bitbreak-rules\n${JSON.stringify(rules, null, 2)}\n\`\`\`\n`;
}

/** The rule of the last invalid entry, or null when the last entry was valid. */
export function lastRule(st: ColonyState, hash: Hash): string | null {
  return st.invalid.find((e) => e.hash === hash)?.rule ?? null;
}
