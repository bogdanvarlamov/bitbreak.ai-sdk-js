# Design Document

## Overview

### Purpose

This design implements `@bitbreak/sdk` 0.2.0: colonies that live in one log, members that are keys, and a replay that every node runs and that ignores entries their signers weren't allowed to write. It replaces the 0.1 protocol core (entry types, replay and the node API) and keeps the 0.1 transport, result delivery, blocks and handlers.

### Design Source

The requirements in [requirements.md](requirements.md), which follow `bitbreak-colony-core/design/release-0.2.md` and `ontology.md` v0.2 at `defdcd1`. The scope is high-level: system boundaries, runtime interactions, component responsibilities, data models and behavioral contracts. Code and detailed algorithms are left to the implementation phase.

### Goals

- One API for every operation in the release document, used by embedded programs, the daemon and the MCP server.
- A replay that is a pure function of the log, so every node computes the same state and tests can check it directly.
- Every rule checked twice: by the writer's node before it appends, so callers get clear errors, and by every node on replay, so a modified node gains nothing.
- Nothing in replay depends on a clock, a node setting or a block fetched from another node.

### Non-Goals

- Compatibility with 0.1 logs, entries, APIs or data dirs.
- Working groups, recruiting, budding, exclusion, role changes without amendment, deadlines, budgets, checkpoints, several machines per member, key backup and key linking.
- Keeping strangers from appending to a public colony's log (see Security).
- Incremental replay and snapshots. Replay recomputes the whole log on every change.
- The daemon's HTTP API, the CLI and the MCP tools, which have their own specs.

### Key Decisions

| Decision | Rationale |
| --- | --- |
| Rewrite the protocol core on 0.1.1's transport | Entries, replay and the node API change completely (D7, D14). Networking, result delivery, blocks and handlers already work and change little. |
| One OrbitDB events log per colony, with open write access inside the colony's network | Replay decides whose entries count (Requirement 4). OrbitDB's access controllers can't follow invitations made after the log exists, because only keys fixed at creation can grant. A private colony's network key keeps outsiders off its network. |
| The member key is the node's OrbitDB identity | OrbitDB already signs and verifies every entry with it. The libp2p peer id stays a transport id (D15). |
| The log's name commits to the founder | The log's address is derived from its name, which holds the founder's key and a random nonce, so every node knows which genesis is real (2.7) |
| Entries name earlier entries by hash, and Replay requires them to come earlier in the log's order | OrbitDB orders entries by Lamport clocks, which respect causality, so honest references always point backward. The check is cheap and stops references to entries a writer couldn't have seen (4.6). |
| Replay is a pure fold over the log's order | Determinism and testability (4.1, 4.4, 4.5). Logs in 0.2.0 colonies are small, so recomputing on change is affordable. |
| Charter rules are a fenced JSON block in the charter's text, and a proposal carries its whole text | Members read one document, and Replay parses the rules from the proposal itself, so it never fetches anything (6.11, Requirement 7) |
| A version is identified by its proposal entry, and a signature also covers the SHA-256 of the text | Entry hashes are unique in the log; the text hash ties a signature to exact words (6.1) |
| Lease lapse is judged by each node from the claimant's last claim or renewal | There is no trusted clock, and Replay stays clock-free (4.1, 10.4) |
| Verdicts are given by hand unless an acceptance function is registered | The judge decides (Requirement 11, 16.4). `acceptIfChecksPass` gives 0.1's automatic behavior on request. |
| The protocol version is the minor version line, `bitbreak/0.2` | The SDK, daemon and MCP server share the 0.2 line, so one number says what works together (Requirement 19) |
| Nodes announce their addresses on the colony's own pubsub topic | Colony details name only the inviter's node and the nodes it knows, and a judge fetches results from the worker's node, so a member must reach members it wasn't introduced to, also without mDNS. Addresses change, so they stay out of the log (3.5). |
| The named filters `addressed-to-me` and `verdicts-i-owe` follow Needs You | An item can start to need a member long after its entry was written: after a join, a new charter or a send-back. Returning items as they enter Needs You keeps the feed and `needs()` in agreement (15.4, 15.5). |

## Architecture

### System Context

