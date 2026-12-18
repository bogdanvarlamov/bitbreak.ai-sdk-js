// Membership through invitation tickets, on several real nodes in one process: redeeming a ticket
// with automatic and manual approval, what the admitter refuses, the members-only gate on the main
// host, removal, expiry of a membership, and that every node computes the same state.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { noise } from '@libp2p/noise';
import { tcp } from '@libp2p/tcp';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { createLibp2p } from 'libp2p';
import { openLog } from '../src/network.js';
import { parseTicket, type BitbreakNode, type Hash } from '../src/index.js';
import {
  LOOPBACK,
  admitted,
  appendRaw,
  connected,
  logLines,
  peerIdOf,
  refused,
  replayed,
  startNode,
  startPeer,
  stateOf,
  stopNodes,
  stopPeers,
  until,
  type TestPeer,
} from './peers.js';

const T = { timeout: 120000 };
const dbOf = (n: BitbreakNode) => (n as any).held.log.db;
const libp2pOf = (n: BitbreakNode) => (n as any).held.peer.ipfs.libp2p;
const tcpOf = async (n: BitbreakNode) =>
  (await n.status()).addresses.find((a) => a.includes('/tcp/') && !a.includes('/ws'))!;

/**
 * Hand an entry from one node's log to another's, as sync would if they were connected: OrbitDB
 * verifies and joins it, and the receiving node replays.
 */
async function handOver(from: BitbreakNode, to: BitbreakNode, hash: Hash) {
  const entry = await dbOf(from).log.get(hash);
  if (await dbOf(to).log.joinEntry(entry)) dbOf(to).events.emit('update', entry);
}

/** The parts of a node's state every node must agree on. */
const agreed = (n: BitbreakNode) => {
  const st = stateOf(n);
  return {
    members: [...st.members.entries()],
    invitations: [...st.invitations.entries()],
    admissions: [...st.admissions.entries()],
    entries: st.entries.map((e) => e.hash),
    invalid: st.invalid,
  };
};

