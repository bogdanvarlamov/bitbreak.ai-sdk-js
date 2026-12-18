// Risk test 2 for 0.4 (02-scheme.md section 11): does a libp2p connection gater on the main host
// keep bitswap, gossipsub and OrbitDB's head exchange away from non-members, also over relayed
// connections? Can a second libp2p host, the admission endpoint, run in the same process as Helia?
//
// Hosts, all in this process on loopback:
//   A  member, main host: Helia and OrbitDB as the SDK builds them (network.ts), without pnet, with
//      a connection gater that lets through only the peer ids in its `allowed` set
//   A2 A's admission endpoint: a second, plain libp2p host with its own peer id, serving only
//      /bitbreak/admit/0.4.0
//   B  member: Helia and OrbitDB, gated the same way
//   C  non-member: Helia and OrbitDB, no gater
//   R  circuit relay v2 server: Helia with no default limits, no gater; A allows it so that it can
//      hold a reservation there
//
// Run: npx tsx packages/sdk/experiments/gating.ts
import path from 'node:path';
import { libp2pDefaults } from '@helia/libp2p';
import { circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { gossipsub } from '@libp2p/gossipsub';
import { noise } from '@libp2p/noise';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { createOrbitDB, IPFSAccessController } from '@orbitdb/core';
import { LevelBlockstore } from 'blockstore-level';
import { createHelia } from 'helia';
import { createLibp2p } from 'libp2p';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { tmpDir } from '../test/colony.js';

const ADMIT = '/bitbreak/admit/0.4.0';

interface Host {
  name: string;
  ipfs: any;
  orbitdb: any;
  blockstore: any;
  allowed: Set<string> | null;
  denied: string[];
}

/** Helia and OrbitDB as network.ts builds them for a private colony, but gated by peer id instead of pnet. */
async function heliaHost(name: string, opts: { gated: boolean; relayServer?: boolean }): Promise<Host> {
  const dir = tmpDir(`risk-gate-${name}`);
  const blockstore = new LevelBlockstore(path.join(dir, 'blocks'));
  await blockstore.open();
  const privateKey = await generateKeyPair('Ed25519');
  const libp2p: any = libp2pDefaults({ privateKey });
  libp2p.services.pubsub = gossipsub({ allowPublishToZeroTopicPeers: true });
  libp2p.addresses.listen = ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws', '/p2p-circuit'];
  libp2p.peerDiscovery = [];
  delete libp2p.services.delegatedPeerRouting;
  delete libp2p.services.delegatedContentRouting;
  if (opts.relayServer)
    libp2p.services.relay = circuitRelayServer({ reservations: { applyDefaultLimit: false, maxReservations: 64 } });
  const host: Host = {
    name,
    ipfs: null,
    orbitdb: null,
    blockstore,
    allowed: opts.gated ? new Set() : null,
    denied: [],
  };
  if (opts.gated) {
    const deny = (where: string) => async (peer: any) => {
      const no = !host.allowed!.has(peer.toString());
      if (no) host.denied.push(`${where}:${peer.toString().slice(-6)}`);
      return no;
    };
    libp2p.connectionGater = {
      denyDialPeer: deny('dial'),
      denyInboundEncryptedConnection: deny('inbound'),
      denyOutboundEncryptedConnection: deny('outbound'),
    };
  }
  host.ipfs = createHelia({ libp2p, blockstore, http: { delegatedRouters: [], recursiveGateways: [] } } as any);
  await host.ipfs.start();
  host.orbitdb = await createOrbitDB({ ipfs: host.ipfs, directory: path.join(dir, 'orbitdb') });
  return host;
}

/** The admission endpoint: a second libp2p host, no Helia, one protocol, one request per connection. */
async function admissionHost(onRequest: (req: any, peer: string) => any) {
  const node = await createLibp2p({
    privateKey: await generateKeyPair('Ed25519'),
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
  });
  await node.handle(
    ADMIT,
    async (stream: any, connection: any) => {
      const req = JSON.parse(new TextDecoder().decode(await readAll(stream)));
      stream.send(new TextEncoder().encode(JSON.stringify(onRequest(req, connection.remotePeer.toString()))));
      await stream.close();
      await connection.close();
    },
    { maxInboundStreams: 1 },
  );
  await node.start();
  return node;
}

async function readAll(stream: any): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const c of stream) chunks.push(c.subarray());
  return Buffer.concat(chunks);
}

async function collect(data: any): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const chunks: Uint8Array[] = [];
  for await (const c of data) chunks.push(c);
  return Buffer.concat(chunks);
}