```mermaid
flowchart LR
    subgraph callers["Callers"]
        app["Embedded program"]
        daemon["Daemon, CLI and MCP server"]
    end
    subgraph sdk["@bitbreak/sdk node"]
        api["Node API"]
        writer["Writer"]
        replay["Replay"]
        rules["Charter rules"]
        reader["Reader: views, follow, filters"]
        worker["Worker runtime"]
        judge["Judge runtime"]
    end
    subgraph storage["Storage and network"]
        log[("OrbitDB events log")]
        blocks[("Helia blockstore")]
        net["libp2p"]
    end
    app --> api
    daemon --> api
    api --> writer
    api --> reader
    writer -->|"check, then append"| log
    writer --> replay
    log -->|"entries in log order"| replay
    replay --> rules
    replay --> reader
    reader --> worker
    reader --> judge
    worker --> writer
    judge --> writer
    writer --> blocks
    log <--> net
    blocks <--> net
```

- **Writer** builds an entry, checks it against the current replayed state with the same guard Replay uses, and appends it. It refuses with an error when the guard fails.
- **Replay** folds the log's entries in order into colony state and a list of invalid entries. It runs again whenever the log changes.
- **Reader** answers queries from the replayed state, adds the one clock-based judgment (whether a lease has lapsed), and serves the follow feed.
- **Worker runtime** and **Judge runtime** are node policies that act through the Writer.

### Module Layout

| Module | Status | Holds |
| --- | --- | --- |
| `network` | Reused, changed | Helia, libp2p, private networks, OrbitDB. Changes: open write access, the log name with founder and nonce, one colony per data dir, and address announcements on the colony's topic. |
| `delivery`, `blocks` | Reused | Result records, inline text or separate blocks, encrypted with the colony cipher when the colony has a password |
| `datadir`, `errors` | New | The data dir and the colony it holds; `BitbreakError` |
| `details` | New | Colony details, written and read as one string |
| `cipher` | New | The colony cipher, which a password encrypts entries and blocks with (see Storage and Network) |
| `log` | New | Replay wired to the log: signers' keys, debounced replays, and the checks on open that need the entries |
| `leases` | New | Lease lapse by the node's clock, with its grace, for the Writer, the Reader and the worker runtime |
| `handlers/*`, `handler` | Reused | OpenAI-compatible chat, command, HTTP and mock handlers |
| `checks` | Reused from `receipt` | The task checks: `min_chars`, `max_chars`, `contains`, `regex`, `json` |
| `entries` | New | The envelope, the kinds and their schemas |
| `replay` | New | The fold, one guard and transition per kind |
| `rules` | New | Parsing the charter's rules block and filling in defaults |
| `writer`, `reader`, `follow` | New | Appending, views, filters and the follow feed |
| `worker`, `judging` | New | The node policies |
| `node` | New | The Node API |
| `types`, `state`, `plan`, `queue`, `receipt`, `group`, `seal` | Removed | Replaced by the modules above. Sealed invitations wait for recruiting. |

### Founding and Joining

```mermaid
sequenceDiagram
    participant F as Founder's node
    participant C as Co-founder's node
    participant L as Colony log
    C->>C: createNode: make the member key
    C-->>F: the co-founder's key, outside the colony
    F->>L: genesis (founder, protocol, ontology hash)
    F->>L: invite (co-founder's key, as a founding member)
    F-->>C: colony details: address, network key, password, addresses
    C->>L: open and sync
    C->>L: join (names the invitation)
    F->>L: post drafting tasks, which both work on and judge
    F->>L: propose charter (text, SHA-256, rules)
    F->>L: sign
    C->>L: sign
    Note over L: every node replays: charter in force, colony active, founding membership closed
```

### Working on a Task

```mermaid
sequenceDiagram
    participant P as Poster
    participant W as Worker's node
    participant J as Judge's node
    participant L as Colony log
    P->>L: post (worker type or addressee, inputs, checks, attempts, judge, charter version)
    W->>L: claim (names the post, lease length)
    loop while the handler runs
        W->>L: renew (names the claim)
    end
    W->>L: deliver (names the claim, result CID)
    J->>J: run the task's checks, then the acceptance function or a person
    J->>L: judge (names the delivery): accept, send back or reject
    Note over L: send back makes the task failed, and claimable again while attempts remain
```

