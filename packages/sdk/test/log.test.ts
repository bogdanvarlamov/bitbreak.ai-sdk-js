import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { IPFSAccessController } from '@orbitdb/core';
import { ColonyLog } from '../src/log.js';
import { BitbreakError, ONTOLOGY_SHA256, PROTOCOL, buildEnvelope, type BitbreakErrorCode } from '../src/index.js';
import { encOf } from './colony.js';
import { connectPeers, startPeer, stopPeers, until, type TestPeer } from './peers.js';

const T = { timeout: 90000 };
const refused = (code: BitbreakErrorCode, found?: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && (found === undefined || err.details?.found === found);
const genesis = (p: TestPeer, protocol = PROTOCOL) =>
  buildEnvelope(
    'genesis',
    {},
    {
      name: 'log test',
      protocol,
      ontology: ONTOLOGY_SHA256,
      founder: p.key,
      private: true,
      peer: p.peer.ipfs.libp2p.peerId.toString(),
      enc: encOf(p.key),
    },
  );
const invite = { as: 'founding', ticket: 'A'.repeat(43), uses: 1, expires: Date.now() + 60000, approval: 'auto' };

describe('replaying the colony log', { concurrency: false }, () => {
  let a: TestPeer;
  let b: TestPeer;

  before(async () => {
    a = await startPeer('log-a', { private: true });
    b = await startPeer('log-b', { private: true });
    await connectPeers(a, b);
  });
  after(() => stopPeers(a, b));

  test("every node replays the log, with each entry's signer, links and clock read from OrbitDB", T, async () => {
    const logA = await ColonyLog.create(a.peer);
    await logA.append(genesis(a));
    const invitation = await logA.append(buildEnvelope('member.invite', {}, invite));
    const peerB = b.peer.ipfs.libp2p.peerId.toString();
    const admission = await logA.append(
      buildEnvelope('member.admit', { invitation }, { key: b.key, peer: peerB, enc: encOf(b.key) }),
    );
    const st = await logA.refresh();
    assert.equal(st.colony, 'founding');
    assert.equal(st.members.get(b.key)?.state, 'admitted');

    const logB = await ColonyLog.open(b.peer, logA.address, { timeoutMs: 20000 });
    assert.equal(await logB.ready(20000), true);
    await until(() => logB.state.admissions.has(admission), 30000, 'B to replay its admission');
    assert.equal(logB.state.genesis?.founder, a.key);

    await logB.append(buildEnvelope('member.join', { admission }, { name: 'B' }));
    // A replays on its own after the update arrives, without anyone calling refresh.
    await until(() => logA.state.members.get(b.key)?.founding, 30000, 'A to replay B joining');
    assert.equal(logA.state.members.get(b.key)?.name, 'B');
    // Honest writers' clocks pass the clock rule: OrbitDB gives each entry its identity's key as
    // clock id and a time past every entry it links to.
    assert.equal(logA.state.invalid.length, 0);
    assert.equal(logA.graph.next.size, 4);
    await Promise.all([logA.close(), logB.close()]);
  });

  test('opening refuses a colony of another protocol version, by its genesis or by its log name', T, async () => {
    const logA = await ColonyLog.create(a.peer);
    await logA.append(genesis(a, 'bitbreak/0.1'));
    const logB = await ColonyLog.open(b.peer, logA.address, { timeoutMs: 20000 });
    await assert.rejects(logB.ready(20000), refused('unsupported_protocol', 'bitbreak/0.1'));

    const other = await a.peer.orbitdb.open(`bitbreak/0.1/${a.key}/${randomBytes(16).toString('hex')}`, {
      type: 'events',
      AccessController: IPFSAccessController({ write: ['*'] }),
    });
    await assert.rejects(
      ColonyLog.open(b.peer, other.address, { timeoutMs: 20000 }),
      refused('unsupported_protocol', 'bitbreak/0.1'),
    );
    await Promise.all([logA.close(), logB.close(), other.close()]);
  });
});
