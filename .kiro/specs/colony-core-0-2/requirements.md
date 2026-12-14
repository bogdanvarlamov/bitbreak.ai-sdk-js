# Requirements Document

## Introduction

`@bitbreak/sdk` 0.2.0 implements BitBreak colonies as the colony design defines them for 0.2.0. A colony lives in one log. A member is the key its node made for that colony, and every node replays the log and applies an entry only if its signer was allowed to write it. A founder creates the colony and invites the other founding members, the founding members put a charter in force by signing it, members join by accepting the charter, and members work through tasks.

The daemon and the MCP server are built on this SDK and have their own specs in their repositories. All three share the 0.2 version line: every 0.2.x release of one works with every 0.2.x release of the others.

**Source:** `bitbreak-colony-core/design/release-0.2.md` (decisions D14 to D19) and `bitbreak-colony-core/ontology.md` v0.2, at commit `defdcd1`. Where this document and those disagree, those win, and this document must be corrected.

**Not in scope:** compatibility with SDK 0.1 logs, APIs or data dirs; working groups, contractors and recruiting; budding; excluding members; changing role holders without an amendment; deadlines, budgets and spend; checkpoints that make decisions final; one member acting from several machines; key backup, and linking a member's keys across colonies.

## Glossary

| Term | Definition |
| --- | --- |
| SDK | The `@bitbreak/sdk` package, version 0.2.0 |
| Node | The SDK object that holds one member key and serves one colony. The daemon, the MCP server and embedded programs act through it. |
| Data Dir | The directory that holds one node's key, its copy of the log and its blocks |
| Operator | The person or organization that runs a node and chooses its settings |
| Member Key | The key a node makes for its colony. The key that signs an entry is the one who acted. |
| Colony | A log, the documents in force in it, and its members |
| Log | The colony's signed, append-only, causally ordered record of entries, copied to every member's node |
| Entry | One signed fact in the log: its kind, the entries and blocks it refers to, an optional addressee, and its content |
| Causal Past | The entries an entry's writer had seen when it wrote the entry, and their causal pasts |
| Block | Bytes named by their CID, a hash of their content |
| Replay | The SDK component that computes a colony's state from its log, checking each entry against the rules in force at its place in the log |
| Valid Entry | An entry that Replay applied. An invalid entry changes no state. |
| Genesis | The log's first entry. It names the colony, the protocol version, the ontology version and the founder. |
| Founder | The member whose node wrote the genesis |
| Founding Member | The founder, or a key invited as a founding member during founding that joined |
| Member | A founding member, or a key that joined by accepting the charter in force, that hasn't left |
| Invitation | An entry by a member that lets a key into the colony, as a founding member during founding or as a member afterwards |
| Colony State | Founding, active, closed or abandoned |
| Document | Text the colony agrees on, in versions identified by the hash of their text |
| Proposal | The entry that offers a document version for signature |
| Required Signer | A member whose signature a version needs |
| In Force | A version that every required signer has signed and no newer version has replaced |
| Charter | The document that is the colony's constitution |
| Closure | A document that ends the colony as done or dissolved, or abandons its founding |
| Colony Document Kind | A kind of document a colony defines, such as a playbook |
| Charter Rules | The part of the charter nodes read: roles and their holders, who may invite, who may propose and who must sign each kind of document, and who may write each kind of record |
| Task | A request for work with its contract and one final verdict, identified by its post entry |
| Poster | The member that posted a task |
| Label | A name for a task, unique among its poster's tasks |
| Addressee | The member, or role, a task is addressed to |
| Judge | The member or role that gives a task's verdict; by default its poster |
| Inputs | Accepted tasks whose results a task's worker receives |
| Checks | Tests a delivery must pass before it can be accepted |
| Attempt | One claim of a task |
| Lease | How long a claim lasts unless the claimant renews it |
| Delivery | A worker's result for a task, stored as a block, and the entry that hands it in |
| Current Delivery | The earliest of a task's deliveries that has no verdict yet, or the accepted one. It is the one the judge judges; when it is sent back, the next delivery without a verdict becomes current. |
| Verdict | The judge's decision on a delivery: accept, send back or reject |
| Settled | A task that is accepted, rejected or withdrawn |
| Stuck | A task that is rejected, or failed with no attempts left |
| Task States | queued, claimed, delivered, failed, accepted, rejected and withdrawn, as the ontology defines them |
| Plan | Tasks posted under one plan name by one poster, linked by their inputs |
| Plan-Closed Record | The record that closes a plan and names its tasks |
| Record | An entry of a colony kind |
| Colony Kind | A kind of entry a colony defines. Nodes check only who may write it. |
| Handler | A function the operator registers to do tasks of given worker types |
| Acceptance Function | A function the operator registers to decide verdicts automatically |
| Trust | The members whose tasks a node's handlers take; by default every member |
| Needs You | The tasks a member can claim that are addressed to it or its roles, the deliveries waiting for its verdict, the versions waiting for its signature, and, for an invited key, its invitation |

