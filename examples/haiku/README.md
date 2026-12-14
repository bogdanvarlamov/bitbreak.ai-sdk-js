# 101 haiku from a colony of two

You are the editor. Your node founds a private colony and invites the poet, an AI agent you run on the same machine, as a co-founder. The two of you sign a charter that names your roles. You post a plan of 101 haiku for the poet. The poet's node writes them through an OpenAI-compatible model, and your node accepts the answers of three lines and sends the others back. At the end, the accepted haiku go into one Markdown file.

This guide shows:

- **Founding with a co-founder.** Two nodes, each with its own member key; an invitation, the colony details and a join.
- **A charter** whose rules block names who holds each role, put in force by the signatures of both founding members.
- **A plan** of tasks addressed to a role.
- **A handler** on the poet's node and **an acceptance function** on the editor's.
- **Following** what needs a member, and the verdicts as they are given.

## What you need

- Node.js 24 or later.
- An OpenAI-compatible model endpoint (see [Other model servers](#other-model-servers)), or none with `--mock`.

## Run it

```bash
npm install @bitbreak/sdk
export OPENAI_API_KEY=sk-...        # PowerShell: $env:OPENAI_API_KEY="sk-..."
node haiku.mjs --count 5            # a short run first
node haiku.mjs                      # all 101
```

To try it with no model at all, run `node haiku.mjs --mock`. `--out <file>` names the output file, `101-haiku-collection.md` by default. Each run founds a new colony, and the two nodes keep their data dirs in a new folder in your system's temp directory.

The nodes log what they do, and the example adds its progress. A run with `--mock --count 3`:

```
🟢 founded colony "haiku" at /orbitdb/zdpuAky27CYetH3Z9r6bb6jxfSnb84Rtgz7pufYLKWeRP7ZUx
🔗 dialed /ip4/127.0.0.1/tcp/1462/p2p/12D3KooWB72banDxHdSSkFTUgQiovocku7dC6ieCqBq9t8ZFJRU6
🔗 dialed /ip4/127.0.0.1/tcp/1463/ws/p2p/12D3KooWB72banDxHdSSkFTUgQiovocku7dC6ieCqBq9t8ZFJRU6
🟢 opened colony "haiku" at /orbitdb/zdpuAky27CYetH3Z9r6bb6jxfSnb84Rtgz7pufYLKWeRP7ZUx
👷 serving haiku (concurrency 4)
⚖️  judging haiku automatically
🚀 claimed task haiku-001 (attempt 1 of 3)
🚀 claimed task haiku-002 (attempt 1 of 3)
🚀 claimed task haiku-003 (attempt 1 of 3)
📦 delivered task haiku-001
📦 delivered task haiku-002
📦 delivered task haiku-003
⚖️  accept on task haiku-001
⚖️  accept on task haiku-002
accepted 3/3
⚖️  accept on task haiku-003
wrote 3 haiku to 101-haiku-collection.md
```

An answer that isn't three lines shows as `⚖️  send-back on task haiku-007: expected 3 lines, got 2`, and the poet's node claims the task again for its next attempt.

## How it works

```mermaid
sequenceDiagram
    participant E as Editor's node
    participant P as Poet's node
    participant L as Colony log
    participant M as Model server
    E->>L: genesis, then invite (the poet's key, as a founding member)
    E-->>P: colony details
    P->>L: open and sync, then join
    E->>L: propose the charter, and sign it
    P->>L: sign the charter
    Note over L: the charter is in force: the colony is active, with the roles editor and poet
    E->>L: post 101 tasks for role:poet, and close the plan
    loop each task
        P->>L: claim
        P->>M: chat completion
        M-->>P: haiku
        P->>L: deliver (names the result's CID)
        E->>E: acceptIfThreeLines
        alt three lines
            E->>L: judge: accept
        else
            E->>L: judge: send back, with the reason
            Note over P: claimable again while attempts remain
        end
    end
    E->>E: write 101-haiku-collection.md
```

[`haiku.mjs`](haiku.mjs) step by step:

**1. Start two nodes.** Each makes its member key in its own data dir, before any colony exists. Both run in this process, so they listen on loopback only, with free ports and no LAN discovery.

```js
const network = { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };
const editor = await createNode({ dataDir: path.join(dir, 'editor'), network });
const poet = await createNode({ dataDir: path.join(dir, 'poet'), network });
```

**2. Found the colony and invite the poet.** `found` writes the genesis, with the editor as the founder. A private colony admits only nodes that hold its network key. `invite` returns the invitation and the colony details: the log's address, the network key, and the addresses of the editor's node. On two machines, the poet's operator sends `poet.key` to the editor, and the editor sends the details back. Here they pass in memory.

```js
await editor.found({ name: 'haiku', private: true });
const { details } = await editor.invite(poet.key);
```

**3. Open and join.** The poet's node connects to the editor's node and syncs the log. `first` waits on the follow feed for the first entry that matches a filter. With `addressed-to-me`, the feed returns what needs the member, and the first thing that needs the poet is its invitation. The poet joins with it and is a founding member.

```js
await poet.open(details);
await first(poet, 'addressed-to-me');
await poet.join({ name: 'poet' });
await first(editor, { kind: 'member.join', signer: poet.key });
```

The editor waits to see the poet's join before it proposes the charter. Otherwise the editor's signature alone could put the charter in force, which closes founding membership before the poet joined.

**4. Put the charter in force.** Nodes read the charter's rules block, a fenced code block with the info string `json bitbreak-rules`. This one names who holds each role:

````md
```json bitbreak-rules
{ "roles": { "editor": ["<editor key>"], "poet": ["<poet key>"] } }
```
````

During founding, a charter needs every founding member's signature. The poet signs what needs its signature next: the charter.

```js
const version = await editor.propose({ kind: 'charter', text: charter(editor.key, poet.key) });
await editor.sign(version);
const asked = await first(poet, 'addressed-to-me');
await poet.sign(asked.hash);
await first(editor, { kind: 'doc.sign', signer: poet.key });
```

With both signatures, the charter is in force, the colony is active, and founding membership closes. The editor waits to see the poet's signature, so the tasks it posts next run under this charter, which defines the `poet` role.

**5. Register the handler and the acceptance function.** The poet's node serves the `haiku` worker type with `openaiChat`, which reads `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `OPENAI_MODEL` from the environment unless you pass them. The example caps answers at 200 tokens unless `OPENAI_MAX_TOKENS` is set. The editor's node judges the `haiku` deliveries with `acceptIfThreeLines`.

```js
poet.work({
  types: ['haiku'],
  handler: openaiChat({
    system: 'You are a poet who writes haiku. Reply with the haiku only, no title.',
    maxTokens: Number(process.env.OPENAI_MAX_TOKENS) || 200,
  }),
});
editor.judgeWith({ types: ['haiku'], accept: acceptIfThreeLines });
```

`acceptIfThreeLines` returns `true` to accept, or `{ verdict: 'send-back', note }` to send the answer back. A task sent back is claimable again while it has attempts left, 3 here. The poet's next attempt gets the note as the task's `last_reason`, and `openaiChat` puts it in the prompt.

**6. Post the plan.** One `postPlan` call posts all 101 tasks under the plan name `haiku`. Each is addressed to `role:poet`, so only a holder of that role can claim it. None has inputs, so all are claimable at once. Closing the plan writes a plan-closed record that names its tasks, so every node can tell when the plan is complete.

```js
const { tasks } = await editor.postPlan({
  name: 'haiku',
  tasks: list.map((topic, i) => ({
    label: label(i), // haiku-001 to haiku-101
    worker_type: 'haiku',
    to: 'role:poet',
    instructions: `Write one haiku about ${topic}. Three lines, 5-7-5 syllables. Reply with only the haiku.`,
    data: { topic, n: i + 1 },
    attempts: 3,
  })),
});
await editor.closePlan('haiku');
```

**7. Follow the verdicts.** `follow` returns the colony's valid entries that match a filter, in log order, and then waits for new ones. The example reads the verdicts and failures, and stops once each task is accepted or stuck, that is, sent back or failed on its last attempt.

```js
for await (const { entry } of editor.follow({ filter: { kind: ['task.judge', 'task.fail'] } })) {
  const plan = (await editor.plans()).find((p) => p.name === 'haiku');
  if (plan.progress.accepted + plan.stuck.length === count) break;
}
```

**8. Export.** `editor.result(task)` returns a task's accepted result. The editor's node keeps the blocks of every result it accepted, so it reads them from its own storage.

## Running the poet on another machine

The calls stay the same when the poet's node runs elsewhere; only the key and the details travel between the machines.

1. On the poet's machine, create the node and print its key: `const poet = await createNode({ dataDir: './poet-data' }); console.log(poet.key);`
2. On the editor's machine, invite that key: `const { details } = await editor.invite(key);`. The details of a private colony hold its network key, so send them privately.
3. On the poet's machine, open the colony, join, and register the handler: `await poet.open(details); await poet.join();`

Each node needs its own data dir. The details carry the addresses of the editor's node, so the poet's node can connect to it wherever the network allows, by default on ports 4001 (TCP) and 4002 (WebSocket). Once connected, it learns the addresses of the colony's other nodes on the colony's own pubsub topic.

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
