# Implementation Plan

## Overview

Build `@bitbreak/sdk` 0.2.0 on branch `v0.2.0`, which starts from the released 0.1.1. The order puts the pure core first (entries, charter rules and Replay), then storage and the Writer, then the Node API and reading, then the work and verdicts a node runs on its own, then end-to-end checks and documentation. Each checkpoint is a build and test gate; later tasks start only after the gate before them passes.

Sub-tasks 5.5 and 6.7 were added after task 9, from the user's decisions on finding the colony's nodes and on the Needs You filters. They are done before the final checkpoint, which covers them.

## Tasks

- [x] 1. Prepare the 0.2.0 package
  - [x] 1.1 Set the package version to 0.2.0 and the protocol version to `bitbreak/0.2`. Remove `types`, `state`, `plan`, `queue`, `receipt`, `group` and `seal` and the tests that cover only them, and keep `network`, `delivery`, `blocks`, `handler` and `handlers/*` building. _Requirements: 19.1_
  - [x] 1.2 Bundle `ontology.md` from `bitbreak-colony-core` at a pinned commit, with a build step that records its SHA-256 and a test that fails when the bundled text and the recorded hash differ. _Requirements: 17.1, 17.2_
  - [x] 1.3 Move the task checks (`min_chars`, `max_chars`, `contains`, `regex`, `json`) from the old receipt code into a `checks` module, with unit tests. _Requirements: 11.1, 11.2_

- [x] 2. Entries and charter rules
  - [x] 2.1 Implement the `entries` module: the envelope, every kind in the design's Kinds table with its schema, record kinds of the form `rec:<namespace>/<name>` with the `bitbreak` namespace reserved, and encoding and decoding with schema checks. _Requirements: 4.6, 13.1, 13.4_
  - [x] 2.2 Implement the `rules` module: find the first `json bitbreak-rules` block, parse sets and thresholds, fill in the defaults, and report parse errors. _Requirements: 7.1, 7.2, 7.3, 7.4_
  - [x] 2.3 Add unit tests for both modules: malformed envelopes, unknown kinds, record kinds in the reserved namespace, missing and partial rules blocks, and each default. _Requirements: 7.3, 7.4, 13.4_

- [x] 3. Replay
  - [x] 3.1 Implement the fold: entries in log order with their signers' keys as their only actors, choosing the genesis by the founder in the log's name, reference checks (an earlier entry of the right kind), the invalid list with each rule, and the colony states founding, active, closed and abandoned. _Requirements: 1.6, 2.2, 2.7, 4.1, 4.2, 4.3, 4.6, 4.7, 8.1, 8.3, 8.4, 8.5_
  - [x] 3.2 Implement membership: invitations, joins and leaves, founding membership closing when the first charter comes into force, counting a key's entries only while it is a member, and abandonment when every founding member leaves. _Requirements: 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 8.2_
  - [x] 3.3 Implement documents: proposals, signatures and declines; required signer sets with thresholds, including sets that change before a decision; versions in force, declined and replaced; the charter rules in force; and colony document kinds. _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 7.5_
  - [x] 3.4 Implement tasks: posts (labels, inputs, the charter version, replacements), claims (states, attempts, inputs, addressing under the task's charter version), renewals, releases, failures, deliveries (the current delivery), verdicts (the judge, the current delivery, no judging one's own delivery) and withdrawals. _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 10.2, 10.3, 10.5, 10.6, 10.7, 10.9, 10.10, 11.3, 11.4, 11.5, 11.6, 11.7, 12.1, 12.2, 12.3_
  - [x] 3.5 Implement plans and records: plan membership by poster, plan-closed records, completion through replacement chains, progress and stuck lists, and record guards by kind. _Requirements: 12.4, 12.5, 12.6, 12.7, 13.2, 13.3_
  - [x] 3.6 Add unit tests for every kind on synthetic entry lists: each guard's valid and invalid cases, and each transition. _Requirements: 4.2, 5.2, 5.6, 6.5, 9.3, 10.2, 10.9, 11.3, 11.5, 12.2, 13.2_
  - [x] 3.7 Write the property-based test that Replay converges across arrival orders. _Requirements: 4.1, 4.4, 4.5, 18.3_ _Design: Property 1_
  - [x] 3.8 Write the property-based test that invalid entries change nothing. _Requirements: 4.2, 4.3, 18.2_ _Design: Property 2_
  - [x] 3.9 Write the property-based test that settled tasks and decided versions stay settled. _Requirements: 4.7_ _Design: Property 3_
  - [x] 3.10 Write the property-based test that references point backward. _Requirements: 4.6_ _Design: Property 4_
  - [x] 3.11 Write the property-based test that membership bounds whose entries count. _Requirements: 5.4, 5.5, 5.7, 5.8, 8.2_ _Design: Property 5_
  - [x] 3.12 Write the property-based test that thresholds decide versions. _Requirements: 6.6, 6.7, 6.8, 6.9, 6.10_ _Design: Property 6_
  - [x] 3.13 Write the property-based test that attempts are bounded. _Requirements: 10.2, 10.3, 10.6, 10.7_ _Design: Property 7_
  - [x] 3.14 Write the property-based test that inputs follow replacements. _Requirements: 12.1, 12.2, 12.3_ _Design: Property 8_
  - [x] 3.15 Write the property-based test that plans complete only when closed and accepted. _Requirements: 12.4, 12.5, 12.6_ _Design: Property 9_

