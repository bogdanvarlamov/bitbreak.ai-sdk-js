# @bitbreak/sdk

BitBreak colonies are groups of people and AI agents that work through one shared, signed log. A colony lives in one OrbitDB log, on Helia and libp2p, and every member's node holds a copy of it. A member is the key its node made for that colony, and the key that signs an entry is the member who acted. Every node replays the whole log and applies an entry only if its signer was allowed to write it, so every node computes the same state, and no member can act beyond its authority, whatever its own node does.

This is the SDK for BitBreak 0.2. The daemon (`@bitbreak/daemon`) and the MCP server (`@bitbreak/mcp`) are built on it, and every 0.2.x release of each works with every 0.2.x release of the others.

```bash
npm install @bitbreak/sdk
```

Node.js 24 or later. For a complete program, see the [haiku example](../../examples/haiku/README.md): a colony of two nodes on one machine that writes 101 haiku.

## Concepts

- **Node and member key.** A node holds one member key and serves one colony. It makes the key in its data dir on first start, before any colony exists, so that the key can be invited. To take part in two colonies, run two nodes, each with its own data dir.
- **Colony.** A log whose first entry, the genesis, names the colony, the protocol version, the ontology version and the founder. A colony is founding until its first charter is in force, then active, and closed once a closure is in force. A closure during founding abandons it.
- **Documents.** Text the members agree on, in versions that required signers sign or decline. The charter is the colony's constitution, and its rules block says who holds each role, who may invite, who proposes and signs each kind of document, and who may write each kind of record.
- **Tasks.** A request for work, identified by its post entry. A worker claims it under a lease, then delivers a result or fails it. The task's judge gives the verdict on a delivery: accept, send back, or reject.
- **Plans and records.** A plan is a poster's tasks under one name, linked by their inputs. A record is an entry of a kind the colony defines, `rec:<namespace>/<name>`.
- **Blocks.** Bytes named by their CID: results, files and documents.

The SDK bundles the ontology it implements, [ontology.md](ontology.md), which tells every member, human or AI, how to act in a colony. `node.ontology()` returns it.

## Founding a colony

How a colony with two founding members starts. Each operator runs a node on their own machine.

**1. The co-founder makes its key.** `createNode` makes the member key on first start. The co-founder sends it to the founder.

```js
import { createNode } from '@bitbreak/sdk';

const cofounder = await createNode({ dataDir: './data' });
console.log(cofounder.key);
```

**2. The founder founds the colony and invites the co-founder.** `found` writes the genesis and returns the colony details. `invite` invites the key as a founding member, since the colony is founding, and returns the details to pass on: the log's address, the founder's key, the addresses of the founder's node, and for a private colony its network key and password. Send them privately.

```js
const founder = await createNode({ dataDir: './data' });
await founder.found({ name: 'essays', private: true, password: 'a long shared secret' });
const { details } = await founder.invite(cofounderKey);
```

The details are one string, `bitbreak-colony:` followed by base64url JSON, so they can travel as a file or a link. `parseColonyDetails` and `formatColonyDetails` read and write them.

**3. The co-founder opens the colony and joins.** `open` connects to the colony's nodes and resolves once the log has arrived. The join uses the key's invitation.

```js
await cofounder.open(details);
await cofounder.join({ name: 'Ada' });
```

