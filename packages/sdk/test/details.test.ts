import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PROTOCOL, formatColonyDetails, parseColonyDetails, type ColonyDetails } from '../src/index.js';
import { K } from './colony.js';
import { refused } from './peers.js';

const details: ColonyDetails = {
  protocol: PROTOCOL,
  address: '/orbitdb/zdpuColony',
  name: 'a colony',
  founder: K[0],
  bootstrap: ['/ip4/127.0.0.1/tcp/4001/p2p/12D3KooW'],
  networkKey: 'ab'.repeat(32),
  password: 'hunter2',
};

describe('colony details', () => {
  test('travel as one string, and read back the same, with or without surrounding whitespace', () => {
    const s = formatColonyDetails(details);
    assert.equal(typeof s, 'string');
    assert.doesNotMatch(s, /\s/, 'one line, so it fits a file or a link');
    assert.deepEqual(parseColonyDetails(s), details);
    assert.deepEqual(parseColonyDetails(`  ${s}\n`), details);
    const pub = { ...details, networkKey: undefined, password: undefined };
    assert.deepEqual(parseColonyDetails(formatColonyDetails(pub)), {
      protocol: PROTOCOL,
      address: details.address,
      name: details.name,
      founder: details.founder,
      bootstrap: details.bootstrap,
    });
  });

  test("refuse text that isn't colony details, and details of another protocol version", () => {
    assert.throws(() => parseColonyDetails('hello'), refused('bad_request', 'invalid-details'));
    assert.throws(() => parseColonyDetails('bitbreak-colony:!!!'), refused('bad_request', 'invalid-details'));
    const bad = formatColonyDetails({ ...details, networkKey: 'short' });
    assert.throws(() => parseColonyDetails(bad), refused('bad_request', 'invalid-details'));
    const other = formatColonyDetails({ ...details, protocol: 'bitbreak/0.1' });
    assert.throws(
      () => parseColonyDetails(other),
      (err) => refused('unsupported_protocol')(err) && (err as any).details.found === 'bitbreak/0.1',
    );
  });
});
