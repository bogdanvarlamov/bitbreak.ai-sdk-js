// A plan of more than 1,000 tasks closes through the public API. The plan-closed record names only
// the plan, so its size doesn't depend on how many tasks the plan holds.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { PLAN_CLOSED, createNode, silentLogger } from '../src/index.js';
import { tmpDir } from './colony.js';

const COUNT = 1001;

test('a plan of 1,001 tasks closes, and the record names only the plan', { timeout: 300000 }, async () => {
  const dir = tmpDir('plan-size');
  const network = { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };
  const node = await createNode({ dataDir: path.join(dir, 'node'), network, logger: silentLogger });
  try {
    await node.found({ name: 'big', private: true });
    await node.sign(await node.propose({ kind: 'charter', text: '# Big plans\n' }));
    await node.postPlan({
      name: 'big',
      tasks: Array.from({ length: COUNT }, (_, i) => ({
        label: `t-${i}`,
        worker_type: 'any',
        instructions: `task ${i}`,
      })),
    });
    const closed = await node.closePlan('big');
    const plan = (await node.plans()).find((p) => p.name === 'big');
    assert.ok(plan);
    assert.deepEqual([plan.tasks.length, plan.closed], [COUNT, closed]);
    const [record] = await node.entries({ kind: PLAN_CLOSED });
    assert.deepEqual([record.hash, record.refs, record.body], [closed, {}, { plan: 'big' }]);
  } finally {
    await node.stop();
  }
});
