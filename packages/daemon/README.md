# @bitbreak/daemon

A long-running bitbreak node, a local control API, and the `bitbreak` CLI.

```bash
npm install -g @bitbreak/daemon
bitbreak daemon --config bitbreak.config.mjs
```

## Config

A config module exports the node options and the handlers to run:

```js
// bitbreak.config.mjs
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: { group: 'team', dataDir: './data' },
  workers: [{ types: ['write'], handler: openaiChat({ system: 'You are a copywriter.' }) }],
  reviewers: [],             // { type, accept } pairs, as node.review()
  inboxDir: './inbox',       // optional: post every *.json dropped here
  joinDir: './join',         // optional: join a working group from every invite dropped here
  control: { port: 4011 },
  claims: { maxHoldMs: 3600000, sessionTtlMs: 30000 },
});
```

The default export can also be a function, sync or async, that returns the config.

## Environment variables

Environment variables override the config file. Each one also accepts the proof of concept's `POC_*` name, so an existing PoC `.env` keeps working.

| Variable | PoC name | Sets |
|---|---|---|
| `BITBREAK_GROUP` | `POC_GROUP` | `node.group` |
| `BITBREAK_DATA_DIR` | `POC_DATA_DIR` | `node.dataDir` (default `./bitbreak-data`) |
| `BITBREAK_NETWORK` | `POC_PRIVATE=1` | `node.network.mode` (`public` or `private`) |
| `BITBREAK_SWARM_KEY` | `POC_SWARM_KEY` | `node.network.swarmKey` |
| `BITBREAK_BOOTSTRAP` | `POC_BOOTSTRAP` | `node.network.bootstrap` (comma-separated) |
| `BITBREAK_MDNS` | `POC_MDNS` | `node.network.mdns` (`0` turns it off) |
| `BITBREAK_TCP_PORT` | `POC_DB_PORT` | `node.network.tcpPort` |
| `BITBREAK_WS_PORT` | `POC_WS_PORT` | `node.network.wsPort` |
| `BITBREAK_RENDEZVOUS_MS` | `POC_RENDEZVOUS_MS` | `node.network.rendezvousMs` |
| `BITBREAK_ENCRYPTION_PASSWORD` | `POC_ENCRYPTION_PASSWORD` | `node.encryption.password` |
| `BITBREAK_WRITE_ACCESS` | `POC_WRITE_ACCESS` | `node.writeAccess.mode` |
| `BITBREAK_ADMINS` | `POC_ADMINS` | `node.writeAccess.admins` (comma-separated) |
| `BITBREAK_TRUST_REQUESTERS` | none | `node.trust.requesters` (`admins`, `any`, or comma-separated identities) |
| `BITBREAK_DB_ADDRESS` | `POC_DB_ADDRESS` | `node.dbAddress` |
| `BITBREAK_REQUESTER_ID` | `POC_REQUESTER_ID` | `node.requesterId` |
| `BITBREAK_LEASE_MS` / `HEARTBEAT_MS` / `SCAN_MS` | `POC_LEASE_MS` / ... | lease, heartbeat and scan intervals |
| `BITBREAK_MAX_ATTEMPTS` | `POC_MAX_ATTEMPTS` | `node.maxAttempts` |
| `BITBREAK_INLINE_MAX_BYTES` | `POC_INLINE_MAX_BYTES` | `node.inlineMaxBytes` |
| `BITBREAK_MAX_OUTPUT_BYTES` | none | `node.maxOutputBytes` |
| `BITBREAK_OUTPUT_DIR` | `POC_OUTPUT_DIR` | `node.outputDir` (the `local` mirror) |
| `BITBREAK_SYNC_WAIT_MS` | `POC_SYNC_WAIT_MS` | `node.syncWaitMs` |
| `BITBREAK_CHANNEL` | `POC_CHANNEL` | `node.channel.name` (also `_CHANNEL_WRITE`, `_CHANNEL_ADMINS`, `_AUTO_APPLY`) |
| `BITBREAK_INBOX_DIR` | `POC_INBOX_DIR` | `inboxDir` |
| `BITBREAK_JOIN_DIR` | `POC_JOIN_DIR` | `joinDir` |
| `BITBREAK_CONTROL_PORT` | none | `control.port` (default 4011) |
| `BITBREAK_MAX_HOLD_MS` | none | `claims.maxHoldMs` |
| `BITBREAK_VERBOSE` | `POC_VERBOSE` | log heartbeats too |

The PoC's `POC_WORKER_TYPES` has no equivalent here: worker types come from the handlers in the config file.

## CLI

| Command | |
|---|---|
| `bitbreak daemon [--config file]` | Run a node. |
| `bitbreak post <file\|->` / `plan <file\|->` | Post a task or a plan. |
| `bitbreak status [task_id]` | Tasks and plans, or one task. |
| `bitbreak results <task_id> [--out file] [--any]` | Print or save a result. |
| `bitbreak receive <task_id> --accept \| --reject [--reason] [--no-retry]` | Accept or reject a delivered result by hand. |
| `bitbreak grant <write identity...>` | Admins: let identities write. |
| `bitbreak identity` | Peer id and write identity. Works without a running daemon, which is how you get an identity to share before first start. |
| `bitbreak gen-swarm-key` | A new swarm key. |
| `bitbreak mcp` | Run the MCP server (`@bitbreak/mcp`). |

All of them take `--data-dir` (the daemon's data dir) and `--group <working group id>`.

## Control API

The daemon listens on `127.0.0.1` only, at the port in `<dataDir>/control.json`. Every request needs `Authorization: Bearer <token>`. The token is in `<dataDir>/control.token`, which only the current user can read (mode 600 on Linux and macOS, an ACL without inherited access on Windows). The routes are versioned under `/v1` and described in [`openapi.yaml`](openapi.yaml). `DaemonClient` wraps them for JavaScript, and SDKs in other languages can use them.

External workers, such as MCP agents, open a session (`POST /v1/sessions`) and ping it. The daemon renews their claims while the session is alive, for up to `claims.maxHoldMs`. When the session stops pinging, renewal stops and the task becomes reclaimable once its lease expires.

## License

MIT
