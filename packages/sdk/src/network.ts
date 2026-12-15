// Helia (IPFS), libp2p and OrbitDB for one node and its colony's log.
//
// A colony's log is an OrbitDB events database named bitbreak/0.2/<founder key>/<nonce>. Its address
// is derived from that name, so the address commits to the founder and every node knows which
// genesis is real. Its write access is open: Replay decides whose entries count, and OrbitDB's access
// controllers can't follow invitations made after a log exists. A private colony's network key is a
// libp2p private-network key, so nodes without it can't connect at all. A colony's password encrypts
// its entries through OrbitDB's entry encryption, with the colony cipher. The colony's nodes find
// each other by announcing their addresses on the colony's own pubsub topic.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { libp2pDefaults } from '@helia/libp2p';
import { gossipsub } from '@libp2p/gossipsub';
import { mdns } from '@libp2p/mdns';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { createOrbitDB, IPFSAccessController, isValidAddress } from '@orbitdb/core';
import { LevelBlockstore } from 'blockstore-level';
import { createHelia } from 'helia';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import type { ColonyCipher } from './cipher.js';
import { MEMBER_KEY_ID, type DataDir } from './datadir.js';
import { isKey, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import type { Logger, ResolvedOptions } from './options.js';
import { PROTOCOL } from './version.js';

const NETWORK_KEY = /^[0-9a-fA-F]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const ANNOUNCE_MS = 15000;
const ANNOUNCE_AFTER_WRITE_MS = 2500;
/** How long a node waits, after another node joins the colony's topic, to announce its addresses. */
const ANNOUNCE_ADDRESSES_SOON_MS = 500;
/** The most addresses a node announces, and dials from one announcement. */
const MAX_ANNOUNCED_ADDRESSES = 16;
const DIAL_TIMEOUT_MS = 10000;
const REDIAL_MS = 10000;

export interface PeerConfig {
  dataDir: DataDir;
  network: ResolvedOptions['network'];
  /** A private colony's network key, 64 hex characters, or null for a public colony. */
  networkKey: string | null;
  /** Addresses of the colony's nodes, from the colony details. Dialed with `network.bootstrap`. */
  bootstrap?: string[];
  logger: Logger;
}

/** One node's networking and storage: Helia, libp2p and OrbitDB, with the member key as OrbitDB's identity. */
export interface Peer {
  ipfs: any;
  orbitdb: any;
  config: PeerConfig;
  /** Whether this peer is on a private colony's network. */
  private: boolean;
  /** Dialed on start, and again while this peer isn't connected to them. */
  bootstrap: string[];
  timers: NodeJS.Timeout[];
  blockstore: any;
}

/** The libp2p key, kept so that the peer id, which colony details name, survives a restart. */
async function loadOrCreateTransportKey(file: string, logger: Logger) {
  try {
    if (fs.existsSync(file)) return privateKeyFromProtobuf(fs.readFileSync(file));
  } catch (err: any) {
    logger.warn(`unreadable transport key ${file} (${err.message}); generating a new one`);
  }
  const key = await generateKeyPair('Ed25519');
  try {
    fs.writeFileSync(file, privateKeyToProtobuf(key), { mode: 0o600 });
  } catch (err: any) {
    logger.warn(`could not keep the transport key (${err.message}); the peer id will change on restart`);
  }
  return key;
}

export async function createPeer(config: PeerConfig): Promise<Peer> {
  const { network: net, logger, dataDir } = config;
  if (config.networkKey !== null && !NETWORK_KEY.test(config.networkKey))
    throw new Error('a network key is 64 hex characters');
  const isPrivate = config.networkKey !== null;
  const bootstrap = [...new Set([...(config.bootstrap ?? []), ...net.bootstrap])];
  const blockstore = new LevelBlockstore(dataDir.blocksDir);
  // Open it here so a held LevelDB lock (another node on this data dir) fails loudly.
  await blockstore.open();
  const privateKey = await loadOrCreateTransportKey(dataDir.transportKeyFile, logger);

  // Amend Helia's own defaults. createHelia merges libp2p options shallowly, so a hand-written
  // subset would silently drop services that other default components require.
  const libp2p: any = libp2pDefaults({ privateKey });
  libp2p.services.pubsub = gossipsub({ allowPublishToZeroTopicPeers: true });
  libp2p.addresses.listen = [
    `/ip4/${net.listenHost}/tcp/${net.tcpPort}`,
    `/ip4/${net.listenHost}/tcp/${net.wsPort}/ws`,
  ];
  if (isPrivate) libp2p.peerDiscovery = net.mdns ? [mdns()] : [];
  else if (!net.mdns) libp2p.peerDiscovery = libp2p.peerDiscovery.slice(1); // defaults are [mdns(), bootstrap(public)]

  if (isPrivate) {
    const { preSharedKey } = await import('@libp2p/pnet');
    const psk = new TextEncoder().encode(`/key/swarm/psk/1.0.0/\n/base16/\n${config.networkKey!.toLowerCase()}`);
    libp2p.connectionProtector = preSharedKey({ psk });
  }
  // A private colony must not reach the public internet. Helia's defaults would ask public
  // delegated-routing services (HTTP) for content and peers, and fetch blocks from public HTTPS
  // gateways alongside bitswap. Besides leaking which CIDs this node wants, those idle HTTP sockets
  // made Node 26's fetch throw uncaught "socket idle timeout" errors. Bitswap with the colony's nodes
  // is all a private node needs. With no delegated routers and no gateways, Helia's HTTP layer has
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
    return await finishPeer(ipfs, blockstore, config, isPrivate, bootstrap);
  } catch (e) {
    // A half-started peer keeps sockets and the LevelDB lock open, so clean up before rethrowing.
    await ipfs.stop().catch(() => {});
    await blockstore.close().catch(() => {});
    throw e;
  }
}

