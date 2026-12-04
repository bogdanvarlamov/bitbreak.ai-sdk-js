// Helia (IPFS) + libp2p + OrbitDB setup. Ported from the PoC's lib/node.js.
import fs from 'node:fs';
import path from 'node:path';
import { libp2pDefaults } from '@helia/libp2p';
import { gossipsub } from '@libp2p/gossipsub';
import { mdns } from '@libp2p/mdns';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { createOrbitDB, IPFSAccessController, OrbitDBAccessController } from '@orbitdb/core';
import { LevelBlockstore } from 'blockstore-level';
import { createHelia } from 'helia';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import type { Logger, ResolvedOptions } from './options.js';

export interface PeerConfig {
  dataDir: string;
  network: ResolvedOptions['network'];
  logger: Logger;
}

/** One networking and storage stack. It can hold several group logs at once. */
export interface Peer {
  ipfs: any;
  orbitdb: any;
  config: PeerConfig;
  timers: NodeJS.Timeout[];
  blockstore: any;
}

export interface GroupDbConfig {
  group: string;
  writeAccess: 'admin' | 'open';
  admins: string[];
  dbAddress?: string;
  encryptionPassword?: string;
}

// libp2p generates an ephemeral key when none is supplied, so the peer id would change on every
// restart. Persist one Ed25519 key per data dir.
async function loadOrCreateIdentity(dataDir: string, logger: Logger) {
  const keyPath = path.join(dataDir, 'peer-id.priv');
  try {
    if (fs.existsSync(keyPath)) return privateKeyFromProtobuf(fs.readFileSync(keyPath));
  } catch (err: any) {
    logger.warn(`unreadable identity ${keyPath} (${err.message}); generating a new key`);
  }
  const key = await generateKeyPair('Ed25519');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyPath, privateKeyToProtobuf(key), { mode: 0o600 });
  } catch (err: any) {
    logger.warn(`could not persist identity (${err.message}); peer id will change on restart`);
  }
  return key;
}

export async function createPeer(config: PeerConfig): Promise<Peer> {
  const { network: net, logger } = config;
  fs.mkdirSync(config.dataDir, { recursive: true });
  const blockstore = new LevelBlockstore(path.join(config.dataDir, 'blocks'));
  // Open it here so a held LevelDB lock (another process on this data dir) fails loudly.
  await blockstore.open();
  const privateKey = await loadOrCreateIdentity(config.dataDir, logger);

  // Amend Helia's own defaults. createHelia merges libp2p options shallowly, so a hand-written
  // subset would silently drop services that other default components require.
  const libp2p: any = libp2pDefaults({ privateKey });
  libp2p.services.pubsub = gossipsub({ allowPublishToZeroTopicPeers: true });
  libp2p.addresses.listen = [
    `/ip4/${net.listenHost}/tcp/${net.tcpPort}`,
    `/ip4/${net.listenHost}/tcp/${net.wsPort}/ws`,
  ];

  const isPrivate = net.mode === 'private' || Boolean(net.swarmKey);
  if (isPrivate) libp2p.peerDiscovery = net.mdns ? [mdns()] : [];
  else if (!net.mdns) libp2p.peerDiscovery = libp2p.peerDiscovery.slice(1); // defaults are [mdns(), bootstrap(public)]

  if (net.swarmKey) {
    const { preSharedKey } = await import('@libp2p/pnet');
    const psk = new TextEncoder().encode(`/key/swarm/psk/1.0.0/\n/base16/\n${net.swarmKey.toLowerCase()}`);
    libp2p.connectionProtector = preSharedKey({ psk });
  }
  // A private group must not reach the public internet. Helia's defaults would ask public
  // delegated-routing services (HTTP) for content and peers, and fetch blocks from public HTTPS
  // gateways alongside bitswap. Besides leaking which CIDs this node wants, those idle HTTP sockets
  // made Node 26's fetch throw uncaught "socket idle timeout" errors. Bitswap with group peers is
  // all a private node needs. With no delegated routers and no gateways, Helia's HTTP layer has
  // nowhere to send a request.
  if (isPrivate) {
    delete libp2p.services.delegatedPeerRouting;
    delete libp2p.services.delegatedContentRouting;
  }
  const http = isPrivate ? { delegatedRouters: [], recursiveGateways: [] } : undefined;

  let ipfs: any;
  try {
    // Since Helia 7, createHelia returns a node that has not started yet.
    ipfs = createHelia({ libp2p, blockstore, http } as any);
    await ipfs.start();
  } catch (e) {
    await ipfs?.stop().catch(() => {});
    await blockstore.close().catch(() => {});
    throw e;
  }
  try {
    return await finishPeer(ipfs, blockstore, config);
  } catch (e) {
    // A half-started peer keeps sockets and the LevelDB lock open, so clean up before rethrowing.
    await ipfs.stop().catch(() => {});
    await blockstore.close().catch(() => {});
    throw e;
  }
}