const id = (h: Host) => h.ipfs.libp2p.peerId.toString();
const addrs = (h: { getMultiaddrs(): any[] }) => h.getMultiaddrs().map((a: any) => a.toString());
const tcpAddr = (h: Host) =>
  addrs(h.ipfs.libp2p).find((a) => a.includes('/tcp/') && !a.includes('/ws') && !a.includes('circuit'))!;
const connectedTo = (h: Host, other: Host) =>
  h.ipfs.libp2p.getConnections().filter((c: any) => c.remotePeer.toString() === id(other));

async function tryDial(from: Host, to: string | string[]) {
  try {
    const conn = await from.ipfs.libp2p.dial(Array.isArray(to) ? to.map((a) => multiaddr(a)) : multiaddr(to), {
      signal: AbortSignal.timeout(8000),
    });
    // A gated peer may close a connection right after the upgrade; give it a moment.
    await sleep(500);
    return { ok: conn.status === 'open', status: conn.status, limited: conn.limits != null };
  } catch (err: any) {
    return { ok: false, error: `${err.name}: ${err.message}`.slice(0, 160) };
  }
}

async function tryOpenLog(h: Host, address: string, ms = 8000) {
  try {
    const db = await h.orbitdb.open(address, { signal: AbortSignal.timeout(ms) });
    await sleep(3000);
    const n = (await db.all()).length;
    await db.close();
    return { opened: true, entries: n };
  } catch (err: any) {
    return { opened: false, error: err.name };
  }
}

