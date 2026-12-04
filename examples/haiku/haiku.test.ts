// Runs the haiku example end to end with the mock handler. The first answer for some topics is
// two lines, so the accept function's retry path runs too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { mock, silentLogger } from '@bitbreak/sdk';
import { tmpDir } from '../../packages/sdk/test/helpers.js';
// @ts-expect-error plain JavaScript example
import { makeHaiku, acceptIfThreeLines, topics } from './haiku.mjs';

test('101 distinct topics and the three-line rule', () => {
  assert.equal(new Set(topics()).size, 101);
  assert.equal(acceptIfThreeLines({ text: 'a\nb\nc' }), true);
  assert.equal(acceptIfThreeLines({ text: 'a\nb' }).ok, false);
});

test('the example writes 101 accepted haiku', { timeout: 180000 }, async () => {
  const dir = await tmpDir('haiku');
  const out = path.join(dir, '101-haiku-collection.md');
  const firstTry = new Set<string>();
  const handler = mock({
    output: (task: any) => {
      // Every 10th topic first comes back as two lines and is rejected, then retried.
      if (task.payload.n % 10 === 0 && !firstTry.has(task.task_id)) {
        firstTry.add(task.task_id);
        return 'only\ntwo lines';
      }
      return `${task.payload.topic}\nline two\nline three`;
    },
  });
  const r = await makeHaiku({
    count: 101,
    out,
    dataDir: path.join(dir, 'data'),
    handler,
    logger: silentLogger,
  });
  assert.equal(r.count, 101);
  const md = fs.readFileSync(out, 'utf8');
  assert.equal((md.match(/^## /gm) || []).length, 101);
  assert.doesNotMatch(md, /two lines/);
});