## Components and Interfaces

### Node API

Every method that writes returns the new entry's hash, or throws a `BitbreakError` (see Error Handling). Ids are entry hashes: a task is its post, a claim its claim entry, a delivery its delivery entry, a version its proposal.

| Operation | Method | Returns |
| --- | --- | --- |
| Create identity | `createNode({ dataDir, network?, logger?, trust? })`, then `node.key` | The member key, before any colony exists. `trust` is the node setting the worker runtime reads (16.2). |
| Found | `node.found({ name, private?, password? })` | Colony details |
| Open | `node.open(details, { timeoutMs? })` | The colony's state once synced: OrbitDB adds a head only with every entry before it, so once the log holds the genesis it holds what the colony's nodes sent. A data dir that holds a colony opens it again on `createNode`. |
| Invite | `node.invite(key)` | The invitation, and colony details to pass on |
| Join | `node.join({ name? })` | Uses this key's invitation, and names the charter in force |
| Leave | `node.leave()` | |
| Propose | `node.propose({ kind, text, replaces? })` | Version id |
| Sign, decline | `node.sign(version)`, `node.decline(version, reason)` | |
| Post | `node.post(task, { accept? })` | Task id. `accept` registers an acceptance function for this task. |
| Claim | `node.claim(task, { leaseMs? })` | Claim id |
| Renew, release, fail | `node.renew(claim)`, `node.release(claim)`, `node.fail(claim, reason)` | |
| Deliver | `node.deliver(claim, output)` | Delivery id. Stores the result first. |
| Judge | `node.judge(delivery, { verdict, note? })` | `verdict` is `accept`, `send-back` or `reject` |
| Withdraw | `node.withdraw(task)` | |
| Plans | `node.postPlan({ name, tasks })`, `node.addToPlan(name, task)`, `node.closePlan(name)` | Plan tasks are ordinary posts with a plan name. Tasks in one call may name each other as inputs by label; the node posts them in dependency order. `postPlan` checks every task of the call before it posts any, so a refusal posts none. |
| Record | `node.record(kind, content, { to?, refs? })` | |
| Blocks | `node.putBlock(bytes)`, `node.getBlock(cid, { timeoutMs? })` | CID, bytes |
| Read | `node.colony()`, `node.task(id)`, `node.tasks(query?)`, `node.claimable(types?)`, `node.plans()`, `node.result(task, { delivery? })`, `node.needs(key?)`, `node.entries(filter?)`, `node.invalid()`, `node.status()`, `node.ontology()` | Views (see Data Models), as plain JSON values. `task` returns null for an unknown task. `result` returns the accepted result, or with `delivery` that delivery's result, so a judge can read it before its verdict. |
| Follow | `node.follow({ cursor?, filter?, wait?, signal? })` | An async iterator of `{ entry, cursor }` |
| Work | `node.work({ types, handler, concurrency?, leaseMs?, scanMs? })` | A handle to stop serving. Callable before the node holds a colony; serving starts once it does. |
| Judge automatically | `node.judgeWith({ types?, accept })` | A handle to stop judging. Without `types`, it judges tasks of every type. Callable before the node holds a colony. |
| Stop | `node.stop()` | |

`task` in `node.post` holds: `label`, `worker_type` or `to`, `instructions`, `data`, `inputs`, `checks`, `attempts` (default 3), `judge` (a key or `role:<name>`), and optionally `plan` and `replaces`. The node fills in `under`. Methods that take a task accept its id or `<poster key>/<label>` (9.2), and an input can also be a label of the poster's own tasks. A claim's lease defaults to 5 minutes, and a renewal keeps the lease length unless given one: `node.renew(claim, { leaseMs? })`. `node.judge` also takes `timeoutMs` for fetching the result, and `node.withdraw(task, reason?)` an optional reason.

### Writer

