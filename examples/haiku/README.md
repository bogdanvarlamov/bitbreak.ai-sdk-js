# 101 haiku on one machine

One node posts 101 tasks, writes them itself through an OpenAI-compatible model, and keeps only the answers that pass its own check. At the end, the collection is exported to one Markdown file.

This guide shows:

- **Single-node mode.** A node that posts work and also does it, with no other machines.
- **A plan with one wave.** All 101 tasks can run in parallel.
- **An acceptance function.** The node rejects any answer that is not exactly three lines, and the task runs again.
- **Collecting results** as they are accepted.

## What you need

- Node.js 24 or later.
- An OpenAI-compatible model endpoint (see [Other model servers](#other-model-servers)).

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
wrote 101 haiku to 101-haiku-collection.md
```

[`101-haiku-collection.md`](101-haiku-collection.md) is the output of a full run against `unsloth/Qwen3.8-Flash-Next-GGUF` in Unsloth Studio.

To try it with no model at all, run `node haiku.mjs --mock`.

## How it works

All 101 tasks are in one wave, so they are all released at once and any number of workers can run them in parallel. A rejected answer sends its task back to the queue, up to 3 attempts.

```mermaid
flowchart LR
    P["postPlan<br/>1 wave, 101 tasks"] --> W["wave 1 released"]
    W --> T1["task 001"]
    W --> T2["task 002"]
    W --> TD["..."]
    W --> T101["task 101"]
    T1 & T2 & TD & T101 --> H["any worker with a haiku handler"]
    H --> C{"acceptIfThreeLines<br/>three lines?"}
    C -->|"yes"| R["accepted<br/>node.results()"]
    C -->|"no, attempts left"| Q["back in the queue"]
    Q --> H
    C -->|"no, 3 attempts used"| F["not retried again"]
    R --> M["101-haiku-collection.md"]
```

With a single node, that node is both requester and worker: it posts the plan, runs the tasks, and accepts or rejects its own results.

```mermaid
sequenceDiagram
    participant App as haiku.mjs
    participant N as node (requester + worker)
    participant LLM as model server

    App->>N: postPlan(plan, { accept: acceptIfThreeLines })
    loop each task
        N->>N: claim task (worker role)
        N->>LLM: chat completion
        LLM-->>N: haiku text
        N->>N: record result
        N->>N: run acceptIfThreeLines (requester role)
        alt three lines
            N->>N: mark received, role "self"
            N-->>App: result from node.results()
        else not three lines
            N->>N: reject, task runs again
        end
    end
    App->>App: write 101-haiku-collection.md
```

[`haiku.mjs`](haiku.mjs) step by step:

**1. Start a node.** It needs a data folder for its identity and storage. On one machine it needs no network, so it listens on loopback only.

```js
const node = await createNode({
  group: 'haiku',
  dataDir: './haiku-data',
  network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
});
```

**2. Register a handler** for the `haiku` worker type. `openaiChat` reads `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `OPENAI_MODEL` from the environment unless you pass them. The example caps answers at 200 tokens unless `OPENAI_MAX_TOKENS` is set.

```js
node.work({
  types: ['haiku'],
  handler: openaiChat({
    system: 'You are a poet who writes haiku. Reply with the haiku only, no title.',
    maxTokens: Number(process.env.OPENAI_MAX_TOKENS) || 200,
  }),
});
```

**3. Post a plan** with one wave of 101 tasks, and an acceptance function:

```js
await node.postPlan({ plan_id, waves: [tasks] }, { accept: acceptIfThreeLines });
```

`acceptIfThreeLines` returns `true`, or `{ ok: false, reason, retry: true }`. A rejected task goes back into the queue and runs again, up to its `max_attempts` (3 here). Because this node posted the tasks and also did them, it accepts its own results. The log records that receipt with the role `self`.

**4. Collect results.** `node.results({ planId })` yields each accepted result as it arrives, and ends when all of them are in.

## Adding more machines later

Nothing in the plan changes when other workers join. Start a second node with the same `group` on another machine, point its `network.bootstrap` at this node's address, and register the same `haiku` handler. The two share the work. If one stops halfway through a task, its lease runs out (5 minutes by default) and the other picks the task up.

## Other model servers

`openaiChat` works with any server that speaks the OpenAI chat-completions API. Set `OPENAI_BASE_URL` (it must end at `/v1`) and `OPENAI_MODEL`.

| Server | `OPENAI_BASE_URL` | Notes |
|---|---|---|
| OpenAI | `https://api.openai.com/v1` | Set `OPENAI_API_KEY`. `gpt-4o-mini` is the default model. |
| Ollama | `http://localhost:11434/v1` | No key needed. Use the model name from `ollama list`. |
| LM Studio | `http://localhost:1234/v1` | Start the local server in LM Studio first. |
| llama.cpp | `http://localhost:8080/v1` | Run `llama-server`. Keep `OPENAI_MAX_TOKENS` set: some builds default to very short answers. |
| vLLM | `http://localhost:8000/v1` | The model id is the one you served. |
| Unsloth Studio | `http://localhost:8888/v1` | Thinking models spend tokens on reasoning first. Set `OPENAI_MAX_TOKENS=4096`. Load the model in Studio first: requests to an unloaded model wait instead of failing. |

Inside a Docker container, `localhost` is the container itself. Use `http://host.docker.internal:<port>/v1` to reach a server on your machine.
