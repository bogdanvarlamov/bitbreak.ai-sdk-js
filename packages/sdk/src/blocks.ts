// Raw block storage for result records and artifacts.
//
// Helia has no block API: blocks go through `ipfs.blockstore`, and `ipfs.pins.add()` is an async
// generator that does nothing until drained. When the group has a password, bytes are encrypted
// before they become a block. OrbitDB only encrypts its own log entries, and bitswap serves any
// block to any connected peer that asks for its CID.
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';

// Shared with the PoC so either can read the other's encrypted blocks.
const MAGIC = 'poc-enc-v1:';
const MAGIC_BYTES = new TextEncoder().encode(MAGIC);

let cachedCipher: { password: string; enc: any } | null = null;
async function cipherFor(password?: string) {
  if (!password) return null;
  if (cachedCipher?.password !== password) {
    const { default: SimpleEncryption } = await import('@orbitdb/simple-encryption');
    cachedCipher = { password, enc: await SimpleEncryption({ password }) };
  }
  return cachedCipher.enc;
}

// interface-blockstore v7 (Helia 6) returns a generator of chunks from get(); older stores return bytes.
async function collect(data: any): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const chunks: Uint8Array[] = [];
  for await (const c of data) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

const toCid = (cid: string | CID) => (typeof cid === 'string' ? CID.parse(cid) : cid);

export interface BlockOptions {
  password?: string;
  timeoutMs?: number;
}

export async function putBytes(
  ipfs: any,
  bytes: Uint8Array | string,
  { password }: BlockOptions = {},
): Promise<string> {
  let data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const enc = await cipherFor(password);
  if (enc) {
    const sealed: Uint8Array = await enc.encrypt(data);
    const joined = new Uint8Array(MAGIC_BYTES.length + sealed.length);
    joined.set(MAGIC_BYTES, 0);
    joined.set(sealed, MAGIC_BYTES.length);
    data = joined;
  }
  const cid = CID.create(1, raw.code, await sha256.digest(data));
  await ipfs.blockstore.put(cid, data);
  return cid.toString();
}

export async function getBytes(
  ipfs: any,
  cid: string,
  { password, timeoutMs = 15000 }: BlockOptions = {},
): Promise<Uint8Array> {
  // blockstore.get fetches from peers over bitswap when the block is not local. Without a signal
  // it waits forever for a block nobody has.
  const data = await ipfs.blockstore.get(toCid(cid), { signal: AbortSignal.timeout(timeoutMs) });
  const bytes = await collect(data);
  const head = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (head !== MAGIC) return bytes;
  const enc = await cipherFor(password);
  if (!enc) throw new Error('block is encrypted and this node has no group password');
  return enc.decrypt(bytes.subarray(MAGIC.length));
}

export async function putRecord(ipfs: any, obj: unknown, opts?: BlockOptions) {
  return putBytes(ipfs, new TextEncoder().encode(JSON.stringify(obj)), opts);
}

export async function getRecord<T = any>(ipfs: any, cid: string, opts?: BlockOptions): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await getBytes(ipfs, cid, opts)));
}

/** Pin a block, fetching it first if needed. Returns true when it is pinned. */
export async function pin(ipfs: any, cid: string): Promise<boolean> {
  const c = toCid(cid);
  if (await ipfs.pins.isPinned(c)) return true;
  for await (const _ of ipfs.pins.add(c)) {
    // Draining the generator is what performs the pin.
  }
  return true;
}