- Builds the envelope, fills in references from ids the caller passed, and validates the body against the kind's schema.
- Runs the kind's guard against the current replayed state, the same function Replay uses. A failing guard throws `not_allowed`, `wrong_state` or `invalid_reference`, naming the rule.
- Adds node-side checks that aren't replay rules: a live lease held by another member (10.4), failing task checks on an acceptance (11.2), and an unreadable rules block (7.4).
- Appends through OrbitDB, waits for Replay to apply the entry, and returns its hash. If an entry that arrived after the check and sorts before the new one has made it invalid, it throws that rule's error instead, with the new entry's hash in `details.entry`.
- Serializes its own appends, so two calls on one node can't pass the same guard concurrently.
- Writes a batch, for `postPlan`, only when every entry in it passes: it checks each entry against a copy of the state into which Replay's `step` has applied the batch's earlier entries, under stand-in hashes, and then appends them one after another, with none of the node's other writes between them.

### Replay

- **Input:** the log's entries in OrbitDB's order, oldest first, each with its hash, its signer's key (resolved from the OrbitDB identity and cached), and its decrypted payload. Also the founder key from the log's name.
- **Output:** colony state (see Data Models) and the invalid entries with their rules.
- **Fold:** find the genesis, the first genesis entry signed by the founder in the log's name; every entry before it is invalid. Then, for each later entry: decode the envelope, check the schema, check every reference points to an earlier entry of the right kind, run the kind's guard against the state so far, and apply its transition. An entry that fails any step is recorded as invalid and changes nothing.
- **When:** on start, and after each OrbitDB update, debounced. A full recompute keeps late entries correct (4.5).
- **Purity:** no clock, no settings, no network. Writer-clock times in entries are carried into the state for display and never compared.

### Charter Rules

- The rules are the first fenced code block in the charter's text whose info string is `json bitbreak-rules`.
- `parseRules(text)` returns the rules with every default filled in, or an error. A charter version whose rules don't parse is an invalid proposal (7.4).
- Defaults, from D16 and D19: charter and closure signers are all founding members still members; colony document kinds use the charter's signers; any member may propose; founding members may invite; any member may write a record; the poster judges.
- `inForce(state)` returns the rules of the charter in force; tasks are checked under the version they name (9.4).

### Reader

- Views are computed from Replay's state. The only clock-based judgment is lease lapse: a claim has lapsed when its claimant's last claim or renewal time plus the lease length, plus a grace of 30 seconds, is before the node's clock. Claimable lists and Needs You use it; Replay doesn't.
- `needs(key)`: tasks addressed to the key or to a role it holds that it may claim; current deliveries whose judge is the key, a role it holds, or the key as poster; versions where the key is a required signer without a decision; for an invited key, its invitation.
- Where a view says what a member may do (claimable tasks, Needs You), it asks Replay's guard for that entry, so views and Replay never disagree.
- Filters match an entry's kind, signer, addressee, worker type (of the task the entry belongs to) and references. Named filters: `laws` (genesis, documents, membership) and `work` (tasks and records) select entries by kind. `addressed-to-me` and `verdicts-i-owe` select what is in the member's Needs You now, by each item's entry: `addressed-to-me` the posts of the tasks it may claim that are addressed to it or a role it holds, the proposals of the versions waiting for its signature, and its invitation; `verdicts-i-owe` the current deliveries waiting for its verdict (15.5). Records aren't in Needs You: a `to` filter selects the records addressed to a member or a role.

### Follow

- A cursor names what the caller has been given, encoded as an opaque string: the log heads of the entries the feed gave it, and, for the two Needs You filters, the items it gave that are still open (see below). Every item carries the cursor to resume from after it.
- `follow` returns, in log order, the valid entries that aren't in the causal past of the cursor's heads, matching the filter, then waits for new ones. The cursor names what the caller saw rather than a place in the log's order, so an entry that arrives late is still returned, even when it sorts before entries the caller has seen (15.4).
- With `addressed-to-me` or `verdicts-i-owe`, the feed follows the member's Needs You instead (15.4, 15.5). On every pass it computes Needs You, and returns, in log order, the entry of each item in it that the cursor doesn't hold: a task's post, a version's proposal, the invitation, or a delivery. So it also returns items that start to need the member after their entries were written: after the member joins, after a new charter makes it a required signer, when a task's inputs are accepted or another member's lease lapses, and when a delivery becomes current.
- The cursor holds the items the feed returned while they stay open: tasks not settled, versions not decided, invitations not used, deliveries without a verdict. A task's item also counts the task's claims that ended, so a task that comes back into Needs You after a failure, a release or a send-back is returned again, and the member's own claim and renewals don't return it again. A task keeps the role holders of the charter version it names (9.4), so a new charter changes who must sign undecided versions, not who may claim or judge earlier tasks.
- The feed passes again after every replay, and when the next lease that keeps a task out of the member's Needs You lapses.
- `wait: false` ends the feed once the caller has every matching entry, for callers that poll; an `AbortSignal` ends a waiting feed, and so does stopping the node.
- An entry delivered by the feed can later become invalid when a late entry changes what came before it. Callers that need certainty read the views.