async function finishPeer(
  ipfs: any,
  blockstore: any,
  config: PeerConfig,
  isPrivate: boolean,
  bootstrap: string[],
): Promise<Peer> {
  const { logger } = config;
  for (const addr of bootstrap) {
    try {
      await ipfs.libp2p.dial(multiaddr(addr), { signal: AbortSignal.timeout(5000) });
      logger.info(`🔗 dialed ${addr}`);
    } catch (err: any) {
      logger.warn(`could not dial ${addr}: ${err.message}`);
    }
  }
  // The member key is OrbitDB's identity, made from the data dir's keystore. OrbitDB signs every
  // entry with it, and verifies every entry it receives. The libp2p peer id stays a transport id.
  const orbitdb = await createOrbitDB({ ipfs, id: MEMBER_KEY_ID, directory: config.dataDir.orbitdbDir });
  const peer: Peer = { ipfs, orbitdb, config, private: isPrivate, bootstrap, timers: [], blockstore };
  // A node that starts before the nodes it dials (a machine that boots later, say) would otherwise
  // never connect to them.
  if (bootstrap.length) peer.timers.push(setInterval(() => redialBootstrap(peer).catch(() => {}), REDIAL_MS));
  return peer;
}

/** The name of a colony's log. Its address is derived from it, so the address commits to the founder. */
export function logName(founder: Key, nonce: string): string {
  return `${PROTOCOL}/${founder}/${nonce}`;
}

export interface LogName {
  /** `bitbreak/<major>.<minor>`, the protocol version the log was created for. */
  protocol: string;
  founder: string;
  nonce: string;
}

/** Read a log's name, or null when it isn't the name of a BitBreak colony log of any version. */
export function parseLogName(name: unknown): LogName | null {
  const parts = typeof name === 'string' ? name.split('/') : [];
  if (parts.length !== 4 || parts[0] !== 'bitbreak') return null;
  return { protocol: `${parts[0]}/${parts[1]}`, founder: parts[2], nonce: parts[3] };
}

/** An open colony log, with its connection status. */
export class LogHandle {
  readonly address: string;
  readonly name: string;
  readonly founder: Key;
  readonly encrypted: boolean;
  /** When this node last received entries it didn't write, by its own clock. */
  lastUpdate: number | null = null;
  /** Sync messages this node couldn't decrypt: entries written with another password, or with none. */
  readonly undecryptable = { count: 0, first: 0 };
  private readonly timers: NodeJS.Timeout[] = [];
  private announceTimer: NodeJS.Timeout | null = null;
  private syncErrors = 0;
  private closed = false;
  private readonly onConnect = () => this.announceSoon();
  private readonly stopDiscovery: () => void;

