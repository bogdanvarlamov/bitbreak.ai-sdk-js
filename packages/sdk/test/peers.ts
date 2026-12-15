// Real peers for integration tests: Helia, libp2p and OrbitDB on loopback, with free ports and no
// LAN discovery. Several run in one process, each with its own data dir.
import { DataDir } from '../src/datadir.js';
import { addressesOf, createPeer, stopPeer, type Peer } from '../src/network.js';
import { resolveOptions, type Logger, type NodeOptions } from '../src/options.js';
import {
  BitbreakError,
  createNode,
  type BitbreakErrorCode,
  type BitbreakNode,
  type ColonyState,
  type Hash,
  type Key,
} from '../src/index.js';
import { tmpDir } from './colony.js';

/** Collects log lines; prints them when BITBREAK_TEST_LOG=1. */
export function testLogger(label: string): Logger & { lines: string[] } {
  const lines: string[] = [];
  const out = (lvl: string) => (m: string) => {
    lines.push(m);
    if (process.env.BITBREAK_TEST_LOG === '1') console.log(`[${label}] ${lvl} ${m}`);
  };
  return { lines, debug: out('debug'), info: out('info'), warn: out('warn'), error: out('error') };
}

export interface TestPeer {
  name: string;
  dataDir: DataDir;
  key: Key;
  peer: Peer;
}

export async function startPeer(
  name: string,
  { networkKey = null, bootstrap = [] }: { networkKey?: string | null; bootstrap?: string[] } = {},
): Promise<TestPeer> {
  const dataDir = DataDir.open(tmpDir(name));
  const key = await dataDir.memberKey();
  const { network } = resolveOptions({
    dataDir: dataDir.path,
    network: { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
  });
  const peer = await createPeer({ dataDir, network, networkKey, bootstrap, logger: testLogger(name) });
  return { name, dataDir, key, peer };
}

/** A peer's TCP address on loopback, for other peers to dial. */
export function tcpAddress(p: TestPeer): string {
  const a = addressesOf(p.peer).find((x) => x.includes('/tcp/') && !x.includes('/ws'));
  if (!a) throw new Error(`${p.name} has no TCP address`);
  return a;
}

export async function stopPeers(...peers: Array<TestPeer | undefined>) {
  await Promise.all(peers.filter((p) => p !== undefined).map((p) => stopPeer(p.peer).catch(() => {})));
}

/** A node on loopback, with free ports and no LAN discovery, on a new data dir unless given one. */
export function startNode(
  name: string,
  dataDir = tmpDir(name),
  extra: Pick<NodeOptions, 'trust' | 'logger'> = {},
): Promise<BitbreakNode> {
  return createNode({
    dataDir,
    network: { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
    logger: testLogger(name),
    ...extra,
  });
}

export async function stopNodes(...nodes: Array<BitbreakNode | undefined>) {
  await Promise.all(nodes.filter((n) => n !== undefined).map((n) => n.stop().catch(() => {})));
}

/**
 * Two nodes in a new private colony: A founds it, and B opens it and joins as a founding member.
 * With a charter text, both sign it into force, so the colony is active.
 */
export async function twoFounders(
  prefix: string,
  { charter, password }: { charter?: string; password?: string } = {},
): Promise<{ a: BitbreakNode; b: BitbreakNode; dirs: { a: string; b: string } }> {
  const dirs = { a: tmpDir(`${prefix}-a`), b: tmpDir(`${prefix}-b`) };
  const a = await startNode(`${prefix}-a`, dirs.a);
  const b = await startNode(`${prefix}-b`, dirs.b);
  await a.found({ name: prefix, private: true, password });
  const { details } = await a.invite(b.key);
  await b.open(details);
  await b.join();
  await until(async () => (await a.colony()).foundingMembers.includes(b.key), 30000, `${prefix}: A to see B join`);
  if (charter !== undefined) await signCharter(a, b, charter);
  return { a, b, dirs };
}

/** A proposes a charter, both sign it, and both nodes see it in force. Returns the version. */
export async function signCharter(a: BitbreakNode, b: BitbreakNode, text: string): Promise<Hash> {
  const v = await a.propose({ kind: 'charter', text });
  await a.sign(v);
  await until(async () => replayed(b, v), 30000, 'B to replay the charter');
  await b.sign(v);
  await until(
    async () => (await a.colony()).charter?.id === v && (await b.colony()).charter?.id === v,
    30000,
    'the charter to come into force',
  );
  return v;
}

/** The state a node replayed last. Tests read it to see what a node holds without going through its views. */
export const stateOf = (n: BitbreakNode): ColonyState => (n as any).held.log.state;

/** Whether a node has replayed an entry and found it valid. */
export const replayed = (n: BitbreakNode, hash: Hash): boolean => stateOf(n).kinds.has(hash);

/** An entry as a modified node writes it: any kind, references and body, checked by nobody. */
export interface RawDraft {
  kind: string;
  refs?: Record<string, Hash | Hash[]>;
  body?: Record<string, unknown>;
  /** A member key or `role:<name>`. */
  to?: string;
  /** Task posts only: the charter version the task names. Defaults to null. */
  under?: Hash | null;
}

/**
 * Append an entry to a node's colony log through OrbitDB, skipping the Writer and every check it
 * makes, as a modified node would. OrbitDB signs the entry with the node's member key. Resolves
 * with the entry's hash.
 */
export function appendRaw(n: BitbreakNode, { kind, refs = {}, body = {}, to, under = null }: RawDraft): Promise<Hash> {
  const payload: Record<string, unknown> = { v: 1, kind, refs, body, ts: Date.now() };
  if (to !== undefined) payload.to = to;
  if (kind === 'task.post') payload.under = under;
  return (n as any).held.log.db.add(payload);
}

/** The lines a node started by startNode has logged. */
export const logLines = (n: BitbreakNode): string[] => (n as any).opts.logger.lines;

/** A node's libp2p peer id, once it holds a colony. */
export const peerIdOf = (n: BitbreakNode): string => (n as any).held.peer.ipfs.libp2p.peerId.toString();

/** Whether node `a` has a connection to node `b`. */
export const connected = (a: BitbreakNode, b: BitbreakNode): boolean =>
  (a as any).held.peer.ipfs.libp2p.getConnections().some((c: any) => c.remotePeer.toString() === peerIdOf(b));

/** Matches a BitbreakError with this code, and this rule when one is given. */
export const refused = (code: BitbreakErrorCode, rule?: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && (rule === undefined || err.rule === rule);

export async function until<T>(
  fn: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  timeoutMs = 30000,
  what = 'condition',
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
