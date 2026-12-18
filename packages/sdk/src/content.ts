// Content keys (D21). In a private colony the SDK seals entry bodies and blocks itself, under a
// content key per epoch; OrbitDB's own encryption is not used. Keyholders (the charter's `keys`
// set) write `key.epoch` entries that wrap a new 32-byte key to each member's X25519 key, and
// `key.grant` entries that wrap an existing epoch's key to members that lack it, so a new member
// reads the colony's history. A sealed body is bound to the rest of its envelope as AES-GCM
// additional data, so it can't be moved under another envelope. Nothing here logs a key or a wrap.
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import type { Envelope, Hash, Key, RawEntry } from './entries.js';
import { BitbreakError } from './errors.js';
import type { LogGraph } from './log.js';
import { isActiveMember, mustSeal, resolveSet, type ColonyState, type EpochInfo, type Opener } from './replay.js';
import { PROTOCOL } from './version.js';
import type { Draft } from './writer.js';

/** The format byte of wraps and sealed bodies. A new scheme (HPKE, MLS) takes another byte. */
const FORMAT = 1;
const IV = 12;
const TAG = 16;
const KEY_BYTES = 32;
/** The most wraps one key entry holds. */
export const MAX_WRAPS = 1000;
/** The header of a sealed block, before its epoch id. */
export const BLOCK_MAGIC = Buffer.from('bitbreak-enc-v2:', 'utf8');
const EPOCH_BYTES = 16;

/** What a wrap is bound to: the colony, the epoch and the member it is for. */
export interface WrapContext {
  address: string;
  epoch: string;
  member: Key;
}

function x25519Public(raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });
}

const rawPublic = (k: KeyObject): Buffer => Buffer.from(k.export({ format: 'jwk' }).x as string, 'base64url');

function wrapKdf(shared: Buffer, ephemeral: Buffer, recipient: Buffer, c: WrapContext): Buffer {
  const info = `bitbreak/0.4/key-wrap\n${c.address}\n${c.epoch}\n${c.member}`;
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([ephemeral, recipient]), info, KEY_BYTES));
}

function aesSeal(key: Buffer, data: Uint8Array, aad?: Uint8Array): { iv: Buffer; ct: Buffer; tag: Buffer } {
  const iv = randomBytes(IV);
  const c = createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return { iv, ct, tag: c.getAuthTag() };
}

function aesOpen(key: Buffer, iv: Uint8Array, ct: Uint8Array, tag: Uint8Array, aad?: Uint8Array): Buffer | null {
  try {
    const d = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) d.setAAD(aad);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  } catch {
    return null;
  }
}

/**
 * Wrap a content key to a member's X25519 public key (base64url): an ephemeral X25519 key, Diffie-
 * Hellman, HKDF-SHA256 over both public keys and the context, then AES-256-GCM of the key.
 * Returns base64url of format ‖ ephemeral public ‖ iv ‖ ciphertext ‖ tag.
 */
export function wrapKey(contentKey: Uint8Array, recipientEnc: string, c: WrapContext): string {
  const recipient = x25519Public(recipientEnc);
  const eph = generateKeyPairSync('x25519');
  const ephPub = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: recipient });
  const kek = wrapKdf(shared, ephPub, Buffer.from(recipientEnc, 'base64url'), c);
  const { iv, ct, tag } = aesSeal(kek, contentKey);
  return Buffer.concat([Buffer.from([FORMAT]), ephPub, iv, ct, tag]).toString('base64url');
}

