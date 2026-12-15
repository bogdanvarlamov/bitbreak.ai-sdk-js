// Two-node integration tests of the follow feed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { BitbreakNode, FollowItem, Hash, NamedFilter } from '../src/index.js';
import { rulesCharter } from './colony.js';
import { refused, replayed, stopNodes, twoFounders, until } from './peers.js';

const T = { timeout: 120000 };
const synced = (n: BitbreakNode, hash: Hash, what = 'the entry') => until(() => replayed(n, hash), 30000, what);

async function collect(feed: AsyncGenerator<FollowItem>): Promise<FollowItem[]> {
  const out: FollowItem[] = [];
  for await (const item of feed) out.push(item);
  return out;
}

describe('follow', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => ({ a, b } = await twoFounders('follow', { charter: '# Charter\n' })));
  after(() => stopNodes(a, b));

  test("a node follows another node's new entries with a filter, and resumes from a cursor", T, async () => {
    const post = (label: string) => a.post({ label, worker_type: 'writer', instructions: label });
    const first = await post('first');
    await synced(b, first, 'B to replay the first post');
    const got: FollowItem[] = [];
    const reading = (async () => {
      for await (const item of b.follow({ filter: { kind: 'task.post' } })) {
        got.push(item);
        if (got.length === 2) break;
      }
    })();
    await until(() => got.length === 1, 30000, 'the feed to return the first post');
    assert.equal(got[0].entry.hash, first);
    const second = await post('second');
    await reading;
    assert.equal(got[1].entry.hash, second, 'the feed waited for the new post');
    assert.equal(got[1].entry.signer, a.key);
    assert.equal(got[1].entry.body.label, 'second');

    const cursor = got[1].cursor;
    assert.deepEqual(await collect(b.follow({ cursor, wait: false })), [], 'nothing after the second post yet');
    const third = await post('third');
    const note = await a.record('rec:test/note', { text: 'hello' });
    await synced(b, note, 'B to replay the record');
    const resumed = await collect(b.follow({ cursor, wait: false }));
    assert.deepEqual(
      resumed.map((i) => i.entry.hash),
      [third, note],
    );
    assert.deepEqual(
      (await collect(b.follow({ cursor, filter: { kind: 'rec:test/note' }, wait: false }))).map((i) => i.entry.hash),
      [note],
    );
    await assert.rejects(b.follow({ cursor: 'nonsense' }).next(), refused('bad_request', 'invalid-cursor'));
  });

  test("B's Needs You feeds return what comes to need B, also once a new charter makes B an editor", T, async () => {
    const editors = (keys: string[]) =>
      rulesCharter({ roles: { editor: keys }, documents: { playbook: { sign: { of: { role: 'editor' }, need: 1 } } } });
    const addressed: Hash[] = [];
    const owed: Hash[] = [];
    const ac = new AbortController();
    const read = async (filter: NamedFilter, into: Hash[]) => {
      for await (const item of b.follow({ filter, signal: ac.signal })) into.push(item.entry.hash);
    };
    const reading = Promise.all([read('addressed-to-me', addressed), read('verdicts-i-owe', owed)]);
    const given = (list: Hash[], hash: Hash, what: string) => until(() => list.includes(hash), 30000, what);
    const inForce = (v: Hash) =>
      until(
        async () => (await a.colony()).charter?.id === v && (await b.colony()).charter?.id === v,
        30000,
        'the charter to come into force',
      );
    try {
      // A charter that names A the only editor. B, a founding member, must sign it.
      const second = await a.propose({ kind: 'charter', text: editors([a.key]) });
      await a.sign(second);
      await given(addressed, second, 'B to be asked to sign the charter');
      await b.sign(second);
      await inForce(second);
      const playbook = await a.propose({ kind: 'playbook', text: '# Playbook\n' });
      const old = await a.post({ label: 'review', to: 'role:editor', instructions: 'Review the playbook' });

      // A new charter makes B an editor too. The playbook now needs B's signature; the task posted
      // under the charter before still goes to the editors that charter names.
      const third = await a.propose({ kind: 'charter', text: editors([a.key, b.key]) });
      await a.sign(third);
      await given(addressed, third, 'B to be asked to sign the new charter');
      await b.sign(third);
      await inForce(third);
      await given(addressed, playbook, 'B to be asked to sign the playbook');
      const ask = await a.post({ label: 'review-2', to: 'role:editor', instructions: 'Review it again' });
      await given(addressed, ask, 'B to be given the task for editors');
      assert.equal(addressed.includes(old), false, 'the earlier task goes to the editors of the earlier charter');

      // A delivers on a task the editors judge: B owes the verdict, and owes it again on the redo.
      const job = await a.post({ label: 'job', worker_type: 'writer', instructions: 'Write', judge: 'role:editor' });
      const draft = await a.deliver(await a.claim(job), 'a draft');
      await given(owed, draft, 'B to owe the verdict');
      await b.judge(draft, { verdict: 'send-back', note: 'longer, please' });
      await synced(a, (await b.task(job))!.deliveries[0].verdict!.id, 'A to replay the verdict');
      const redo = await a.deliver(await a.claim(job), 'a longer draft');
      await given(owed, redo, 'B to owe the verdict on the redo');
      assert.deepEqual(addressed, [second, third, playbook, ask]);
      assert.deepEqual(owed, [draft, redo]);
    } finally {
      ac.abort();
      await reading;
    }
  });

  test('a waiting feed ends when its signal aborts, and when the node stops', T, async () => {
    const ac = new AbortController();
    const feed = b.follow({ filter: { kind: 'rec:test/never' }, signal: ac.signal });
    const pending = feed.next();
    ac.abort();
    assert.equal((await pending).done, true);

    const waiting = b.follow({ filter: { kind: 'rec:test/never' } }).next();
    await new Promise((r) => setTimeout(r, 100));
    await b.stop();
    assert.equal((await waiting).done, true);
  });
});
