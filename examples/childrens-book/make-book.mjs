// Make a children's book through the local requester daemon:
//   1. post the story task and wait for it
//   2. read the pages, then post a plan: one illustration prompt per page, one image per prompt,
//      then assembly
//   3. save the finished book
//
//   node make-book.mjs --data-dir ./book-data --idea "a fox who wants to touch the moon"
//
// Safe to run again with the same --id: it reuses the story and the plan if they already exist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DaemonClient } from '@bitbreak/daemon';

async function waitAccepted(client, taskId, log) {
  for (;;) {
    const t = await client.wait(taskId, { timeoutSeconds: 60 });
    if (t.status === 'acknowledged') return t;
    if (t.status === 'rejected') throw new Error(`task ${taskId} was rejected: ${t.error}`);
    if (t.status === 'failed' && t.max_attempts && t.attempts >= t.max_attempts)
      throw new Error(`task ${taskId} failed: ${t.error}`);
    log(`  ${taskId}: ${t.status}`);
  }
}

/** Parse the story worker's JSON. Models sometimes wrap it in a code fence. */
export function parseStory(text) {
  const json = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '');
  const story = JSON.parse(json);
  if (!story || !Array.isArray(story.pages) || !story.pages.length) throw new Error('story has no pages');
  if (story.pages.length > 10) story.pages = story.pages.slice(0, 10);
  return story;
}

export async function makeBook({
  client,
  id,
  idea,
  style = 'soft watercolor, warm colors, friendly characters',
  out,
  log = console.log,
}) {
  const storyId = `${id}-story`;
  const exists = async (taskId) =>
    client.task(taskId).then(
      () => true,
      () => false,
    );

  if (!(await exists(storyId))) {
    await client.postTask({
      task_id: storyId,
      worker_type: 'story',
      instructions: `Write a children's picture book about ${idea}. At most 10 pages.`,
      payload: { idea },
      max_attempts: 3,
      delivery: { expect: { json: true } },
    });
  }
  log(`writing the story (${storyId})...`);
  await waitAccepted(client, storyId, log);
  const story = parseStory((await client.result(storyId)).text);
  log(`"${story.title}": ${story.pages.length} pages`);

  const planId = `${id}-pages`;
  const pages = story.pages.map((p, i) => ({ page: i + 1, text: p.text }));
  const planExists = await client.plan(planId).then(
    () => true,
    () => false,
  );
  if (!planExists) {
    await client.postPlan({
      plan_id: planId,
      waves: [
        pages.map((p) => ({
          task_id: `${id}-prompt-${p.page}`,
          worker_type: 'illustration-prompt',
          payload: { ...p, style },
          max_attempts: 3,
        })),
        pages.map((p) => ({
          task_id: `${id}-image-${p.page}`,
          worker_type: 'image',
          payload: { page: p.page },
          needs: [`${id}-prompt-${p.page}`],
          max_attempts: 3,
        })),
        [
          {
            task_id: `${id}-book`,
            worker_type: 'assemble',
            payload: { title: story.title, pages },
            needs: pages.map((p) => `${id}-image-${p.page}`),
          },
        ],
      ],
    });
  }
  log(`illustrating ${pages.length} pages (${planId})...`);
  await waitAccepted(client, `${id}-book`, log);
  const book = await client.result(`${id}-book`);
  fs.writeFileSync(out, book.text);
  log(`wrote ${out}`);
  return { title: story.title, pages: pages.length, out };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      id: { type: 'string' },
      idea: { type: 'string' },
      style: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const id = values.id || `book-${Date.now()}`;
  makeBook({
    client: new DaemonClient({ dataDir: values['data-dir'] || './book-data' }),
    id,
    idea: values.idea || 'a fox who wants to touch the moon',
    style: values.style,
    out: values.out || `${id}.html`,
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