async function finishPeer(ipfs: any, blockstore: any, config: PeerConfig): Promise<Peer> {
  const { network: net, logger } = config;
  for (const addr of net.bootstrap) {
    try {
      await ipfs.libp2p.dial(multiaddr(addr));
      logger.info(`🔗 dialed bootstrap peer ${addr}`);
    } catch (err: any) {
      logger.warn(`could not dial bootstrap peer ${addr}: ${err.message}`);
    }
  }

  // Keep OrbitDB's keystore, heads and index inside the data dir, and give it a stable id so the
  // write identity (and any grant to it) survives a restart.
  const orbitdb = await createOrbitDB({
    ipfs,
    id: ipfs.libp2p.peerId.toString(),
    directory: path.join(config.dataDir, 'orbitdb'),
  });
  return { ipfs, orbitdb, config, timers: [], blockstore };
}

/** Open one group's log. Starts DHT rendezvous for public groups. */
export async function openGroupDb(peer: Peer, g: GroupDbConfig): Promise<any> {
  const { orbitdb, config } = peer;
  if (!['admin', 'open'].includes(g.writeAccess))
    throw new Error(`write access must be "admin" or "open", not "${g.writeAccess}"`);
  const byAddress = Boolean(g.dbAddress);
  const target = g.dbAddress || `queue-${g.group}`;
  const openOptions: any = {};
  if (g.encryptionPassword) {
    const { default: SimpleEncryption } = await import('@orbitdb/simple-encryption');
    openOptions.encryption = {
      data: await SimpleEncryption({ password: g.encryptionPassword }),
      replication: await SimpleEncryption({ password: g.encryptionPassword }),
    };
  }
  // Opening by name: the access controller is part of the address. Opening by address: the
  // group's own controller is loaded from its manifest and these options are ignored.
  if (!byAddress) {
    if (g.writeAccess === 'open') openOptions.AccessController = IPFSAccessController({ write: ['*'] });
    else
      openOptions.AccessController = OrbitDBAccessController({
        write: g.admins?.length ? g.admins : [orbitdb.identity.id],
      });
  }
  const db = await orbitdb.open(target, openOptions);
  watchSyncErrors(db, g.group, config.logger);
  const net = config.network;
  if (net.mode !== 'private' && !net.swarmKey && net.rendezvousMs > 0) startRendezvous(peer, db);
  return db;
}

/**
 * OrbitDB reports sync failures as 'error' events on the database, and an EventEmitter with no
 * 'error' listener throws, which crashes the process. Known cause: OrbitDB 4 sends a joining peer
 * its heads as separate writes on one stream and decodes each received chunk as one entry, so
 * when TCP merges two heads into one chunk the decode fails ("CBOR decode error"). Nothing is
 * lost for good: the node re-announces its heads every 15 s (announceHeads), which heals the sync.
 * So log these instead of crashing: the first one as a warning, the rest at debug level.
 */
function watchSyncErrors(db: any, group: string, logger: Logger) {
  let count = 0;
  db.events.on('error', (err: any) => {
    count++;
    const msg = `sync error in group ${group} (${count}): ${err?.message || err}; the next head announcement retries it`;
    if (count === 1) logger.warn(`⚠️  ${msg}`);
    else logger.debug?.(msg);
  });
}

export interface AccessInfo {
  mode: 'admin' | 'open' | 'fixed';
  me: string;
  admins: string[];
  writers: string[];
  isAdmin: boolean;
  canWrite: boolean;
}

export async function writeAccessInfo(db: any, orbitdb: any): Promise<AccessInfo> {
  const me = orbitdb.identity.id;
  const access = db.access;
  if (access.type === 'orbitdb') {
    const admins = new Set<string>(await access.get('admin'));
    const writers = new Set<string>(await access.get('write'));
    return {
      mode: 'admin',
      me,
      admins: [...admins],
      writers: [...writers],
      isAdmin: admins.has(me),
      canWrite: admins.has(me) || writers.has(me) || writers.has('*'),
    };
  }
  const write: string[] = access.write || [];
  return {
    mode: write.includes('*') ? 'open' : 'fixed',
    me,
    admins: [],
    writers: write,
    isAdmin: false,
    canWrite: write.includes('*') || write.includes(me),
  };
}

// Revocation is deliberately not offered: OrbitDBAccessController re-checks every entry against
// the current list, so revoking a writer who already wrote breaks sync for the whole group.
export async function grantWrite(db: any, identityId: string) {
  if (db.access.type !== 'orbitdb')
    throw new Error('this group has no admin-controlled access list (write access is open)');
  await db.access.grant('write', identityId);
}

// Public mode: members announce a provider record for a CID derived from the group's address and
// dial whoever else provides it. The prefix is shared with the PoC.
async function rendezvousCid(address: string) {
  return CID.create(1, raw.code, await sha256.digest(new TextEncoder().encode(`poc-queue/rendezvous/${address}`)));
}

