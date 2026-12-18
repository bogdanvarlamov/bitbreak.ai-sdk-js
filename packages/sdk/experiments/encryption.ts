// Risk test 3 for 0.4 (02-scheme.md section 11): can OrbitDB encrypt entry bodies while keeping
// envelopes (kind, signer, refs, and the bodies of member.* and key.* entries) readable to members?
//
// Three SDK peers (network.ts createPeer) in one private network on loopback: A writes, B holds no
// content key, B2 holds only epoch 0's key.
//
// Part 1: OrbitDB's own `data` encryption (0.3 also encrypts `replication`). A's cipher writes with
//   the current epoch's key and names the epoch in the ciphertext; B2's cipher knows only epoch 0.
// Part 2: no OrbitDB encryption. The SDK seals only the body of content entries with the epoch key,
//   with the rest of the envelope as AES-GCM additional data, and leaves member.* and key.* bodies in
//   the clear.
//
// Run: npx tsx packages/sdk/experiments/encryption.ts
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as dagCbor from '@ipld/dag-cbor';
import { IPFSAccessController } from '@orbitdb/core';
import { generateNetworkKey } from '../src/index.js';
import { startPeer, stopPeers, tcpAddress, type TestPeer } from '../test/peers.js';

type Keys = Map<number, Buffer>;

function aesEncrypt(key: Buffer, data: Uint8Array, aad?: Uint8Array) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const body = Buffer.concat([c.update(data), c.final()]);
  return new Uint8Array(Buffer.concat([iv, body, c.getAuthTag()]));
}

function aesDecrypt(key: Buffer, data: Uint8Array, aad?: Uint8Array) {
  const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  if (aad) d.setAAD(aad);
  d.setAuthTag(data.subarray(data.length - 16));
  return new Uint8Array(Buffer.concat([d.update(data.subarray(12, data.length - 16)), d.final()]));
}

/** An OrbitDB cipher that writes under the current epoch and reads any epoch it has the key of. */
function epochCipher(keys: Keys, current: { epoch: number }) {
  return {
    encrypt: async (data: Uint8Array) => {
      const ct = aesEncrypt(keys.get(current.epoch)!, data);
      return new Uint8Array([current.epoch, ...ct]);
    },
    decrypt: async (data: Uint8Array) => {
      const key = keys.get(data[0]);
      if (!key) throw new Error(`no key for epoch ${data[0]}`);
      return aesDecrypt(key, data.subarray(1));
    },
  };
}

const env = (kind: string, body: Record<string, unknown>, refs: Record<string, unknown> = {}) => ({
  v: 1,
  kind,
  refs,
  body,
  ts: Date.now(),
});

const clearKinds = (kind: string) => kind.startsWith('member.') || kind.startsWith('key.') || kind === 'genesis';

/** Part 2's SDK-level sealing: the body becomes { epoch, ct }, bound to the rest of the envelope. */
function seal(e: any, epoch: number, keys: Keys) {
  if (clearKinds(e.kind)) return e;
  const { body, ...rest } = e;
  const aad = dagCbor.encode({ ...rest, epoch });
  return { ...rest, body: { epoch, ct: aesEncrypt(keys.get(epoch)!, dagCbor.encode(body), aad) } };
}

