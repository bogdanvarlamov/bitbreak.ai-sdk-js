// Finding the colony's nodes (3.5). Tests run without mDNS, and a ticket names only the inviter's
// node and the nodes it knows. The founder invites a judge and the co-founder invites a worker, so
// neither's ticket names the other's node. The judge must still reach the worker's node
// through the colony's topic: only that node holds the worker's results.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { acceptIfChecksPass, mock, parseTicket, type BitbreakNode } from '../src/index.js';
import { connected, logLines, peerIdOf, replayed, signCharter, startNode, stopNodes, until } from './peers.js';

const T = { timeout: 120000 };

describe('the colony topic', { concurrency: false }, () => {
  let f: BitbreakNode; // the founder
  let c: BitbreakNode; // the co-founder
  let j: BitbreakNode; // a member the founder invites, who judges
  let w: BitbreakNode; // a member the co-founder invites, who works

  before(async () => {
    [f, c, j, w] = await Promise.all(['topic-f', 'topic-c', 'topic-j', 'topic-w'].map((n) => startNode(n)));
  });
  after(() => stopNodes(f, c, j, w));

  test(
    'a member the founder invited reaches one the co-founder invited, and fetches its results as its judge',
    T,
    async () => {
      await f.found({ name: 'topic', private: true });
      await c.open((await f.invite({ approval: 'auto' })).ticket);
      await c.join();
      await until(async () => (await f.colony()).foundingMembers.includes(c.key), 30000, 'F to see C join');
      await signCharter(f, c, '# Charter\n\nPurpose: tests.\n');

      const toJudge = parseTicket((await f.invite({ approval: 'auto' })).ticket);
      const toWorker = parseTicket((await c.invite({ approval: 'auto' })).ticket);
      assert.ok(
        toJudge.bootstrap.every((a) => a.endsWith(`/p2p/${peerIdOf(f)}`)),
        "the judge's ticket names only the founder's node",
      );
      await j.open(toJudge);
      await w.open(toWorker);
      assert.ok(
        toWorker.bootstrap.every((a) => !a.includes(peerIdOf(j))),
        "the worker's ticket doesn't name the judge's node",
      );
      // open() resolves once the genesis arrived; an admission another node wrote can come after it.
      for (const n of [j, w]) await until(async () => (await n.needs()).admission, 30000, 'each to see its admission');
      const joins = [await j.join(), await w.join()];
      await until(() => joins.every((h) => replayed(f, h)), 30000, 'F to replay both joins');
      await until(() => connected(j, w), 30000, 'the judge to reach the worker through the colony topic');
      const heard = (a: BitbreakNode, b: BitbreakNode) =>
        logLines(a).some((l) => l.includes("on the colony's topic") && l.includes(peerIdOf(b).slice(-4)));
      assert.ok(heard(j, w) || heard(w, j), 'one of them dialed the other after hearing its announcement');

      const serving = w.work({ types: ['writer'], handler: mock({ output: 'a result only the worker holds' }) });
      const judging = j.judgeWith({ accept: acceptIfChecksPass });
      try {
        const task = await f.post({ label: 'essay', worker_type: 'writer', instructions: 'Write it', judge: j.key });
        await until(async () => (await f.task(task))?.settled, 60000, 'the judge to give its verdict');
        const [d] = (await f.task(task))!.deliveries;
        assert.deepEqual([d.by, d.verdict?.by, d.verdict?.verdict], [w.key, j.key, 'accept']);
        assert.ok(
          d.verdict!.checks.every((x) => x.ok),
          "the judge's node fetched the result from the worker's",
        );
        assert.equal((await j.result(task)).text, 'a result only the worker holds');
      } finally {
        await serving.stop();
        await judging.stop();
      }
    },
  );
});
