// Result delivery: one primary tier peers can fetch, plus an optional mirror.
//
// Rules carried over from the PoC:
//   * Delivery is structured config owned by the requester (task.delivery), never prose.
//   * The primary artifact must be reachable by other members: inline in the result record, or
//     an IPFS block. `local`, `git` and `s3` are mirrors, and a mirror failure never fails a task.
//   * Nothing throws after the handler ran. A transport problem becomes a warning on the result.
// The SDK adds binary outputs: they always go to an IPFS block, with their content type recorded.
import fs from 'node:fs';
import path from 'node:path';
import { getBytes, pin, putBytes } from './blocks.js';
import type { DeliveryMethod, DeliveryOutcome, DeliverySpec, ExpectSpec } from './types.js';

export const METHODS: DeliveryMethod[] = ['auto', 'inline', 'ipfs', 'local', 'git', 's3', 'none'];
const MIRROR_ONLY = new Set(['local', 'git', 's3']);
const DEFAULT_INLINE_MAX_BYTES = 32 * 1024;

/** Prose words that used to select a transport. Only used to warn. */
export const LEGACY_TRANSPORT_WORDS =
  /\b(ipfs|s3|bucket|git|commit|branch|push|local file|save locally|deliver(?:ed)? (?:as|to) a local)\b/i;

export interface NormalizedDelivery {
  method: DeliveryMethod;
  requested_method: string;
  requester: string | null;
  confirm: boolean;
  confirm_by: string | null;
  expect: ExpectSpec | null;
  max_inline_bytes: number;
}

/** strict=true rejects a bad spec (when posting); strict=false falls back to defaults (when working). */
export function normalizeDelivery(
  raw: DeliverySpec | string | null | undefined,
  { strict = false, source = 'task.delivery', warn = (_m: string) => {} } = {},
): NormalizedDelivery {
  let spec: any = raw;
  if (typeof spec === 'string') spec = { method: spec };
  if (spec == null) spec = {};
  if (typeof spec !== 'object') {
    const msg = `${source} must be an object (or a method string), got ${typeof spec}`;
    if (strict) throw new Error(msg);
    warn(`${msg}; using defaults`);
    spec = {};
  }
  const method = String(spec.method || 'auto')
    .toLowerCase()
    .trim();
  let resolved = method as DeliveryMethod;
  if (!METHODS.includes(method as DeliveryMethod)) {
    const msg = `${source}.method="${method}" is not one of ${METHODS.join('|')}`;
    if (strict) throw new Error(msg);
    warn(`${msg}; falling back to "auto"`);
    resolved = 'auto';
  }
  return {
    method: resolved,
    requested_method: method,
    requester: spec.requester || null,
    confirm: spec.confirm === undefined ? true : spec.confirm === true || spec.confirm === 'true',
    confirm_by: spec.confirm_by || null,
    expect: spec.expect && typeof spec.expect === 'object' ? spec.expect : null,
    max_inline_bytes:
      Number.isFinite(spec.max_inline_bytes) && spec.max_inline_bytes > 0
        ? spec.max_inline_bytes
        : DEFAULT_INLINE_MAX_BYTES,
  };
}

/** True for content types whose bytes are UTF-8 text. */
export function isTextType(contentType: string | undefined | null): boolean {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  return ct.startsWith('text/') || /json|xml|javascript|yaml|markdown|csv/.test(ct);
}

/** A handler's output, normalized for delivery. */
export interface Output {
  bytes: Uint8Array;
  /** Set when the output is text. Only text can be inlined. */
  text: string | null;
  contentType: string;
}

export function toOutput(output: string | Uint8Array, contentType?: string): Output {
  if (typeof output === 'string') {
    return { bytes: new TextEncoder().encode(output), text: output, contentType: contentType || 'text/plain' };
  }
  const ct = contentType || 'application/octet-stream';
  return { bytes: output, text: isTextType(ct) ? new TextDecoder().decode(output) : null, contentType: ct };
}