function open(e: any, keys: Keys): { readable: boolean; body?: unknown } {
  if (clearKinds(e.kind)) return { readable: true, body: e.body };
  const { body, ...rest } = e;
  const key = keys.get(body.epoch);
  if (!key) return { readable: false };
  try {
    return {
      readable: true,
      body: dagCbor.decode(aesDecrypt(key, body.ct, dagCbor.encode({ ...rest, epoch: body.epoch }))),
    };
  } catch {
    return { readable: false };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
}

async function openDb(p: TestPeer, nameOrAddress: string, encryption?: object, create = false) {
  const db = await p.peer.orbitdb.open(nameOrAddress, {
    ...(create ? { type: 'events', AccessController: IPFSAccessController({ write: ['*'] }) } : {}),
    ...(encryption ? { encryption } : {}),
    signal: AbortSignal.timeout(20000),
  });
  const errors: string[] = [];
  db.events.on('error', (err: any) => errors.push(String(err?.message ?? err)));
  return { db, errors };
}

async function main() {
  const networkKey = await generateNetworkKey();
  const A = await startPeer('risk-enc-a', { networkKey });
  const B = await startPeer('risk-enc-b', { networkKey, bootstrap: [tcpAddress(A)] });
  const B2 = await startPeer('risk-enc-b2', { networkKey, bootstrap: [tcpAddress(A)] });
  const report: Record<string, any> = {};
  const k0 = randomBytes(32);
  const k1 = randomBytes(32);
  try {
    // ---- Part 1: OrbitDB data encryption ------------------------------------------------------------
    const current = { epoch: 0 };
    const aKeys: Keys = new Map([
      [0, k0],
      [1, k1],
    ]);
    const a = await openDb(A, 'risk-enc-orbitdb', { data: epochCipher(aKeys, current) }, true);
    const b = await openDb(B, a.db.address);
    const b2 = await openDb(B2, a.db.address, { data: epochCipher(new Map([[0, k0]]), { epoch: 0 }) });
    const m0 = await a.db.add(env('member.admit', { member: 'K-new', peer: '12D3…' }));
    await a.db.add(env('task.post', { instructions: 'secret 0' }));
    await waitFor(async () => (await b2.db.all()).length === 2 && (await b.db.all()).length === 2, 20000);
    current.epoch = 1;
    await a.db.add(env('task.post', { instructions: 'secret 1' }));
    await a.db.add(env('member.remove', { member: 'K-old' }));
    const last = await a.db.add(env('task.post', { instructions: 'secret 2' }));
    await waitFor(async () => (await b.db.all()).length === 5, 20000);
    await sleep(4000);

    const rawEntry = dagCbor.decode(await a.db.log.storage.get(m0)) as Record<string, any>;
    const bAll = await b.db.all();
    report.part1 = {
      storedEntryFields: Object.fromEntries(
        Object.entries(rawEntry).map(([k, v]) => [k, v instanceof Uint8Array ? `bytes(${v.length})` : typeof v]),
      ),
      noKey: {
        entriesHeld: bAll.length,
        payloadsAreOpaqueBytes: bAll.every((e: any) => e.value === undefined),
        kindsReadable: bAll.filter((e: any) => typeof e.value?.kind === 'string').length,
      },
      epoch0KeyOnly: {
        entriesHeld: (await b2.db.all()).length,
        kinds: (await b2.db.all()).map((e: any) => e.value.kind),
        heldTheLastEntry: await b2.db.log.has(last),
        errors: [...new Set(b2.errors)].slice(0, 3),
      },
    };
    // The raw view without a cipher: what OrbitDB gives an SDK replay on B.
    const rawOnB = await b.db.log.values();
    report.part1.noKey.payloadTypeOnB = rawOnB.map((e: any) =>
      e.payload instanceof Uint8Array ? 'bytes' : typeof e.payload,
    );
    for (const x of [a, b, b2]) await x.db.close();

    // ---- Part 2: SDK-level body encryption, no OrbitDB encryption ------------------------------------
    const s = await openDb(A, 'risk-enc-sdk', undefined, true);
    const sb = await openDb(B, s.db.address);
    const sb2 = await openDb(B2, s.db.address);
    const write = (e: any, epoch: number) => s.db.add(seal(e, epoch, aKeys));
    await write(env('member.admit', { member: 'K-new', peer: '12D3…' }), 0);
    await write(env('task.post', { instructions: 'secret 0' }), 0);
    await write(env('task.post', { instructions: 'secret 1' }), 1);
    await write(env('member.remove', { member: 'K-old' }), 1);
    const last2 = await write(env('task.post', { instructions: 'secret 2' }), 1);
    await waitFor(async () => (await sb.db.log.has(last2)) && (await sb2.db.log.has(last2)), 20000);
    await sleep(1000);
    const view = async (db: any, keys: Keys) =>
      (await db.all()).map((e: any) => {
        const o = open(e.value, keys);
        return `${e.value.kind}${clearKinds(e.value.kind) ? '' : `@e${e.value.body.epoch}`}:${o.readable ? JSON.stringify(o.body) : 'sealed'}`;
      });
    const sbKeys: Keys = new Map();
    report.part2 = {
      noKey: { entriesHeld: (await sb.db.all()).length, view: await view(sb.db, sbKeys), errors: sb.errors.length },
      epoch0KeyOnly: {
        entriesHeld: (await sb2.db.all()).length,
        view: await view(sb2.db, new Map([[0, k0]])),
        heldTheLastEntry: await sb2.db.log.has(last2),
        errors: sb2.errors.length,
      },
    };
    // A key grant reaches B later: B reads everything it already holds.
    sbKeys.set(0, k0);
    sbKeys.set(1, k1);
    report.part2.afterGrant = await view(sb.db, sbKeys);
    // A sealed body moved under another envelope, or changed, doesn't open.
    const t1 = (await s.db.all()).find((e: any) => e.value.kind === 'task.post' && e.value.body.epoch === 1).value;
    const moved = { ...t1, kind: 'task.claim', refs: { task: 'zdpuOther' } };
    const flipped = {
      ...t1,
      body: { ...t1.body, ct: Uint8Array.from(t1.body.ct, (x: number, i: number) => (i === 20 ? x ^ 1 : x)) },
    };
    report.part2.tamper = {
      original: open(t1, aKeys).readable,
      movedToAnotherEnvelope: open(moved, aKeys).readable,
      changedCiphertext: open(flipped, aKeys).readable,
    };
    for (const x of [s, sb, sb2]) await x.db.close();
  } finally {
    await stopPeers(A, B, B2);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
