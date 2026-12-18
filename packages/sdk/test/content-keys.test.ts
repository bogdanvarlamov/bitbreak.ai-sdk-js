// Content keys (D21) on several real nodes in one private colony: what the log stores sealed and
// what it stores in the clear, a member admitted later reading the history, rotation after a
// removal leaving the removed member's node unable to read what follows, two keyholders rotating
// concurrently, gap filling over every epoch, and every node computing the same state.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { getBytes } from '../src/blocks.js';
import { blockEpoch, buildKeyring, currentEpochs, openBlock, opener, writeEpoch } from '../src/content.js';
import { DataDir } from '../src/datadir.js';
import type { BitbreakNode, Hash, RawEntry } from '../src/index.js';
import { tmpDir } from './colony.js';
import { bringIn, canSeal, replayed, startNode, stateOf, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 180000 };
const CHARTER = '# Charter\n\nPurpose: content keys.\n';
const SECRET = 'the secret plan';
const logOf = (n: BitbreakNode) => (n as any).held.log;
const libp2pOf = (n: BitbreakNode) => (n as any).held.peer.ipfs.libp2p;

/** The entries a node's log holds, as OrbitDB stores them: payloads exactly as written. */
async function rawEntries(n: BitbreakNode): Promise<RawEntry[]> {
  return (await logOf(n).db.log.values()).map((e: any) => ({ hash: e.hash, signer: '', payload: e.payload?.value }));
}

/** Hand an entry from one node's log to another's, as sync would: OrbitDB verifies and joins it. */
async function handOver(from: BitbreakNode, to: BitbreakNode, hash: Hash) {
  const entry = await logOf(from).db.log.get(hash);
  if (await logOf(to).db.log.joinEntry(entry)) logOf(to).db.events.emit('update', entry);
}

const deny = async () => true;
const DENY_ALL = {
  denyDialPeer: deny,
  denyDialMultiaddr: deny,
  denyInboundConnection: deny,
  denyOutboundConnection: deny,
};
const saved = new Map<BitbreakNode, Record<string, unknown>>();
/** Cut a node off from the others, both ways, until reconnect(). It keeps running and writing. */
async function cutOff(n: BitbreakNode) {
  const libp2p = libp2pOf(n);
  saved.set(n, { ...libp2p.components.connectionGater });
  Object.assign(libp2p.components.connectionGater, DENY_ALL);
  await Promise.all(libp2p.getPeers().map((p: unknown) => libp2p.hangUp(p)));
}
function reconnect(n: BitbreakNode) {
  const gater = libp2pOf(n).components.connectionGater;
  for (const k of Object.keys(DENY_ALL)) delete gater[k];
  Object.assign(gater, saved.get(n));
}

/** The parts of the state every node holding every key must agree on. */
const agreed = (n: BitbreakNode) => {
  const st = stateOf(n);
  return {
    entries: st.entries.map((e) => e.hash),
    invalid: st.invalid,
    sealed: [...st.sealed],
    epochs: [...st.epochs.entries()],
    tasks: [...st.tasks.keys()],
  };
};