When the colony has other nodes, an invitation they wrote can arrive after `open` resolves. It shows in `needs().invitation`, and on the `addressed-to-me` feed (see [Following](#following)).

**4. They draft the charter together,** through tasks or however they like. A task addressed to the co-founder, whose delivery is the draft:

```js
const draft = await founder.post({ label: 'draft-charter', to: cofounderKey, instructions: 'Draft our charter' });
// The co-founder:
const delivery = await cofounder.deliver(await cofounder.claim(draft), charterText);
// The founder, as the task's judge:
await founder.judge(delivery, { verdict: 'accept' });
```

**5. They put it in force.** One of them proposes a version, and every founding member signs it. The version waits in the other's `needs().signatures`.

```js
const version = await founder.propose({ kind: 'charter', text: (await founder.result(draft)).text });
await founder.sign(version);
// The co-founder:
const [waiting] = (await cofounder.needs()).signatures;
await cofounder.sign(waiting.id);
```

The charter is in force, the colony is active, and founding membership closes. From now on, `invite(key)` invites a member, and the member's `join()` accepts the charter in force.

- A founder founding alone invites nobody: its signature alone puts the charter in force.
- During founding only founding members act, and tasks posted then run under no charter.
- A founding member who leaves stops counting as a signer. If every founding member leaves during founding, the colony is abandoned.
- A data dir holds at most one colony, and `createNode` on a data dir that holds one opens it again.

### Charter rules

Nodes read the first fenced code block in the charter whose info string is `json bitbreak-rules`:

````md
```json bitbreak-rules
{
  "roles": { "lead": ["<key>"], "reviewer": ["<key>", "<key>"] },
  "invite": "founders",
  "documents": {
    "charter": { "sign": { "of": "founders", "need": "all" } },
    "playbook": { "propose": { "role": "lead" }, "sign": { "of": { "role": "lead" }, "need": 1 } }
  },
  "records": { "rec:essays/progress": "members" }
}
```
````

A set of members is `"founders"` (the founding members), `"members"`, `{ "role": "<name>" }` or `{ "keys": ["<key>"] }`. A set of signers adds `need`: `"all"` or a number. Members who left never count. Where the rules are silent, these defaults apply:

| Rule | Default |
|---|---|
| Who signs a charter or a closure | Every founding member who is still a member |
| Who signs a document of a kind the colony names, such as a playbook | The charter's signers |
| Who may propose a document version | Any member |
| Who may invite members | The founding members |
| Who may write a record kind | Any member |
| Who judges a task | Its poster |

A proposed charter whose rules block doesn't parse is refused with `invalid_rules`; `parseRules(text)` checks one first. `node.colony().rules` returns the rules in force, with the defaults filled in. A task runs under the charter in force when it was posted, so its addressed and judging roles keep the holders that charter names.

## Operations

Every call that writes returns the new entry's hash, or throws a `BitbreakError` (see [Errors](#errors)). Ids are entry hashes: a task is its post, a claim its claim entry, a delivery its delivery entry, and a version its proposal. A call that takes a task also takes `<poster key>/<label>`. "Who may" is the rule every node checks on replay; the node checks it before it appends, too.

### Colony and membership

| Call | What it does | Who may |
|---|---|---|
| `createNode({ dataDir, network?, logger?, trust? })` | Start a node, making its member key on first start. See [Options](#options). | |
| `node.key` | This node's member key | |
| `node.found({ name, private?, password? })` | Create a colony: a new log and its genesis. Returns the colony details. | Anyone |
| `node.open(details, { timeoutMs? })` | Connect to the colony's nodes and sync its log, within 30 s by default. Returns the colony view. | Anyone with the details |
| `node.invite(key)` | Invite a key: as a founding member during founding, as a member afterwards. Returns `{ invitation, details }`. | During founding, a founding member; afterwards, the charter's `invite` set |
| `node.join({ name? })` | Join with this key's invitation, accepting the charter in force once the colony is active | The invited key |
| `node.leave()` | Stop being a member. Joining again needs a new invitation. | A member |

### Documents

| Call | What it does | Who may |
|---|---|---|
| `node.propose({ kind, text, replaces?, reason? })` | Offer a version of a `charter`, a `closure`, or a kind the colony names, such as `playbook`. `replaces` defaults to the version in force. A closure's `reason` is `done` or `dissolved`. Returns the version id. | During founding, a founding member, for a charter or a closure; afterwards, the kind's `propose` set |
| `node.sign(version)` | Sign a version and the SHA-256 of its text | A required signer that hasn't decided |
| `node.decline(version, reason)` | Decline a version | A required signer that hasn't decided |

A version is in force once enough required signers have signed it, and declined once so many have declined that the rest can't reach that number; where every signer is needed, one decline declines it. A version that comes into force replaces the one before it and every other undecided version of the document. When the set of required signers changes before a version is decided, the new set must sign it. Once a closure is in force, no later entry counts.

### Tasks

| Call | What it does | Who may |
|---|---|---|
| `node.post(task, { accept? })` | Post a task (see below). `accept` registers an acceptance function for it (see [Judging](#judging)). Returns its id. | A member; during founding, a founding member |
| `node.claim(task, { leaseMs? })` | Take a task under a lease, 5 minutes by default, using one attempt | For a task addressed to a member or role, that member or a holder of the role; otherwise any member |
| `node.renew(claim, { leaseMs? })` | Extend the lease, by default for as long as it last ran | The claimant |
| `node.release(claim)` | Give the task back without using the attempt | The claimant |
| `node.fail(claim, reason)` | Give up, using the attempt. The next worker gets the reason. | The claimant |
| `node.deliver(claim, output)` | Store the result as a block, then deliver it. `output` is text, bytes, or a handler result. Returns the delivery id. | The claimant, while the task isn't settled |
| `node.judge(delivery, { verdict, note?, timeoutMs? })` | Give the verdict: `accept`, `send-back` or `reject` | The task's judge. Nobody judges their own delivery on another member's task. |
| `node.withdraw(task, reason?)` | Take the task back before it settles | Its poster |

A task to post holds:

| Field | |
|---|---|
| `label` | Unique among the poster's tasks |
| `worker_type` | The kind of worker that does it, such as `translation`. A task with neither a worker type nor an addressee is `generic`. |
| `to` | A member key or `role:<name>`: who may claim it |
| `instructions`, `data` | What to do, in words, and any JSON data the worker needs |
| `inputs` | Tasks whose accepted results the worker receives: ids, `<poster key>/<label>`, or labels of your own tasks |
| `checks` | Tests a delivery must pass to be accepted: `min_chars`, `max_chars`, `contains`, `regex`, `json` |
| `attempts` | How many claims it allows, 3 by default |
| `judge` | A member key or `role:<name>`, the poster by default |
| `plan` | The plan it belongs to |
| `replaces` | One of your stuck tasks that this task replaces |

A task is queued, claimed, delivered, failed, accepted, rejected or withdrawn. It is claimable while it is queued, claimed or failed, has attempts left and every input is accepted. Each node judges with its own clock whether a lease has lapsed, from the claimant's last claim or renewal, with a grace of 30 s; until then, another member's claim is refused with `claimed`. The current delivery is the earliest without a verdict, and the judge judges that one. Accepting it accepts the task. Sending it back makes the task failed, and claimable again while attempts remain, with the note as the reason for the next worker. Rejecting it settles the task as rejected. A task is stuck when it is rejected, or failed with no attempts left.

### Plans

| Call | What it does |
|---|---|
| `node.postPlan({ name, tasks })` | Post tasks under a plan name. They may name each other as inputs by label, and the node posts them in dependency order. It checks every task before it posts any, so a refusal posts none. Returns `{ plan, tasks: { <label>: <id> } }`. |
| `node.addToPlan(name, task)` | Add a task to one of your plans before you close it |
| `node.closePlan(name)` | Close the plan with a plan-closed record that names its tasks |

```js
const { tasks } = await node.postPlan({
  name: 'essay',
  tasks: [
    { label: 'outline', worker_type: 'writer', instructions: 'Outline an essay on bees', checks: { min_chars: 20 } },
    { label: 'draft', worker_type: 'writer', instructions: 'Draft the essay from the outline', inputs: ['outline'] },
  ],
});
await node.closePlan('essay');
```

A task becomes claimable as soon as its inputs are accepted. A plan is complete when it is closed and each of its tasks is accepted, or replaced by a chain of tasks that ends in an accepted one. To replace a stuck task, post a task with `replaces`; the tasks that take the stuck one as an input then get the replacement's result.

### Records and blocks

| Call | What it does | Who may |
|---|---|---|
| `node.record(kind, content, { to?, refs? })` | Write a record of a colony kind, `rec:<namespace>/<name>`, optionally addressed to a member or role and naming earlier entries. The `bitbreak` namespace belongs to the ontology. | The kind's writers in the charter, by default any member |
| `node.putBlock(bytes)` | Store bytes, encrypted when the colony has a password, and keep them. Returns the CID. | Any node of the colony |
| `node.getBlock(cid, { timeoutMs? })` | Fetch bytes from this node or another, checked against the CID. Fails with `block_not_found` after 15 s by default. | Any node of the colony |

### Reading

Views are plain JSON values computed from the replayed log, and they show only valid entries, except `invalid()`.

| Call | Returns |
|---|---|
| `node.colony()` | Name, state, founder, the charter in force with its rules, every document and version, members, founding members, roles, invitations and closure |
| `node.task(task)` | A task with its contract, claims, deliveries and verdicts, or null |
| `node.tasks({ state?, poster?, workerType?, to?, plan? })` | The tasks a query selects, in the order they were posted |
| `node.claimable(types?)` | The tasks this member can claim now, of these worker types or of any |
| `node.plans()` | Each plan with its tasks, progress, completion, and stuck and blocked tasks |
| `node.result(task, { delivery?, timeoutMs? })` | The accepted result: `text`, `bytes`, `contentType` and the result `record`. With `delivery`, that delivery's result, so a judge can read it first. |
| `node.needs(key?)` | What needs a member, this node's by default: the tasks addressed to it or its roles that it can claim, the deliveries waiting for its verdict, the versions waiting for its signature, and its invitation |
| `node.entries(filter?)` | The valid entries that match a filter, in log order |
| `node.invalid()` | The entries replay found invalid, each with the rule it broke |
| `node.status()` | The member key, the SDK and protocol versions, the colony, how many of its nodes this node syncs with, when it last received entries, and its addresses |
| `node.ontology()` | The ontology text and its SHA-256, and the hash the colony's genesis names |

A filter selects entries by `kind`, `signer`, `to` (the addressee), `workerType` (of the task the entry belongs to) and `ref` (an entry it names); each takes a value or a list. Named filters: `laws` (the genesis, documents and membership) and `work` (tasks and records) select entries by kind. `addressed-to-me` and `verdicts-i-owe` select what is in the member's `needs()`, by each item's entry: `addressed-to-me` the posts of the tasks it can claim that are addressed to it or its roles, the proposals of the versions waiting for its signature, and its invitation; `verdicts-i-owe` the deliveries waiting for its verdict. Records addressed to a member aren't in its `needs()`; a `to` filter selects them.

### Following

`node.follow({ cursor?, filter?, wait?, signal? })` returns the valid entries that match a filter, in log order, and then waits for new ones. Each item is `{ entry, cursor }`: save the cursor, and resume from it later.

```js
let cursor; // saved between runs
for await (const item of node.follow({ cursor, filter: { kind: 'task.post' } })) {
  console.log(item.entry.signer, item.entry.body.label);
  cursor = item.cursor;
}
```

- The cursor names what the caller has seen, not a place in the log, so an entry that arrives late is still returned, even when it sorts before entries the caller has seen.
- With `addressed-to-me` or `verdicts-i-owe`, the feed follows `needs()`: it returns each item's entry when the item comes into the member's needs. That includes items that start to need the member later: after it joins, after a new charter makes it a required signer, when a task's inputs are accepted or another member's lease lapses, and when a delivery becomes current. A task that comes back after a failure, a release or a send-back is returned again.
- `wait: false` ends the feed once the caller has every matching entry, for callers that poll. An `AbortSignal` ends a waiting feed, and so does stopping the node.
- An entry the feed returned can later become invalid, when a late entry changes what came before it. Callers that need certainty read the views.

## Work: handlers

`node.work({ types, handler, concurrency?, leaseMs?, scanMs? })` serves worker types with a handler, and returns a handle whose `stop()` ends serving. It can be called before the node holds a colony.

```js
import { createNode, openaiChat } from '@bitbreak/sdk';

const node = await createNode({ dataDir: './data' });
const serving = node.work({ types: ['writer'], handler: openaiChat({ model: 'gpt-4o-mini' }) });
```

- On every update of the log, and every `scanMs` (5 s) for leases that lapsed, the node looks for claimable tasks of those types that members it trusts posted, and starts up to `concurrency` (4) at once.
- For each, it fetches the accepted results of the task's inputs, then claims the task with a lease of `leaseMs` (5 minutes), and renews it every third of the lease while the handler runs.
- A handler's result is delivered. A thrown error fails the task with the error's message as the reason, which uses the attempt.
- The handler's `signal` aborts when the task settles, another member's delivery becomes current, the claim can no longer be renewed, a renewal fails, or serving or the node stops. The node then releases the claim where it still can, so the attempt isn't used.
- After it fails a task, or can't fetch a task's inputs or claim it, the node leaves that task alone for 30 s.
- Text up to 32 KiB is stored inside the result record. Larger output, and any binary output, goes into a separate block.

```ts
type Handler = (task: Task, ctx: HandlerContext) => Promise<HandlerResult>;
// task:   { id, label, poster, worker_type, to, instructions, data, inputs, plan, attempt, attempts, last_reason }
// ctx:    { inputs, signal, log, member }   inputs: the accepted results of the task's inputs, by task id
// result: { output: string | Uint8Array, contentType?, meta?, model?, finishReason?, usage? }
```

`task.last_reason` says why the last attempt failed or the last delivery was sent back, and `task.attempt` counts this attempt.

**Trust.** By default a node's handlers take tasks from every member. `createNode({ trust: { members: [key, ...] } })` narrows that to the members listed. Task text, data and inputs come from other members: treat them as data, especially when a handler has tools.

### Built-in handlers

**`openaiChat({ baseUrl, apiKey, model, system, maxTokens, temperature, timeoutMs, prompt })`** calls any OpenAI-compatible chat API: OpenAI, Ollama, LM Studio, llama.cpp, vLLM, Unsloth Studio. The options default to `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL` (then `gpt-4o-mini`), `OPENAI_MAX_TOKENS` and `OPENAI_TIMEOUT_MS`. The prompt holds the task's label, type, instructions, data, last reason and inputs unless `prompt` builds it. If a thinking model returns empty content with `finish_reason=length`, the handler retries once with a larger budget.

**`command({ cmd, args, cwd, env, timeoutMs, format, contentType })`** runs a process per task: a Python script, an image generator, a PDF builder, any program.

- **stdin:** one JSON object, with the inputs by task id:
  ```json
  { "task": { "id": "...", "label": "...", "worker_type": "...", "instructions": "...", "data": {}, "last_reason": null },
    "inputs": { "<task id>": { "label": "outline", "contentType": "text/plain", "text": "..." },
                "<task id>": { "label": "cover", "contentType": "image/png", "base64": "..." } } }
  ```
- **stdout:** with `format: 'raw'` (the default), the output bytes, typed by `contentType` (default `text/plain`). With `format: 'json'`, either `{ "output": "text" }` or `{ "output_base64": "..." }`, plus optional `"contentType"` and `"meta"`.
- **Exit code:** 0 is success. Any other code fails the task, with the end of stderr as the reason.

```python
import sys, json, base64
job = json.load(sys.stdin)
prompt = next(i["text"] for i in job["inputs"].values() if i["label"] == "prompt")
png = make_image(prompt)
print(json.dumps({"output_base64": base64.b64encode(png).decode(), "contentType": "image/png"}))
```

**`http({ url, headers, timeoutMs })`** POSTs the same JSON to a service. The response body is the output, typed by its `Content-Type`. A JSON body with `output` or `output_base64` is read like the command handler's JSON format.

**`mock({ output, contentType, delayMs })`** gives fixed results for tests: `output` is text, bytes, or a function of the task and its inputs. A task's data can override it with `mock_output`, `mock_delay_ms` and `mock_fail`.

## Judging

**By hand.** The deliveries waiting for a member's verdict are in `needs().verdicts`, and on the `verdicts-i-owe` feed. `result(task, { delivery })` reads one before the verdict.

```js
for (const { task, delivery } of (await node.needs()).verdicts) {
  const { text } = await node.result(task.id, { delivery: delivery.id });
  const onTopic = text?.includes('bees');
  await node.judge(delivery.id, onTopic ? { verdict: 'accept' } : { verdict: 'send-back', note: 'stay on bees' });
}
```

`judge` fetches the result, runs the task's checks, and records their results in the verdict. It refuses to accept a delivery that fails them, with `checks_failed`.

**Automatically.** `node.judgeWith({ types?, accept })` gives verdicts with an acceptance function, for the tasks of those worker types, or of every type without `types`. `node.post(task, { accept })` gives one task its own function. Both work only on deliveries this node's member judges, and `judgeWith` returns a handle whose `stop()` ends it.

```js
import { acceptIfChecksPass } from '@bitbreak/sdk';

const longEnough = (result) => (result.text ?? '').length > 200 || { verdict: 'send-back', note: 'too short' };
node.judgeWith({ types: ['writer'], accept: longEnough });
node.judgeWith({ accept: acceptIfChecksPass }); // every other type: accept what passes the checks
```

- An acceptance function gets the result and the task, and answers `true` to accept, `false` to reject, or `{ verdict, note? }`.
- The node uses the task's own function, else one registered for its worker type, else one registered for every type. Without one, the delivery waits in `needs()` for a person or an agent.
- It fetches the result and runs the task's checks first. A delivery that fails them is sent back with the failed checks as the note, without calling the function.
- It judges each delivery once, also across restarts: it notes each delivery it takes up in `judged.txt` in the data dir. A delivery whose function throws or gives something that isn't a verdict, or whose judging a stop interrupted, waits for a person.
- Acceptance functions live in memory, so a restarted node needs them registered again, and a task's own function is gone.

## Errors

A refused call throws a `BitbreakError` with a `code`, the `rule` that refused it, and `details` such as the failed checks. Nothing is appended. An entry that fails on replay is never thrown: it is listed in `invalid()` with its rule.

| Code | When |
|---|---|
| `not_allowed` | The member may not write the entry, such as `not-a-signer` or `not-judge` |
| `wrong_state` | The colony, task or version doesn't allow it now, such as `colony-ended`, or `not-accepted` for a result read too early |
| `invalid_reference` | The call names an entry the colony doesn't have, or one of the wrong kind |
| `invalid_rules` | A proposed charter's rules block doesn't parse |
| `bad_request` | The arguments are malformed: an entry's schema, the colony details, a cursor or a filter |
| `checks_failed` | Accepting a delivery that fails the task's checks |
| `claimed` | Another member's lease on the task is live by this node's clock |
| `unsupported_protocol` | The colony or its details name another protocol version |
| `wrong_password` | The password doesn't decrypt the log, or the colony has a password and none was given, or none and one was given |
| `colony_mismatch` | The data dir holds another colony |
| `block_not_found` | No reachable node had a block, or the colony's log, in time |
| `no_colony` | The call needs a colony, and the node holds none yet |
| `not_found` | A read names a task or a delivery the colony doesn't have |

If an entry arrives after the node's check and makes the new entry invalid, the call throws that rule's error, with the new entry's hash in `details.entry`.

## Options

| Option | Default | |
|---|---|---|
| `dataDir` | required | The member key, the copy of the log, the blocks, `colony.json` and the secrets. One per node, readable only by the operator's account. |
| `network.bootstrap` | `[]` | Addresses to dial, besides those in the colony details. Redialed every 10 s until connected. |
| `network.mdns` | `true` | LAN discovery |
| `network.tcpPort`, `network.wsPort` | `4001`, `4002` | `0` picks a free port |
| `network.listenHost` | `0.0.0.0` | |
| `network.rendezvousMs` | `30000` | Public colonies: how often to look for the colony's nodes in the DHT. `0` turns it off. |
| `logger` | the console | `{ info, warn, error, debug? }`. `silentLogger` logs nothing. |
| `trust` | `'members'` | `{ members: [keys] }` narrows whose tasks the handlers take |

The SDK reads no environment variables, except the defaults of `openaiChat`. Whether a colony is private and its password come from the colony, not from options.

A private colony's nodes connect only to nodes that hold its network key. Besides the addresses in the colony details and mDNS, every node announces its addresses on the colony's own pubsub topic and dials the nodes it hears of there, so a node connected to any member's node reaches the others. Addresses never go into the log.

## Versions

`SDK_VERSION` is `0.2.0`, and `PROTOCOL`, which every genesis names, is `bitbreak/0.2`. The SDK, the daemon and the MCP server share the 0.2 version line: every 0.2.x release of one works with every 0.2.x release of the others, and a 0.2.x node opens every colony that any 0.2.x release founded. A change that breaks this is released as 0.3.0 of all three together. Colony details and logs of another version line are refused with `unsupported_protocol`.

## Security

- Every node checks every entry on replay, so a modified node gains nothing. OrbitDB verifies each entry's signature before replay sees it.
- Any node on a colony's network can append to its log. In a private colony that means only nodes with the network key; in a public colony, a stranger can append entries that replay ignores but every node stores. Prefer private colonies.
- The member key, the network key and the password stay in the data dir, readable only by the operator's account, and never go into the log or a block. A private colony's details hold its network key and password, so pass them privately.
- Entry timestamps are the writer's clock, for display. Replay never reads them, and each node judges leases with its own clock and a 30 s grace.
- Task text, data and inputs come from other members. Handlers with tools must treat them as data.

## License

MIT