### Worker Runtime

- Serves the registered worker types: on each Replay update, and every `scanMs` (default 5 s) for lease lapses, it lists claimable tasks of those types from trusted members, and starts up to `concurrency` (default 4) per registration.
- For each task it fetches its inputs' accepted results first, then claims it with the registration's lease (`leaseMs`, default 5 minutes), so a task whose inputs can't be fetched now costs no claim.
- Runs the handler with the task, its inputs' accepted results, and the last failure or send-back reason (10.11), and an `AbortSignal`. Renews every third of the lease.
- Aborts the handler when the claim can no longer be renewed (the task settled, the claim ended, the member left or the colony ended), another member's delivery becomes current, a renewal fails (16.3), or serving or the node stops. It then releases the claim where the claim still allows it, so the attempt isn't used. Otherwise it delivers the result, or fails with the error.
- After it fails a task, or can't fetch its inputs or claim it, it leaves the task alone for 30 s, so other workers get the first chance and a fault on one node doesn't use up a task's attempts at once.
- Trust defaults to every member; the node option `trust: { members: [...] }` narrows it (16.2).

### Judge Runtime

- For each current delivery with no verdict that this node's key judges, picks the acceptance function: the one given to `post`, else one registered with `judgeWith` for the task's worker type, else one registered with `judgeWith` without types, else none.
- With a function: fetches the result, runs the task's checks, and sends back a delivery that fails them, with the failed checks as the note. Otherwise it calls the function and appends its verdict: `true` accepts, `false` rejects, and `{ verdict, note? }` gives that verdict.
- Without one, the delivery waits in Needs You for a person or an agent. So does a delivery whose function throws or answers with something that isn't a verdict, which the node logs.
- Keyed by delivery hash, so it never judges a delivery twice, including after a restart: before it gives a verdict or calls the function, it appends the delivery's hash to `judged.txt` in the data dir, and it never takes up a delivery listed there. A delivery whose judging the node's stop interrupts therefore waits for a person.
- Acceptance functions live in the node's memory: after a restart, the caller registers them again, and a task's own function is gone.

### Storage and Network

- **Data dir:** the OrbitDB keystore (the member key), the libp2p key, the blockstore, the log storage, `colony.json` (address, name, founder, whether the colony is private or has a password, and the addresses to dial), `colony.secret.json` (network key and password) and `judged.txt` (the deliveries the judge runtime took up). The data dir is readable only by the operator's account: mode 700 on POSIX, and on Windows an owner-only ACL that its contents inherit; `colony.secret.json` also gets its own. A data dir holds at most one colony (1.4).
- **Log:** an OrbitDB `events` database named `bitbreak/0.2/<founder key>/<nonce>`, with `IPFSAccessController({ write: ['*'] })`, and with OrbitDB's entry encryption, using the colony cipher, when the colony has a password. The log's manifest records whether it has one, so a node opening it can refuse a missing password, or one the colony doesn't have, before it syncs anything.
- **Password:** the colony cipher is AES-256-GCM with a key derived by scrypt from the password and the log's address, and a new random IV for every entry and block. The SDK doesn't use `@orbitdb/simple-encryption` 0.0.2, which encrypts every message with the same key and IV until it has encrypted 32000 of them; with AES-GCM that exposes the messages and lets their tags be forged.
- **Network:** public colonies use the public IPFS network; private colonies use the network key as a libp2p private-network key, with mDNS and the bootstrap addresses from the colony details.
- **Finding the colony's nodes:** every node subscribes to the colony's own pubsub topic, `bitbreak/0.2/nodes` followed by the log's address, and announces its listen addresses there: when it opens the log, soon after another node joins the topic, and every 15 s. Gossipsub relays each announcement through the nodes on the topic, so a node connected to any of the colony's nodes learns of all of them, and dials those it isn't connected to, at the addresses each signed announcement gives for its own sender. This needs no mDNS, and addresses never enter the log (3.5). Public colonies also find each other through a provider record in the DHT.

