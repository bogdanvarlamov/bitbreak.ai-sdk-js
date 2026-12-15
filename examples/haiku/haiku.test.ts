// Runs the haiku example end to end with the mock handler. The poet's first answer on every tenth
// topic is two lines, so the editor's node sends it back, and the poet writes it again knowing why.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mock, parseRules, silentLogger, type Task } from '@bitbreak/sdk';
// @ts-expect-error plain JavaScript example
import { acceptIfThreeLines, charter, makeHaiku, topics } from './haiku.mjs';

test('101 distinct topics, the three-line rule, and a charter that names both roles', () => {
  assert.equal(new Set(topics()).size, 101);
  assert.equal(acceptIfThreeLines({ text: 'a\nb\nc\n' }), true);
  assert.deepEqual(acceptIfThreeLines({ text: 'a\nb' }), { verdict: 'send-back', note: 'expected 3 lines, got 2' });
  const [editor, poet] = ['02' + 'a'.repeat(64), '02' + 'b'.repeat(64)];
  const parsed = parseRules(charter(editor, poet));
  assert.ok(parsed.ok && parsed.found);
  assert.deepEqual(parsed.rules.roles, { editor: [editor], poet: [poet] });
});

test('the example writes 101 haiku, and answers of two lines go back to the poet', { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitbreak-haiku-test-'));
  const out = path.join(dir, '101-haiku-collection.md');
  const redone: number[] = [];
  const reasons = new Set<string | null>();
  const handler = mock({
    output: (task: Task) => {
      const { topic, n } = task.data as { topic: string; n: number };
      if (n % 10 === 0 && task.attempt === 1) return 'only\ntwo lines';
      if (task.attempt > 1) {
        redone.push(n);
        reasons.add(task.last_reason);
      }
      return `${topic}\nline two\nline three`;
    },
  });
  const r = await makeHaiku({ count: 101, out, dataDir: path.join(dir, 'data'), handler, logger: silentLogger });
  assert.equal(r.count, 101);
  const md = fs.readFileSync(out, 'utf8');
  assert.equal((md.match(/^## /gm) || []).length, 101);
  assert.doesNotMatch(md, /two lines/);
  assert.deepEqual(
    redone.sort((a, b) => a - b),
    [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
  );
  assert.deepEqual([...reasons], ['expected 3 lines, got 2'], 'the poet got the reason its answer was sent back');
});
