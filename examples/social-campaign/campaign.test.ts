// Runs the campaign plan with all six roles in one process and mock handlers: the same configs
// the Compose services use, without Docker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { silentLogger } from '@bitbreak/sdk';
import { startDaemon, type RunningDaemon } from '@bitbreak/daemon';
import { dialAddr, tmpDir, until } from '../../packages/sdk/test/helpers.js';
// @ts-expect-error plain JavaScript example
import { roleConfig } from './campaign.config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const net = { mode: 'private' as const, mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };

test('the campaign plan runs through ideas, judged drafts, engagement and ranking', { timeout: 180000 }, async () => {
  const dir = await tmpDir('campaign');
  const inbox = path.join(dir, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const daemons: RunningDaemon[] = [];
  const start = async (role: string, bootstrap: string[] = []) => {
    const cfg = roleConfig(role, {
      useMock: true,
      dataDir: path.join(dir, role),
      inboxDir: role === 'requester' ? inbox : undefined,
    });
    cfg.node = {
      ...cfg.node,
      network: { ...net, bootstrap },
      writeAccess: { mode: 'open' },
      scanMs: 300,
      logger: silentLogger,
    };
    const d = await startDaemon({ ...cfg, control: { port: 0 } });
    daemons.push(d);
    return d;
  };
  try {
    const requester = await start('requester');
    const boot = [dialAddr(requester.node as any)];
    for (const role of ['ideas', 'drafter', 'judge', 'engagement', 'ranker']) await start(role, boot);

    fs.copyFileSync(path.join(here, 'plan.json'), path.join(inbox, 'plan.json'));
    const node = requester.node;
    await until(
      () => node.plans().find((p: any) => p.plan_id === 'launch-campaign')?.completed,
      150000,
      'campaign plan completes',
    );

    // Every draft was accepted by the judge, not by the requester.
    for (const n of [1, 2, 3]) {
      const t = node.task(`draft-${n}`)!;
      assert.equal(t.receipt!.role, 'delegate');
      assert.equal(t.receipt!.delegated_to, 'judge');
    }
    const draft = await node.getResult('draft-2');
    assert.match(draft.text!, /idea 2/, 'the drafter got the ideas through needs');
    const rank = await node.getResult('rank');
    assert.match(rank.text!, /# Ranking\n1\. draft-3/);
    assert.ok(fs.existsSync(path.join(inbox, 'plan.json.queued')));
  } finally {
    await Promise.all(daemons.map((d) => d.stop()));
  }
});
