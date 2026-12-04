// Node options. Nothing in the SDK reads process.env: the daemon maps environment variables onto
// these options (see @bitbreak/daemon), and library users pass them directly.

export interface Logger {
  debug?(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface NetworkOptions {
  /** `private` disables the public IPFS bootstrap list. Defaults to `public`. */
  mode?: 'public' | 'private';
  /** 64 hex characters. Nodes without the same key cannot connect at all. */
  swarmKey?: string;
  /** Multiaddrs to dial on start. */
  bootstrap?: string[];
  /** LAN discovery. Defaults to true. */
  mdns?: boolean;
  /** libp2p TCP port. 0 picks a free port. Defaults to 4001. */
  tcpPort?: number;
  /** libp2p WebSocket port. Must differ from tcpPort unless both are 0. Defaults to 4002. */
  wsPort?: number;
  /** Host to listen on. Defaults to 0.0.0.0. */
  listenHost?: string;
  /** Public mode: how often to look for group peers through the DHT. 0 disables. Defaults to 30000. */
  rendezvousMs?: number;
}

export interface WriteAccessOptions {
  /** `admin` (default): only admins and identities they grant may write. `open`: anyone who can connect. */
  mode?: 'admin' | 'open';
  /**
   * Admin write identities. Fixed at group creation and part of the group's address, so every
   * member must use the same list. Empty means this node is the sole admin of a group it creates.
   */
  admins?: string[];
}

export interface TrustOptions {
  /**
   * Which requesters' tasks this node's workers accept, as write identities.
   *   `admins` (default)  the group's admins, and this node itself.
   *   `any`               anyone who could write the task. In an open group that is anyone.
   *   string[]            these write identities, and this node itself.
   * In an open group (no admins) the default is `any`, with a warning.
   */
  requesters?: 'admins' | 'any' | string[];
}

export interface ChannelOptions {
  /** Name of a solicitation channel shared by requesters and workers. */
  name: string;
  /** `open` (default) lets anyone apply. */
  writeAccess?: 'admin' | 'open';
  admins?: string[];
  /** Workers apply to matching solicitations on their own. Defaults to true. */
  autoApply?: boolean;
}

export interface NodeOptions {
  /** Group name. Defaults to `default`. */
  group?: string;
  /** Persistent blockstore, identity and log location. Required: each node needs its own. */
  dataDir: string;
  network?: NetworkOptions;
  /** Encrypts log entries and result blocks with this group password. */
  encryption?: { password: string };
  writeAccess?: WriteAccessOptions;
  /** Join a group by its OrbitDB address instead of by name. */
  dbAddress?: string;
  trust?: TrustOptions;
  channel?: ChannelOptions;
  /** Stable name for who owns receipt. Defaults to this node's peer id. */
  requesterId?: string;
  /** Claim lease. Defaults to 300000 (5 minutes). */
  leaseMs?: number;
  /** Lease renewal interval. Defaults to 60000. */
  heartbeatMs?: number;
  /** Scan interval. Defaults to 10000. */
  scanMs?: number;
  /** Ceiling on claims for a failing task. 0 means no ceiling. Defaults to 3. */
  maxAttempts?: number;
  /** Text outputs up to this size are stored inside the result record. Defaults to 32768. */
  inlineMaxBytes?: number;
  /** Largest output a handler may return. Defaults to 50 MiB. */
  maxOutputBytes?: number;
  /** Destination for the `local` mirror only. Defaults to `<dataDir>/output`. */
  outputDir?: string;
  /** How long one-shot reads wait for peers to sync. Defaults to 10000. */
  syncWaitMs?: number;
  /** Also log heartbeat events. */
  verbose?: boolean;
  logger?: Logger;
}

export interface ResolvedOptions {
  group: string;
  dataDir: string;
  network: Required<NetworkOptions>;
  encryptionPassword: string;
  writeAccess: Required<WriteAccessOptions>;
  dbAddress: string;
  trust: Required<TrustOptions> & { explicit: boolean };
  channel: Required<ChannelOptions> | null;
  requesterId: string;
  leaseMs: number;
  heartbeatMs: number;
  scanMs: number;
  maxAttempts: number;
  inlineMaxBytes: number;
  maxOutputBytes: number;
  outputDir: string;
  syncWaitMs: number;
  verbose: boolean;
  logger: Logger;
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
  const mode = net.mode ?? 'public';
  if (mode !== 'public' && mode !== 'private')
    throw new Error(`network.mode must be "public" or "private", not "${mode}"`);
  const swarmKey = (net.swarmKey || '').trim();
  if (swarmKey && !/^[0-9a-fA-F]{64}$/.test(swarmKey)) {
    throw new Error('network.swarmKey must be 64 hex characters (generate one with: bitbreak gen-swarm-key)');
  }
  const tcpPort = nonNeg(net.tcpPort, 4001, 'network.tcpPort');
  const wsPort = nonNeg(net.wsPort, 4002, 'network.wsPort');
  if (tcpPort !== 0 && tcpPort === wsPort) throw new Error('network.tcpPort and network.wsPort must differ');
  const wa = o.writeAccess || {};
  const waMode = wa.mode ?? 'admin';
  if (waMode !== 'admin' && waMode !== 'open')
    throw new Error(`writeAccess.mode must be "admin" or "open", not "${waMode}"`);
  const trustReq = o.trust?.requesters;
  if (trustReq !== undefined && trustReq !== 'admins' && trustReq !== 'any' && !Array.isArray(trustReq)) {
    throw new Error('trust.requesters must be "admins", "any" or a list of write identities');
  }
  const ch = o.channel;
  return {
    group: o.group || 'default',
    dataDir: o.dataDir,
    network: {
      mode,
      swarmKey,
      bootstrap: net.bootstrap || [],
      mdns: net.mdns ?? true,
      tcpPort,
      wsPort,
      listenHost: net.listenHost || '0.0.0.0',
      rendezvousMs: nonNeg(net.rendezvousMs, 30000, 'network.rendezvousMs'),
    },
    encryptionPassword: o.encryption?.password || '',
    writeAccess: { mode: waMode, admins: wa.admins || [] },
    dbAddress: o.dbAddress || '',
    trust: { requesters: trustReq ?? 'admins', explicit: trustReq !== undefined },
    channel: ch
      ? {
          name: ch.name,
          writeAccess: ch.writeAccess ?? 'open',
          admins: ch.admins || [],
          autoApply: ch.autoApply ?? true,
        }
      : null,
    requesterId: o.requesterId || '',
    leaseMs: nonNeg(o.leaseMs, 300000, 'leaseMs'),
    heartbeatMs: nonNeg(o.heartbeatMs, 60000, 'heartbeatMs'),
    scanMs: nonNeg(o.scanMs, 10000, 'scanMs'),
    maxAttempts: nonNeg(o.maxAttempts, 3, 'maxAttempts'),
    inlineMaxBytes: nonNeg(o.inlineMaxBytes, 32768, 'inlineMaxBytes'),
    maxOutputBytes: nonNeg(o.maxOutputBytes, 50 * 1024 * 1024, 'maxOutputBytes'),
    outputDir: o.outputDir || `${o.dataDir}/output`,
    syncWaitMs: nonNeg(o.syncWaitMs, 10000, 'syncWaitMs'),
    verbose: Boolean(o.verbose),
    logger: o.logger || consoleLogger,
  };
}
