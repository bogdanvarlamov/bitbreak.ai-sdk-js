// The data dir: everything one node keeps. Its member key, made on first start and reused after
// that; its copy of the colony's log and its blocks; and the colony it holds, at most one. The
// directory is readable only by the operator's account, because it holds the member key and, for a
// private or password-protected colony, the network key and the password. None of them ever goes
// into the log or a block.
//
//   colony.json         the colony this data dir holds: address, name, founder and how to reach it
//   colony.secret.json  the colony's network key and password
//   libp2p.key          the transport key, so the node's peer id survives a restart
//   orbitdb/keystore/   the member key, in OrbitDB's keystore
//   orbitdb/<address>/  the log's heads and index
//   blocks/             the blockstore: log entries, identities and blocks
//   judged.txt          the deliveries the judge runtime has judged, one hash per line
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Identities, KeyStore } from '@orbitdb/core';
import { isKey, type Key } from './entries.js';
import { BitbreakError } from './errors.js';

/** The keystore name of the key OrbitDB makes the member's identity from. */
export const MEMBER_KEY_ID = 'member';

const COLONY_FILE = 'colony.json';
const SECRET_FILE = 'colony.secret.json';

/** What a data dir records about the colony it holds. None of it is secret. */
export interface ColonyFile {
  /** The log's OrbitDB address. */
  address: string;
  name: string;
  /** The founder's member key, which the log's name commits to. */
  founder: Key;
  /** A private colony admits only nodes that hold its network key. */
  private: boolean;
  /** The colony's entries and blocks are encrypted with its password. */
  encrypted: boolean;
  /** Addresses of the colony's nodes to dial on start, from the colony details. */
  bootstrap: string[];
}

/** A colony's secrets, kept only in colony.secret.json. */
export interface ColonySecret {
  networkKey?: string;
  password?: string;
}

export class DataDir {
  private key: Key | null = null;

  private constructor(readonly path: string) {}

  /** Create the data dir if needed. A data dir without a member key is first made private to this account. */
  static open(dir: string): DataDir {
    if (typeof dir !== 'string' || !dir) throw new Error('a data dir is required');
    const abs = path.resolve(dir);
    const fresh = !fs.existsSync(path.join(abs, 'orbitdb', 'keystore'));
    fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
    if (fresh) restrictToOwner(abs, 'dir');
    return new DataDir(abs);
  }

  get orbitdbDir(): string {
    return path.join(this.path, 'orbitdb');
  }

  get blocksDir(): string {
    return path.join(this.path, 'blocks');
  }

  get transportKeyFile(): string {
    return path.join(this.path, 'libp2p.key');
  }

  /** The deliveries the judge runtime has judged, so that it judges each once, also across restarts. */
  get judgedFile(): string {
    return path.join(this.path, 'judged.txt');
  }

  /**
   * The member key: the id of the OrbitDB identity made from the keystore's member key, which is
   * created on first start. Call it before OrbitDB opens the keystore, which it locks.
   */
  async memberKey(): Promise<Key> {
    if (this.key) return this.key;
    const keystore = await KeyStore({ path: path.join(this.orbitdbDir, 'keystore') });
    try {
      const identities = await Identities({ keystore });
      const identity = await identities.createIdentity({ id: MEMBER_KEY_ID });
      this.key = identity.id as Key;
      return this.key;
    } finally {
      await keystore.close();
    }
  }

  /** The colony this data dir holds, or null. */
  colony(): ColonyFile | null {
    const file = path.join(this.path, COLONY_FILE);
    if (!fs.existsSync(file)) return null;
    const c = readJson(file);
    const ok =
      typeof c.address === 'string' &&
      typeof c.name === 'string' &&
      isKey(c.founder) &&
      typeof c.private === 'boolean' &&
      typeof c.encrypted === 'boolean' &&
      Array.isArray(c.bootstrap) &&
      c.bootstrap.every((a: unknown) => typeof a === 'string');
    if (!ok) throw new Error(`${file} does not describe a colony`);
    return c as ColonyFile;
  }

  /** The held colony's network key and password, where it has them. */
  secret(): ColonySecret {
    const file = path.join(this.path, SECRET_FILE);
    if (!fs.existsSync(file)) return {};
    const s = readJson(file);
    const out: ColonySecret = {};
    if (typeof s.networkKey === 'string') out.networkKey = s.networkKey;
    if (typeof s.password === 'string') out.password = s.password;
    return out;
  }

  /** Refuse unless this data dir holds no colony, or holds the colony at `address`. */
  assertCanHold(address: string | null): void {
    const held = this.colony();
    if (held && held.address !== address) {
      throw new BitbreakError(
        'colony_mismatch',
        `this data dir already holds the colony "${held.name}" (${held.address}); use another data dir for another colony`,
        { details: { colony: { address: held.address, name: held.name, founder: held.founder } } },
      );
    }
  }

  /** Record the colony this data dir holds, and its secrets. Refuses a second colony. */
  save(colony: ColonyFile, secret: ColonySecret = {}): void {
    this.assertCanHold(colony.address);
    const secretFile = path.join(this.path, SECRET_FILE);
    const s: ColonySecret = {};
    if (secret.networkKey) s.networkKey = secret.networkKey;
    if (secret.password) s.password = secret.password;
    if (Object.keys(s).length) writePrivateFile(secretFile, JSON.stringify(s, null, 2) + '\n');
    else fs.rmSync(secretFile, { force: true });
    writeFileAtomic(path.join(this.path, COLONY_FILE), JSON.stringify(colony, null, 2) + '\n');
  }
}

function readJson(file: string): Record<string, any> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v;
  } catch (err: any) {
    throw new Error(`can't read ${file}: ${err.message}`, { cause: err });
  }
  throw new Error(`${file} must hold a JSON object`);
}

// A crash while writing must not leave a half-written file, so write a copy and rename it.
function writeFileAtomic(file: string, content: string, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

/** Write a file readable only by the operator's account. */
export function writePrivateFile(file: string, content: string) {
  writeFileAtomic(file, content, 0o600);
  restrictToOwner(file, 'file');
}

/**
 * Make a file or directory readable only by the operator's account: mode 600 or 700 on POSIX, and
 * on Windows an ACL that grants this account full control, inherited by a directory's contents,
 * and drops every inherited entry.
 */
export function restrictToOwner(target: string, kind: 'file' | 'dir') {
  if (process.platform !== 'win32') {
    fs.chmodSync(target, kind === 'dir' ? 0o700 : 0o600);
    return;
  }
  const name = os.userInfo().username;
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${name}` : name;
  const grant = kind === 'dir' ? `${user}:(OI)(CI)F` : `${user}:F`;
  // `/reset` drops explicit entries, which `/inheritance:r` alone keeps: some machines, such as CI
  // runners, give new files explicit entries for other accounts. Then drop the inherited ones too.
  for (const args of [
    [target, '/reset'],
    [target, '/inheritance:r', '/grant:r', grant],
  ]) {
    const r = spawnSync('icacls', args, { windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) {
      const why = (r.stderr || r.stdout || r.error?.message || '').trim();
      throw new Error(`could not restrict access to ${target}: ${why}`);
    }
  }
}