async function tryGetBlock(h: Host, cid: CID, ms = 8000) {
  try {
    const bytes = await collect(await h.ipfs.blockstore.get(cid, { signal: AbortSignal.timeout(ms) }));
    return { got: true, bytes: bytes.length };
  } catch (err: any) {
    return { got: false, error: err.name };
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(fn: () => boolean | Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}

async function main() {
  const report: Record<string, any> = {};
  const A = await heliaHost('A', { gated: true });
  const B = await heliaHost('B', { gated: true });
  const C = await heliaHost('C', { gated: false });
  const R = await heliaHost('R', { gated: false, relayServer: true });
  const requests: string[] = [];
  const A2 = await admissionHost((req, peer) => {
    requests.push(peer);
    return { admitted: req.invitation === 'inv-1', peer };
  });
  try {
    // A and B know each other as members. A also lets the relay through, so it can reserve a slot.
    A.allowed!.add(id(B));
    B.allowed!.add(id(A));
    A.allowed!.add(id(R));

    // A's log and a block only A holds.
    const db = await A.orbitdb.open('risk-gate', {
      type: 'events',
      AccessController: IPFSAccessController({ write: ['*'] }),
    });
    for (let i = 0; i < 3; i++) await db.add({ kind: 'test', i });
    const bytes = new TextEncoder().encode('a block only A holds');
    const cid = CID.create(1, raw.code, await sha256.digest(bytes));
    await A.blockstore.put(cid, bytes);

    // A reserves a slot on R first; B, also a Helia node, runs a relay server too, and A would reserve there instead.
    await tryDial(A, tcpAddr(R));
    const haveRelayAddr = await until(
      () => addrs(A.ipfs.libp2p).some((a) => a.includes(`/p2p/${id(R)}/p2p-circuit`)),
      30000,
    );

    // 1. A member connects, opens the log and gets the block.
    report.memberDirect = { dial: await tryDial(B, tcpAddr(A)) };
    report.memberDirect.log = await tryOpenLog(B, db.address);
    report.memberDirect.block = await tryGetBlock(B, cid);

    // 2. A non-member dials A directly: refused after Noise, so no protocol runs.
    const pubsubSeen: string[] = [];
    C.ipfs.libp2p.services.pubsub.addEventListener('message', (e: any) => pubsubSeen.push(e.detail.topic));
    C.ipfs.libp2p.services.pubsub.subscribe(db.address);
    report.nonMemberDirect = { dial: await tryDial(C, tcpAddr(A)) };
    report.nonMemberDirect.dialWs = await tryDial(
      C,
      addrs(A.ipfs.libp2p).find((a) => a.includes('/ws'))!,
    );
    report.nonMemberDirect.log = await tryOpenLog(C, db.address);
    report.nonMemberDirect.block = await tryGetBlock(C, cid);
    await db.add({ kind: 'test', i: 'after C tried' });
    await sleep(1500);
    report.nonMemberDirect.pubsubMessagesOnLogTopic = pubsubSeen.filter((t) => t === db.address).length;
    report.nonMemberDirect.connectionsAtoC = connectedTo(A, C).length;
    // A doesn't dial C either, even when it learns C's address.
    await A.ipfs.libp2p.peerStore.merge(C.ipfs.libp2p.peerId, { multiaddrs: C.ipfs.libp2p.getMultiaddrs() });
    report.nonMemberDirect.aDialsC = await tryDial(A, `${tcpAddr(C)}`);

    // 3. The relay: A reserves a slot on R. A member and a non-member reach A through it.
    const relayed = `${tcpAddr(R)}/p2p-circuit/p2p/${id(A)}`;
    report.relayAddressesA = addrs(A.ipfs.libp2p)
      .filter((a) => a.includes('/p2p-circuit'))
      .map((a) => (a.includes(id(R)) ? 'via R' : a.includes(id(B)) ? 'via B' : 'other'));
    report.relay = { reservation: haveRelayAddr, relayedAddress: relayed?.replace(/12D3KooW\w+/g, '<id>') };
    const C2 = await heliaHost('C2', { gated: false });
    report.relay.nonMember = { dial: await tryDial(C2, relayed) };
    report.relay.nonMember.log = await tryOpenLog(C2, db.address);
    report.relay.nonMember.block = await tryGetBlock(C2, cid);
    const B2 = await heliaHost('B2', { gated: true });
    A.allowed!.add(id(B2));
    B2.allowed!.add(id(A));
    B2.allowed!.add(id(R));
    report.relay.member = { dial: await tryDial(B2, relayed) };
    report.relay.member.log = await tryOpenLog(B2, db.address);
    report.relay.member.gaterDecisionsOnB2 = B2.denied;
    report.relay.member.connections = connectedTo(B2, A).map((c: any) =>
      c.remoteAddr.toString().includes('p2p-circuit') ? 'relayed' : 'direct',
    );
    // The relay itself passed A's gater, so it reaches every protocol on A.
    report.relay.relayPeerItself = { log: await tryOpenLog(R, db.address), block: await tryGetBlock(R, cid) };

    // 4. The admission endpoint in the same process: C reaches it, A's main host still refuses C.
    const a2tcp = addrs(A2).find((a) => !a.includes('/ws'))!;
    const a2ws = addrs(A2).find((a) => a.includes('/ws'))!;
    const ask = async (via: string, invitation: string) => {
      const stream = await C.ipfs.libp2p.dialProtocol(multiaddr(via), ADMIT, { signal: AbortSignal.timeout(8000) });
      stream.send(new TextEncoder().encode(JSON.stringify({ invitation })));
      await stream.close();
      const reply = JSON.parse(new TextDecoder().decode(await readAll(stream)));
      await sleep(300);
      return {
        reply: { admitted: reply.admitted, peerIsC: reply.peer === id(C) },
        cStillConnected: C.ipfs.libp2p
          .getConnections()
          .some((c: any) => c.remotePeer.toString() === A2.peerId.toString()),
      };
    };
    report.admission = {
      peerIdsDiffer: A2.peerId.toString() !== id(A),
      overTcp: await ask(a2tcp, 'inv-1'),
      overWs: await ask(a2ws, 'inv-2'),
      mainHostStillRefusesC: (await tryDial(C, tcpAddr(A))).ok === false,
      otherProtocolOnAdmissionHost: await (async () => {
        try {
          await C.ipfs.libp2p.dialProtocol(multiaddr(a2tcp), '/orbitdb/heads' + db.address, {
            signal: AbortSignal.timeout(5000),
          });
          return 'opened';
        } catch (err: any) {
          return err.name;
        }
      })(),
    };
    // 5. C is admitted: A lets its peer id through. Then C is removed: A drops it and refuses it again.
    A.allowed!.add(id(C));
    C.ipfs.libp2p.services.pubsub.unsubscribe(db.address);
    report.admitted = { dial: await tryDial(C, tcpAddr(A)) };
    const cdb = await C.orbitdb.open(db.address, { signal: AbortSignal.timeout(8000) });
    await sleep(2000);
    report.admitted.entries = (await cdb.all()).length;
    A.allowed!.delete(id(C));
    await A.ipfs.libp2p.hangUp(C.ipfs.libp2p.peerId);
    await db.add({ kind: 'test', i: 'after removal' });
    await sleep(2000);
    report.removed = {
      connectionsAtoC: connectedTo(A, C).length,
      redial: await tryDial(C, tcpAddr(A)),
      entriesOnC: (await cdb.all()).length,
      entriesOnA: (await db.all()).length,
    };
    await cdb.close();
    report.gaterDecisionsOnA = A.denied;
    report.helia = { aStillServesB: (await tryGetBlock(B, cid)).got, admissionRequests: requests.length };
    await Promise.all([C2, B2].map(stop));
  } finally {
    await A2.stop();
    await Promise.all([A, B, C, R].map(stop));
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

async function stop(h: Host) {
  try {
    await h.orbitdb.stop();
  } catch {}
  try {
    await h.ipfs.stop();
  } catch {}
  try {
    await h.blockstore.close();
  } catch {}
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
