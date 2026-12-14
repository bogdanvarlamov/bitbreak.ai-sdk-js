import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { getBytes } from '../src/blocks.js';
import { refused } from './peers.js';

/** A blockstore that answers each get with the next of `answers`, and records deletes. */
function fakeIpfs(answers: Uint8Array[]) {
  const deleted: string[] = [];
  return {
    deleted,
    blockstore: {
      async *get() {
        const next = answers.shift();
        if (!next) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        yield next;
      },
      async delete(cid: CID) {
        deleted.push(cid.toString());
      },
    },
  };
}

describe('fetching blocks', () => {
  test('checks the bytes against the CID, and fetches again when they differ', async () => {
    const good = new TextEncoder().encode('the real bytes');
    const cid = CID.create(1, raw.code, await sha256.digest(good)).toString();
    const ipfs = fakeIpfs([new TextEncoder().encode('forged bytes'), good]);
    assert.deepEqual(await getBytes(ipfs, cid), good);
    assert.deepEqual(ipfs.deleted, [cid], 'the forged block was discarded');

    const forged = fakeIpfs([new TextEncoder().encode('forged'), new TextEncoder().encode('forged again')]);
    await assert.rejects(getBytes(forged, cid), refused('block_not_found', 'block-not-found'));
    await assert.rejects(getBytes(fakeIpfs([]), cid), refused('block_not_found', 'block-not-found'));
  });
});