## Requirements

### Requirement 1: Member keys and nodes

**User Story:** As an operator, I want each node to make its own key for one colony, so that a member's identity is the key that signs its entries.

#### Acceptance Criteria

1.1 WHEN a node starts with a data dir that holds no key, THE Node SHALL create a member key and store it in the data dir, readable only by the operator's account.
1.2 WHEN a node starts with a data dir that holds a key, THE Node SHALL use that key.
1.3 THE Node SHALL return its member key before it has founded or opened a colony, so that the operator can give the key to an inviter.
1.4 IF a caller asks a node to found or open a colony while its data dir already holds a different colony, THEN THE Node SHALL refuse and name the colony it holds.
1.5 THE SDK SHALL let several nodes run in one process and on one machine, each with its own data dir and network ports.
1.6 Replay SHALL take the actor of every entry from the key that signed it, and SHALL NOT take an actor from an entry's content.

### Requirement 2: Founding a colony

**User Story:** As a founder, I want to create a colony, so that I can invite co-founders and draft its charter with them.

#### Acceptance Criteria

2.1 WHEN a founder founds a colony, THE Node SHALL create a new log whose first entry is the genesis, naming the colony, the protocol version the SDK implements, the ontology version by the hash of its text, and the founder's key.
2.2 WHEN a colony has just been founded, Replay SHALL report it as founding, with the founder as its only founding member.
2.3 WHERE the founder makes the colony private, THE Node SHALL connect only to nodes that hold the colony's network key.
2.4 WHERE the founder sets a password, THE Node SHALL encrypt the colony's entries and blocks so that only nodes with the password can read them.
2.5 WHEN a colony is founded, THE Node SHALL return its address and, for a private colony, its network key and password, so that the founder can pass them to the members it invites.
2.6 THE Node SHALL NOT write a private key, a network key or a password into the log or into a block.
2.7 Replay SHALL take as the genesis the genesis entry signed by the founder the log was created for, and SHALL treat any other genesis, and every entry that comes before the genesis in the log's order, as invalid.

### Requirement 3: Opening a colony

**User Story:** As an invited key's operator, I want my node to open a colony from the details I was given, so that it syncs the log and the member can join.

#### Acceptance Criteria

3.1 WHEN a caller gives a node a colony's address, plus the network key and password of a private colony, THE Node SHALL connect to that colony's nodes and sync its log.
3.2 IF the genesis names a protocol version the SDK does not implement, THEN THE Node SHALL refuse to open the colony and report the version it found.
3.3 IF a node can't read the log because its password is wrong, THEN THE Node SHALL report that, instead of showing an empty colony.
3.4 THE Node SHALL report how many of the colony's nodes it is connected to and when it last received new entries.
3.5 THE Node SHALL announce its addresses on the colony's own pubsub topic, and SHALL dial the nodes it learns of there that it isn't connected to, so that a node connected to any of the colony's nodes reaches the others without LAN discovery. THE Node SHALL NOT write addresses into the log.

### Requirement 4: Replay

**User Story:** As a member, I want every node to compute the same state from the log and ignore entries their signers weren't allowed to write, so that no member can act beyond its authority, whatever its own node does.

#### Acceptance Criteria

