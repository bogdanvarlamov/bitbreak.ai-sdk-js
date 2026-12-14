// Two-node integration tests of the follow feed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { BitbreakNode, FollowItem, Hash } from '../src/index.js';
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
