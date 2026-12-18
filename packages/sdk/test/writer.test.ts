import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { ColonyLog } from '../src/log.js';
import { LEASE_GRACE_MS } from '../src/leases.js';
import { Writer, type WritableLog } from '../src/writer.js';
import {
  BitbreakError,
  ONTOLOGY_SHA256,
  PROTOCOL,
  labelKey,
  sha256Hex,
  type BitbreakErrorCode,
  type ColonyState,
  type Hash,
  type Key,
} from '../src/index.js';
import { K, TestColony, encOf, peerOf, rulesCharter } from './colony.js';
import { startPeer, stopPeers, type TestPeer } from './peers.js';

const [F, A] = K;
const INVITE = { as: 'member', ticket: 'A'.repeat(43), uses: 1, expires: 1, approval: 'manual' };

/** A log in memory, over a TestColony: entries this node writes are signed by `key`. */
class MemoryLog implements WritableLog {
  private n = 0;
  /** Runs before each append, so a test can slip in an entry that arrives meanwhile. */
  beforeAppend: (() => void) | null = null;
  constructor(
    readonly colony: TestColony,
    readonly key: Key,
    private readonly delayMs = 0,
  ) {}
  async refresh(): Promise<ColonyState> {
    return this.colony.state();
  }
  async append(payload: unknown): Promise<Hash> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    this.beforeAppend?.();
    const hash = `written${String(++this.n).padStart(6, '0')}`;
    this.colony.entries.push({ hash, signer: this.key, payload });
    return hash;
  }
}