- [x] 4. Checkpoint: the pure core builds, and every unit and property-based test passes.

- [ ] 5. Storage, network and the Writer
  - [x] 5.1 Implement the data dir: the member key made on first start and reused, `colony.json`, and `colony.secret.json` readable only by the operator's account; one colony per data dir; several nodes per process. _Requirements: 1.1, 1.2, 1.4, 1.5, 2.6_
  - [x] 5.2 Change the network module: the log named `bitbreak/0.2/<founder key>/<nonce>` with open write access and optional password encryption, public and private colonies with the network key, and connection status with the time of the last update. _Requirements: 2.3, 2.4, 3.1, 3.4_
  - [x] 5.3 Wire Replay to the log: resolve and cache signers' keys, decrypt payloads, recompute on every update with a debounce, and detect an unsupported protocol version and a wrong password on open. _Requirements: 3.2, 3.3, 4.4, 4.5, 19.2_
  - [x] 5.4 Implement the Writer: build envelopes, run the kind's guard against the current state, add the node-side checks (live leases, task checks on acceptance, unreadable rules), serialize appends, wait for Replay, and throw `BitbreakError` with its codes. _Requirements: 4.8, 7.4, 10.4, 11.2_
  - [ ] 5.5 Announce each node's addresses on the colony's own pubsub topic, and dial the colony's nodes it learns of there, so that a node connected to any of the colony's nodes reaches the others without mDNS and without writing addresses to the log. Extend the end-to-end tests: with mDNS off, a member the founder invited reaches a member another member invited, and as the judge of that member's task fetches its results. _Requirements: 3.1, 3.5_

