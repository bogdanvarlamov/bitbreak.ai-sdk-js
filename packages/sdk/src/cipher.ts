// The colony cipher: what a colony's password encrypts its log entries and its blocks with.
// AES-256-GCM, with a key derived from the password and the colony's log address by scrypt, and a
// new random IV for every message. OrbitDB takes it as its entry encryption. The SDK doesn't use
// @orbitdb/simple-encryption 0.0.2, which encrypts every message with the same key and IV until it
// has encrypted 32000 of them: with AES-GCM, that exposes the messages and lets their tags be forged.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { PROTOCOL } from './version.js';

/** Encrypts and decrypts bytes. OrbitDB's `encryption` option takes one for entries and one for payloads. */
export interface Cipher {
  encrypt(data: Uint8Array): Promise<Uint8Array>;
  decrypt(data: Uint8Array): Promise<Uint8Array>;
}

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
// scrypt's interactive cost: about 32 MiB and a tenth of a second, once per colony a node opens.
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** Derive a colony's key from its password and the address of its log. */
export function deriveKey(password: string, address: string): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize('NFC'), `${PROTOCOL}/password/${address}`, KEY_BYTES, SCRYPT, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

/**
 * A colony password's cipher. It can encrypt and decrypt once bound to the colony's log address,
 * which OrbitDB computes when the log is created, so the log can be given the cipher before that.
 */
export class ColonyCipher implements Cipher {
  private key: Promise<Buffer> | null = null;
  private address: string | null = null;

  constructor(private readonly password: string) {
    if (typeof password !== 'string' || !password) throw new Error('a colony password must be a non-empty string');
  }

  /** Derive the key for the colony whose log has this address. */
  async bind(address: string): Promise<void> {
    if (this.address !== null && this.address !== address)
      throw new Error(`the cipher is bound to ${this.address}, not ${address}`);
    if (!this.key) {
      this.address = address;
      this.key = deriveKey(this.password, address);
    }
    await this.key;
  }

  private ready(): Promise<Buffer> {
    if (!this.key) throw new Error('the colony cipher is not bound to a colony yet');
    return this.key;
  }

  // Arrow functions: OrbitDB calls encrypt and decrypt detached from their object.
  encrypt = async (data: Uint8Array): Promise<Uint8Array> => {
    const key = await this.ready();
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(data), c.final()]);
    return new Uint8Array(Buffer.concat([Buffer.from([FORMAT]), iv, body, c.getAuthTag()]));
  };

  decrypt = async (data: Uint8Array): Promise<Uint8Array> => {
    const key = await this.ready();
    if (!(data instanceof Uint8Array) || data.length < 1 + IV_BYTES + TAG_BYTES || data[0] !== FORMAT)
      throw new Error('the data was not encrypted with a colony password');
    const d = createDecipheriv('aes-256-gcm', key, data.subarray(1, 1 + IV_BYTES));
    d.setAuthTag(data.subarray(data.length - TAG_BYTES));
    // final() throws when the tag doesn't match: another password, or changed bytes.
    return new Uint8Array(Buffer.concat([d.update(data.subarray(1 + IV_BYTES, data.length - TAG_BYTES)), d.final()]));
  };
}