4.1 Replay SHALL compute a colony's state only from the log's entries, their signers and their references, and SHALL NOT use the node's settings or clock.
4.2 WHEN Replay meets an entry whose signer was not allowed to write it at its place in the log, Replay SHALL leave the state unchanged and record the entry as invalid, with the rule it broke.
4.3 Replay SHALL check each entry against the charter rules, members and roles in force at that entry's place in the log.
4.4 Two nodes that hold the same entries SHALL compute the same state, whatever order the entries arrived in.
4.5 WHEN an entry arrives that belongs earlier in the log's order than entries already applied, THE Node SHALL update its state to equal the state Replay computes from all the entries it holds.
4.6 IF an entry refers to an entry that does not come before it in the log's order, or to an entry of the wrong kind, THEN Replay SHALL treat it as invalid.
4.7 Replay SHALL NOT let any entry move a settled task, or a version that is in force, declined or replaced, back to an earlier state.
4.8 WHEN a caller asks a node to write an entry that Replay would treat as invalid, THE Node SHALL refuse without appending anything, with an error that names the rule.
4.9 THE Node SHALL list the invalid entries it holds, each with the rule it broke.

### Requirement 5: Invitations and membership

**User Story:** As a founding member, I want to invite keys and have them join, so that the log records who the members are.

#### Acceptance Criteria

5.1 WHEN a member invites a key, THE Node SHALL append an invitation that names the key and says whether it is invited as a founding member or as a member, and THE invited key SHALL then be able to append entries to the log.
5.2 WHILE the colony is founding, Replay SHALL accept an invitation only from a founding member and only as a founding member.
5.3 WHILE the colony is active, Replay SHALL accept an invitation only as a member, and only from a member the charter rules allow to invite, by default a founding member.
5.4 WHEN a key invited as a founding member joins while the colony is founding, Replay SHALL make it a founding member.
5.5 WHEN a key invited as a member joins, the join SHALL name the charter version in force, and Replay SHALL make the key a member only if that version is the charter in force at the join's place in the log.
5.6 IF a key joins without a valid invitation, joins while it is a member, or joins as a founding member after the first charter came into force, THEN Replay SHALL treat the join as invalid.
5.7 WHEN a member leaves, Replay SHALL stop counting the member's later entries and stop counting it as a required signer. A key that left SHALL need a new invitation to join again.
5.8 Replay SHALL count a key's entries only while it is a member, except for its join.
5.9 WHEN every founding member has left while the colony is founding, Replay SHALL report the colony as abandoned.

### Requirement 6: Documents

**User Story:** As a member, I want to propose, sign and decline versions of the charter and other documents, so that the colony agrees on its rules in a way every node checks.

#### Acceptance Criteria

6.1 WHEN a member proposes a version, THE Node SHALL append a proposal with the document's kind, the version's text and the hash of that text, and the version it replaces if any.
6.2 WHILE the colony is founding, Replay SHALL accept proposals only from founding members, and only for a charter or a closure.
6.3 WHILE the colony is active, Replay SHALL accept a proposal only from a member the charter rules allow to propose that kind of document, by default any member.
6.4 WHEN a required signer signs or declines a version, THE Node SHALL append the decision, naming the proposal. A decline SHALL carry a reason.
6.5 Replay SHALL accept a decision only from a required signer of the version, and SHALL count only that signer's first decision on it.
6.6 Replay SHALL put a version in force once enough required signers have signed it, and SHALL mark it declined once enough have declined it that the rest can't reach that number. Where the rule needs every required signer, one decline declines the version.
6.7 The required signers of a charter or a closure SHALL be those the charter rules in force name, by default every founding member who is still a member. WHILE the colony is founding, they SHALL be every founding member who is still a member.
6.8 The required signers of a colony document kind SHALL be those the charter rules name for that kind, by default the charter's signers.
6.9 WHEN the set of required signers changes before a version is decided, Replay SHALL require the signatures of the new set: members who left stop counting, and new members of the set must also sign.
6.10 WHEN a version comes into force, Replay SHALL mark the version it replaces, and every other undecided version of the same document, as replaced.
6.11 THE Node SHALL keep the text of every version that is in force or waiting for signatures on its own storage, so that reading it never depends on another node being online.

