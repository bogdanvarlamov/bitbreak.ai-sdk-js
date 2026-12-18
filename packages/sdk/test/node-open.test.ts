// Two-node integration tests of what redeeming a ticket and opening a colony refuse.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { BitbreakError, formatTicket, parseTicket, type BitbreakNode, type Ticket } from '../src/index.js';
import { K } from './colony.js';
import { refused, startNode, stopNodes } from './peers.js';

const T = { timeout: 120000 };

describe('opening a colony with a ticket', { concurrency: false }, () => {
  let a: BitbreakNode;
  let b: BitbreakNode;

  before(async () => {
    a = await startNode('open-a');
    b = await startNode('open-b');
  });
  after(() => stopNodes(a, b));

  test(
    'refuses another protocol, a broken ticket, an unreachable admitter, a wrong secret and a mismatched founder',
    T,
    async () => {
      await a.found({ name: 'locked', private: true });
      const { ticket } = await a.invite({ approval: 'auto', uses: 5 });
      const t = parseTicket(ticket);
      assert.equal(t.private, true);
      assert.equal(t.founder, a.key);
      const variant = (o: Partial<Ticket>) => formatTicket({ ...t, ...o });

      await assert.rejects(
        b.open(variant({ protocol: 'bitbreak/0.1' })),
        (err) =>
          refused('unsupported_protocol', 'unsupported-protocol')(err) &&
          (err as BitbreakError).details?.found === 'bitbreak/0.1',
      );
      await assert.rejects(b.open('bitbreak-invite:bm90IGEgdGlja2V0'), refused('bad_request', 'invalid-ticket'));
      await assert.rejects(
        b.open(variant({ admitters: [{ peer: t.admitters[0].peer, addrs: ['/ip4/127.0.0.1/tcp/1'] }] })),
        refused('block_not_found', 'admitter-unreachable'),
      );
      const other = await generateKeyPair('Ed25519');
      await assert.rejects(
        b.open(variant({ secret: Buffer.from(other.raw).toString('base64url') })),
        refused('not_allowed', 'bad-ticket'),
      );
      await assert.rejects(b.open(variant({ founder: K[0] })), refused('bad_request', 'invalid-ticket'));
      assert.equal((await b.status()).colony, null, 'a refused open leaves the data dir holding no colony');

      // The mismatched founder was refused after the admission, so the admitter answers again with it.
      const opened = await b.open(ticket);
      assert.equal(opened.name, 'locked');
      assert.equal(opened.private, true);
      assert.equal(opened.state, 'founding');
      assert.deepEqual(
        opened.admitted.map((m) => m.key),
        [b.key],
      );
      await assert.rejects(
        b.open(variant({ address: '/orbitdb/zdpuAnotherColonyAltogether' })),
        (err) => refused('colony_mismatch')(err) && /locked/.test((err as Error).message),
      );
    },
  );
});