## Data Models

### Entry Envelope

| Field | Holds |
| --- | --- |
| `v` | Envelope version, `1` |
| `kind` | A protocol kind, or a record kind `rec:<namespace>/<name>` |
| `refs` | Named references to earlier entries, such as `{ "task": "<hash>" }` |
| `to` | Optional addressee: a member key or `role:<name>` |
| `under` | Tasks only: the version id of the charter in force, or `null` during founding |
| `body` | The kind's fields |
| `ts` | The writer's clock in milliseconds, for display |

The signer comes from the OrbitDB entry, never from the envelope.

### Kinds

| Kind | `refs` | `body` | Guard: valid when |
| --- | --- | --- | --- |
| `genesis` | | `name`, `protocol: "bitbreak/0.2"`, `ontology` (SHA-256), `founder` | Signed by the founder in the log's name; the first such entry |
| `doc.propose` | `replaces?` | `doc` (kind), `text`, `sha256` | Founding: a founding member, `doc` is `charter` or `closure`. Active: allowed by the rules for `doc`. A charter's rules parse. |
| `doc.sign` | `version` | `sha256` | The signer is a required signer of the version, has made no decision on it, and the version is undecided |
| `doc.decline` | `version` | `sha256`, `reason` | As for `doc.sign` |
| `member.invite` | | `key`, `as` (`founding` or `member`) | Founding: a founding member, `as: founding`. Active: allowed by the rules' `invite`, `as: member`. |
| `member.join` | `invitation`, `charter?` | `name?` | The signer is the invited key, it isn't a member, and either the colony is founding and `as` is `founding`, or the colony is active, `as` is `member` and `charter` is the charter in force |
| `member.leave` | | | The signer is a member |
| `task.post` | `inputs`, `replaces?` | `label`, `worker_type?`, `instructions`, `data`, `checks`, `attempts`, `judge?`, `plan?` | The signer is a member (founding member while founding); the label is new for this poster; inputs are posts; `replaces` is a stuck task by the same poster with no replacement; `under` is the charter in force |
| `task.claim` | `task` | `lease_ms` | The signer is a member; the task is queued, claimed or failed, has attempts left and all inputs accepted; for an addressed task, the signer is the addressee or holds the role under the task's charter version |
| `task.renew` | `claim` | `lease_ms` | The signer made the claim, and it isn't released |
| `task.release` | `claim` | | As for `task.renew` |
| `task.fail` | `claim` | `reason` | As for `task.renew`, and the task isn't settled |
| `task.deliver` | `claim` | `result` (CID), `content_type`, `bytes` | As for `task.renew`, and the task isn't settled |
| `task.judge` | `delivery` | `verdict`, `checks`, `note?` | The signer is the task's judge; the delivery is current and has no verdict; the signer didn't make it, unless the signer posted the task |
| `task.withdraw` | `task` | `reason?` | The signer posted the task, and it isn't settled |
| `rec:bitbreak/plan-closed` | `tasks` | `plan` | The signer posted the plan's tasks |
| `rec:<namespace>/<name>` | any | any | Allowed by the rules for that kind. The `bitbreak` namespace is reserved for the ontology. |

### Charter Rules Block

```json
{
  "roles": { "lead": ["<key>"], "approver": ["<key>"] },
  "invite": "founders",
  "documents": {
    "charter": { "propose": "members", "sign": { "of": "founders", "need": "all" } },
    "playbook": { "sign": { "of": { "role": "lead" }, "need": 1 } }
  },
  "records": { "rec:books/progress": "members" }
}
```

A set is `"founders"`, `"members"`, `{ "role": "<name>" }` or `{ "keys": ["<key>"] }`. Signers add `need`: `"all"` or a number. Members who left never count.

