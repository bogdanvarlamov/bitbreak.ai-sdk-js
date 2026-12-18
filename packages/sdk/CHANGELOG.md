# @bitbreak/sdk

## 0.4.0

BitBreak 0.4: members over untrusted networks. The protocol is `bitbreak/0.4`. 0.4.x nodes don't open colonies that 0.3.x founded, or 0.3 colony details, and 0.3.x nodes don't open 0.4 colonies. Data dirs from 0.3 don't carry over.

- **Invitation tickets.** `invite({ role?, uses, expiresInMs, untilInMs?, approval, publicAddrs?, publicAdmitAddrs? })` writes a `member.invite` entry and returns `{ invitation, ticket }`. A ticket is `bitbreak-invite:` text holding the colony, the inviter's pinned hosts and a one-time Ed25519 secret, which the inviter's node never keeps and nothing logs. By default it admits one key, expires after 24 hours and needs the inviter's approval. `formatTicket` and `parseTicket` read and write tickets, and `uninvite(invitation)` revokes one.
- **Admission.** Every node runs a second libp2p host, the admission host (TCP 4004 and WebSocket 4003 by default, its own key in `admit.key`), that serves only `/bitbreak/admit/0.4.0`. `open(ticket)` redeems a ticket there with the node's own transport key, then opens the colony. With manual approval the request waits in the inviter's `admissions()` and `needs().admissions`, and `admit(id)` or `refuse(id)` decides it; the joiner asks again every 2 s, up to `approvalTimeoutMs` (10 minutes), then throws `wrong_state` `admission-pending`. The admission host takes at most 5 new connections a second from one host, which behind a tunnel means from all joiners together, so a joiner that no admitter answers tries again for up to 8 s before it throws `block_not_found` `admitter-unreachable`. `member.admit` binds the key, its node's peer id and its encryption key; `join()` names the admission. A removed key is never admitted again (`removed-key`), and a peer id is bound once (`peer-taken`).
- **Members-only network.** `found({ name, private })`. A private colony's main host connects only to the peer ids the log binds to current members, refuses everyone else after Noise and before any protocol, and hangs up members who leave or are removed. A public colony has no gate, as in 0.3. The network key and `@libp2p/pnet` are gone.
- **Content keys (D21).** A private colony seals entry bodies and blocks itself, under a content key per epoch; OrbitDB's encryption isn't used. Envelopes, and the bodies of `genesis`, `member.*`, `key.*` and the charter's entries, stay readable to every member. Keyholders (the charter's new `keys` rule, by default the founding members) write `key.epoch` and `key.grant` entries that wrap each key to members' X25519 keys (`encryption.key`). Their nodes write the first epoch, grant every epoch to new members so they read the history, and rotate after a removal. Entries a node can't open yet are pending, counted in `status().sealed`. Writes without a usable epoch fail with the new code `no_content_key`.
- **Removal and expiry.** `remove(key, { reason })` writes `member.remove`, allowed to the charter's new `remove` set (by default the founding members) and to the member's own inviter. A removed member's entries count only if they are in the removal's causal past. An invitation's `until` ends the memberships it admitted: the inviter's node removes them with reason `expired`. It counts from the invitation, and once it has passed the inviter's node admits nobody more under it (`membership-ended`).
- **The clock rule.** An entry is invalid if its clock id isn't its writer's identity key (`clock-id`), or its clock time isn't greater than every entry it names in `next` (`clock-time`), so no writer can make an entry sort before entries it had seen.
- **Roles from invitations.** A member admitted under an invitation that names a role holds it.
- **The ontology** is v0.4, with tickets, admission, members-only networks, content keys and removal. The genesis names its new SHA-256.
- Removed with 0.3: the password and `wrong_password`, the network key and `generateNetworkKey`, colony details (`formatColonyDetails`, `parseColonyDetails`, `colony.secret.json`), `invite(key)`, and `status().encrypted`.

## 0.3.0

BitBreak 0.3: plans of any size. The protocol is `bitbreak/0.3`. 0.3.x nodes don't open colonies that 0.2.x founded, and 0.2.x nodes don't open 0.3 colonies.

- **A plan-closed record names only the plan.** Its body is `{ plan }`, with no references. The plan's tasks are its poster's tasks under that name that come before the record in log order, so a plan can hold more than 1,000 tasks and still close and complete. In 0.2 the record listed every task, and the 1,000-entry cap on a reference list left larger plans open forever. A record that lists tasks is refused with `schema:unexpected-ref:tasks`, and the `plan-tasks-mismatch` rule is gone.
- **The ontology** is v0.3, with the new plan-closed record. The genesis names its new SHA-256.
- **No examples in this repository.** The haiku example is removed, and runnable colonies live in their own `bitbreak-colony-<name>` repositories. Its end-to-end run is now an SDK test: a colony of two runs a plan of 100 tasks, and each answer sent back is redone knowing why.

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
