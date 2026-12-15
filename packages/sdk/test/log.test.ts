import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { IPFSAccessController } from '@orbitdb/core';
import { ColonyCipher } from '../src/cipher.js';
import { ColonyLog } from '../src/log.js';
import {
  BitbreakError,
  ONTOLOGY_SHA256,
  PROTOCOL,
  buildEnvelope,
  generateNetworkKey,
  type BitbreakErrorCode,
  type Key,
} from '../src/index.js';
import { startPeer, stopPeers, tcpAddress, until, type TestPeer } from './peers.js';

const T = { timeout: 90000 };
const refused = (code: BitbreakErrorCode, found?: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && (found === undefined || err.details?.found === found);
const genesis = (founder: Key, protocol = PROTOCOL) =>
  buildEnvelope('genesis', {}, { name: 'log test', protocol, ontology: ONTOLOGY_SHA256, founder });

describe('replaying the colony log', { concurrency: false }, () => {
  let a: TestPeer;
  let b: TestPeer;

  before(async () => {
    const networkKey = await generateNetworkKey();
    a = await startPeer('log-a', { networkKey });
    b = await startPeer('log-b', { networkKey, bootstrap: [tcpAddress(a)] });
  });
  after(() => stopPeers(a, b));

  test("every node replays the log, with each entry's signer read from its OrbitDB identity", T, async () => {
    const logA = await ColonyLog.create(a.peer, { cipher: null });
    await logA.append(genesis(a.key));
    const invitation = await logA.append(buildEnvelope('member.invite', {}, { key: b.key, as: 'founding' }));
    const st = await logA.refresh();
    assert.equal(st.colony, 'founding');
    assert.deepEqual([...st.members.keys()], [a.key]);

    const logB = await ColonyLog.open(b.peer, logA.address, { cipher: null, timeoutMs: 20000 });
    assert.equal(await logB.ready(20000), true);
    await until(() => logB.state.invitations.has(invitation), 30000, 'B to replay the invitation');
    assert.equal(logB.state.genesis?.founder, a.key);

    await logB.append(buildEnvelope('member.join', { invitation }, { name: 'B' }));
    // A replays on its own after the update arrives, without anyone calling refresh.
    await until(() => logA.state.members.get(b.key)?.founding, 30000, 'A to replay B joining');
    assert.equal(logA.state.members.get(b.key)?.name, 'B');
    assert.equal(logA.state.invalid.length, 0);
    await Promise.all([logA.close(), logB.close()]);
  });

  test("opening reports a password that doesn't decrypt the log", T, async () => {
    const logA = await ColonyLog.create(a.peer, { cipher: new ColonyCipher('the right one') });
    await logA.append(genesis(a.key));
    const logB = await ColonyLog.open(b.peer, logA.address, { cipher: new ColonyCipher('a wrong one') });
    await assert.rejects(logB.ready(20000), refused('wrong_password'));
    assert.equal(logB.state.genesis, null, 'the node shows no colony instead of an empty one');
    await Promise.all([logA.close(), logB.close()]);
  });

  test('opening refuses a colony of another protocol version, by its genesis or by its log name', T, async () => {
    const logA = await ColonyLog.create(a.peer, { cipher: null });
    await logA.append(genesis(a.key, 'bitbreak/0.3'));
    const logB = await ColonyLog.open(b.peer, logA.address, { cipher: null, timeoutMs: 20000 });
    await assert.rejects(logB.ready(20000), refused('unsupported_protocol', 'bitbreak/0.3'));

    const later = await a.peer.orbitdb.open(`bitbreak/0.3/${a.key}/${randomBytes(16).toString('hex')}`, {
      type: 'events',
      AccessController: IPFSAccessController({ write: ['*'] }),
    });
    await assert.rejects(
      ColonyLog.open(b.peer, later.address, { cipher: null, timeoutMs: 20000 }),
      refused('unsupported_protocol', 'bitbreak/0.3'),
    );
    await Promise.all([logA.close(), logB.close(), later.close()]);
  });
});
