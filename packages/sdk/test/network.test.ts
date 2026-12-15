import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { getBytes, putBytes } from '../src/blocks.js';
import { ColonyCipher } from '../src/cipher.js';
import { announcedAddresses, createLog, logName, nodesTopic, openLog, parseLogName } from '../src/network.js';
import { BitbreakError, PROTOCOL, generateNetworkKey, type BitbreakErrorCode } from '../src/index.js';
import { K } from './colony.js';
import { startPeer, stopPeers, tcpAddress, until, type TestPeer } from './peers.js';

const T = { timeout: 90000 };
const refused = (code: BitbreakErrorCode, rule?: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && (rule === undefined || err.rule === rule);
const values = async (log: { db: any }) => (await log.db.all()).map((e: any) => e.value);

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
  });
});

describe('the colony cipher', () => {
  test('encrypts each message with its own IV, and decrypts only with the same password and colony', async () => {
    const cipher = new ColonyCipher('correct horse');
    await cipher.bind('/orbitdb/zdpuColonyA');
    const msg = new TextEncoder().encode('the same message');
    const first = await cipher.encrypt(msg);
    assert.notDeepEqual(await cipher.encrypt(msg), first, 'a new IV every time');
    assert.deepEqual(await cipher.decrypt(first), msg);
    const otherPassword = new ColonyCipher('wrong horse');
    await otherPassword.bind('/orbitdb/zdpuColonyA');
    await assert.rejects(otherPassword.decrypt(first));
    const otherColony = new ColonyCipher('correct horse');
    await otherColony.bind('/orbitdb/zdpuColonyB');
    await assert.rejects(otherColony.decrypt(first));
    const changed = Uint8Array.from(first);
    changed[changed.length - 1] ^= 1;
    await assert.rejects(cipher.decrypt(changed));
  });
});

describe('colony network', { concurrency: false }, () => {
  let networkKey: string;
  let a: TestPeer;
  let b: TestPeer;
  let outsider: TestPeer | undefined;

  before(async () => {
    networkKey = await generateNetworkKey();
    a = await startPeer('net-a', { networkKey });
    b = await startPeer('net-b', { networkKey, bootstrap: [tcpAddress(a)] });
  });
  after(() => stopPeers(a, b, outsider));

  test('nodes with the network key sync a log anyone can write to, and report their connection', T, async () => {
    const logA = await createLog(a.peer, { cipher: null });
    assert.equal(logA.founder, a.key, "the log's name commits to its founder's member key");
    assert.equal(parseLogName(logA.name)?.protocol, PROTOCOL);
    await logA.append({ n: 1 });
    assert.equal(logA.status().lastUpdate, null, "a node's own entries are not received entries");

    const logB = await openLog(b.peer, logA.address, { cipher: null, timeoutMs: 20000 });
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

  test("a node without the colony's network key can't connect", T, async () => {
    const logA = await createLog(a.peer, { cipher: null });
    outsider = await startPeer('net-outsider', { networkKey: await generateNetworkKey(), bootstrap: [tcpAddress(a)] });
    assert.equal(outsider.peer.ipfs.libp2p.getPeers().length, 0);
    await assert.rejects(
      openLog(outsider.peer, logA.address, { cipher: null, timeoutMs: 3000 }),
      refused('block_not_found', 'colony-unreachable'),
    );
    await logA.close();
  });

  test('a password encrypts entries and blocks, and opening checks whether the colony has one', T, async () => {
    const logA = await createLog(a.peer, { cipher: new ColonyCipher('secret words') });
    assert.equal(logA.encrypted, true);
    const h = await logA.append({ text: 'plain words here' });
    const stored = Buffer.from(await logA.db.log.storage.get(h));
    assert.equal(stored.includes('plain words here'), false, 'entries are stored and sent encrypted');

    await assert.rejects(
      openLog(b.peer, logA.address, { cipher: null, timeoutMs: 20000 }),
      refused('wrong_password', 'password-required'),
    );
    const logB = await openLog(b.peer, logA.address, { cipher: new ColonyCipher('secret words'), timeoutMs: 20000 });
    await until(async () => (await values(logB)).length === 1, 30000, 'B to read the entry');
    assert.deepEqual(await values(logB), [{ text: 'plain words here' }]);

    const cipher = new ColonyCipher('secret words');
    await cipher.bind(logA.address);
    const cid = await putBytes(a.peer.ipfs, 'block text', { cipher });
    assert.equal(new TextDecoder().decode(await getBytes(a.peer.ipfs, cid, { cipher })), 'block text');
    await assert.rejects(getBytes(a.peer.ipfs, cid), /no colony password/);

    const plain = await createLog(a.peer, { cipher: null });
    await assert.rejects(
      openLog(b.peer, plain.address, { cipher: new ColonyCipher('secret words'), timeoutMs: 20000 }),
      refused('wrong_password', 'no-password'),
    );
    await Promise.all([logA.close(), logB.close(), plain.close()]);
  });
});