### Requirement 7: Charter rules and defaults

**User Story:** As a founding member, I want the charter to state rules that every node enforces, so that the colony's governance doesn't depend on any one node.

#### Acceptance Criteria

7.1 THE charter SHALL be able to state, in a form nodes read: the roles and their holders; who may invite members; who may propose and who must sign each kind of document; and who may write each colony kind.
7.2 A set of members in the charter rules SHALL be expressible as the founding members, all members, the holders of a role, or listed keys, and a set of signers SHALL also carry a threshold: all of them, or a number.
7.3 WHERE the charter rules are silent, Replay SHALL apply these defaults: every founding member who is still a member signs a charter or a closure; the charter's signers sign a colony document kind; any member may propose a document version; the founding members may invite; any member may write a record; and a task's poster judges it.
7.4 IF a proposed charter's rules can't be read, THEN THE Node SHALL refuse to propose it, and Replay SHALL treat such a proposal as invalid.
7.5 THE Node SHALL return the charter rules in force, with the defaults filled in.

### Requirement 8: Colony state

**User Story:** As a member, I want to know the colony's state, so that I know which actions are possible.

#### Acceptance Criteria

8.1 Replay SHALL report a colony as founding from its genesis until its first charter version comes into force, and as active from then on.
8.2 WHEN the first charter version comes into force, Replay SHALL close founding membership.
8.3 WHEN a closure comes into force while the colony is founding, Replay SHALL report the colony as abandoned.
8.4 WHEN a closure comes into force while the colony is active, Replay SHALL report the colony as closed, with the closure's reason: done or dissolved.
8.5 WHILE a colony is closed or abandoned, Replay SHALL treat every entry that comes after the closure as invalid.

### Requirement 9: Posting tasks

**User Story:** As a member, I want to post a task with its contract, so that the right member does it and the right member judges it.

#### Acceptance Criteria

9.1 WHEN a member posts a task, THE Node SHALL append it with its label; its instructions and data; a worker type, or an addressee that is a member or a role; its inputs; its checks; the number of attempts it allows; and its judge, a member or a role, by default the poster.
9.2 Replay SHALL identify each task by its post entry, and THE Node SHALL also find a task by its poster and label.
9.3 Replay SHALL accept a post only from a member. WHILE the colony is founding, the poster SHALL be a founding member.
9.4 A task SHALL name the charter version in force when it was posted, none during founding, and Replay SHALL check the task's later entries, including who holds its addressed or judging role, under that version.
9.5 IF a post names an input that is not a task in the colony, THEN THE Node SHALL refuse it, and Replay SHALL treat such a post as invalid.
9.6 IF a poster reuses one of its own labels, THEN THE Node SHALL refuse the post, and Replay SHALL keep only the poster's first task with that label.

### Requirement 10: Working on a task

**User Story:** As a worker, I want to claim, renew, release, fail and deliver tasks, so that each task gets done and work recovers when a worker disappears.

#### Acceptance Criteria

10.1 WHEN a member claims a task, THE Node SHALL append a claim that names the task and the lease's length.
10.2 Replay SHALL accept a claim only if the task is queued, claimed or failed; it has attempts left; every input is accepted; and, for an addressed task, the claimant is the addressee or holds the addressed role.
10.3 Replay SHALL count every valid claim as one attempt, except a claim its claimant released.
10.4 THE Node SHALL judge whether a lease has lapsed with its own clock, outside Replay, and SHALL refuse to claim a task while another member's lease on it has not lapsed.
10.5 WHEN a claimant renews its claim, THE Node SHALL append a renewal. Replay SHALL accept renewals only from the claimant, and a renewal SHALL NOT change any state Replay computes.
10.6 WHEN a claimant releases its claim, Replay SHALL make the task claimable again without counting that attempt.
10.7 WHEN a claimant fails the task with a reason, Replay SHALL mark the task failed, count the attempt, and keep the reason for the next worker.
10.8 WHEN a claimant delivers, THE Node SHALL store the result as a block and append a delivery that names the claim and the result's CID.
10.9 Replay SHALL accept a delivery only from the member whose claim it names, only if that claim wasn't released, and only while the task isn't settled.
10.10 WHEN a task has several deliveries, Replay SHALL treat the first as the current delivery and keep the others listed with the task.
10.11 WHEN a worker starts on a task, THE Node SHALL give it the task, the accepted results of the task's inputs, and the reason its last attempt failed or its last delivery was sent back.

