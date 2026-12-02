# @bitbreak/sdk

Post and run AI work on a decentralized task queue. Every node in a group keeps a copy of a shared, signed log (OrbitDB on Helia and libp2p). Workers claim tasks under a lease. The requester checks each result and accepts or rejects it.

```bash
npm install @bitbreak/sdk
```

## A node

```js
import { createNode, openaiChat } from '@bitbreak/sdk';

const node = await createNode({
  group: 'kids-books',
  dataDir: './data',                                   // identity, blocks and log; one per node
  network: { mode: 'private', swarmKey, bootstrap: [] },
  encryption: { password },                            // optional
  writeAccess: { mode: 'admin', admins: [] },          // 'admin' (default) or 'open'
});
```

A node posts work and, if you register handlers, also does work. The main calls:

| Call | What it does |
|---|---|
| `node.work({ types, handler, concurrency })` | Claim and run tasks of these worker types. `concurrency` defaults to 4. |
| `node.review({ type, accept })` | Accept or reject results on the requester's behalf for tasks with `delivery.confirm_by: type`. |
| `node.post(task, { accept })` | Post a task. Returns `{ task_id }`. |
| `node.run(task, { accept, timeoutMs })` | Post a task and wait until it is accepted. Returns the result. |
| `node.postPlan(plan, { accept })` | Post waves of tasks. A wave starts when the previous one is accepted. |
| `node.results({ planId })` | Async iterator of accepted results as they arrive. |
| `node.getResult(taskId)` | An accepted result: `{ bytes, text, contentType, record }`. |
| `node.task(id)`, `node.tasks()`, `node.plans()` | The replayed state. |
| `node.grant(writeIdentities)` | Admins only: let these identities write to the group. |
| `node.identity()` | Peer id, write identity, addresses, access. |
| `node.on('activity', fn)` | Claimed, completed, received, rejected, plan events. |
| `node.stop()` | Stop the node. |

Working groups (`openWorkingGroup`, `joinWorkingGroup`, `closeWorkingGroup`) and solicitation channels (the `channel` option) work as in the proof of concept.

## Tasks and plans

```js
await node.postPlan({
  plan_id: 'book-1',
  waves: [
    [{ task_id: 'prompt-1', worker_type: 'illustration-prompt', payload: { text: '...' } }],
    [{ task_id: 'image-1', worker_type: 'image', payload: {}, needs: ['prompt-1'] }],
  ],
});
```

- `worker_type` defaults to `generic`. A worker advertising `generic` matches only tasks that are literally `generic`.
- `needs` lists tasks from earlier waves of the same plan. The worker gets their accepted results as `ctx.inputs`. A plan that names a task in the same or a later wave is rejected before anything is queued.
- `delivery.expect` adds checks: `min_chars`, `max_chars`, `contains`, `regex`, `json`.
- `delivery.confirm_by` hands receipt to a reviewer type. `max_attempts` caps retries.

An acceptance function runs after the built-in checks, on the node that owns receipt:

```js
const accept = (result) => (result.text.split('\n').length === 3 ? true : { ok: false, reason: 'not three lines', retry: true });
```

## Handlers

```ts
type Handler = (task: Task, ctx: HandlerContext) => Promise<HandlerResult>;
// ctx: { inputs, signal, log, workerId }
// result: { output: string | Uint8Array, contentType?, meta?, model?, finishReason? }
```

Return a result to deliver it. Throw to record a failure, which uses one attempt. The SDK renews the lease while the handler runs. `ctx.signal` aborts if the lease is lost, the task is settled by someone else, or the node stops. Outputs over `maxOutputBytes` (50 MiB) fail the task. Text up to 32 KiB is stored inside the result record. Anything larger, and any binary output, goes into a separate IPFS block.

### Built-in handlers

**`openaiChat({ baseUrl, apiKey, model, system, maxTokens, timeoutMs, prompt })`** calls any OpenAI-compatible chat API: OpenAI, Ollama, LM Studio, llama.cpp, vLLM, Unsloth Studio. Options default to `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_MAX_TOKENS` and `OPENAI_TIMEOUT_MS`. If a thinking model returns empty content with `finish_reason=length`, the handler retries once with a larger budget.

**`command({ cmd, args, cwd, env, timeoutMs, format, contentType })`** runs a process per task. Use it for Python scripts, image generators, PDF builders, or any other program.

- **stdin:** one JSON object:
  ```json
  { "task": { "task_id": "...", "worker_type": "...", "payload": {}, "instructions": "...", "needs": [] },
    "inputs": { "<task_id>": { "contentType": "text/plain", "text": "..." }, "<task_id>": { "contentType": "image/png", "base64": "..." } } }
  ```
- **stdout:** with `format: 'raw'` (the default), the output bytes, typed by the `contentType` option (default `text/plain`). With `format: 'json'`, either `{ "output": "text" }` or `{ "output_base64": "..." }`, plus optional `"contentType"` and `"meta"`.
- **Exit code:** 0 means success. Any other code fails the task, with the end of stderr as the reason.

A Python handler:

```python
import sys, json, base64
job = json.load(sys.stdin)
png = make_image(job["inputs"]["prompt-1"]["text"])
print(json.dumps({"output_base64": base64.b64encode(png).decode(), "contentType": "image/png"}))
```

**`http({ url, headers, timeoutMs })`** POSTs the same JSON to a service. The response body is the output, typed by its `Content-Type`. A JSON body with `output` or `output_base64` is read like the command handler's JSON format.

**`mock({ output, contentType, delayMs })`** gives deterministic output for tests. A task's payload can override it with `mock_output`, `mock_delay_ms` and `mock_fail`.

## Trust

By default a node's workers take tasks only from the group's admins and from the node itself. `trust: { requesters: [...] }` names other write identities, and `'any'` accepts anyone who could write the task. In an open group there are no admins, so the default becomes `'any'` and the node logs a warning. Task text reaches your handler verbatim. Treat it as untrusted input, especially when the handler has tools.

## Options

| Option | Default | |
|---|---|---|
| `group` | `default` | Group name. Nodes with the same name, write access and admins share a log. |
| `dataDir` | required | One per node. LevelDB locks it. |
| `network.mode` | `public` | `private` turns off the public IPFS bootstrap. |
| `network.swarmKey` | none | 64 hex characters. Nodes without it cannot connect. |
| `network.bootstrap` | `[]` | Multiaddrs to dial. Redialed every 10 s until connected. |
| `network.mdns` | `true` | LAN discovery. |
| `network.tcpPort` / `wsPort` | `4001` / `4002` | `0` picks free ports. |
| `encryption.password` | none | Encrypts log entries and result blocks. |
| `writeAccess` | `{ mode: 'admin', admins: [] }` | With no admins, this node administers the group it creates. |
| `leaseMs` / `heartbeatMs` / `scanMs` | 300000 / 60000 / 10000 | |
| `maxAttempts` | 3 | This node's ceiling on claims for a failing task. |
| `inlineMaxBytes` / `maxOutputBytes` | 32768 / 52428800 | |
| `logger` | console | `{ info, warn, error, debug? }`. `silentLogger` is exported. |

## License

MIT