function startRendezvous(peer: Peer, db: any) {
  const { ipfs, config } = peer;
  const ms = config.network.rendezvousMs;
  const self = ipfs.libp2p.peerId.toString();
  let running = false;
  const round = async () => {
    if (running) return;
    running = true;
    try {
      const cid = await rendezvousCid(db.address);
      ipfs.routing.provide(cid, { signal: AbortSignal.timeout(ms) }).catch(() => {});
      for await (const prov of ipfs.routing.findProviders(cid, { signal: AbortSignal.timeout(ms) })) {
        const id = prov.id.toString();
        if (id === self || ipfs.libp2p.getPeers().some((p: any) => p.toString() === id)) continue;
        try {
          await ipfs.libp2p.dial(prov.multiaddrs?.length ? prov.multiaddrs : prov.id, {
            signal: AbortSignal.timeout(10000),
          });
          config.logger.info(`🧭 rendezvous: connected to group peer ${id.slice(0, 6)}…${id.slice(-4)}`);
        } catch {
          try {
            await ipfs.libp2p.dial(prov.id, { signal: AbortSignal.timeout(10000) });
          } catch {}
        }
      }
    } catch {
      // Routing errors are expected while the DHT routing table fills.
    } finally {
      running = false;
    }
  };
  round();
  peer.timers.push(setInterval(round, ms));
}

/** Wait until a peer has joined and updates have gone quiet, bounded by maxMs. */
export async function waitForSync(db: any, { maxMs = 10000, quietMs = 1500 } = {}) {
  const start = Date.now();
  let joined = false;
  let last = Date.now();
  const onJoin = () => {
    joined = true;
    last = Date.now();
  };
  const onUpdate = () => {
    last = Date.now();
  };
  db.events.on('join', onJoin);
  db.events.on('update', onUpdate);
  try {
    while (Date.now() - start < maxMs) {
      if (joined && Date.now() - last >= quietMs) return { joined: true, ms: Date.now() - start };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { joined, ms: Date.now() - start, timedOut: true };
  } finally {
    db.events.off('join', onJoin);
    db.events.off('update', onUpdate);
  }
}

/**
 * Re-publish a log's current heads. OrbitDB sends heads when a peer joins and when an entry is
 * written; an entry written while the pubsub mesh is still forming can otherwise be missed until
 * the next write.
 */
export async function announceHeads(db: any) {
  try {
    for (const head of await db.log.heads()) await db.sync.add(head);
  } catch {}
}

/**
 * Dial bootstrap addresses this peer is not connected to. Called on a timer, because a peer that
 * starts before its bootstrap peer (common with Compose or a machine that boots later) would
 * otherwise never connect.
 */
export async function redialBootstrap(peer: Peer) {
  const libp2p = peer.ipfs.libp2p;
  const connected = new Set<string>(libp2p.getConnections().map((c: any) => c.remoteAddr.toString()));
  const peers = new Set(libp2p.getPeers().map((p: any) => p.toString()));
  for (const addr of peer.config.network.bootstrap) {
    const id = addr.split('/p2p/')[1];
    if ((id && peers.has(id)) || connected.has(addr)) continue;
    // An address without /p2p/<id>: skip it once we are connected to anyone at that host and port.
    if (!id && [...connected].some((a) => a.startsWith(addr))) continue;
    try {
      await libp2p.dial(multiaddr(addr), { signal: AbortSignal.timeout(5000) });
      peer.config.logger.info(`🔗 dialed bootstrap peer ${addr}`);
    } catch {}
  }
}

/** Dial a peer at the given addresses unless already connected. Never throws. */
export async function dialPeer(peer: Peer, peerId: string, addrs: string[], timeoutMs = 5000): Promise<boolean> {
  const libp2p = peer.ipfs.libp2p;
  if (libp2p.getPeers().some((p: any) => p.toString() === peerId)) return true;
  for (const a of addrs) {
    if (!a.endsWith(`/p2p/${peerId}`)) continue;
    try {
      await libp2p.dial(multiaddr(a), { signal: AbortSignal.timeout(timeoutMs) });
      return true;
    } catch {}
  }
  return false;
}

export function addressesOf(peer: Peer): string[] {
  const id = peer.ipfs.libp2p.peerId.toString();
  return peer.ipfs.libp2p.getMultiaddrs().map((a: any) => {
    const s = a.toString();
    return s.includes('/p2p/') ? s : `${s}/p2p/${id}`;
  });
}

/**
 * Resolve after p settles or ms elapse, whichever is first. Used on shutdown: OrbitDB's close waits
 * for its sync queue, and a block fetch nobody can answer never ends until IPFS itself stops.
 */
export function bounded(p: Promise<unknown> | undefined, ms = 5000): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    Promise.resolve(p)
      .catch(() => {})
      .finally(() => {
        clearTimeout(t);
        resolve();
      });
  });
}

export async function stopPeer(peer: Peer) {
  for (const t of peer.timers) clearInterval(t);
  await bounded(peer.orbitdb.stop());
  try {
    await peer.ipfs.stop();
  } catch {}
  // Helia does not close a blockstore it was given, and LevelDB keeps its lock until it is closed.
  try {
    await peer.blockstore?.close();
  } catch {}
}
