// Late entries across nodes (4.5, 15.4). A node cut off from the others keeps writing: it claims a
// task that another node claims meanwhile, and writes a record. Once it reconnects, the others
// receive its entries late, and its claim sorts before the claim they had already applied. Every
// node must then hold the state Replay computes from all the entries, and the follow feeds, one
// waiting and one resumed from a cursor, must return the late entries.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { BitbreakNode, FollowItem, Hash } from '../src/index.js';
import { bringIn, replayed, startNode, stateOf, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 180000 };
const deny = async () => true;
/** Connection gater checks that refuse every dial, and every connection either way. */
const DENY_ALL = {
  denyDialPeer: deny,
  denyDialMultiaddr: deny,
  denyInboundConnection: deny,
  denyOutboundConnection: deny,
};
const libp2pOf = (n: BitbreakNode) => (n as any).held.peer.ipfs.libp2p;
/** The membership gate's checks a cut-off node had, to put back on reconnect. */
const saved = new Map<BitbreakNode, Record<string, unknown>>();

/**
 * Cut a node off from the others: close its connections and refuse every new one, either way, until
 * reconnect(). libp2p asks its connection gater on every dial and every inbound connection, so the
 * node keeps running and writing to its own copy of the log.
 */
async function cutOff(n: BitbreakNode) {
  const libp2p = libp2pOf(n);
  saved.set(n, { ...libp2p.components.connectionGater });
  Object.assign(libp2p.components.connectionGater, DENY_ALL);
  await Promise.all(libp2p.getPeers().map((p: unknown) => libp2p.hangUp(p)));
}

/** Let a cut-off node connect again, through its own gate. It redials the addresses in its ticket on its own. */
function reconnect(n: BitbreakNode) {
  const gater = libp2pOf(n).components.connectionGater;
  for (const k of Object.keys(DENY_ALL)) delete gater[k];
  Object.assign(gater, saved.get(n));
}

async function collect(feed: AsyncGenerator<FollowItem>): Promise<FollowItem[]> {
  const out: FollowItem[] = [];
  for await (const item of feed) out.push(item);
  return out;
}

describe('late entries across nodes', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;
  let n: BitbreakNode; // the node that is cut off

  before(async () => {
    ({ a, b } = await twoFounders('late'));
    n = await startNode('late-n');
    await bringIn(a, n);
    const join = stateOf(n).members.get(n.key)!.joinedAt!;
    await until(() => replayed(a, join) && replayed(b, join), 30000, 'every node to replay N joining');
  });
  after(() => stopNodes(a, b, n));

  test(
    'a node cut off from the others writes entries, and once it reconnects every node and feed has them',
    T,
    async () => {
      const task = await a.post({
        label: 'once',
        worker_type: 'writer',
        instructions: 'One attempt only',
        attempts: 1,
      });
      await until(() => replayed(b, task) && replayed(n, task), 30000, 'every node to replay the task');
      // A feed on A that waits for new entries, and a cursor on B to resume from after the cut.
      const fromA: Hash[] = [];
      const ac = new AbortController();
      const reading = (async () => {
        for await (const item of a.follow({ filter: 'work', signal: ac.signal })) fromA.push(item.entry.hash);
      })();
      const seenByB = await collect(b.follow({ filter: 'work', wait: false }));
      assert.equal(seenByB.at(-1)?.entry.hash, task);
      const cursor = seenByB.at(-1)!.cursor;

      await cutOff(n);
      await until(async () => (await n.status()).peers === 0, 30000, 'N to be cut off');
      // While N is cut off, A writes a record, and B claims the task once it has seen the record.
      const note = await a.record('rec:test/note', { text: 'from A' });
      await until(() => replayed(b, note), 30000, "B to replay A's record");
      const claimB = await b.claim(task);
      await until(() => fromA.includes(claimB), 30000, "A's feed to return B's claim");
      // N, which has seen neither, claims the task too, and writes a record.
      assert.equal(replayed(n, note) || replayed(n, claimB), false, 'N receives nothing while it is cut off');
      const claimN = await n.claim(task);
      const noteN = await n.record('rec:test/note', { text: 'from N, while cut off' });
      assert.deepEqual(
        stateOf(a)
          .tasks.get(task)!
          .claims.map((c) => c.id),
        [claimB],
      );
      assert.deepEqual(
        stateOf(n)
          .tasks.get(task)!
          .claims.map((c) => c.id),
        [claimN],
      );

      reconnect(n);
      const held = (x: BitbreakNode) =>
        [...stateOf(x).entries, ...stateOf(x).invalid]
          .map((e) => e.hash)
          .sort()
          .join(' ');
      await until(() => held(a) === held(n) && held(b) === held(n), 60000, 'every node to hold every entry');

      // N's claim sorts before B's, which A and B had applied, so B's claim no longer counts on any node.
      const order: Hash[] = (await (a as any).held.log.db.log.values()).map((e: any) => e.hash);
      assert.ok(order.indexOf(claimN) < order.indexOf(claimB), "N's claim belongs before B's in the log's order");
      for (const x of [a, b, n]) {
        const t = (await x.task(task))!;
        assert.deepEqual([t.state, t.claims.map((c) => [c.id, c.by])], ['claimed', [[claimN, n.key]]]);
        const invalid = (await x.invalid()).find((e) => e.hash === claimB);
        assert.deepEqual([invalid?.signer, invalid?.rule], [b.key, 'no-attempts']);
        assert.ok(
          (await x.entries({ kind: 'rec:test/note' })).some((e) => e.hash === noteN),
          "N's record counts",
        );
      }
      assert.deepEqual(stateOf(b), stateOf(a), 'B holds the state Replay computes from every entry');
      assert.deepEqual(stateOf(n), stateOf(a), 'so does N');

      // A's waiting feed returns N's entries after B's claim, which it returned before they arrived.
      await until(() => fromA.includes(noteN), 30000, "A's feed to return N's entries");
      ac.abort();
      await reading;
      assert.deepEqual(fromA, [task, note, claimB, claimN, noteN]);
      // A feed on B resumed from the cursor it took before the cut returns them too, in the log's order.
      const resumed = await collect(b.follow({ cursor, filter: 'work', wait: false }));
      const late = [note, claimN, noteN];
      assert.deepEqual(
        resumed.map((i) => i.entry.hash),
        stateOf(b)
          .entries.map((e) => e.hash)
          .filter((h) => late.includes(h)),
      );
      assert.equal(resumed.length, late.length);
    },
  );
});
