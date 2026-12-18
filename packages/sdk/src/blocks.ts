// Raw block storage for result records and artifacts.
//
// Helia has no block API: blocks go through `ipfs.blockstore`, and `ipfs.pins.add()` is an async
// generator that does nothing until drained. Bitswap serves any block to any connected peer that
// asks for its CID, so in a private colony only members' nodes, which the connection gate lets in,
// can fetch blocks. A private colony's blocks are also sealed under its content keys (D21): the
// CID names the sealed bytes, and only nodes that hold the epoch's key read them.
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import type { BlockCipher } from './content.js';
import { BitbreakError } from './errors.js';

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

function toCid(cid: string | CID): CID {
  if (typeof cid !== 'string') return cid;
  try {
    return CID.parse(cid);
  } catch (err) {
    throw new BitbreakError('bad_request', `"${cid}" is not a CID`, { rule: 'invalid-cid', cause: err });
  }
}

// Helia reports a block no reachable node sent in time with one of these.
const NOT_FOUND = new Set(['AbortError', 'TimeoutError', 'LoadBlockFailedError', 'BlockNotFoundWhileOfflineError']);

/** Whether bytes are the block a CID names. Only SHA-256 CIDs, which every BitBreak block has, can be checked. */
async function matchesCid(c: CID, bytes: Uint8Array): Promise<boolean> {
  if (c.multihash.code !== sha256.code)
    throw new BitbreakError('bad_request', `${c} is not hashed with SHA-256, so its bytes can't be checked`, {
      rule: 'invalid-cid',
    });
  return Buffer.from((await sha256.digest(bytes)).digest).equals(Buffer.from(c.multihash.digest));
}

/**
 * A block's bytes, from this node's storage or another node's, checked against the CID. Bytes that
 * don't match are discarded and fetched again, so the fetch goes on with other nodes (14.3).
 */
async function getChecked(ipfs: any, c: CID, signal: AbortSignal): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    let bytes: Uint8Array;
    try {
      bytes = await collect(await ipfs.blockstore.get(c, { signal }));
    } catch (err: any) {
      if (NOT_FOUND.has(err?.name) || signal.aborted)
        throw new BitbreakError('block_not_found', `no reachable node sent the block ${c} in time`, {
          rule: 'block-not-found',
          cause: err,
        });
      throw err;
    }
    if (await matchesCid(c, bytes)) return bytes;
    await ipfs.blockstore.delete(c).catch(() => {});
    if (attempt >= 2)
      throw new BitbreakError('block_not_found', `no reachable node sent bytes that match ${c}`, {
        rule: 'block-not-found',
      });
  }
}

export interface BlockOptions {
  timeoutMs?: number;
  /** A private colony's: seals what is put, and opens what is fetched. */
  cipher?: BlockCipher;
}

export async function putBytes(ipfs: any, bytes: Uint8Array | string, { cipher }: BlockOptions = {}): Promise<string> {
  const plain = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const data = cipher ? cipher.seal(plain) : plain;
  const cid = CID.create(1, raw.code, await sha256.digest(data));
  await ipfs.blockstore.put(cid, data);
  return cid.toString();
}

export async function getBytes(
  ipfs: any,
  cid: string,
  { timeoutMs = 15000, cipher }: BlockOptions = {},
): Promise<Uint8Array> {
  // blockstore.get fetches from peers over bitswap when the block is not local. Without a signal
  // it waits forever for a block nobody has.
  const bytes = await getChecked(ipfs, toCid(cid), AbortSignal.timeout(timeoutMs));
  return cipher ? cipher.open(bytes) : bytes;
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
