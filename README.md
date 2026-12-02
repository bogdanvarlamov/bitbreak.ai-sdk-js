# bitbreak.ai JS SDK

Run AI work on a group of machines with no server in the middle. One node posts tasks. Any node in the group that can do a task claims it, runs it, and delivers the result. The node that posted the task checks the result and accepts or rejects it. Every step is recorded in a shared, signed log that each member holds a copy of (OrbitDB on Helia and libp2p).

| Package | What it is |
|---|---|
| [`@bitbreak/sdk`](packages/sdk) | The library: `createNode`, handlers, plans, receipt. |
| [`@bitbreak/daemon`](packages/daemon) | A long-running node with a local control API, and the `bitbreak` CLI. |
| [`@bitbreak/mcp`](packages/mcp) | An MCP server so existing agents (Claude Code, Kiro, Codex, Cursor) can post and do tasks. |

```js
import { createNode, openaiChat } from '@bitbreak/sdk';

const node = await createNode({ group: 'demo', dataDir: './data' });
node.work({ types: ['generic'], handler: openaiChat({ model: 'gpt-4o-mini' }) });
const result = await node.run({ task_id: 'hello', payload: {}, instructions: 'Write a haiku about rain.' });
console.log(result.text);
```

## Guides

- [101 haiku on one machine](examples/haiku/README.md): single-node mode, plans, an acceptance function.
- [A social media campaign with specialist agents](examples/social-campaign/README.md): Docker Compose, `needs` between waves, a judge, an MCP agent as a worker.
- [A children's book made by machines on your LAN](examples/childrens-book/README.md): a private group, binary results, image generators.

## Develop

```bash
npm ci
npm run build
npm test            # unit and multi-node tests with the mock handler
npm run lint
```

Node.js 24 or later. MIT licensed.