const refused = (code: BitbreakErrorCode, rule: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === code && err.rule === rule;

/** A founded colony with F and A as founding members, and a Writer for each key on it. */
function colony(delayMs = 0) {
  const c = new TestColony();
  const { charter } = c.found([A]);
  const logF = new MemoryLog(c, F, delayMs);
  return { c, charter, logF, f: new Writer(logF, F), a: new Writer(new MemoryLog(c, A), A) };
}

const post = (label: string, body: Record<string, unknown> = {}) => ({
  kind: 'task.post',
  body: { label, instructions: `do ${label}`, attempts: 3, ...body },
});

describe('the Writer', () => {
  test('refuses an entry Replay would treat as invalid, names the rule, and appends nothing', async () => {
    const c = new TestColony();
    c.genesis();
    const f = new Writer(new MemoryLog(c, F), F);
    const count = c.entries.length;
    await assert.rejects(f.write({ kind: 'member.invite', body: INVITE }), refused('wrong_state', 'founding-only'));
    await assert.rejects(new Writer(new MemoryLog(c, A), A).write(post('x')), refused('not_allowed', 'not-a-member'));
    await assert.rejects(
      f.write({ kind: 'task.claim', refs: { task: 'hash999999' }, body: { lease_ms: 60000 } }),
      refused('invalid_reference', 'invalid-reference'),
    );
    await assert.rejects(
      f.write({ kind: 'task.post', body: { instructions: 'no label', attempts: 1 } }),
      refused('bad_request', 'schema:label'),
    );
    assert.equal(c.entries.length, count, 'nothing was appended');
  });

  test('fills in the charter in force for a post, and resolves once Replay has applied the entry', async () => {
    const { c, charter, f } = colony();
    const task = await f.write(post('first', { judge: undefined }));
    const st = c.state();
    assert.equal(st.tasks.get(task)?.under, charter);
    assert.equal(st.tasks.get(task)?.judge, null, 'an undefined field is left out');
    const genesis = await new Writer(new MemoryLog(new TestColony(), F), F).write({
      kind: 'genesis',
      body: {
        name: 'new',
        protocol: PROTOCOL,
        ontology: ONTOLOGY_SHA256,
        founder: F,
        private: true,
        peer: peerOf(F),
        enc: encOf(F),
      },
    });
    assert.ok(genesis);
  });

  test("refuses a claim while another member's lease is live by this node's clock", async () => {
    const { c, logF } = colony();
    const task = c.post(F, 'leased');
    const claim = c.claim(A, task, 60000);
    const claimedAt = c.state().tasks.get(task)!.claims[0].ts;
    const at = (now: number) => new Writer(logF, F, () => now);
    await assert.rejects(
      at(claimedAt + 60000 + LEASE_GRACE_MS).write({ kind: 'task.claim', refs: { task }, body: { lease_ms: 60000 } }),
      (err) => refused('claimed', 'lease-live')(err) && (err as BitbreakError).details?.claim === claim,
    );
    // A renewal moves the lease's end.
    c.renew(A, claim, 60000);
    const renewedAt = c.state().tasks.get(task)!.claims[0].lastRenewal.ts;
    await assert.rejects(
      at(renewedAt + 1000).write({ kind: 'task.claim', refs: { task }, body: { lease_ms: 60000 } }),
      refused('claimed', 'lease-live'),
    );
    const mine = await at(renewedAt + 60000 + LEASE_GRACE_MS + 1).write({
      kind: 'task.claim',
      refs: { task },
      body: { lease_ms: 60000 },
    });
    assert.equal(c.state().tasks.get(task)!.claims.at(-1)!.id, mine, 'the lapsed lease no longer holds the task');
  });

  test('refuses to accept a delivery that fails its checks, and lets the judge send it back', async () => {
    const { c, f } = colony();
    const task = c.post(F, 'checked', { checks: { min_chars: 10 } });
    const delivery = c.deliver(A, c.claim(A, task));
    const checks = [
      { name: 'output_present', ok: true },
      { name: 'min_chars', ok: false, detail: '5 characters, at least 10' },
    ];
    await assert.rejects(
      f.write({ kind: 'task.judge', refs: { delivery }, body: { verdict: 'accept', checks } }),
      (err) =>
        refused('checks_failed', 'checks-failed')(err) &&
        (err as BitbreakError).details?.checks !== undefined &&
        /min_chars/.test((err as BitbreakError).message),
    );
    await f.write({
      kind: 'task.judge',
      refs: { delivery },
      body: { verdict: 'send-back', checks, note: 'too short' },
    });
    assert.equal(c.state().tasks.get(task)!.state, 'failed');
  });

  test("refuses a charter whose rules can't be read", async () => {
    const c = new TestColony();
    c.genesis();
    const f = new Writer(new MemoryLog(c, F), F);
    const text = '# Charter\n\n```json bitbreak-rules\n{ "invite": "everyone" }\n```\n';
    await assert.rejects(
      f.write({ kind: 'doc.propose', body: { doc: 'charter', text, sha256: 'ab'.repeat(32) } }),
      (err) => refused('invalid_rules', 'invalid-rules')(err) && /invite/.test((err as BitbreakError).message),
    );
    const ok = rulesCharter({ invite: 'members' });
    await f.write({ kind: 'doc.propose', body: { doc: 'charter', text: ok, sha256: sha256Hex(ok) } });
  });

  test("writes one entry at a time, so two calls can't pass the same guard together", async () => {
    const { c, f } = colony(20);
    const before = c.entries.length;
    const results = await Promise.allSettled([f.write(post('same')), f.write(post('same'))]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(refused('wrong_state', 'label-taken')(lost.reason));
    assert.equal(c.entries.length, before + 1, 'the second call was refused before it appended');
  });

  test('writes a batch only when every entry passes, each checked against the state the ones before it make', async () => {
    const { c, f } = colony(20);
    const before = c.entries.length;
    await assert.rejects(
      f.writeAll([post('one'), post('two', { judge: 'role:nobody' })]),
      refused('invalid_reference', 'unknown-role'),
    );
    await assert.rejects(f.writeAll([post('same'), post('same')]), refused('wrong_state', 'label-taken'));
    assert.equal(c.entries.length, before, 'a refused batch appends nothing');

    const second = (st: ColonyState) => ({ ...post('two'), refs: { inputs: [st.labels.get(labelKey(F, 'one'))!] } });
    const [[one, two], three] = await Promise.all([f.writeAll([post('one'), second]), f.write(post('three'))]);
    const st = c.state();
    assert.deepEqual(st.tasks.get(two)?.inputs, [one], 'a later entry names an earlier one');
    assert.deepEqual(
      c.entries.slice(before).map((e) => e.hash),
      [one, two, three],
      "the node's other writes wait for the batch",
    );
  });

  test('reports an entry that an entry arriving meanwhile made invalid', async () => {
    const { c, logF, f } = colony();
    const task = c.post(F, 'one-attempt', { attempts: 1 });
    logF.beforeAppend = () => {
      logF.beforeAppend = null;
      c.claim(A, task);
    };
    await assert.rejects(
      f.write({ kind: 'task.claim', refs: { task }, body: { lease_ms: 60000 } }),
      (err) => refused('wrong_state', 'no-attempts')(err) && typeof (err as BitbreakError).details?.entry === 'string',
    );
  });
});

describe('the Writer on a colony log', { concurrency: false }, () => {
  let p: TestPeer;
  after(() => stopPeers(p));

  test('writes through OrbitDB, and a refused entry leaves the log as it was', { timeout: 60000 }, async () => {
    p = await startPeer('writer', { private: true });
    const log = await ColonyLog.create(p.peer);
    const w = new Writer(log, p.key);
    const genesis = await w.write({
      kind: 'genesis',
      body: {
        name: 'writer test',
        protocol: PROTOCOL,
        ontology: ONTOLOGY_SHA256,
        founder: p.key,
        private: true,
        peer: p.peer.ipfs.libp2p.peerId.toString(),
        enc: encOf(p.key),
      },
    });
    assert.equal(log.state.genesis?.hash, genesis, 'the state already holds the entry');
    await assert.rejects(w.write({ kind: 'member.invite', body: INVITE }), refused('wrong_state', 'founding-only'));
    await log.refresh();
    assert.equal(log.size, 1);
    await log.close();
  });
});