  constructor(
    readonly peer: Peer,
    readonly db: any,
    name: LogName,
  ) {
    this.address = db.address;
    this.name = db.name;
    this.founder = name.founder;
    this.encrypted = db.meta?.encrypted === true;
    const me = peer.orbitdb.identity.hash;
    db.events.on('update', (entry: any) => {
      if (entry?.identity === me) this.announceSoon();
      else this.lastUpdate = Date.now();
    });
    db.events.on('error', (err: any) => this.onSyncError(err));
    peer.ipfs.libp2p.addEventListener('peer:connect', this.onConnect);
    // Heals entries a node failed to verify or never saw. One small pubsub message per log.
    this.timers.push(setInterval(() => announceHeads(db), ANNOUNCE_MS));
    this.stopDiscovery = startDiscovery(this);
    if (!peer.private && peer.config.network.rendezvousMs > 0) startRendezvous(this, this.timers);
  }

  /** How many of the colony's nodes this node syncs the log with, and when it last received entries. */
  status(): { peers: number; lastUpdate: number | null } {
    return { peers: this.db.peers?.size ?? 0, lastUpdate: this.lastUpdate };
  }

  /** Append an entry's payload. Resolves with the entry's hash. */
  append(payload: unknown): Promise<string> {
    return this.db.add(payload);
  }

  /**
   * OrbitDB reports sync failures as 'error' events on the database, and an EventEmitter with no
   * 'error' listener throws, which crashes the process. Known cause: OrbitDB 4 sends a joining node
   * its heads as separate writes on one stream and decodes each received chunk as one entry, so when
   * TCP merges two heads into one chunk the decode fails ("CBOR decode error"). Nothing is lost for
   * good: heads are announced again every 15 s, which heals the sync. So log these instead of
   * crashing: the first one as a warning, the rest at debug level.
   */
  private onSyncError(err: any) {
    const msg = String(err?.message || err);
    if (/Could not decrypt/.test(msg)) {
      if (this.undecryptable.count === 0) this.undecryptable.first = Date.now();
      this.undecryptable.count++;
    }
    const line = `sync error in colony log ${this.address} (${++this.syncErrors}): ${msg}`;
    if (this.syncErrors === 1) this.peer.config.logger.warn(`⚠️  ${line}`);
    else this.peer.config.logger.debug?.(line);
  }

  /** Announce the heads again a little after a write or a new connection, in case the first message found no mesh. */
  private announceSoon() {
    if (this.closed || this.announceTimer) return;
    this.announceTimer = setTimeout(() => {
      this.announceTimer = null;
      if (!this.closed) announceHeads(this.db);
    }, ANNOUNCE_AFTER_WRITE_MS);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    if (this.announceTimer) clearTimeout(this.announceTimer);
    this.peer.ipfs.libp2p.removeEventListener('peer:connect', this.onConnect);
    this.stopDiscovery();
    await bounded(this.db.close());
  }
}

/** Create a new colony log, with this peer's member key as its founder. */
export async function createLog(peer: Peer, { cipher }: { cipher: ColonyCipher | null }): Promise<LogHandle> {
  const founder: Key = peer.orbitdb.identity.id;
  const name = logName(founder, randomBytes(16).toString('hex'));
  // Sync starts only once the cipher has its key, which needs the address OrbitDB derives here.
  const db = await peer.orbitdb.open(name, {
    type: 'events',
    AccessController: IPFSAccessController({ write: ['*'] }),
    meta: { encrypted: cipher !== null },
    sync: false,
    ...encryptionOption(cipher),
  });
  return start(peer, db, parseLogName(name)!, cipher);
}

export interface OpenLogOptions {
  cipher: ColonyCipher | null;
  /** How long to wait for a node of the colony to send the log's manifest. Defaults to 30000. */
  timeoutMs?: number;
}

/**
 * Open a colony's log by its address. Refuses a log of another protocol version, a log that has a
 * password when none was given, and one without a password when one was given.
 */
export async function openLog(peer: Peer, address: string, opts: OpenLogOptions): Promise<LogHandle> {
  if (typeof address !== 'string' || !isValidAddress(address))
    throw new BitbreakError('bad_request', `"${address}" is not a colony log address`, { rule: 'invalid-address' });
  const timeoutMs = opts.timeoutMs ?? 30000;
  let db: any;
  try {
    db = await peer.orbitdb.open(address, {
      sync: false,
      signal: AbortSignal.timeout(timeoutMs),
      ...encryptionOption(opts.cipher),
    });
  } catch (err: any) {
    // Helia reports a block that no connected node sent before the signal fired as LoadBlockFailedError.
    if (['AbortError', 'TimeoutError', 'LoadBlockFailedError'].includes(err?.name))
      throw new BitbreakError(
        'block_not_found',
        `no reachable node has the colony log ${address} after ${timeoutMs} ms: check that a member's node is ` +
          'online, and the network key and the addresses in the colony details',
        { rule: 'colony-unreachable', cause: err },
      );
    throw err;
  }
  let name: LogName;
  try {
    name = checkManifest(db, opts.cipher);
  } catch (err) {
    await bounded(db.close());
    throw err;
  }
  return start(peer, db, name, opts.cipher);
}

