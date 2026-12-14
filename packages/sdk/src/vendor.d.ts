// OrbitDB ships no type definitions. The SDK only uses a small part of its API and wraps it.
declare module '@orbitdb/core' {
  export function createOrbitDB(options: { ipfs: any; id?: string; directory?: string }): Promise<any>;
  export function IPFSAccessController(options?: { write?: string[] }): any;
  export function OrbitDBAccessController(options?: { write?: string[] }): any;
  export function KeyStore(options?: { path?: string; storage?: any }): Promise<any>;
  export function Identities(options?: { keystore?: any; path?: string; storage?: any; ipfs?: any }): Promise<any>;
}

declare module '@orbitdb/simple-encryption' {
  export default function SimpleEncryption(options: { password: string }): Promise<{
    encrypt(data: Uint8Array): Promise<Uint8Array>;
    decrypt(data: Uint8Array): Promise<Uint8Array>;
  }>;
}