const EXT: Record<string, string> = {
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/html': 'html',
  'application/json': 'json',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

export interface DeliverContext {
  ipfs: any;
  password: string;
  inlineMaxBytes: number;
  outputDir: string;
  warn: (m: string) => void;
}

async function verifyRoundTrip(ipfs: any, cid: string, expected: Uint8Array, password: string) {
  try {
    const got = Buffer.from(await getBytes(ipfs, cid, { password }));
    if (!got.equals(Buffer.from(expected)))
      return { ok: false, error: 'round-trip mismatch: fetched bytes differ from what was written' };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: `round-trip read failed: ${err.message}` };
  }
}

/** Store a result for peers. Returns the outcome recorded in task_completed. Never throws after storage. */
export async function deliver(
  task: { task_id: string; delivery_spec?: any; delivery?: any },
  out: Output,
  ctx: DeliverContext,
): Promise<DeliveryOutcome> {
  const spec = normalizeDelivery(task.delivery_spec !== undefined ? task.delivery_spec : task.delivery, {
    warn: ctx.warn,
  });
  const warnings: string[] = [];

  let primary: string = spec.method === 'none' ? 'none' : MIRROR_ONLY.has(spec.method) ? 'auto' : spec.method;
  // Binary output cannot live inside a JSON record.
  if (primary === 'inline' && out.text === null) primary = 'ipfs';
  if (primary === 'auto') {
    const cap = Math.min(spec.max_inline_bytes, ctx.inlineMaxBytes || DEFAULT_INLINE_MAX_BYTES);
    primary = out.text !== null && out.bytes.length <= cap ? 'inline' : 'ipfs';
  }

  const res: DeliveryOutcome = { method: primary as DeliveryOutcome['method'], retrievable_by_peers: true };
  if (out.contentType && out.contentType !== 'text/plain') res.content_type = out.contentType;

  if (primary === 'none') {
    res.detail = 'metadata only; requester opted out of an artifact';
    res.retrievable_by_peers = false;
    warnings.push('delivery.method="none": only the log entry exists, there is no result artifact to retrieve');
  } else if (primary === 'inline') {
    res.detail = `output inlined in result record (${out.bytes.length}B)`;
    res.inline = true;
    res.bytes = out.bytes.length;
  } else {
    const cid = await putBytes(ctx.ipfs, out.bytes, { password: ctx.password });
    const verified = await verifyRoundTrip(ctx.ipfs, cid, out.bytes, ctx.password);
    let pinned = false;
    try {
      pinned = await pin(ctx.ipfs, cid);
    } catch (err: any) {
      ctx.warn(`could not pin result block for task ${task.task_id} (${err.message})`);
    }
    res.artifact_cid = cid;
    if (ctx.password) res.encrypted = true;
    res.bytes = out.bytes.length;
    res.detail = `block=${cid} (${out.bytes.length}B)`;
    res.pinned = pinned;
    res.verified = verified.ok;
    if (!verified.ok) warnings.push(`ipfs artifact could not be verified after write: ${verified.error}`);
  }

  if (MIRROR_ONLY.has(spec.method)) {
    const mirror: NonNullable<DeliveryOutcome['mirror']> = {
      method: spec.method,
      ok: false,
      retrievable_by_peers: false,
    };
    if (spec.method === 'local') {
      try {
        fs.mkdirSync(ctx.outputDir, { recursive: true });
        const ext = EXT[out.contentType] || (out.text !== null ? 'txt' : 'bin');
        const file = path.join(ctx.outputDir, `${String(task.task_id).replace(/[^\w.-]/g, '_')}.${ext}`);
        fs.writeFileSync(file, out.bytes);
        mirror.ok = true;
        mirror.detail = `path=${file}`;
      } catch (err: any) {
        mirror.error = err.message;
      }
    } else {
      mirror.error = `${spec.method} mirroring is not implemented`;
    }
    res.mirror = mirror;
    if (!mirror.ok)
      warnings.push(
        `"${spec.method}" mirror failed: ${mirror.error}; the primary artifact (${res.method}) was still delivered`,
      );
  }
  if (warnings.length) res.warnings = warnings;
  return res;
}