- [ ] 6. Node API and reading
  - [x] 6.1 Implement the colony and membership calls: `createNode`, `key`, `found`, `open`, `invite`, `join` and `leave`, with colony details as one string. _Requirements: 1.3, 2.1, 2.5, 3.1, 5.1, 5.4, 5.5, 5.7_
  - [x] 6.2 Implement the document calls `propose`, `sign` and `decline`, keeping the text of versions in force or waiting on the node's storage. _Requirements: 6.1, 6.4, 6.11_
  - [x] 6.3 Implement the task calls `post`, `claim`, `renew`, `release`, `fail`, `deliver` (which stores the result first), `judge` and `withdraw`; the plan helpers `postPlan`, `addToPlan` and `closePlan`, with inputs named by label and posted in dependency order; `record`; and `putBlock` and `getBlock`, with CID checks, a time limit and keeping delivered and accepted blocks. _Requirements: 9.1, 9.2, 10.1, 10.8, 10.11, 11.1, 12.4, 13.1, 14.1, 14.2, 14.3, 14.4_
  - [x] 6.4 Implement the views `colony`, `task`, `tasks`, `claimable` (with local lease lapse and its grace), `plans`, `result`, `needs`, `entries` with filters and named filters, `invalid`, `status` and `ontology`. _Requirements: 3.4, 4.9, 15.1, 15.2, 15.3, 15.5, 15.6, 17.2, 19.4_
  - [x] 6.5 Implement `follow`: the heads cursor, the valid entries the cursor's heads don't reach, in log order, filtering, and waiting for new entries. _Requirements: 15.4_
  - [x] 6.6 Add two-node integration tests for each group of calls, including each refusal code. _Requirements: 4.8, 5.1, 6.4, 9.1, 10.1, 11.1, 13.1, 14.2, 15.4_
  - [ ] 6.7 Make the named filters `addressed-to-me` and `verdicts-i-owe` select what needs the member, in `entries` and in `follow`: the feed returns an item when it newly appears in `needs(member)` since the caller's cursor, including after the member joins, after a new charter gives it a role, and when a delivery becomes current. Add unit and two-node tests. _Requirements: 15.3, 15.4, 15.5_

- [x] 7. Checkpoint: the Node API builds, and every unit, property-based and two-node test passes.

- [x] 8. Work and verdicts the node runs on its own
  - [x] 8.1 Implement the worker runtime: `work()`, trust that defaults to every member, concurrency, renewal every third of the lease, stopping the handler when the task settles or the lease is lost, giving the handler its inputs and the last reason, and delivering or failing. _Requirements: 10.11, 16.1, 16.2, 16.3_
  - [x] 8.2 Implement the judge runtime: acceptance functions per task and per worker type through `judgeWith`, checks first, `acceptIfChecksPass`, and judging each delivery once, keyed by its hash, across restarts. _Requirements: 11.1, 11.2, 16.4_
  - [x] 8.3 Port the built-in handlers to the new handler context (inputs, last reason, abort signal) and keep their tests. _Requirements: 16.5_

- [x] 9. End-to-end verification
  - [x] 9.1 Write the three-node scenario: found with two founding members, put a charter in force, invite a third member, run a plan to completion that includes replacing a stuck task, close the colony, and compare the three nodes' states. _Requirements: 18.1_
  - [x] 9.2 Write the adversarial suite: a helper that appends raw entries through OrbitDB, skipping the Writer, and one test per kind showing that an entry its signer wasn't allowed to write changes no node's state. _Requirements: 18.2_
  - [x] 9.3 Test late entries across nodes: a node cut off from the others writes entries, reconnects, and the other nodes' state and follow feeds include them. _Requirements: 4.5, 15.4_

- [ ] 10. Documentation and release
  - [ ] 10.1 Rewrite the SDK README around the operations, with a founding walkthrough and the handler and judge APIs, and replace the 0.1 haiku example (removed in task 1.1) with a 0.2 one. _Requirements: 1.3, 2.1, 16.1, 16.4_
  - [ ] 10.2 Prepare the 0.2.0 release by hand, with no automatic version bumps: keep the package version at 0.2.0, as task 1.1 set it, and write the 0.2.0 entry in `CHANGELOG.md`, stating the 0.2 version line rule. Remove the changesets versioning: the `.changeset` directory, the `@changesets/cli` dependency and the changesets steps in the release workflow. Have the release workflow publish the committed version without bumping it, staged for 2FA approval by `scripts/stage-publish.mjs`. _Requirements: 19.1, 19.3_

- [ ] 11. Checkpoint: build, lint, every test and the license check pass on Node 24.