function checkManifest(db: any, cipher: ColonyCipher | null): LogName {
  const name = parseLogName(db.name);
  if (!name || db.type !== 'events')
    throw new BitbreakError('unsupported_protocol', `the log at ${db.address} is not a BitBreak colony log`, {
      rule: 'not-a-colony',
      details: { found: null },
    });
  if (name.protocol !== PROTOCOL)
    throw new BitbreakError(
      'unsupported_protocol',
      `the colony uses protocol ${name.protocol}, and this SDK implements ${PROTOCOL}`,
      { rule: 'unsupported-protocol', details: { found: name.protocol } },
    );
  if (!isKey(name.founder) || !NONCE.test(name.nonce))
    throw new BitbreakError('unsupported_protocol', `the log at ${db.address} is not a ${PROTOCOL} colony log`, {
      rule: 'not-a-colony',
      details: { found: PROTOCOL },
    });
  const encrypted = db.meta?.encrypted === true;
  if (encrypted && !cipher)
    throw new BitbreakError('wrong_password', 'the colony has a password: open it with its password', {
      rule: 'password-required',
    });
  if (!encrypted && cipher)
    throw new BitbreakError('wrong_password', 'the colony has no password: open it without one', {
      rule: 'no-password',
    });
  return name;
}

function encryptionOption(cipher: ColonyCipher | null) {
  return cipher ? { encryption: { data: cipher, replication: cipher } } : {};
}

async function start(peer: Peer, db: any, name: LogName, cipher: ColonyCipher | null): Promise<LogHandle> {
  try {
    if (cipher) await cipher.bind(db.address);
    const handle = new LogHandle(peer, db, name);
    await db.sync.start();
    return handle;
  } catch (err) {
    await bounded(db.close());
    throw err;
  }
}

// Public colonies: the colony's nodes announce a provider record for a CID derived from the log's
// address, and dial whoever else provides it.
async function rendezvousCid(address: string) {
  return CID.create(1, raw.code, await sha256.digest(new TextEncoder().encode(`${PROTOCOL}/rendezvous/${address}`)));
}

