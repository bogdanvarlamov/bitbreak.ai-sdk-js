// 101 haiku from a colony of two, on one machine. You are the editor: your node founds a private
// colony and invites the poet, an AI agent you run, as a co-founder. The two sign a charter that
// names their roles. The editor posts a plan of 101 haiku for the poet, the poet's node writes them
// through an OpenAI-compatible model, and the editor's node accepts the answers of three lines and
// sends the others back. The accepted haiku are exported to one Markdown file.
//
//   node haiku.mjs                 # OpenAI (set OPENAI_API_KEY)
//   node haiku.mjs --count 5       # a short test run
//   node haiku.mjs --mock          # no model at all
import fs from 'node:fs';
import os from 'node:os';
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

/** `count` distinct topics, up to 104. */
export function topics(count = 101) {
  const out = [];
  for (let i = 0; out.length < count; i++)
    out.push(`${SUBJECTS[i % SUBJECTS.length]} in ${SEASONS[Math.floor(i / SUBJECTS.length) % SEASONS.length]}`);
  return out;
}

/** The editor's acceptance function: a haiku is three non-empty lines. Anything else goes back to the poet. */
export function acceptIfThreeLines(result) {
  const lines = (result.text ?? '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length === 3 ? true : { verdict: 'send-back', note: `expected 3 lines, got ${lines.length}` };
}

/** The charter both founding members sign. Nodes read its rules block: here, who holds each role. */
export function charter(editor, poet) {
  const rules = { roles: { editor: [editor], poet: [poet] } };
  return [
    '# Haiku colony',
    '',
    'The editor chooses the topics and judges each haiku. The poet writes them.',
    '',
    '```json bitbreak-rules',
    JSON.stringify(rules, null, 2),
    '```',
    '',
  ].join('\n');
}

/** The first entry a node holds that matches a filter, waiting until one arrives. */
async function first(node, filter) {
  for await (const { entry } of node.follow({ filter })) return entry;
}

export async function makeHaiku({ count = 101, out = '101-haiku-collection.md', dataDir, handler, logger } = {}) {
  // Each run founds a new colony, so the two nodes get new data dirs.
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'bitbreak-haiku-'));
  // Both nodes run in this process: loopback only, free ports, no LAN discovery.
  const network = { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };

  // 1. Each node makes its member key in its own data dir, before any colony exists.
  const editor = await createNode({ dataDir: path.join(dir, 'editor'), network, logger });
  const poet = await createNode({ dataDir: path.join(dir, 'poet'), network, logger });
  try {
    // 2. The editor founds a private colony and invites the poet's key as a founding member.
    await editor.found({ name: 'haiku', private: true });
    const { details } = await editor.invite(poet.key);

    // 3. The poet's node opens the colony from the details. What needs the poet first is its
    //    invitation, and the poet joins with it.
    await poet.open(details);
    await first(poet, 'addressed-to-me');
    await poet.join({ name: 'poet' });
    await first(editor, { kind: 'member.join', signer: poet.key });

    // 4. The editor proposes the charter and signs it. Next, the charter needs the poet's signature.
    //    With both founding members' signatures it is in force, and the colony is active.
    const version = await editor.propose({ kind: 'charter', text: charter(editor.key, poet.key) });
    await editor.sign(version);
    const asked = await first(poet, 'addressed-to-me');
    await poet.sign(asked.hash);
    await first(editor, { kind: 'doc.sign', signer: poet.key });

    // 5. The poet's node writes haiku with the handler, and the editor's node judges them.
    poet.work({ types: ['haiku'], handler });
    editor.judgeWith({ types: ['haiku'], accept: acceptIfThreeLines });

    // 6. The editor posts the plan, with every task addressed to the poet's role, and closes it.
    const list = topics(count);
    const label = (i) => `haiku-${String(i + 1).padStart(3, '0')}`;
    const { tasks } = await editor.postPlan({
      name: 'haiku',
      tasks: list.map((topic, i) => ({
        label: label(i),
        worker_type: 'haiku',
        to: 'role:poet',
        instructions: `Write one haiku about ${topic}. Three lines, 5-7-5 syllables. Reply with only the haiku.`,
        data: { topic, n: i + 1 },
        attempts: 3,
      })),
    });
    await editor.closePlan('haiku');

    // 7. Follow the verdicts and failures until each haiku is accepted, or stuck after its last attempt.
    let accepted = 0;
    for await (const { entry } of editor.follow({ filter: { kind: ['task.judge', 'task.fail'] } })) {
      if (entry.body.verdict === 'accept' && (++accepted % 10 === 0 || accepted === count))
        console.log(`accepted ${accepted}/${count}`);
      const plan = (await editor.plans()).find((p) => p.name === 'haiku');
      if (plan.progress.accepted + plan.stuck.length === count) break;
    }

    // 8. Export the accepted haiku, in topic order.
    const done = [];
    for (const [i, topic] of list.entries()) {
      const task = await editor.task(tasks[label(i)]);
      if (task.state === 'accepted') done.push({ topic, text: (await editor.result(task.id)).text });
      else console.log(`${task.label} is stuck: ${task.lastReason}`);
    }
    const md = [
      `# ${done.length} haiku`,
      '',
      ...done.flatMap((h, i) => [`## ${i + 1}. ${h.topic}`, '', h.text.trim().split(/\r?\n/).join('  \n'), '']),
    ];
    fs.writeFileSync(out, md.join('\n'));
    console.log(`wrote ${done.length} haiku to ${out}`);
    return { count: done.length, out };
  } finally {
    await Promise.all([poet.stop(), editor.stop()]);
  }
}

// Run only when started directly (node haiku.mjs), not when imported by the test.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({
    options: {
      count: { type: 'string' },
      out: { type: 'string' },
      mock: { type: 'boolean' },
    },
  });
  const handler = values.mock
    ? mock({ output: (task) => `${task.data.topic}\nwritten by a mock\nno model was called` })
    : openaiChat({
        system: 'You are a poet who writes haiku. Reply with the haiku only, no title.',
        maxTokens: Number(process.env.OPENAI_MAX_TOKENS) || 200,
      });
  makeHaiku({
    count: Number(values.count || 101),
    out: values.out || '101-haiku-collection.md',
    handler,
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