/** Unwrap a content key with this member's X25519 private key; null when the wrap isn't for it or is broken. */
export function unwrapKey(wrap: string, encPrivateKey: KeyObject, c: WrapContext): Buffer | null {
  const w = Buffer.from(wrap, 'base64url');
  if (w.length !== 1 + 32 + IV + KEY_BYTES + TAG || w[0] !== FORMAT) return null;
  const ephPub = w.subarray(1, 33);
  try {
    const shared = diffieHellman({ privateKey: encPrivateKey, publicKey: x25519Public(ephPub.toString('base64url')) });
    const kek = wrapKdf(shared, ephPub, rawPublic(createPublicKey(encPrivateKey)), c);
    const key = aesOpen(kek, w.subarray(33, 45), w.subarray(45, 45 + KEY_BYTES), w.subarray(45 + KEY_BYTES));
    return key?.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/** A new content key and epoch id. */
export function newEpoch(): { epoch: string; key: Buffer } {
  return { epoch: randomBytes(EPOCH_BYTES).toString('hex'), key: randomBytes(KEY_BYTES) };
}

/** JSON with every object's keys sorted, so the same value gives the same bytes after a dag-cbor round trip. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The part of an envelope a sealed body is bound to. */
export type EnvelopeHead = Pick<Envelope, 'v' | 'kind' | 'refs' | 'to' | 'under' | 'ts'>;

/** The additional data of a sealed body: the protocol, the colony, the envelope without its body, and the epoch. */
export function entryAad(address: string, env: EnvelopeHead, epoch: string): Buffer {
  const parts = [PROTOCOL, address, env.v, env.kind, env.refs, env.to ?? null, env.under ?? null, env.ts, epoch];
  return Buffer.from(canonical(parts), 'utf8');
}

/** Seal a body: base64url of format ‖ iv ‖ ciphertext ‖ tag, AES-256-GCM over its JSON with `aad`. */
export function sealBody(key: Uint8Array, aad: Uint8Array, body: Record<string, unknown>): string {
  const { iv, ct, tag } = aesSeal(Buffer.from(key), Buffer.from(JSON.stringify(body), 'utf8'), aad);
  return Buffer.concat([Buffer.from([FORMAT]), iv, ct, tag]).toString('base64url');
}

/** Open a sealed body; null when the key, the additional data or a byte is wrong. */
export function openBody(key: Uint8Array, aad: Uint8Array, sealed: string): Record<string, unknown> | null {
  const s = Buffer.from(sealed, 'base64url');
  if (s.length < 1 + IV + TAG || s[0] !== FORMAT) return null;
  const plain = aesOpen(
    Buffer.from(key),
    s.subarray(1, 1 + IV),
    s.subarray(1 + IV, s.length - TAG),
    s.subarray(-TAG),
    aad,
  );
  if (!plain) return null;
  try {
    const body = JSON.parse(plain.toString('utf8'));
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

/** A clear envelope as the payload of a sealed entry: the envelope without its body, the epoch and the sealed body. */
export function sealEnvelope(env: Envelope, epoch: string, key: Uint8Array, address: string): Record<string, unknown> {
  const { body, sealed: _sealed, ...head } = env;
  return { ...head, epoch, sealed: sealBody(key, entryAad(address, env, epoch), body) };
}

const blockAad = (address: string, epoch: string) => Buffer.from(JSON.stringify([address, epoch]), 'utf8');

/** Seal a block: magic ‖ epoch id ‖ iv ‖ ciphertext ‖ tag, bound to the colony and the epoch. */
export function sealBlock(key: Uint8Array, address: string, epoch: string, bytes: Uint8Array): Uint8Array {
  const { iv, ct, tag } = aesSeal(Buffer.from(key), bytes, blockAad(address, epoch));
  return new Uint8Array(Buffer.concat([BLOCK_MAGIC, Buffer.from(epoch, 'hex'), iv, ct, tag]));
}

/** The epoch id a sealed block names, or null for bytes that aren't a sealed block. */
export function blockEpoch(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < BLOCK_MAGIC.length + EPOCH_BYTES + IV + TAG) return null;
  if (!b.subarray(0, BLOCK_MAGIC.length).equals(BLOCK_MAGIC)) return null;
  return b.subarray(BLOCK_MAGIC.length, BLOCK_MAGIC.length + EPOCH_BYTES).toString('hex');
}

/** Open a sealed block with a key; null when it isn't one, or the key or a byte is wrong. */
export function openBlock(key: Uint8Array, address: string, bytes: Uint8Array): Uint8Array | null {
  const epoch = blockEpoch(bytes);
  if (epoch === null) return null;
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).subarray(BLOCK_MAGIC.length + EPOCH_BYTES);
  const plain = aesOpen(
    Buffer.from(key),
    b.subarray(0, IV),
    b.subarray(IV, b.length - TAG),
    b.subarray(-TAG),
    blockAad(address, epoch),
  );
  return plain ? new Uint8Array(plain) : null;
}

// ---- the keyring -------------------------------------------------------------------------------

/** The content keys this node holds, per epoch, each with the key entry whose wrap gave it. */
export class Keyring {
  private readonly keys = new Map<string, Array<{ key: Buffer; source: Hash | null }>>();

  add(epoch: string, key: Uint8Array, source: Hash | null = null): void {
    const list = this.keys.get(epoch) ?? [];
    const k = Buffer.from(key);
    if (!list.some((x) => x.source === source && x.key.equals(k))) list.push({ key: k, source });
    this.keys.set(epoch, list);
  }

  /** The keys held for an epoch; with `sources`, only those the given key entries gave. */
  candidates(epoch: string, sources?: ReadonlySet<Hash>): Buffer[] {
    const out: Buffer[] = [];
    for (const x of this.keys.get(epoch) ?? []) {
      if (sources && (x.source === null || !sources.has(x.source))) continue;
      if (!out.some((k) => k.equals(x.key))) out.push(x.key);
    }
    return out;
  }

  /** The epoch ids this keyring holds a key for. */
  epochs(): string[] {
    return [...this.keys.keys()];
  }
}

/** What unwrapping one key entry gave this node: the epoch and its key, or null for nothing. */
export type Unwrapped = { epoch: string; key: Buffer } | null;

const isKeyKind = (payload: unknown) => {
  const k = (payload as any)?.kind;
  return k === 'key.epoch' || k === 'key.grant';
};

/** Whether entries hold any key entry, so a node with none needs no encryption key to replay them. */
export const hasKeyEntries = (entries: Iterable<RawEntry>) => [...entries].some((e) => isKeyKind(e.payload));

/**
 * The keyring of member `me`: the wraps addressed to it in every key.epoch and key.grant entry,
 * unwrapped with its X25519 private key. A grant's epoch is the epoch of the key.epoch it names.
 * Replay decides which of these entries are valid; this only collects what they hold. `cache`
 * keeps each entry's result by hash, since an entry never changes.
 */
export function buildKeyring(
  entries: Iterable<RawEntry>,
  me: Key,
  encPrivateKey: KeyObject,
  address: string,
  cache: Map<Hash, Unwrapped> = new Map(),
): Keyring {
  const list = [...entries];
  const epochOf = new Map<Hash, string>();
  for (const e of list) {
    const p = e.payload as any;
    if (p?.kind === 'key.epoch' && typeof p.body?.epoch === 'string') epochOf.set(e.hash, p.body.epoch);
  }
  const ring = new Keyring();
  for (const e of list) {
    if (!isKeyKind(e.payload)) continue;
    let got = cache.get(e.hash);
    if (got === undefined) {
      const p = e.payload as any;
      const epoch = p.kind === 'key.epoch' ? epochOf.get(e.hash) : epochOf.get(p.refs?.epoch);
      // A grant whose epoch entry this node doesn't hold yet: try again on a later replay.
      if (epoch === undefined) continue;
      const wrap = p.body?.wraps?.[me];
      const key = typeof wrap === 'string' ? unwrapKey(wrap, encPrivateKey, { address, epoch, member: me }) : null;
      got = key ? { epoch, key } : null;
      cache.set(e.hash, got);
    }
    if (got) ring.add(got.epoch, got.key, e.hash);
  }
  return ring;
}

/** The key entries whose wraps count for an epoch: its key.epoch and its valid grants. */
export const sourcesOf = (e: EpochInfo): Set<Hash> => new Set([e.hash, ...e.grants]);

/** Replay's `open`: try each key this node holds for the epoch, from the key entries Replay counts. */
export function opener(keyring: Keyring, address: string): Opener {
  return (env, epoch, sealed, from) => {
    const keys = keyring.candidates(epoch, from);
    if (keys.length === 0) return null;
    const aad = entryAad(address, env, epoch);
    for (const k of keys) {
      const body = openBody(k, aad, sealed);
      if (body) return body;
    }
    return false;
  };
}

// ---- epochs --------------------------------------------------------------------------------------

/** The entries `from` reach through `next` links, `from` included. */
function reach(next: ReadonlyMap<Hash, Hash[]>, from: Hash[]): Set<Hash> {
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

/** The current epochs: valid epochs that no other valid epoch has in its causal past. Concurrent epochs are all current. */
export function currentEpochs(st: ColonyState, graph: LogGraph): EpochInfo[] {
  const epochs = [...st.epochs.values()];
  const past = reach(
    graph.next,
    epochs.flatMap((e) => graph.next.get(e.hash) ?? []),
  );
  return epochs.filter((e) => !past.has(e.hash));
}

const wrapsRemoved = (st: ColonyState, e: EpochInfo) =>
  [...e.wraps].some((k) => st.members.get(k)?.state === 'removed');

/**
 * The epoch this node seals under: among the current epochs it holds a key for that wrap no
 * removed member, the latest in log order. Null when there is none.
 */
export function writeEpoch(st: ColonyState, graph: LogGraph, keyring: Keyring): { epoch: string; key: Buffer } | null {
  const order = new Map(st.entries.map((e, i) => [e.hash, i]));
  const usable = currentEpochs(st, graph)
    .filter((e) => !wrapsRemoved(st, e))
    .sort((a, b) => (order.get(b.hash) ?? 0) - (order.get(a.hash) ?? 0));
  for (const e of usable) {
    const key = keyring.candidates(e.id, sourcesOf(e))[0];
    if (key) return { epoch: e.id, key };
  }
  return null;
}

/** The payload to append for a checked envelope: sealed under the write epoch when the colony seals it, else the envelope. */
export function sealPayload(
  env: Envelope,
  st: ColonyState,
  graph: LogGraph,
  keyring: Keyring,
  address: string,
): unknown {
  if (!mustSeal(st, env)) return env;
  const w = writeEpoch(st, graph, keyring);
  if (!w) throw noContentKey();
  return sealEnvelope(env, w.epoch, w.key, address);
}

const noContentKey = () =>
  new BitbreakError(
    'no_content_key',
    "this node holds no content key it may write under yet: a keyholder's node must grant it one, or rotate the key after a removal",
    { rule: 'no-content-key' },
  );

/** What node.ts gives the block functions: seal under the write epoch, open by the epoch a block names. */
export interface BlockCipher {
  seal(bytes: Uint8Array): Uint8Array;
  open(bytes: Uint8Array): Uint8Array;
}

/** The block cipher of a private colony, over the state, graph and keyring of one replay. */
export function blockCipher(st: ColonyState, graph: LogGraph, keyring: Keyring, address: string): BlockCipher {
  return {
    seal(bytes) {
      const w = writeEpoch(st, graph, keyring);
      if (!w) throw noContentKey();
      return sealBlock(w.key, address, w.epoch, bytes);
    },
    open(bytes) {
      const epoch = blockEpoch(bytes);
      if (epoch === null)
        throw new BitbreakError('bad_request', "the block isn't sealed, and every block of a private colony is", {
          rule: 'must-be-sealed',
        });
      const e = st.epochs.get(epoch);
      const keys = e ? keyring.candidates(epoch, sourcesOf(e)) : [];
      if (keys.length === 0)
        throw new BitbreakError(
          'no_content_key',
          'this node holds no content key for the epoch the block is sealed under',
          {
            rule: 'no-content-key',
            details: { epoch },
          },
        );
      for (const k of keys) {
        const plain = openBlock(k, address, bytes);
        if (plain) return plain;
      }
      throw new BitbreakError('bad_request', "the block doesn't open with the epoch's key", { rule: 'unopenable' });
    },
  };
}

// ---- keyholder duties ---------------------------------------------------------------------------

function wrapsFor(key: Uint8Array, epoch: string, members: Array<{ key: Key; enc: string }>, address: string) {
  return Object.fromEntries(members.map((m) => [m.key, wrapKey(key, m.enc, { address, epoch, member: m.key })]));
}

/**
 * What keyholder `me` must write now, as drafts, given the keys it holds: the first epoch, for
 * every admitted key and member, when there is none; one new epoch without removed members when a
 * current epoch wraps a removed member; and for every epoch it holds, a grant to each admitted key
 * or member it doesn't wrap, which gives new members every earlier epoch. Nothing when `me` isn't
 * an active keyholder of an open private colony.
 */
export function keyDuties(st: ColonyState, graph: LogGraph, me: Key, keyring: Keyring, address: string): Draft[] {
  if (!st.genesis?.private || (st.colony !== 'founding' && st.colony !== 'active')) return [];
  if (!isActiveMember(st, me) || !resolveSet(st, st.rules.keys, st.rules).includes(me)) return [];
  const recipients = [...st.members.values()]
    .filter((m) => m.state === 'admitted' || m.state === 'member')
    .map((m) => ({ key: m.key, enc: m.enc }));
  const drafts: Draft[] = [];
  const epochs = [...st.epochs.values()];
  if (epochs.length === 0 || currentEpochs(st, graph).some((e) => wrapsRemoved(st, e))) {
    // Members past the first 1000 get grants on the next pass.
    const { epoch, key } = newEpoch();
    drafts.push({
      kind: 'key.epoch',
      body: { epoch, wraps: wrapsFor(key, epoch, recipients.slice(0, MAX_WRAPS), address) },
    });
  }
  for (const e of epochs) {
    const key = keyring.candidates(e.id, sourcesOf(e))[0];
    if (!key) continue;
    const missing = recipients.filter((m) => !e.wraps.has(m.key));
    for (let i = 0; i < missing.length; i += MAX_WRAPS)
      drafts.push({
        kind: 'key.grant',
        refs: { epoch: e.hash },
        body: { wraps: wrapsFor(key, e.id, missing.slice(i, i + MAX_WRAPS), address) },
      });
  }
  return drafts;
}