function startRendezvous(log: LogHandle, timers: NodeJS.Timeout[]) {
  const { ipfs, config } = log.peer;
  const ms = config.network.rendezvousMs;
  const self = ipfs.libp2p.peerId.toString();
  let running = false;
  const round = async () => {
    if (running) return;
    running = true;
    try {
      const cid = await rendezvousCid(log.address);
      ipfs.routing.provide(cid, { signal: AbortSignal.timeout(ms) }).catch(() => {});
      for await (const prov of ipfs.routing.findProviders(cid, { signal: AbortSignal.timeout(ms) })) {
        const id = prov.id.toString();
        if (id === self || ipfs.libp2p.getPeers().some((p: any) => p.toString() === id)) continue;
        try {
          await ipfs.libp2p.dial(prov.multiaddrs?.length ? prov.multiaddrs : prov.id, {
            signal: AbortSignal.timeout(10000),
          });
          config.logger.info(`🧭 rendezvous: connected to colony node ${id.slice(0, 6)}…${id.slice(-4)}`);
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
  timers.push(setInterval(round, ms));
}

/** The colony's own pubsub topic, where its nodes announce their addresses. */
export function nodesTopic(address: string): string {
  return `${PROTOCOL}/nodes${address}`;
}

/**
 * Finding the colony's nodes (3.5). The node announces its addresses on the colony's own topic when
 * it opens the log, soon after another node joins the topic, and every 15 s, and dials the nodes it
 * hears of there that it isn't connected to. Gossipsub relays each announcement through the nodes on
 * the topic, so a node connected to any of the colony's nodes hears of all of them, also without
 * mDNS. Addresses never enter the log. Returns a function that stops it.
 */
function startDiscovery(log: LogHandle): () => void {
  const { ipfs, config } = log.peer;
  const libp2p = ipfs.libp2p;
  const pubsub = libp2p.services.pubsub;
  const topic = nodesTopic(log.address);
  const self = libp2p.peerId.toString();
  /** When this node last dialed each node it heard of, by its clock. */
  const dialed = new Map<string, number>();
  let soon: NodeJS.Timeout | null = null;
  let stopped = false;

  const announce = () => {
    if (stopped) return;
    const addrs = addressesOf(log.peer).slice(0, MAX_ANNOUNCED_ADDRESSES);
    pubsub.publish(topic, new TextEncoder().encode(JSON.stringify({ addrs }))).catch(() => {});
  };
  const announceSoon = () => {
    if (stopped || soon) return;
    soon = setTimeout(() => {
      soon = null;
      announce();
    }, ANNOUNCE_ADDRESSES_SOON_MS);
  };
  const onMessage = (evt: any) => {
    const msg = evt.detail;
    // Only signed announcements: the peer id that signed one is the node it names.
    if (stopped || msg?.topic !== topic || msg.type !== 'signed') return;
    const from = msg.from.toString();
    if (from === self || libp2p.getConnections(msg.from).length > 0) return;
    const last = dialed.get(from);
    if (last !== undefined && Date.now() - last < ANNOUNCE_MS) return;
    const addrs = announcedAddresses(msg.data, from);
    if (!addrs.length) return;
    dialed.set(from, Date.now());
    libp2p.dial(addrs, { signal: AbortSignal.timeout(DIAL_TIMEOUT_MS) }).then(
      () => config.logger.info(`🔗 found colony node ${from.slice(0, 6)}…${from.slice(-4)} on the colony's topic`),
      (err: any) => config.logger.debug?.(`could not dial colony node ${from}: ${err.message}`),
    );
  };
  const onSubscriptionChange = (evt: any) => {
    if (evt.detail?.subscriptions?.some((s: any) => s.topic === topic && s.subscribe)) announceSoon();
  };
  pubsub.addEventListener('message', onMessage);
  pubsub.addEventListener('subscription-change', onSubscriptionChange);
  pubsub.subscribe(topic);
  const timer = setInterval(announce, ANNOUNCE_MS);
  announce();
  return () => {
    stopped = true;
    clearInterval(timer);
    if (soon) clearTimeout(soon);
    pubsub.removeEventListener('message', onMessage);
    pubsub.removeEventListener('subscription-change', onSubscriptionChange);
    try {
      pubsub.unsubscribe(topic);
    } catch {}
  };
}

/** The addresses an announcement gives for its sender, the peer that signed it. Any others are ignored. */
export function announcedAddresses(data: Uint8Array, from: string): Multiaddr[] {
  let body: any;
  try {
    body = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return [];
  }
  if (!Array.isArray(body?.addrs)) return [];
  const out: Multiaddr[] = [];
  for (const a of body.addrs.slice(0, MAX_ANNOUNCED_ADDRESSES)) {
    if (typeof a !== 'string' || !a.endsWith(`/p2p/${from}`)) continue;
    try {
      out.push(multiaddr(a));
    } catch {}
  }
  return out;
}

/**
 * Re-publish a log's current heads. OrbitDB sends heads when a node joins and when an entry is
 * written; an entry written while the pubsub mesh is still forming can otherwise be missed until
 * the next write.
 */
export async function announceHeads(db: any) {
  try {
    for (const head of await db.log.heads()) await db.sync.add(head);
  } catch {}
}

/** Dial bootstrap addresses this peer isn't connected to. */
export async function redialBootstrap(peer: Peer) {
  const libp2p = peer.ipfs.libp2p;
  const connected = new Set<string>(libp2p.getConnections().map((c: any) => c.remoteAddr.toString()));
  const peers = new Set(libp2p.getPeers().map((p: any) => p.toString()));
  for (const addr of peer.bootstrap) {
    const id = addr.split('/p2p/')[1];
    if ((id && peers.has(id)) || connected.has(addr)) continue;
    // An address without /p2p/<id>: skip it once we are connected to anyone at that host and port.
    if (!id && [...connected].some((a) => a.startsWith(addr))) continue;
    try {
      await libp2p.dial(multiaddr(addr), { signal: AbortSignal.timeout(5000) });
      peer.config.logger.info(`🔗 dialed ${addr}`);
    } catch {}
  }
}

/** This peer's listen addresses, each ending in its peer id, for other nodes to dial. */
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
