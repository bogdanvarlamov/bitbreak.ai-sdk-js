import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { DataDir, type ColonyFile } from '../src/datadir.js';
import { BitbreakError, isKey } from '../src/index.js';
import { K, tmpDir } from './colony.js';

/** True when no account but the operator's can read the file or directory. */
function ownerOnly(target: string): boolean {
  if (process.platform !== 'win32') return (fs.statSync(target).mode & 0o077) === 0;
  const acl = spawnSync('icacls', [target], { encoding: 'utf8' }).stdout;
  return !/Everyone|BUILTIN\\Users|Authenticated Users|BUILTIN\\Administrators|NT AUTHORITY\\SYSTEM/i.test(acl);
}

const colony = (o: Partial<ColonyFile> = {}): ColonyFile => ({
  address: '/orbitdb/zdpuFirst',
  name: 'first',
  founder: K[0],
  private: true,
  encrypted: true,
  bootstrap: [],
  ...o,
});

const isMismatch = (held: string) => (err: unknown) =>
  err instanceof BitbreakError && err.code === 'colony_mismatch' && err.message.includes(held);

describe('data dir', () => {
  test('a node makes its member key on first start and reuses it after', async () => {
    const dir = tmpDir('dd-key');
    const key = await DataDir.open(dir).memberKey();
    assert.ok(isKey(key), `${key} is a member key`);
    assert.equal(await DataDir.open(dir).memberKey(), key);
    assert.notEqual(await DataDir.open(tmpDir('dd-other')).memberKey(), key, 'each data dir has its own key');
  });

  test("the member key and the colony's secrets are readable only by the operator's account", async () => {
    const dd = DataDir.open(tmpDir('dd-private'));
    await dd.memberKey();
    dd.save(colony(), { networkKey: 'ab'.repeat(32), password: 'hunter2' });
    const secretFile = path.join(dd.path, 'colony.secret.json');
    assert.ok(ownerOnly(dd.path), 'the data dir');
    assert.ok(ownerOnly(secretFile), 'colony.secret.json');
    // Windows lets every account traverse directories, so the keystore must carry the owner-only ACL itself.
    if (process.platform === 'win32') assert.ok(ownerOnly(path.join(dd.orbitdbDir, 'keystore')), 'the keystore');
    assert.deepEqual(dd.secret(), { networkKey: 'ab'.repeat(32), password: 'hunter2' });
    const pub = fs.readFileSync(path.join(dd.path, 'colony.json'), 'utf8');
    assert.doesNotMatch(pub, /hunter2|abab/, 'colony.json holds no secret');
  });

  test('a data dir holds one colony, and names it when asked to hold another', () => {
    const dd = DataDir.open(tmpDir('dd-one'));
    assert.equal(dd.colony(), null);
    dd.assertCanHold(null);
    dd.save(colony({ private: false, encrypted: false }));
    assert.deepEqual(DataDir.open(dd.path).colony(), colony({ private: false, encrypted: false }));
    assert.deepEqual(dd.secret(), {}, 'a public colony without a password has no secrets');
    dd.save(colony({ private: false, encrypted: false, bootstrap: ['/ip4/127.0.0.1/tcp/4001'] }));
    dd.assertCanHold('/orbitdb/zdpuFirst');
    assert.throws(() => dd.save(colony({ address: '/orbitdb/zdpuSecond', name: 'second' })), isMismatch('first'));
    assert.throws(() => dd.assertCanHold(null), isMismatch('first'), 'founding another colony');
    assert.throws(() => dd.assertCanHold('/orbitdb/zdpuSecond'), isMismatch('/orbitdb/zdpuFirst'));
  });
});