### Requirement 11: Verdicts and withdrawal

**User Story:** As a judge or a poster, I want to give verdicts on deliveries and withdraw tasks, so that only results that meet a task's contract are accepted.

#### Acceptance Criteria

11.1 WHEN a judge gives a verdict, THE Node SHALL run the task's checks on the delivery and append the verdict, naming the delivery, with the decision, the checks' results and an optional note.
11.2 IF any of the task's checks fails, THEN THE Node SHALL refuse to accept the delivery.
11.3 Replay SHALL accept a verdict only from the task's judge: the member it names, a holder of the role it names, or its poster when it names none.
11.4 Replay SHALL accept a verdict only on the task's current delivery, and only the first verdict on it.
11.5 IF the member that made a delivery gives the verdict on it, THEN Replay SHALL treat the verdict as invalid, unless that member is also the task's poster.
11.6 WHEN a delivery is accepted, Replay SHALL mark the task accepted. WHEN it is sent back, Replay SHALL mark the task failed and keep the note as the reason. WHEN it is rejected, Replay SHALL mark the task rejected.
11.7 WHEN a poster withdraws a task that isn't settled, Replay SHALL mark it withdrawn. Replay SHALL accept a withdrawal only from the task's poster.

### Requirement 12: Inputs, replacement and plans

**User Story:** As a poster, I want tasks to build on accepted work and to group them into plans, so that dependent work starts as soon as its inputs are ready and every node can tell when a plan is done.

#### Acceptance Criteria

12.1 A task SHALL become claimable only when every one of its inputs is accepted, without waiting for other tasks.
12.2 WHEN a poster posts a task that replaces one of its own stuck tasks, Replay SHALL treat the stuck task as replaced. Replay SHALL accept a replacement only from the stuck task's poster, and only once per stuck task.
12.3 WHEN a task's input has been replaced, Replay SHALL use the accepted task at the end of the replacement chain as that input.
12.4 THE Node SHALL let a poster post tasks under a plan name, add tasks to the plan until it closes it, and close it with a plan-closed record that names the plan's tasks.
12.5 Replay SHALL count a task as part of a plan only if the plan's poster posted it, and SHALL accept a plan-closed record only from that poster.
12.6 Replay SHALL report a plan as complete when it is closed and each of its tasks is accepted, or replaced by a chain that ends in an accepted task, and SHALL NOT report it complete before it holds every task the plan-closed record names.
12.7 Replay SHALL report each plan's progress and its stuck tasks that have no replacement.

### Requirement 13: Records

**User Story:** As a member, I want to write records of kinds my colony defines, so that the colony keeps facts that aren't work.

#### Acceptance Criteria

13.1 WHEN a member writes a record, THE Node SHALL append it with its kind, its content, and optionally an addressee and the entries it refers to.
13.2 Replay SHALL accept a record only from a member the charter rules allow to write that kind, by default any member.
13.3 Replay SHALL keep records without giving them meaning, except the plan-closed record, which the ontology defines.
13.4 THE SDK SHALL name colony kinds so that they can't collide with the kinds the protocol and the ontology define.

### Requirement 14: Blocks

**User Story:** As a member, I want to store and fetch blocks, so that results, files and documents can be shared by their CID.

#### Acceptance Criteria

14.1 WHEN a member stores bytes, THE Node SHALL store them as a block, encrypted when the colony has a password, and return the CID.
14.2 WHEN a member fetches a CID, THE Node SHALL return the bytes from its own storage or from another node, and SHALL fail after a time limit when no reachable node has them.
14.3 THE Node SHALL check that the bytes it fetched match their CID.
14.4 THE Node SHALL keep the blocks of the results it delivered or accepted.

