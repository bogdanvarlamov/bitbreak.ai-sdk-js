// Encrypt an invitation so only one recipient can open it.
//
// Each node keeps an X25519 key pair in <dataDir>/enc-key.json and publishes the public half.
// seal(): a fresh ephemeral X25519 key, ECDH with the recipient's public key, HKDF-SHA256, then
// AES-256-GCM. Node's built-in crypto only. Compatible with the PoC's lib/seal.js.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SealedBox } from './types.js';

const INFO = Buffer.from('poc-queue/invite/v1');

export interface EncKey {
  privateKey: crypto.KeyObject;
  publicKey: string;
}

export function loadOrCreateEncKey(dataDir: string, warn: (m: string) => void = () => {}): EncKey {
  const file = path.join(dataDir, 'enc-key.json');
  try {
    if (fs.existsSync(file)) {
      const { priv } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const privateKey = crypto.createPrivateKey({ key: Buffer.from(priv, 'base64'), format: 'der', type: 'pkcs8' });
      return { privateKey, publicKey: publicKeyString(crypto.createPublicKey(privateKey)) };
    }
  } catch (e: any) {
    warn(`unreadable ${file} (${e.message}); generating a new encryption key`);
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ priv: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') }),
    {
      mode: 0o600,
    },
  );
  return { privateKey, publicKey: publicKeyString(publicKey) };
}

const publicKeyString = (k: crypto.KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');
const publicKeyObject = (s: string) =>
  crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' });

function deriveKey(shared: Buffer, epk: string) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(epk, 'base64'), INFO, 32));
}

export function seal(obj: unknown, recipientPublicKey: string): SealedBox {
  const eph = crypto.generateKeyPairSync('x25519');
  const epk = publicKeyString(eph.publicKey);
  const key = deriveKey(
    crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyObject(recipientPublicKey) }),
    epk,
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    v: 1,
    epk,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

/** Throws if the box was not sealed to this key or was altered. */
export function unseal<T = any>(box: SealedBox, privateKey: crypto.KeyObject): T {
  const key = deriveKey(crypto.diffieHellman({ privateKey, publicKey: publicKeyObject(box.epk) }), box.epk);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}
