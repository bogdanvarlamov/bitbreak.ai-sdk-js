// The ontology this SDK implements, bundled with the package. Every colony's genesis names it by
// the SHA-256 of its text, so members can tell which version their colony follows.
import { readFileSync } from 'node:fs';
import { sha256Hex } from './entries.js';

/** Where the bundled text comes from. Update it together with ontology.md and ONTOLOGY_SHA256. */
export const ONTOLOGY_SOURCE = 'bitbreak-colony-core@f4147d4:ontology.md';

/** SHA-256 of the bundled text with LF line endings, recorded when it was bundled. */
export const ONTOLOGY_SHA256 = '4343ab25553c50019655fde6793d680173fad54b431799622991314bd2686c88';

let cached: string | null = null;

/** The bundled ontology text, with LF line endings. */
export function ontologyText(): string {
  if (cached === null) {
    cached = readFileSync(new URL('../ontology.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  }
  return cached;
}

/** The SHA-256 of the bundled text, computed now. Equals ONTOLOGY_SHA256 unless the file changed. */
export function ontologyHash(): string {
  return sha256Hex(ontologyText());
}