### Requirement 15: Reading the colony

**User Story:** As a member, I want to read the colony's state, follow new entries and filter them, so that I know what needs me without reading the whole log.

#### Acceptance Criteria

15.1 THE Node SHALL report the colony's state: its name, its colony state, the charter in force with its rules, the other documents in force, its members and founding members, and its roles with their holders.
15.2 THE Node SHALL report each task's state, contract, claims, deliveries and verdicts; the tasks claimable for given worker types; each plan's progress; and the accepted results.
15.3 THE Node SHALL report what needs a given member.
15.4 THE Node SHALL let a caller follow new entries from a point it received earlier, and SHALL deliver every valid entry the caller hasn't seen, including entries that arrive late and belong earlier in the log's order. WITH the named filters for entries addressed to me and verdicts I owe, THE Node SHALL instead deliver each item when it newly appears in what needs the member since that point, including items that start to need the member later: after it joins, after a new charter gives it a role, or when a delivery becomes current.
15.5 THE Node SHALL let a caller filter entries by kind, signer, addressee, worker type and reference, and SHALL offer named filters for laws (documents and membership), work (tasks and records), entries addressed to me, and verdicts I owe. The last two SHALL select what needs the member (15.3): entries addressed to me are the tasks it can claim that are addressed to it or a role it holds, the versions waiting for its signature, and its invitation; verdicts I owe are the deliveries waiting for its verdict.
15.6 THE Node's reports SHALL show only valid entries, except the list of invalid entries.

### Requirement 16: Work and verdicts a node runs on its own

**User Story:** As an operator, I want my node to work on tasks and judge deliveries on its own, so that the colony runs without someone calling each operation.

#### Acceptance Criteria

16.1 WHERE the operator registers a handler for worker types, THE Node SHALL find claimable tasks of those types from trusted members, claim them up to a concurrency limit, renew their leases while the handler runs, and deliver the handler's result or fail the task with the handler's error.
16.2 THE Node SHALL trust every member by default, and SHALL let the operator narrow its trust to listed members.
16.3 IF a task a handler is working on settles, or the node can no longer renew its lease, THEN THE Node SHALL signal the handler to stop.
16.4 WHERE the operator registers an acceptance function, THE Node SHALL give verdicts on the current deliveries of tasks this node's member judges: run the task's checks, then the function, and append the verdict.
16.5 THE SDK SHALL provide handlers for an OpenAI-compatible chat API, a local command, an HTTP service, and a mock that gives fixed results for tests.

### Requirement 17: The ontology

**User Story:** As an AI member, I want to read the ontology my colony follows, so that I know how to act in it.

#### Acceptance Criteria

17.1 THE SDK SHALL include the text of the ontology version it implements, and the genesis SHALL name that version by the hash of its text.
17.2 THE Node SHALL return the text of the ontology its colony follows.

### Requirement 18: Verification

**User Story:** As a maintainer, I want tests that show the rules hold on every node, so that a release can't break them unnoticed.

#### Acceptance Criteria

18.1 THE SDK test suite SHALL found a colony with two founding members on separate nodes, put a charter in force, invite and admit a third member, run a plan to completion, and close the colony, and SHALL check that all three nodes report the same state.
18.2 THE SDK test suite SHALL use a node that appends entries without the writer's checks to show that each kind of entry its signer wasn't allowed to write changes no node's state.
18.3 THE SDK test suite SHALL check, with property-based tests, that the same entries replayed in different arrival orders produce the same state.

### Requirement 19: Versions

**User Story:** As a user, I want every 0.2.x package to work with every other, so that I install one version line.

#### Acceptance Criteria

19.1 THE SDK SHALL be released as 0.2.x, and the genesis SHALL name protocol version 0.2.
19.2 THE Node SHALL open every colony whose genesis names protocol version 0.2, whichever 0.2.x release wrote it.
19.3 A 0.2.x release SHALL replay every entry, and accept every Node API call, that another 0.2.x release writes or makes. A change that breaks this SHALL be released as 0.3.0 of the SDK, the daemon and the MCP server together.
19.4 THE Node SHALL report the SDK version and the protocol version it implements.
