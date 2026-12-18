// Synthetic colony logs for Replay tests: entries are built in log order, with made-up hashes and
// keys, and signed by whichever key a test names. Each entry links to the one before it and carries
// an honest clock unless a test forges one. Nothing here checks rules; Replay does.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ONTOLOGY_SHA256,
  PLAN_CLOSED,
  PROTOCOL,
  replay,
  sha256Hex,
  type ColonyState,
  type Hash,
  type Key,
  type RawEntry,
} from '../src/index.js';

export const key = (i: number): Key => `02${i.toString(16).padStart(64, '0')}`;
export const K = [key(1), key(2), key(3), key(4), key(5)];

const b64u = (text: string) => createHash('sha256').update(text).digest('base64url');
/** A made-up main peer id for a key's node. */
export const peerOf = (k: Key) => `12D3KooWtest${k.slice(-12)}`;
/** A made-up X25519 public key for a key. */
export const encOf = (k: Key) => b64u(`enc ${k}`);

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

  state(): ColonyState {
    return replay(this.founder, this.entries);
  }

  /** The charter in force now, by replaying the log so far. */
  charter(): Hash | null {
    return this.state().charter;
  }

  genesis(signer: Key = this.founder, isPrivate = true, peer = peerOf(signer), enc = encOf(signer)) {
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
