import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { DataDir, type ColonyFile } from '../src/datadir.js';
import { BitbreakError, isKey } from '../src/index.js';
import { loadOrCreateLibp2pKey } from '../src/network.js';
import { K, tmpDir } from './colony.js';

/** Asserts that no account but the operator's can read the file or directory. */
function assertOwnerOnly(target: string, what: string) {
  if (process.platform !== 'win32') {
    const mode = fs.statSync(target).mode & 0o777;
    assert.equal(mode & 0o077, 0, `${what} has mode ${mode.toString(8)}`);
    return;
  }
  const acl = spawnSync('icacls', [target], { encoding: 'utf8' }).stdout;
  // The first line starts with the path itself, so look only at the entries.
  const entries = acl.replace(target, '');
  assert.doesNotMatch(
    entries,
    /Everyone|BUILTIN\\Users|Authenticated Users|BUILTIN\\Administrators|NT AUTHORITY\\SYSTEM/i,
    `${what} is readable by others:\n${acl}`,
  );
}

const quiet = { info() {}, warn() {}, error() {} };

const colony = (o: Partial<ColonyFile> = {}): ColonyFile => ({
  address: '/orbitdb/zdpuFirst',
  name: 'first',
  founder: K[0],
  private: true,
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

  test("the node's keys are readable only by the operator's account, and the encryption key is kept", async () => {
    const dd = DataDir.open(tmpDir('dd-private'));
    await dd.memberKey();
    const enc = dd.loadOrCreateEncryptionKey();
    assert.match(enc.publicKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(DataDir.open(dd.path).loadOrCreateEncryptionKey().publicKey, enc.publicKey, 'reused after a restart');
    assertOwnerOnly(dd.path, 'the data dir');
    assertOwnerOnly(dd.encryptionKeyFile, 'encryption.key');
    await loadOrCreateLibp2pKey(dd.admitKeyFile, quiet);
    await loadOrCreateLibp2pKey(dd.transportKeyFile, quiet);
    assertOwnerOnly(dd.admitKeyFile, 'admit.key');
    assertOwnerOnly(dd.transportKeyFile, 'libp2p.key');
    // Windows lets every account traverse directories, so the keystore must carry the owner-only ACL itself.
    if (process.platform === 'win32') assertOwnerOnly(path.join(dd.orbitdbDir, 'keystore'), 'the keystore');
    const signed = await dd.signAsMember([new TextEncoder().encode('hello')]);
    assert.equal(signed.identity.id, await dd.memberKey());
    assert.equal(signed.signatures.length, 1);
  });

  test('a data dir holds one colony, and names it when asked to hold another', () => {
    const dd = DataDir.open(tmpDir('dd-one'));
    assert.equal(dd.colony(), null);
    dd.assertCanHold(null);
    dd.save(colony({ private: false }));
    assert.deepEqual(DataDir.open(dd.path).colony(), colony({ private: false }));
    dd.save(colony({ private: false, bootstrap: ['/ip4/127.0.0.1/tcp/4001'] }));
    dd.assertCanHold('/orbitdb/zdpuFirst');
    assert.throws(() => dd.save(colony({ address: '/orbitdb/zdpuSecond', name: 'second' })), isMismatch('first'));
    assert.throws(() => dd.assertCanHold(null), isMismatch('first'), 'founding another colony');
    assert.throws(() => dd.assertCanHold('/orbitdb/zdpuSecond'), isMismatch('/orbitdb/zdpuFirst'));
  });
});
