# 101 haiku on one machine

One node posts 101 tasks, writes them itself through an OpenAI-compatible model, and keeps only the answers that pass its own check. At the end, the collection is exported to one Markdown file.

This guide shows:

- **Single-node mode.** A node that posts work and also does it, with no other machines.
- **A plan with one wave.** All 101 tasks can run in parallel.
- **An acceptance function.** The node rejects any answer that is not exactly three lines, and the task runs again.
- **Collecting results** as they are accepted.

## What you need

- Node.js 20 or later.
- A model endpoint that speaks the OpenAI chat API. The tested path is OpenAI itself. Other options are listed under [Other model servers](#other-model-servers).

## Run it

```bash
npm install @bitbreak/sdk
export OPENAI_API_KEY=sk-...        # PowerShell: $env:OPENAI_API_KEY="sk-..."
node haiku.mjs --count 5            # a short run first
node haiku.mjs                      # all 101
```

Output:

```
accepted 10/101
...
accepted 101/101
wrote 101 haiku to haiku.md
```

To try it with no model at all, run `node haiku.mjs --mock`.

## How it works

[`haiku.mjs`](haiku.mjs) is about 80 lines. The important parts:

**1. Start a node.** It needs a data folder for its identity and storage. On one machine it needs no network, so it listens on loopback only.

```js
const node = await createNode({
  group: 'haiku',
  dataDir: './haiku-data',
  network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
});
```

**2. Register a handler** for the `haiku` worker type. `openaiChat` reads `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `OPENAI_MODEL` from the environment unless you pass them. `concurrency` caps how many requests run at once, so you stay under your rate limit.

```js
node.work({
  types: ['haiku'],
  concurrency: 8,
  handler: openaiChat({ system: 'You are a poet who writes haiku. Reply with the haiku only, no title.', maxTokens: 200 }),
});
```

**3. Post a plan** with one wave of 101 tasks, and an acceptance function:

```js
await node.postPlan({ plan_id, waves: [tasks] }, { accept: threeLines });
```

`threeLines` returns `true`, or `{ ok: false, reason, retry: true }`. A rejected task goes back into the queue and runs again, up to its `max_attempts` (3 here). Because this node posted the tasks and also did them, it accepts its own results. The log records that receipt with the role `self`.

**4. Collect results.** `node.results({ planId })` yields each accepted result as it arrives, and ends when all of them are in.

## Adding more machines later

Nothing in the plan changes when other workers join. Start a second node with the same `group` on another machine, point its `network.bootstrap` at this node's address, and register the same `haiku` handler. The two share the work. If one stops halfway through a task, its lease runs out (5 minutes by default) and the other picks the task up. The [children's book guide](../childrens-book/README.md) shows a group of several machines.

## Other model servers

`openaiChat` works with any server that speaks the OpenAI chat-completions API. Set `OPENAI_BASE_URL` (it must end at `/v1`) and `OPENAI_MODEL`.

| Server | `OPENAI_BASE_URL` | Notes |
|---|---|---|
| **OpenAI** (tested) | `https://api.openai.com/v1` | Set `OPENAI_API_KEY`. `gpt-4o-mini` is the default model. |
| Ollama | `http://localhost:11434/v1` | No key needed. Use the model name from `ollama list`. |
| LM Studio | `http://localhost:1234/v1` | Start the local server in LM Studio first. |
| llama.cpp | `http://localhost:8080/v1` | Run `llama-server`. Set `maxTokens`: some builds default to very short answers. |
| vLLM | `http://localhost:8000/v1` | The model id is the one you served. |
| Unsloth Studio | `http://localhost:8888/v1` | Thinking models spend tokens on reasoning first. Give `maxTokens` room (4096), or turn thinking off. |

Inside a Docker container, `localhost` is the container itself. Use `http://host.docker.internal:<port>/v1` to reach a server on your machine.
