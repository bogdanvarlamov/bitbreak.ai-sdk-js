// Runs the children's book on one machine: four daemons (requester, story, prompts, images) in a
// private group with a swarm key and admin write access, mock models and placeholder images.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { generateSwarmKey, silentLogger } from '@bitbreak/sdk';
import { DaemonClient, startDaemon, type RunningDaemon } from '@bitbreak/daemon';
import { dialAddr, tmpDir, until } from '../../packages/sdk/test/helpers.js';
// @ts-expect-error plain JavaScript example
import { roleConfig } from './book.config.mjs';
// @ts-expect-error plain JavaScript example
import { makeBook, parseStory } from './make-book.mjs';

test('parseStory accepts fenced JSON and caps the book at 10 pages', () => {
  const s = parseStory(
    '```json\n{"title":"T","pages":[' + Array.from({ length: 12 }, () => '{"text":"x"}').join(',') + ']}\n```',
  );
  assert.equal(s.pages.length, 10);
  assert.throws(() => parseStory('{"title":"T","pages":[]}'), /no pages/);
});

test('four machines make a book with one illustration per page', { timeout: 180000 }, async () => {
  const dir = await tmpDir('book');
  const swarmKey = await generateSwarmKey();
  const daemons: RunningDaemon[] = [];
  const start = async (role: string, extra: any) => {
    const cfg = roleConfig(role, { useMock: true, dataDir: path.join(dir, role) });
    cfg.node = {
      ...cfg.node,
      ...extra,
      network: {
        mode: 'private',
        swarmKey,
        mdns: false,
        tcpPort: 0,
        wsPort: 0,
        listenHost: '127.0.0.1',
        ...(extra.network || {}),
      },
      encryption: { password: 'book-group-password' },
      scanMs: 300,
      logger: silentLogger,
    };
    const d = await startDaemon({ ...cfg, control: { port: 0 } });
    daemons.push(d);
    return d;
  };
  try {
    // The requester administers the group; the other machines name it as admin and are granted.
    const requester = await start('requester', { writeAccess: { mode: 'admin' } });
    const admins = [requester.node.identity().writeIdentity];
    const join = { writeAccess: { mode: 'admin', admins }, network: { bootstrap: [dialAddr(requester.node as any)] } };
    const workers = [await start('story', join), await start('prompts', join), await start('images', join)];
    await requester.node.grant(workers.map((w) => w.node.identity().writeIdentity));
    await until(() => workers.every((w) => w.node.identity().canWrite), 30000, 'grants replicate');

    const out = path.join(dir, 'book.html');
    const r = await makeBook({
      client: new DaemonClient({ dataDir: path.join(dir, 'requester') }),
      id: 'fox',
      idea: 'a fox and the moon',
      out,
      log: () => {},
    });
    assert.equal(r.pages, 4);
    const html = fs.readFileSync(out, 'utf8');
    assert.equal((html.match(/<img /g) || []).length, 4);
    assert.match(html, /The Fox Who Found the Moon/);
    assert.match(html, /data:image\/svg\+xml;base64,/);
    // Who did what.
    assert.equal(requester.node.task('fox-story')!.worker_id, workers[0].node.myId);
    assert.equal(requester.node.task('fox-prompt-1')!.worker_id, workers[1].node.myId);
    assert.equal(requester.node.task('fox-image-1')!.worker_id, workers[2].node.myId);
    assert.equal(requester.node.task('fox-book')!.worker_id, requester.node.myId);

    // Running it again with the same id reuses the story and the plan.
    const again = await makeBook({
      client: new DaemonClient({ dataDir: path.join(dir, 'requester') }),
      id: 'fox',
      idea: 'ignored',
      out,
      log: () => {},
    });
    assert.equal(again.pages, 4);
    assert.equal(requester.node.task('fox-story')!.claims.length, 1);
  } finally {
    await Promise.all(daemons.map((d) => d.stop()));
  }
});