describe('membership through invitation tickets', { concurrency: false }, () => {
  let a: BitbreakNode; // the founder
  let b: BitbreakNode; // admitted automatically
  let c: BitbreakNode; // admitted by hand, removed at the end
  let d: BitbreakNode; // admitted for a few seconds
  let e: BitbreakNode; // whose requests are refused, stopped while it waits for approval
  let f: BitbreakNode; // admitted by hand, never opens the colony
  let g: BitbreakNode; // admitted right after a burst of connections to A's admission host
  let outsider: TestPeer | undefined;
  /** Every ticket the tests made, so no log line can hold one. */
  const tickets: string[] = [];
  const invite = async (o: Parameters<BitbreakNode['invite']>[0] = {}) => {
    const r = await a.invite(o);
    tickets.push(r.ticket);
    return r;
  };

  before(async () => {
    [a, b, c, d, e, f, g] = await Promise.all(
      ['ms-a', 'ms-b', 'ms-c', 'ms-d', 'ms-e', 'ms-f', 'ms-g'].map((n) => startNode(n)),
    );
    await a.found({ name: 'members only', private: true });
  });
  after(async () => {
    await stopPeers(outsider);
    await stopNodes(a, b, c, d, e, f, g);
  });

  test('a ticket with automatic approval admits its holder at once, which then joins', T, async () => {
    const { invitation, ticket } = await invite({ approval: 'auto' });
    const opened = await b.open(ticket, { name: 'B' });
    assert.equal(opened.state, 'founding');
    assert.deepEqual(
      opened.admitted.map((m) => [m.key, m.inviter, m.invitation, m.peer]),
      [[b.key, a.key, invitation, peerIdOf(b)]],
    );
    await b.join({ name: 'B' });
    await until(async () => (await a.colony()).foundingMembers.includes(b.key), 30000, 'A to see B join');
    assert.ok(connected(a, b));
  });

  test("a ticket from an admitted member's node, inviting again, still parses", T, async () => {
    const file = (b as any).held.file;
    const saved: string[] = file.bootstrap;
    const notAMember = (await a.status()).admission!.peer;
    // As if B's ticket had come from a host with many interfaces, and named a node that isn't a member's.
    file.bootstrap = [
      ...saved,
      ...Array.from({ length: 40 }, (_, i) => `/ip4/10.0.${i}.1/tcp/4001/p2p/${peerIdOf(a)}`),
      `/ip4/10.1.0.1/tcp/4001/p2p/${notAMember}`,
    ];
    try {
      const { ticket } = await b.invite({ approval: 'auto', publicAddrs: ['/dns4/b.example.com/tcp/443/wss'] });
      tickets.push(ticket);
      const t = parseTicket(ticket);
      assert.ok(t.bootstrap.length <= 32, `${t.bootstrap.length} addresses`);
      assert.ok(t.bootstrap.includes(`/dns4/b.example.com/tcp/443/wss/p2p/${peerIdOf(b)}`), 'the public address');
      for (const own of (await b.status()).addresses) assert.ok(t.bootstrap.includes(own), `B's ${own}`);
      assert.ok(
        t.bootstrap.some((x) => x.startsWith('/ip4/10.0.')),
        "A's addresses B got with its ticket",
      );
      assert.ok(!t.bootstrap.some((x) => x.includes(notAMember)), "no address of a node that isn't a member's");
      assert.ok(!t.bootstrap.some((x) => x.startsWith('/ip4/127.') && x.endsWith(peerIdOf(a))), "A's loopback");
    } finally {
      file.bootstrap = saved;
    }
  });

  test('a second redemption of a used ticket is refused', T, async () => {
    // The first test's ticket, which B redeemed: it allows one use.
    await assert.rejects(e.open(tickets[0]), refused('wrong_state', 'invitation-used'));
    assert.equal((await e.status()).colony, null);
  });

  test('an expired ticket, a revoked one and one whose membership has ended are refused', T, async () => {
    const expired = await invite({ approval: 'auto', expiresInMs: 0 });
    await assert.rejects(e.open(expired.ticket), refused('wrong_state', 'ticket-expired'));
    // `until` counts from the invitation: admitting now would end the membership at once.
    const ended = await invite({ approval: 'auto', untilInMs: 0 });
    await assert.rejects(e.open(ended.ticket), refused('wrong_state', 'membership-ended'));
    assert.equal(stateOf(a).members.has(e.key), false);
    const revoked = await invite({ approval: 'auto' });
    await a.uninvite(revoked.invitation);
    assert.ok((await a.colony()).invitations.find((i) => i.hash === revoked.invitation)?.revoked);
    await assert.rejects(e.open(revoked.ticket), refused('wrong_state', 'invitation-revoked'));
    await assert.rejects(b.uninvite(expired.invitation), refused('not_allowed', 'not-inviter'));
  });

  test('a request right after a burst of connections from the same host is still answered', T, async () => {
    // The admission host takes at most 5 new connections a second from one host, and every node here
    // is on loopback, as every joiner is behind a tunnel. Twelve connections at once exceed that in
    // whichever second they land, so the request that follows is turned away until the limit clears.
    const { ticket } = await invite({ approval: 'auto' });
    const target = multiaddr(
      (await a.status()).admission!.addresses.find((x) => x.includes('/tcp/') && !x.includes('/ws'))!,
    );
    const clients = await Promise.all(
      Array.from({ length: 12 }, () =>
        createLibp2p({
          addresses: { listen: [] },
          transports: [tcp()],
          connectionEncrypters: [noise()],
          streamMuxers: [yamux()],
        } as any),
      ),
    );
    try {
      const dials = await Promise.allSettled(
        clients.map((x: any) => x.dial(target, { signal: AbortSignal.timeout(5000) })),
      );
      assert.ok(
        dials.some((r) => r.status === 'rejected'),
        'the admission host turned some of the burst away',
      );
      const opened = await g.open(ticket, { name: 'G' });
      assert.ok(opened.admitted.some((m) => m.key === g.key));
    } finally {
      await Promise.all(clients.map((x: any) => x.stop().catch(() => {})));
    }
  });

  test("with manual approval the request waits in the inviter's needs until it is admitted or refused", T, async () => {
    const { ticket } = await invite();
    const opening = c.open(ticket, { name: 'C', approvalTimeoutMs: 60000 });
    await until(() => a.admissions().length === 1, 30000, 'the request to reach A');
    const [req] = (await a.needs()).admissions;
    assert.deepEqual([req.key, req.name, req.as, req.role], [c.key, 'C', 'founding', null]);
    assert.deepEqual((await b.needs()).admissions, [], "only the inviter's node holds the request");
    const entry = await a.admit(req.id);
    assert.equal(stateOf(a).members.get(c.key)?.admittedAt, entry);
    const opened = await opening;
    assert.ok(opened.admitted.some((m) => m.key === c.key));
    assert.deepEqual(a.admissions(), []);
    await c.join();
    await until(() => stateOf(a).members.get(c.key)?.state === 'member', 30000, 'A to see C join');

    const other = await invite();
    await assert.rejects(e.open(other.ticket, { approvalTimeoutMs: 0 }), (err) => {
      const id = (err as any).details?.request;
      return refused('wrong_state', 'admission-pending')(err) && a.admissions().some((r) => r.id === id);
    });
    a.refuse(a.admissions()[0].id);
    await assert.rejects(e.open(other.ticket, { approvalTimeoutMs: 0 }), refused('not_allowed', 'admission-refused'));
    assert.throws(() => a.refuse('000000000000'), refused('not_found', 'unknown-request'));
  });

  test('a waiting request ends once its ticket admits nobody more, and stop() ends the wait', T, async () => {
    /** E's request on a ticket, which waits for approval. */
    const pendingId = async (ticket: string) => {
      const err: any = await e.open(ticket, { approvalTimeoutMs: 0 }).then(
        () => null,
        (x) => x,
      );
      assert.ok(refused('wrong_state', 'admission-pending')(err), String(err));
      return err.details.request as string;
    };
    // Two requests on a one-use ticket: once one is admitted, the other is refused, not kept waiting.
    const once = await invite();
    const fromE = await pendingId(once.ticket);
    await assert.rejects(f.open(once.ticket, { approvalTimeoutMs: 0 }), refused('wrong_state', 'admission-pending'));
    const fromF = a.admissions().find((r) => r.key === f.key)!.id;
    await a.admit(fromF);
    await assert.rejects(e.open(once.ticket, { approvalTimeoutMs: 0 }), refused('wrong_state', 'invitation-used'));
    assert.deepEqual(
      a.admissions().map((r) => r.id),
      [],
    );
    await assert.rejects(a.admit(fromE), refused('not_found', 'unknown-request'));

    // A request still waiting when the membership's end passes can't be admitted any more.
    const brief = await invite({ untilInMs: 5000 });
    const late = await pendingId(brief.ticket);
    const end = stateOf(a).invitations.get(brief.invitation)!.until!;
    await new Promise((r) => setTimeout(r, Math.max(0, end - Date.now()) + 100));
    await assert.rejects(a.admit(late), refused('wrong_state', 'membership-ended'));
    await assert.rejects(e.open(brief.ticket, { approvalTimeoutMs: 0 }), refused('wrong_state', 'membership-ended'));
    assert.equal(stateOf(a).members.has(e.key), false);

    // Stopping the node doesn't wait for the inviter's approval.
    const waiting = await invite();
    const outcome = e.open(waiting.ticket, { approvalTimeoutMs: 60000 }).then(
      () => null,
      (x: Error) => x,
    );
    await until(() => a.admissions().some((r) => r.key === e.key), 30000, "E's request to reach A");
    const started = Date.now();
    await e.stop();
    assert.ok(Date.now() - started < 10000, `stop() took ${Date.now() - started} ms`);
    assert.match(String((await outcome)?.message), /stopped/);
  });

  test("a node that isn't admitted can't connect to a member's node, so it can't open the log", T, async () => {
    outsider = await startPeer('ms-outsider', { private: true, bootstrap: [await tcpOf(a)] });
    assert.equal(outsider.peer.ipfs.libp2p.getConnections().length, 0);
    await assert.rejects(
      openLog(outsider.peer, (await a.colony()).address, { timeoutMs: 3000 }),
      refused('block_not_found', 'colony-unreachable'),
    );
    await stopPeers(outsider);
    outsider = undefined;
  });

  test('every node computes the same state: members, invitations, entries and invalid entries', T, async () => {
    const held = (n: BitbreakNode) => agreed(n).entries.length + agreed(n).invalid.length;
    await until(() => [b, c].every((n) => held(n) === held(a)), 30000, 'every node to hold every entry');
    assert.deepEqual(agreed(b), agreed(a));
    assert.deepEqual(agreed(c), agreed(a));
  });

  test("the inviter removes a member whose membership's end has passed, and its node refuses it", T, async () => {
    const { ticket } = await invite({ approval: 'auto', untilInMs: 6000 });
    await d.open(ticket);
    assert.equal(stateOf(a).members.get(d.key)?.until !== null, true);
    await until(
      () => stateOf(a).entries.find((x) => x.env.kind === 'member.remove' && x.env.body.key === d.key),
      30000,
      'A to remove D once its membership ended',
    );
    const removal = stateOf(a).entries.find((x) => x.env.kind === 'member.remove' && x.env.body.key === d.key)!;
    assert.deepEqual([removal.signer, removal.env.body.reason], [a.key, 'expired']);
    assert.equal(stateOf(a).members.get(d.key)?.state, 'removed');
    await until(() => !connected(a, d), 30000, 'A to close its connections to D');
  });

  test("a removed member's later entries count on no node, and its node can't connect again", T, async () => {
    const removal = await a.remove(c.key, { reason: 'done' });
    await until(() => replayed(b, removal), 30000, 'B to replay the removal');
    await until(() => !connected(a, c) && !connected(b, c), 30000, 'A and B to close their connections to C');
    // C receives the removal from wherever it arrives first; hand it over in case it didn't.
    await handOver(a, c, removal);
    await until(() => replayed(c, removal), 30000, 'C to replay its removal');
    assert.equal(admitted(c, c.key), false);
    // A modified node writes anyway. No node counts the entry, its own included.
    const late = await appendRaw(c, { kind: 'rec:test/note', body: { text: 'still here' } });
    await handOver(c, a, late);
    await handOver(c, b, late);
    for (const n of [a, b, c])
      await until(
        () => stateOf(n).invalid.find((x) => x.hash === late)?.rule === 'removed',
        30000,
        'the entry to be invalid',
      );
    // A's gate closes the connection once Noise names C's peer id, before any protocol stream opens.
    await libp2pOf(c)
      .dial(multiaddr(await tcpOf(a)), { signal: AbortSignal.timeout(5000) })
      .catch(() => {});
    await until(() => !connected(a, c) && !connected(c, a), 10000, 'the redial to be closed');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(connected(a, c) || connected(c, a), false, 'A refuses C');
  });

  test('no log line holds a ticket or its secret', () => {
    const secrets = tickets.flatMap((t) => [t, parseTicket(t).secret]);
    for (const n of [a, b, c, d, e, f, g])
      for (const line of logLines(n))
        for (const s of secrets) assert.ok(!line.includes(s), `a log line holds a ticket`);
  });
});

describe('a public colony', { concurrency: false }, () => {
  let f: BitbreakNode;
  let g: BitbreakNode;

  before(async () => {
    const network = { ...LOOPBACK, rendezvousMs: 0 };
    [f, g] = await Promise.all(['pub-f', 'pub-g'].map((n) => startNode(n, undefined, { network })));
  });
  after(() => stopNodes(f, g));

  test('is joined with a ticket too, and has no gate', T, async () => {
    await f.found({ name: 'open to read' });
    assert.equal((f as any).held.peer.allowed, null);
    const { ticket } = await f.invite({ approval: 'auto' });
    assert.equal(parseTicket(ticket).private, false);
    const opened = await g.open(ticket);
    assert.equal(opened.private, false);
    await g.join();
    await until(async () => (await f.colony()).foundingMembers.includes(g.key), 30000, 'F to see G join');
  });
});
