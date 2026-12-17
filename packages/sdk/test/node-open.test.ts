// Two-node integration tests of what opening a colony refuses.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  BitbreakError,
  formatColonyDetails,
  generateNetworkKey,
  parseColonyDetails,
  type BitbreakNode,
} from '../src/index.js';
import { K } from './colony.js';
import { refused, startNode, stopNodes } from './peers.js';

const T = { timeout: 120000 };

describe('opening a colony', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => {
    a = await startNode('open-a');
    b = await startNode('open-b');
  });
  after(() => stopNodes(a, b));

  test(
    'refuses another protocol, a missing or wrong password, an unreachable colony and mismatched details',
    T,
    async () => {
      const details = await a.found({ name: 'locked', private: true, password: 'the right words' });
      const d = parseColonyDetails(details);
      assert.equal(d.password, 'the right words', 'the details carry the password');
      const variant = (o: Partial<typeof d>) => formatColonyDetails({ ...d, ...o });

      await assert.rejects(
        b.open(variant({ protocol: 'bitbreak/0.1' })),
        (err) =>
          refused('unsupported_protocol', 'unsupported-protocol')(err) &&
          (err as BitbreakError).details?.found === 'bitbreak/0.1',
      );
      await assert.rejects(b.open(variant({ password: undefined })), refused('wrong_password', 'password-required'));
      await assert.rejects(
        b.open(variant({ password: 'some wrong words' })),
        refused('wrong_password', 'wrong-password'),
      );
      await assert.rejects(
        b.open(variant({ networkKey: await generateNetworkKey() }), { timeoutMs: 3000 }),
        refused('block_not_found', 'colony-unreachable'),
      );
      await assert.rejects(b.open(variant({ founder: K[0] })), refused('bad_request', 'invalid-details'));
      assert.equal((await b.status()).colony, null, 'a refused open leaves the data dir holding no colony');

      const opened = await b.open(details);
      assert.equal(opened.name, 'locked');
      assert.equal(opened.encrypted, true);
      assert.equal(opened.state, 'founding');
      await assert.rejects(
        b.open(variant({ address: '/orbitdb/zdpuAnotherColonyAltogether' })),
        (err) => refused('colony_mismatch')(err) && /locked/.test((err as Error).message),
      );
    },
  );
});
