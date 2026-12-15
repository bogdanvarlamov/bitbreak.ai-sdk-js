// Node options. Nothing in the SDK reads process.env: the daemon maps environment variables onto
// these options (see @bitbreak/daemon), and library users pass them directly. Whether a colony is
// private, its network key and its password come from the colony, never from options.
import { isKey, type Key } from './entries.js';

/**
 * The members whose tasks this node's handlers take: `members`, every member, or the members
 * listed. A node setting: it decides what this node does, not what counts in the log.
 */
export type Trust = 'members' | { members: Key[] };

export interface Logger {
  debug?(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface NetworkOptions {
  /** Multiaddrs to dial on start, besides the addresses in the colony details. */
  bootstrap?: string[];
  /** LAN discovery. Defaults to true. */
  mdns?: boolean;
  /** libp2p TCP port. 0 picks a free port. Defaults to 4001. */
  tcpPort?: number;
  /** libp2p WebSocket port. Must differ from tcpPort unless both are 0. Defaults to 4002. */
  wsPort?: number;
  /** Host to listen on. Defaults to 0.0.0.0. */
  listenHost?: string;
  /** Public colonies: how often to look for the colony's nodes through the DHT. 0 disables. Defaults to 30000. */
  rendezvousMs?: number;
}

export interface NodeOptions {
  /** The node's data dir: its member key, its copy of the colony's log and its blocks. Each node needs its own. */
  dataDir: string;
  network?: NetworkOptions;
  logger?: Logger;
  /** The members whose tasks this node's handlers take. Defaults to `members`: every member. */
  trust?: Trust;
}

export interface ResolvedOptions {
  dataDir: string;
  network: Required<NetworkOptions>;
  logger: Logger;
  trust: Trust;
}

const nonNeg = (v: number | undefined, d: number, name: string) => {
  if (v === undefined) return d;
  if (!Number.isFinite(v) || v < 0) throw new Error(`option "${name}" must be a non-negative number, got ${v}`);
  return v;
};

export const consoleLogger: Logger = {
  debug: () => {},
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
};

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export function resolveOptions(o: NodeOptions): ResolvedOptions {
  if (!o || typeof o.dataDir !== 'string' || !o.dataDir) throw new Error('option "dataDir" is required');
  const net = o.network || {};
  const tcpPort = nonNeg(net.tcpPort, 4001, 'network.tcpPort');
  const wsPort = nonNeg(net.wsPort, 4002, 'network.wsPort');
  if (tcpPort !== 0 && tcpPort === wsPort) throw new Error('network.tcpPort and network.wsPort must differ');
  const bootstrap = net.bootstrap ?? [];
  if (!Array.isArray(bootstrap) || !bootstrap.every((a) => typeof a === 'string'))
    throw new Error('network.bootstrap must be a list of multiaddrs');
  return {
    dataDir: o.dataDir,
    network: {
      bootstrap,
      mdns: net.mdns ?? true,
      tcpPort,
      wsPort,
      listenHost: net.listenHost || '0.0.0.0',
      rendezvousMs: nonNeg(net.rendezvousMs, 30000, 'network.rendezvousMs'),
    },
    logger: o.logger || consoleLogger,
    trust: resolveTrust(o.trust),
  };
}

function resolveTrust(t: Trust | undefined): Trust {
  if (t === undefined || t === 'members') return 'members';
  const keys = typeof t === 'object' && t !== null ? t.members : undefined;
  if (!Array.isArray(keys) || !keys.every(isKey))
    throw new Error('option "trust" must be "members" or { members: [member keys] }');
  return { members: [...keys] };
}

/** Whether a node with this trust takes the tasks `poster` posts. */
export function trusts(trust: Trust, poster: Key): boolean {
  return trust === 'members' || trust.members.includes(poster);
}
