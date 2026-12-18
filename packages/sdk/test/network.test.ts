import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { multiaddr } from '@multiformats/multiaddr';
import { announcedAddresses, createLog, logName, nodesTopic, openLog, parseLogName, peerIdIn } from '../src/network.js';
import { BitbreakError, PROTOCOL, type BitbreakErrorCode } from '../src/index.js';
import { K } from './colony.js';
import { connectPeers, startPeer, stopPeers, tcpAddress, until, type TestPeer } from './peers.js';

const T = { timeout: 90000 };
const refused = (code: BitbreakErrorCode, rule?: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && (rule === undefined || err.rule === rule);
const values = async (log: { db: any }) => (await log.db.all()).map((e: any) => e.value);
const idOf = (p: TestPeer) => p.peer.ipfs.libp2p.peerId.toString();

describe('log names', () => {
  test('a colony log is named by the protocol version, the founder and a nonce', () => {
    const nonce = 'ab'.repeat(16);
    const name = logName(K[0], nonce);
    assert.equal(name, `${PROTOCOL}/${K[0]}/${nonce}`);
    assert.deepEqual(parseLogName(name), { protocol: PROTOCOL, founder: K[0], nonce });
    assert.equal(parseLogName(`bitbreak/0.3/${K[0]}/${nonce}`)?.protocol, 'bitbreak/0.3');
    assert.equal(parseLogName('queue-default'), null);
  });
});

describe('address announcements', () => {
  test('a node dials only the addresses an announcement gives for its sender, at most 16', () => {
    const from = '12D3KooWADHmnfGfKh6rooZzkSrnDfqWjXGG9KxEfY4DUN1my69X';
    const other = '12D3KooWDx8BcvXfvqDYak4MKyrbP23PTLwQNyDEnkagWU346eK2';
    const mine = (port: number) => `/ip4/127.0.0.1/tcp/${port}/p2p/${from}`;
    const say = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
    assert.equal(nodesTopic('/orbitdb/zdpuColony'), `${PROTOCOL}/nodes/orbitdb/zdpuColony`);
    const got = announcedAddresses(say({ addrs: [mine(1), `/ip4/10.0.0.9/tcp/2/p2p/${other}`, 7, mine(3)] }), from);
    assert.deepEqual(
      got.map((a) => a.toString()),
      [mine(1), mine(3)],
    );
    const many = Array.from({ length: 20 }, (_, i) => mine(1000 + i));
    assert.equal(announcedAddresses(say({ addrs: many }), from).length, 16);
    assert.deepEqual(announcedAddresses(new TextEncoder().encode('not json'), from), []);
    assert.deepEqual(announcedAddresses(say({ addrs: 'one' }), from), []);
    assert.equal(peerIdIn(mine(1)), from);
    assert.equal(peerIdIn('/ip4/127.0.0.1/tcp/1'), null);
  });
});

describe('colony network', { concurrency: false }, () => {
  let a: TestPeer;
  let b: TestPeer;
  let outsider: TestPeer | undefined;

  before(async () => {
    a = await startPeer('net-a', { private: true });
    b = await startPeer('net-b', { private: true });
    await connectPeers(a, b);
  });
  after(() => stopPeers(a, b, outsider));

  test('nodes that let each other through their gates sync a log anyone can write to', T, async () => {
    const logA = await createLog(a.peer);
    assert.equal(logA.founder, a.key, "the log's name commits to its founder's member key");
    assert.equal(parseLogName(logA.name)?.protocol, PROTOCOL);
    await logA.append({ n: 1 });
    assert.equal(logA.status().lastUpdate, null, "a node's own entries are not received entries");

    const logB = await openLog(b.peer, logA.address, { timeoutMs: 20000 });
    assert.equal(logB.founder, a.key);
    await until(async () => (await values(logB)).length === 1, 30000, 'B to receive the entry');
    assert.notEqual(logB.status().lastUpdate, null);
    // Write access is open: B appends without any grant, and A receives it.
    const hb = await logB.append({ n: 2 });
    await until(async () => (await logA.db.all()).some((e: any) => e.hash === hb), 30000, 'A to receive B');
    assert.ok(logA.status().peers >= 1, 'A syncs the log with B');
    assert.notEqual(logA.status().lastUpdate, null);
    await Promise.all([logA.close(), logB.close()]);
  });

  test("a peer the gate doesn't allow can't connect, and a peer taken out of the set is refused again", T, async () => {
    const logA = await createLog(a.peer);
    outsider = await startPeer('net-outsider', { private: true, bootstrap: [tcpAddress(a)] });
    assert.equal(outsider.peer.ipfs.libp2p.getPeers().length, 0);
    await assert.rejects(
      openLog(outsider.peer, logA.address, { timeoutMs: 3000 }),
      refused('block_not_found', 'colony-unreachable'),
    );
    // A also refuses to dial it.
    await assert.rejects(a.peer.ipfs.libp2p.dial(multiaddr(tcpAddress(outsider))));

    a.peer.allowed!.delete(idOf(b));
    await a.peer.ipfs.libp2p.hangUp(b.peer.ipfs.libp2p.peerId);
    await b.peer.ipfs.libp2p.dial(multiaddr(tcpAddress(a)), { signal: AbortSignal.timeout(5000) }).catch(() => {});
    const linked = () =>
      a.peer.ipfs.libp2p.getConnections().some((c: any) => c.remotePeer.toString() === idOf(b)) ||
      b.peer.ipfs.libp2p.getConnections().some((c: any) => c.remotePeer.toString() === idOf(a));
    await until(() => !linked(), 10000, "A's gate to close B's redial");
    a.peer.allowed!.add(idOf(b));
    await logA.close();
  });
});
