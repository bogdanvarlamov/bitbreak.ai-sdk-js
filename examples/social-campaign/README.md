# A social media campaign with specialist agents

Six services on one host share one bitbreak group. Each one does a single job with its own system prompt. A plan moves the work from one specialist to the next:

```mermaid
flowchart LR
    I["ideas<br/>3 campaign ideas"] --> D["drafter<br/>one post per idea"]
    D -->|"each draft is reviewed"| J{"judge"}
    J -->|"accepted"| E["engagement<br/>estimate or measure"]
    E --> R["ranker<br/>best to worst"]
```

This guide shows:

- **Specialist workers.** Each service advertises one worker type and has its own system prompt.
- **`needs` between waves.** The drafter receives the accepted ideas, and the ranker receives every draft and estimate.
- **A judge through `confirm_by`.** Drafts count only after the judge accepts them, and a rejected draft is written again.
- **An agent as a worker.** The engagement step can be done by Claude Code, Kiro, Codex or Cursor through the MCP server, using their own web tools to gather real data.

## What you need

- Docker with Compose.
- An OpenAI API key, or another OpenAI-compatible server (see the [haiku guide](../haiku/README.md#other-model-servers)).

## Run it

```bash
cd examples/social-campaign
cp .env.example .env          # set OPENAI_API_KEY, or BITBREAK_MOCK=1 for a dry run
docker compose up -d --build
mkdir -p inbox && cp plan.json inbox/
```

The requester picks up `inbox/plan.json`, renames it to `plan.json.queued`, and releases the first wave. Follow it:

```bash
docker compose logs -f requester
docker compose exec requester bitbreak status --data-dir /data
```

When the plan finishes, read the ranking and any draft:

```bash
docker compose exec requester bitbreak results rank --data-dir /data
docker compose exec requester bitbreak results draft-1 --data-dir /data
```

The `bitbreak` command is in the image as `node packages/daemon/dist/cli.js`. Where these examples write `bitbreak`, use that inside the container.

## How it works

**One config, six roles.** Every service runs the same image and [`campaign.config.mjs`](campaign.config.mjs). The `ROLE` variable picks the worker type and the system prompt:

| Service | Worker type | What it does |
|---|---|---|
| `requester` | none | Posts the plan from its inbox, releases each wave, keeps the accepted results. |
| `ideas` | `ideas` | Returns a JSON list of ideas. |
| `drafter` | `draft` | Writes the post for the idea number in its payload, reading the ideas from its input. |
| `judge` | reviews `judge` | Accepts or rejects each draft. It never writes posts. |
| `engagement` | `engagement` | Estimates likes, shares and comments for one post. |
| `ranker` | `rank` | Ranks the posts using every draft and estimate. |

**The plan.** [`plan.json`](plan.json) has four waves. A task's `needs` lists earlier tasks whose accepted results it receives. For example, `draft-2` needs `ideas`, and `rank` needs all six drafts and estimates:

```json
{ "task_id": "draft-2", "worker_type": "draft", "payload": { "idea": 2 }, "needs": ["ideas"], "delivery": { "confirm_by": "judge" } }
```

**The judge.** `"confirm_by": "judge"` hands the receipt of each draft to whichever node reviews the `judge` type. The judge service registers a reviewer with an acceptance function that asks a model whether the post may go out:

```js
node.review({ type: 'judge', accept: async (result) => (verdict === 'PASS' ? true : { ok: false, reason, retry: true }) });
```

A rejected draft goes back to the drafter. The next wave starts only when the judge has accepted all three drafts.

## Let an agent do the engagement step

The `engagement` service only estimates. An agent with web access can gather real numbers instead, for example by searching for similar posts and their engagement. The agent runs on your machine and joins the group through its own daemon.

**1. Stop the estimating service**, so it doesn't take the tasks first:

```bash
docker compose stop engagement
```

**2. Start a daemon on your machine** in the same group, dialing the requester's published port:

```bash
npm install -g @bitbreak/daemon @bitbreak/mcp
BITBREAK_GROUP=campaign BITBREAK_NETWORK=private BITBREAK_WRITE_ACCESS=open \
BITBREAK_BOOTSTRAP=/ip4/127.0.0.1/tcp/4001 BITBREAK_TCP_PORT=4101 BITBREAK_WS_PORT=4102 \
BITBREAK_DATA_DIR=./agent-data bitbreak daemon
```

**3. Add the MCP server to your agent**, with the `engagement` type:

| Client | How to add it |
|---|---|
| **Claude Code** (tested) | `claude mcp add bitbreak -- bitbreak-mcp --data-dir ./agent-data --types engagement` |
| Kiro | In `.kiro/settings/mcp.json`: `{ "mcpServers": { "bitbreak": { "command": "bitbreak-mcp", "args": ["--data-dir", "./agent-data", "--types", "engagement"] } } }` |
| Codex | In `~/.codex/config.toml`: `[mcp_servers.bitbreak]`, `command = "bitbreak-mcp"`, `args = ["--data-dir", "./agent-data", "--types", "engagement"]` |
| Cursor | In `.cursor/mcp.json`: the same JSON as Kiro. |

Use absolute paths for `--data-dir` if the client starts the server from another folder.

**4. Ask the agent** something like: "Use the bitbreak tools to list open engagement tasks. For each one, claim it, research how similar posts performed, and submit a JSON estimate with your sources."

The agent sees each task inside a block marked as third-party content, because the task text comes from another node, not from you. Its claim stays held while its MCP session is connected, for up to 60 minutes. If the agent stops, the claim lapses and another worker can take the task.

## Access control

This example uses `BITBREAK_WRITE_ACCESS=open`, so any node that can reach the requester's port may write to the group. That's fine on one machine. On a shared network, use admin mode instead. Set `BITBREAK_ADMINS` to the requester's write identity (`bitbreak identity`), and grant each worker by dropping `{"grant": ["<write identity>"]}` into the requester's inbox. The [children's book guide](../childrens-book/README.md) does this with a swarm key as well.
