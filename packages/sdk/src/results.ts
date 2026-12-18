// Results: what a delivery stores, and how a judge or a later task reads it back. A delivery entry
// names a result record block; the record holds short text inline, or names a separate artifact block.
import { getBytes } from './blocks.js';
import type { BlockCipher } from './content.js';
import { isTextType } from './delivery.js';
import type { Hash, Key } from './entries.js';

/** Where the primary artifact goes. `local`, `git` and `s3` only add a mirror on the producing node. */
export type DeliveryMethod = 'auto' | 'inline' | 'ipfs' | 'local' | 'git' | 's3' | 'none';

export interface DeliverySpec {
  method?: DeliveryMethod;
  /** Lower the inline ceiling. Never raises the node's own ceiling. */
  max_inline_bytes?: number;
}

/** What storing a result produced. Recorded in the result record. */
export interface DeliveryOutcome {
  method: 'inline' | 'ipfs' | 'none';
  retrievable_by_peers: boolean;
  detail?: string;
  inline?: boolean;
  bytes?: number;
  artifact_cid?: string;
  pinned?: boolean;
  verified?: boolean;
  content_type?: string;
  mirror?: { method: string; ok: boolean; retrievable_by_peers: false; detail?: string; error?: string };
  warnings?: string[];
}

/** The block a delivery names. */
export interface ResultRecord {
  task: Hash;
  label: string;
  worker: Key;
  worker_type: string | null;
  /** Inline text output. Absent when the output is a separate artifact block. */
  output?: string;
  content_type?: string;
  delivery?: DeliveryOutcome;
  model?: string;
  finish_reason?: string | null;
  usage?: unknown;
  meta?: Record<string, unknown>;
  completed_at: number;
}

/** A delivery's result, fetched and ready to use. */
export interface Result {
  task: Hash;
  label: string;
  delivery: Hash;
  /** The result record's CID. */
  result: string;
  contentType: string;
  bytes: Uint8Array;
  /** The output decoded as UTF-8, when it is text. */
  text: string | null;
  record: ResultRecord;
}

/** An accepted result, as a later task receives it as an input. */
export type AcceptedResult = Result;

export interface Artifact {
  ok: boolean;
  bytes: Uint8Array;
  text: string | null;
  contentType: string;
  error?: string;
}

/** Read a result record's output: inline text, or its artifact block, opened with `cipher` in a private colony. */
export async function fetchArtifact(
  ipfs: any,
  record: ResultRecord,
  { timeoutMs, cipher }: { timeoutMs?: number; cipher?: BlockCipher } = {},
): Promise<Artifact> {
  const delivery = record.delivery;
  const contentType = delivery?.content_type || record.content_type || 'text/plain';
  const empty = new Uint8Array();
  if (!delivery || delivery.method === 'inline') {
    if (typeof record.output === 'string')
      return { ok: true, text: record.output, bytes: new TextEncoder().encode(record.output), contentType };
    return { ok: false, text: null, bytes: empty, contentType, error: 'the result record holds no inline output' };
  }
  if (delivery.method === 'none') return { ok: true, text: '', bytes: empty, contentType };
  if (!delivery.artifact_cid)
    return { ok: false, text: null, bytes: empty, contentType, error: 'the result names no artifact block' };
  try {
    const bytes = await getBytes(ipfs, delivery.artifact_cid, { timeoutMs, cipher });
    return { ok: true, bytes, text: isTextType(contentType) ? new TextDecoder().decode(bytes) : null, contentType };
  } catch (err: any) {
    return {
      ok: false,
      text: null,
      bytes: empty,
      contentType,
      error: `can't fetch artifact ${delivery.artifact_cid} (${err.message}); the node that made it may be offline`,
    };
  }
}
