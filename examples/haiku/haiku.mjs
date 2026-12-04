// 101 haiku on one machine: post a plan of 101 tasks, let this same node write them through an
// OpenAI-compatible model, accept only three-line answers, and export the collection.
//
//   node haiku.mjs                 # OpenAI (set OPENAI_API_KEY)
//   node haiku.mjs --count 5       # a short test run
//   node haiku.mjs --mock          # no model at all
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createNode, mock, openaiChat } from '@bitbreak/sdk';

const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
const SUBJECTS = [
  'rain',
  'a train station',
  'an old cat',
  'the sea',
  'a city at night',
  'snowfall',
  'a garden',
  'the moon',
  'a kettle',
  'mountains',
  'a library',
  'fireflies',
  'a bicycle',
  'fog',
  'a lighthouse',
  'bread baking',
  'a river',
  'crows',
  'a market',
  'thunder',
  'a paper boat',
  'tea',
  'a bridge',
  'falling leaves',
  'a fox',
  'a festival',
];

/** 101 distinct topics. */
export function topics(count = 101) {
  const out = [];
  for (let i = 0; out.length < count; i++)
    out.push(`${SUBJECTS[i % SUBJECTS.length]} in ${SEASONS[Math.floor(i / SUBJECTS.length) % SEASONS.length]}`);
  return out;
}

/** A haiku is accepted when it is exactly three non-empty lines. */
export function acceptIfThreeLines(result) {
  const lines = (result.text || '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length === 3 ? true : { ok: false, reason: `expected 3 lines, got ${lines.length}`, retry: true };
}

export async function makeHaiku({
  count = 101,
  out = '101-haiku-collection.md',
  dataDir = './haiku-data',
  handler,
  logger,
} = {}) {
  const node = await createNode({
    group: 'haiku',
    dataDir,
    // One machine, no network needed.
    network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
    scanMs: 1000,
    logger,
  });
  try {
    node.work({ types: ['haiku'], handler });
    const planId = `haiku-${Date.now()}`;
    const list = topics(count);
    await node.postPlan(
      {
        plan_id: planId,
        // One wave: every haiku can be written in parallel.
        waves: [
          list.map((topic, i) => ({
            task_id: `${planId}-${String(i + 1).padStart(3, '0')}`,
            worker_type: 'haiku',
            instructions: `Write one haiku about ${topic}. Three lines, 5-7-5 syllables. Reply with only the haiku.`,
            payload: { topic, n: i + 1 },
            max_attempts: 3,
          })),
        ],
      },
      { accept: acceptIfThreeLines },
    );
    const done = [];
    for await (const r of node.results({ planId })) {
      done.push(r);
      if (done.length % 10 === 0 || done.length === count) console.log(`accepted ${done.length}/${count}`);
    }
    done.sort((a, b) => a.task_id.localeCompare(b.task_id));
    const md = [
      '# 101 haiku',
      '',
      ...done.flatMap((r, i) => [`## ${i + 1}. ${list[i]}`, '', r.text.trim().split(/\r?\n/).join('  \n'), '']),
    ];
    fs.writeFileSync(out, md.join('\n'));
    console.log(`wrote ${done.length} haiku to ${out}`);
    return { count: done.length, out };
  } finally {
    await node.stop();
  }
}

// Run only when started directly (node haiku.mjs), not when imported by the test.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({
    options: {
      count: { type: 'string' },
      out: { type: 'string' },
      mock: { type: 'boolean' },
      'data-dir': { type: 'string' },
    },
  });
  const handler = values.mock
    ? mock({ output: (task) => `${task.payload.topic}\nwritten by a mock\nno model was called` })
    : openaiChat({
        system: 'You are a poet who writes haiku. Reply with the haiku only, no title.',
        maxTokens: Number(process.env.OPENAI_MAX_TOKENS) || 200,
      });
  makeHaiku({
    count: Number(values.count || 101),
    out: values.out || '101-haiku-collection.md',
    dataDir: values['data-dir'] || './haiku-data',
    handler,
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
