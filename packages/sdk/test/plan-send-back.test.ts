// A colony of two on one machine, through the public API, runs a plan of 100 tasks to the end. The
// lead founds a private colony, invites the worker as a co-founder, and both sign a charter that
// names their roles. The lead posts a plan addressed to the worker's role and judges each answer:
// three lines are accepted, anything else goes back. The worker's first answer on every tenth task
// is two lines, so it is sent back, and the retry carries the reason.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  createNode,
  mock,
  parseRules,
  silentLogger,
  type AcceptFn,
  type BitbreakNode,
  type FollowOptions,
  type Task,
} from '../src/index.js';
import { tmpDir } from './colony.js';

const COUNT = 100;

const threeLines: AcceptFn = (result) => {
  const lines = (result.text ?? '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length === 3 ? true : { verdict: 'send-back', note: `expected 3 lines, got ${lines.length}` };
};

function charter(lead: string, worker: string) {
  const rules = { roles: { lead: [lead], worker: [worker] } };
  return ['# Test colony', '', '```json bitbreak-rules', JSON.stringify(rules, null, 2), '```', ''].join('\n');
}

/** The first entry a node holds that matches a filter, waiting until one arrives. */
async function first(node: BitbreakNode, filter: FollowOptions['filter']) {
  for await (const { entry } of node.follow({ filter })) return entry;
  throw new Error('follow ended');
}

test('the charter names both roles', () => {
  const [lead, worker] = ['02' + 'a'.repeat(64), '02' + 'b'.repeat(64)];
  const parsed = parseRules(charter(lead, worker));
  assert.ok(parsed.ok && parsed.found);
  assert.deepEqual(parsed.rules.roles, { lead: [lead], worker: [worker] });
});

test('a plan of 100 tasks finishes, and answers sent back are redone knowing why', { timeout: 180000 }, async () => {
  const dir = tmpDir('plan-send-back');
  const network = { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };
  const logger = silentLogger;
  const lead = await createNode({ dataDir: path.join(dir, 'lead'), network, logger });
  const worker = await createNode({ dataDir: path.join(dir, 'worker'), network, logger });
  const redone: number[] = [];
  const reasons = new Set<string | null>();
  try {
    await lead.found({ name: 'test', private: true });
    const { details } = await lead.invite(worker.key);
    await worker.open(details);
    await first(worker, 'addressed-to-me');
    await worker.join({ name: 'worker' });
    await first(lead, { kind: 'member.join', signer: worker.key });

    const version = await lead.propose({ kind: 'charter', text: charter(lead.key, worker.key) });
    await lead.sign(version);
    const asked = await first(worker, 'addressed-to-me');
    await worker.sign(asked.hash);
    await first(lead, { kind: 'doc.sign', signer: worker.key });

    worker.work({
      types: ['lines'],
      handler: mock({
        output: (task: Task) => {
          const { n } = task.data as { n: number };
          if (n % 10 === 0 && task.attempt === 1) return 'only\ntwo lines';
          if (task.attempt > 1) {
            redone.push(n);
            reasons.add(task.last_reason);
          }
          return `item ${n}\nline two\nline three`;
        },
      }),
    });
    lead.judgeWith({ types: ['lines'], accept: threeLines });

    const label = (i: number) => `task-${String(i + 1).padStart(3, '0')}`;
    const { tasks } = await lead.postPlan({
      name: 'lines',
      tasks: Array.from({ length: COUNT }, (_, i) => ({
        label: label(i),
        worker_type: 'lines',
        to: 'role:worker',
        instructions: `Write three lines about item ${i + 1}.`,
        data: { n: i + 1 },
        attempts: 3,
      })),
    });
    await lead.closePlan('lines');

    for await (const _ of lead.follow({ filter: { kind: ['task.judge', 'task.fail'] } })) {
      const plan = (await lead.plans()).find((p) => p.name === 'lines');
      if (plan && plan.progress.accepted + plan.stuck.length === COUNT) break;
    }

    const texts: string[] = [];
    for (let i = 0; i < COUNT; i++) {
      const task = await lead.task(tasks[label(i)]);
      assert.ok(task, `${label(i)} is missing`);
      assert.equal(task.state, 'accepted', `${task.label} is ${task.state}`);
      texts.push((await lead.result(task.id)).text ?? '');
    }
    assert.equal(texts.length, COUNT);
    assert.ok(texts.every((t) => !t.includes('two lines')));
    assert.deepEqual(
      redone.sort((a, b) => a - b),
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
    );
    assert.deepEqual([...reasons], ['expected 3 lines, got 2'], 'the worker got the reason its answer was sent back');
  } finally {
    await Promise.all([worker.stop(), lead.stop()]);
  }
});
