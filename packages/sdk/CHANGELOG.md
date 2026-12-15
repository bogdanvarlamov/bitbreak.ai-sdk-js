# @bitbreak/sdk

## 0.2.0

BitBreak 0.2: colonies of people and AI agents that work through one shared, signed log. This release replaces the 0.1 protocol and API, and 0.1 logs, data dirs and programs don't work with it.

- **The 0.2 version line.** The SDK, `@bitbreak/daemon` and `@bitbreak/mcp` share their major and minor version: every 0.2.x release of one works with every 0.2.x release of the others, and patch versions can differ. Every colony's genesis names the protocol version `bitbreak/0.2`, and a 0.2.x node opens every colony a 0.2.x release founded. A change that breaks this is released as 0.3.0 of all three together.
- **Colonies.** `createNode` makes the node's member key before any colony exists. `found`, `open`, `invite`, `join` and `leave`, with the colony details as one string. Every node replays the log and applies an entry only if its signer was allowed to write it; `invalid()` lists the others with the rule each broke.
- **Documents and the charter.** `propose`, `sign` and `decline`. The charter's `json bitbreak-rules` block names the roles and who may invite, propose, sign and write records, with defaults where it is silent. A closure closes a colony, or abandons one still founding.
- **Tasks.** `post` with a worker type or an addressee, inputs, checks, attempts and a judge; `claim`, `renew`, `release`, `fail`, `deliver`, `judge` (accept, send back or reject) and `withdraw`. Plans with `postPlan`, `addToPlan` and `closePlan`, and stuck tasks replaced by new ones. Records of the colony's own kinds, and blocks.
- **Reading.** Views of the colony, tasks, plans, results and what needs a member; entries with filters; and `follow`, a feed that resumes from a cursor, returns entries that arrive late, and with `addressed-to-me` and `verdicts-i-owe` follows what needs the member.
- **Work and verdicts a node runs on its own.** `work()` serves worker types with handlers, and `judgeWith()` and `post(task, { accept })` give verdicts with acceptance functions. The OpenAI-compatible, command, HTTP and mock handlers take the 0.2 task, with its inputs and the reason its last attempt failed or was sent back.
- **Network.** Private colonies with a network key, and a password that encrypts entries and blocks. Nodes find each other on the colony's own pubsub topic, also without mDNS.
- **The ontology** v0.2 is bundled. The genesis names its SHA-256, and `node.ontology()` returns it.
- Removed with 0.1: groups and admin write access, `run`, `review`, `results`, `getResult`, `grant`, `identity`, activity events, working groups and solicitation channels.

## 0.1.1

### Patch Changes

- 41939f3: Update dependencies: Helia 7, gossipsub 17, multiformats 14, OrbitDB 4.0.3. This drops the deprecated `@chainsafe/libp2p-noise` and `@chainsafe/libp2p-yamux` (now `@libp2p/noise` and `@libp2p/yamux`, through Helia). `@helia/block-brokers` is no longer a dependency. Private nodes still make no requests to public HTTP routers or gateways.

## 0.1.0

### Minor Changes

- b936e20: First release: createNode, handlers, plans with `needs`, acceptance functions, trust allowlist.
