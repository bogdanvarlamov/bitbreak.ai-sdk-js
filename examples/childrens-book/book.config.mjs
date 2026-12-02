// Daemon config for one machine of the children's book group. Set ROLE on each machine:
//
//   requester  posts the work, assembles the finished book, keeps every result
//   story      writes the story (an OpenAI-connected machine)
//   prompts    turns each page into an illustration prompt (a machine running a local LLM)
//   images     draws each illustration (the machine with the GPU)
//
// Network and access settings come from BITBREAK_* environment variables (see README.md).
// BITBREAK_MOCK=1 replaces the model calls with canned output.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, mock, openaiChat } from '@bitbreak/sdk';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = (name) => path.join(here, 'scripts', name);

const STORY_SYSTEM =
  'You write picture books for children aged 4 to 7. Write the story the instructions ask for, at most 10 pages, ' +
  'one or two short sentences per page. Reply with JSON only: { "title": string, "pages": [ { "text": string } ] }.';
const PROMPT_SYSTEM =
  "You write prompts for an image model that illustrates a children's book. Given one page of the story and the book's style, " +
  'describe a single illustration: characters, setting, action, colors. One paragraph, no text in the image. Reply with the prompt only.';

/** Which image generator the images machine runs. */
function imageHandler(backend) {
  const scripts = {
    placeholder: 'image-placeholder.mjs',
    a1111: 'image-a1111.mjs',
    comfyui: 'image-comfyui.mjs',
    openai: 'image-openai.mjs',
  };
  if (!scripts[backend])
    throw new Error(`IMAGE_BACKEND must be one of ${Object.keys(scripts).join(', ')}; got "${backend}"`);
  return command({
    cmd: process.execPath,
    args: [script(scripts[backend])],
    format: 'json',
    timeoutMs: 15 * 60 * 1000,
  });
}

export function roleConfig(
  role,
  { useMock = false, imageBackend = 'placeholder', dataDir = './book-data', node = {} } = {},
) {
  const workers = {
    requester: [
      {
        types: ['assemble'],
        handler: command({ cmd: process.execPath, args: [script('assemble.mjs')], format: 'json' }),
      },
    ],
    story: [
      {
        types: ['story'],
        handler: useMock
          ? mock({
              output: () =>
                JSON.stringify({
                  title: 'The Fox Who Found the Moon',
                  pages: [1, 2, 3, 4].map((n) => ({ text: `Page ${n} of the fox's night walk.` })),
                }),
            })
          : openaiChat({ system: STORY_SYSTEM, maxTokens: 2000 }),
      },
    ],
    prompts: [
      {
        types: ['illustration-prompt'],
        handler: useMock
          ? mock({ output: (task) => `A watercolor illustration: ${task.payload.text}` })
          : openaiChat({
              system: PROMPT_SYSTEM,
              maxTokens: 400,
              prompt: (task) => `Style: ${task.payload.style}\nPage ${task.payload.page}: ${task.payload.text}`,
            }),
      },
    ],
    images: [{ types: ['image'], handler: imageHandler(useMock ? 'placeholder' : imageBackend), concurrency: 1 }],
  }[role];
  if (!workers) throw new Error(`ROLE must be requester, story, prompts or images; got "${role}"`);
  return { node: { group: 'kids-books', dataDir, ...node }, workers };
}

export default () =>
  roleConfig(process.env.ROLE || 'requester', {
    useMock: process.env.BITBREAK_MOCK === '1',
    imageBackend: process.env.IMAGE_BACKEND || 'placeholder',
    dataDir: process.env.BITBREAK_DATA_DIR || './book-data',
  });