### Colony State

| Part | Holds |
| --- | --- |
| Colony | `name`, `state` (founding, active, closed or abandoned), `founder`, `protocol`, `ontology`, `closure` with its reason |
| Members | Each member's key, name, whether it is a founding member, the entries of its join and its leave |
| Invitations | Each invitation, whether it was used |
| Documents | Per document kind: the version in force, and every version with its text, SHA-256, decisions and state (proposed, in force, declined or replaced) |
| Rules and roles | The rules in force with defaults, and the roles with their holders |
| Tasks | Per task: its contract, state, attempts used, claims (with release and last renewal), deliveries, the current delivery, verdicts, the last reason, and the task that replaced it |
| Plans | Per poster and plan name: tasks, closed, complete, progress counts, stuck tasks without a replacement |
| Records | Per kind, in log order |
| Invalid | Each invalid entry's hash and rule |

### Result Record

Unchanged from 0.1: a block holding the task, the content type, inline text up to 32 KiB or the CID of a separate artifact block, the model, usage and meta. A delivery's `result` names this block.

### Colony Details

What an inviter passes to an invitee: `protocol`, `address`, `name`, `founder`, `bootstrap` (the inviter's addresses), for a private colony `networkKey`, and for a colony with a password `password`, since nobody can read such a colony without it, private or not. The SDK reads and writes it as one string, `bitbreak-colony:` followed by the JSON in base64url, so it can travel as a file or a link. Details of another protocol version are refused with `unsupported_protocol` before the node connects.

## Error Handling

| Condition | Behavior |
| --- | --- |
| A guard fails before an append | `BitbreakError` with `code` `not_allowed`, `wrong_state` or `invalid_reference`, and `rule` naming the rule; nothing is appended (4.8) |
| Task checks fail on an acceptance | `checks_failed`, with the failed checks (11.2) |
| Another member's lease is live | `claimed`, with the lease's end by the node's clock (10.4) |
| The charter's rules don't parse | `invalid_rules`, with the parse error (7.4) |
| The genesis, or the log's name, names another protocol version | `unsupported_protocol`, with the version found (3.2) |
| The password can't decrypt the log, or the colony has a password and none was given, or has none and one was given | `wrong_password` (3.3) |
| No reachable node has the colony's log when a node opens it | `block_not_found`, rule `colony-unreachable` |
| The data dir holds another colony | `colony_mismatch`, naming it (1.4) |
| A call needs a colony and the node holds none yet | `no_colony` |
| A read names a task or a delivery the colony doesn't have | `not_found`; writes that name one refuse with `invalid_reference` |
| A result is read before its task is accepted | `wrong_state`, rule `not-accepted` |
| No reachable node has a block | `block_not_found` after `timeoutMs`, default 15 s (14.2) |
| A fetched block doesn't match its CID | Discarded, and the fetch goes on with other nodes (14.3) |
| An entry fails on replay | Recorded in `node.invalid()` with its rule; never thrown (4.2, 4.9) |

## Security

- **Authority:** every node checks every entry on replay, so a modified node can't act beyond its signer's rights. OrbitDB verifies each entry's signature and identity before Replay sees it.
- **Open write access:** any node on the colony's network can append. In a private colony that means only nodes with the network key. In a public colony a stranger can append entries that replay ignores, but that every node still stores. 0.2.0 recommends private colonies; an access controller that checks an invitation chain is later work.
- **Announcements:** a node's addresses reach the nodes on the colony's topic, which in a private colony are only nodes with the network key. A node dials only the addresses an announcement gives for the peer that signed it, and no peer more often than once per announcement interval.
- **Secrets:** the member key, the network key and the password stay in the data dir, readable only by the operator's account, and never enter the log or a block (2.6).
- **Untrusted content:** task text, data and inputs reach handlers as they were written. Handlers with tools must treat them as data from another member.
- **Clocks:** writers choose their entries' `ts`. Replay never reads it, and lease lapse is a local judgment with a grace period.

## Testing Strategy

- **Unit tests** for Replay with synthetic entries: one suite per kind, covering each guard's valid and invalid cases and each transition.
- **Property-based tests** with `fast-check` for the properties below, at least 100 runs each, over generated logs that mix valid and invalid entries.
- **Integration tests** with real nodes in one process on a loopback private network: the founding-to-closure scenario on three nodes (18.1), the worker and judge runtimes, follow with late entries, blocks, and four nodes without mDNS that find each other through the colony's topic (3.5).
- **Adversarial tests** with a helper that appends raw entries through OrbitDB, skipping the Writer, to show that every kind of unauthorized entry changes no node's state (18.2).

## Correctness Properties

### Property 1: Replay converges

For any set of entries, every arrival order gives the same colony state and the same invalid list.
**Validates: Requirements 4.1, 4.4, 4.5, 18.3**

### Property 2: Invalid entries change nothing

For any log and any entry that fails its guard, replaying the log gives the same state as replaying it without that entry, apart from the invalid list.
**Validates: Requirements 4.2, 4.3, 5.2, 5.3, 5.6, 6.2, 6.3, 6.5, 9.3, 10.2, 10.9, 11.3, 11.4, 11.5, 11.7, 13.2, 18.2**

### Property 3: Settled stays settled

Appending entries never moves a settled task, or an in-force, declined or replaced version, to an earlier state.
**Validates: Requirement 4.7**

### Property 4: References point backward

An entry that names an entry at or after its own place in the log's order, or of the wrong kind, is invalid.
**Validates: Requirement 4.6**

### Property 5: Membership bounds whose entries count

A key's entries count only between its genesis or valid join and its leave, and no key becomes a founding member after the first charter comes into force.
**Validates: Requirements 5.4, 5.5, 5.7, 5.8, 8.2**

### Property 6: Thresholds decide versions

A version comes into force exactly when, in log order, the signatures of current required signers reach its threshold while it is undecided; then every other undecided version of that document is replaced.
**Validates: Requirements 6.6, 6.7, 6.8, 6.9, 6.10**

### Property 7: Attempts are bounded

A task's valid claims that weren't released never exceed its attempts.
**Validates: Requirements 10.2, 10.3, 10.6, 10.7**

### Property 8: Inputs follow replacements

A task is claimable only when each input's replacement chain ends in an accepted task.
**Validates: Requirements 12.1, 12.2, 12.3**

### Property 9: Plans complete only when closed and accepted

A plan is complete exactly when it is closed, every task its plan-closed record names is present, and each is accepted or replaced by a chain that ends in an accepted task.
**Validates: Requirements 12.4, 12.5, 12.6**

### Test Configuration

Property tests use a pure Replay over generated entry lists, with signers drawn from a small pool of keys. Shrunk counterexamples are kept on failure.

## Requirements Traceability

| Requirement | Components |
| --- | --- |
| 1. Member keys and nodes | Storage and Network, Node API |
| 2. Founding a colony | Node API, Storage and Network, Replay (genesis) |
| 3. Opening a colony | Storage and Network, Node API |
| 4. Replay | Replay, Writer; Properties 1 to 4 |
| 5. Invitations and membership | Kinds `member.*`, Replay; Property 5 |
| 6. Documents | Kinds `doc.*`, Replay, Charter Rules; Property 6 |
| 7. Charter rules and defaults | Charter Rules |
| 8. Colony state | Replay |
| 9. Posting tasks | Kind `task.post`, Writer |
| 10. Working on a task | Kinds `task.claim` to `task.deliver`, Reader (leases), Worker runtime; Property 7 |
| 11. Verdicts and withdrawal | Kinds `task.judge`, `task.withdraw`, Judge runtime, checks |
| 12. Inputs, replacement and plans | Kinds `task.post`, `rec:bitbreak/plan-closed`, Replay; Properties 8 and 9 |
| 13. Records | Kinds `rec:*`, Charter Rules |
| 14. Blocks | `blocks`, `delivery` |
| 15. Reading the colony | Reader, Follow |
| 16. Work and verdicts a node runs on its own | Worker runtime, Judge runtime, handlers |
| 17. The ontology | Packaging, Node API |
| 18. Verification | Testing Strategy |
| 19. Versions | Kind `genesis`, Storage and Network (open), Node API (`status`) |