describe('content keys on real nodes', { concurrency: false }, () => {
  let a: BitbreakNode; // the founder, a keyholder
  let b: BitbreakNode; // a founding member, the other keyholder
  let n: BitbreakNode; // admitted after the first tasks and blocks
  let q: BitbreakNode; // removed
  let l: BitbreakNode; // admitted after the rotation
  const qDir = tmpDir('ck-q');
  let early: Hash;
  let earlyBlock: string;
  let late: Hash;
  let lateBlock: string;

  before(async () => {
    ({ a, b } = await twoFounders('ck', { charter: CHARTER }));
  });
  after(() => stopNodes(a, b, n, q, l));

  test(
    'the log stores task bodies and blocks sealed, and membership, keys and the charter in the clear',
    T,
    async () => {
      early = await a.post({ label: 'early', instructions: SECRET });
      earlyBlock = await a.putBlock('early block');
      const raw = await rawEntries(a);
      const task = raw.find((e) => e.hash === early)!.payload as any;
      assert.equal(task.kind, 'task.post');
      assert.equal(task.body, undefined);
      assert.match(task.epoch, /^[0-9a-f]{32}$/);
      assert.ok(!JSON.stringify(task).includes(SECRET), 'the body is sealed');
      const clear = raw.filter((e) => !(e.payload as any).sealed).map((e) => (e.payload as any).kind);
      assert.ok(clear.includes('genesis') && clear.includes('member.join') && clear.includes('key.epoch'));
      assert.ok(clear.includes('doc.propose') && clear.includes('doc.sign'), "the charter's entries are clear");
      assert.ok(raw.every((e) => !(e.payload as any).sealed || (e.payload as any).kind.startsWith('task.')));
      const stored = await getBytes((a as any).held.peer.ipfs, earlyBlock);
      assert.equal(Buffer.from(stored.subarray(0, 16)).toString(), 'bitbreak-enc-v2:');
      assert.ok(!Buffer.from(stored).toString('latin1').includes('early block'));
      assert.equal(new TextDecoder().decode(await a.getBlock(earlyBlock)), 'early block');
    },
  );

  test('a member admitted after tasks and blocks were posted reads their bodies and blocks', T, async () => {
    n = await startNode('ck-n');
    await bringIn(a, n, { approval: 'auto' });
    await until(() => stateOf(n).tasks.get(early)?.instructions === SECRET, 30000, 'N to read the early task');
    assert.equal(new TextDecoder().decode(await n.getBlock(earlyBlock)), 'early block');
    assert.equal((await n.status()).sealed, 0);
    // Each keyholder granted N the epoch; the grants are valid on every node.
    const e = [...stateOf(a).epochs.values()][0];
    await until(() => stateOf(b).epochs.get(e.id)?.wraps.has(n.key), 30000, 'B to see N granted');
  });

  test('after a removal both keyholders rotate, and the removed node opens nothing written after it', T, async () => {
    q = await startNode('ck-q', qDir);
    await bringIn(a, q, { approval: 'auto' });
    const before = new Set(stateOf(a).epochs.keys());
    // B sees the removal but not A's new epoch, so the two keyholders rotate without seeing each other.
    await until(() => replayed(b, stateOf(q).members.get(q.key)!.joinedAt!), 30000, 'B to replay Q joining');
    // Every entry so far on both, so B can join the removal from what it holds while cut off.
    const synced = async () => {
      if (logOf(a).size !== logOf(b).size) return false;
      await new Promise((r) => setTimeout(r, 500));
      return logOf(a).size === logOf(b).size;
    };
    await until(synced, 30000, 'A and B to hold the same entries');
    await cutOff(b);
    const removal = await a.remove(q.key, { reason: 'done' });
    await until(() => stateOf(a).epochs.size > before.size, 30000, 'A to rotate');
    await handOver(a, b, removal);
    await until(() => stateOf(b).epochs.size > before.size, 30000, 'B to rotate');
    reconnect(b);
    await until(() => stateOf(a).epochs.size === before.size + 2, 60000, 'A to receive B’s epoch');
    await until(() => stateOf(b).epochs.size === before.size + 2, 60000, 'B to receive A’s epoch');
    for (const node of [a, b]) {
      const st = stateOf(node);
      const fresh = [...st.epochs.values()].filter((e) => !before.has(e.id));
      assert.deepEqual(new Set(fresh.map((e) => e.by)), new Set([a.key, b.key]), 'each keyholder wrote one');
      const current = currentEpochs(st, logOf(node).graph);
      assert.deepEqual(new Set(current.map((e) => e.id)), new Set(fresh.map((e) => e.id)), 'both are current');
      for (const e of current) assert.equal(e.wraps.has(q.key), false, 'no current epoch wraps Q');
      assert.ok(writeEpoch(st, logOf(node).graph, logOf(node).keyring));
    }

    late = await a.post({ label: 'late', instructions: 'after the removal' });
    lateBlock = await a.putBlock('late block');
    await until(() => stateOf(b).tasks.get(late)?.instructions === 'after the removal', 30000, 'B to read it');
    // Q's keyring from every entry the founder holds, with Q's own encryption key.
    const raw = await rawEntries(a);
    const address = logOf(a).address;
    const ring = buildKeyring(raw, q.key, DataDir.open(qDir).loadOrCreateEncryptionKey().privateKey, address);
    const open = opener(ring, address);
    const all = new Set(raw.map((e) => e.hash));
    const bodyOf = (h: Hash) => {
      const p = raw.find((e) => e.hash === h)!.payload as any;
      return open(p, p.epoch, p.sealed, all);
    };
    assert.equal((bodyOf(early) as any)?.instructions, SECRET, 'Q held the epoch it was granted');
    assert.equal(bodyOf(late), null, "Q holds no key for what A wrote after Q's removal");
    const sealedBlock = await getBytes((a as any).held.peer.ipfs, lateBlock);
    assert.equal(ring.candidates(blockEpoch(sealedBlock)!).length, 0);
    for (const epoch of ring.epochs())
      for (const key of ring.candidates(epoch)) assert.equal(openBlock(key, address, sealedBlock), null);
  });

  test('a member admitted after the rotation gets every epoch, and every node computes the same state', T, async () => {
    l = await startNode('ck-l');
    await bringIn(a, l, { approval: 'auto' });
    await until(() => stateOf(l).tasks.get(late)?.instructions === 'after the removal', 30000, 'L to read it');
    await until(() => stateOf(l).tasks.get(early)?.instructions === SECRET, 30000, 'L to read the history');
    for (const e of stateOf(a).epochs.values())
      await until(() => logOf(l).keyring.candidates(e.id).length > 0, 30000, `L to hold epoch ${e.id}`);
    assert.equal(new TextDecoder().decode(await l.getBlock(lateBlock)), 'late block');
    const nodes = [a, b, n, l];
    const same = () => nodes.every((x) => isDeepStrictEqual(agreed(x), agreed(a)));
    await until(same, 60000, 'every node to compute the same state');
    for (const x of [b, n, l]) assert.deepEqual(agreed(x), agreed(a));
    assert.deepEqual(agreed(a).sealed, [], 'no node holds a pending entry');
    for (const x of nodes) assert.equal(canSeal(x), true);
  });
});
