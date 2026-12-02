// Requester-side receipt: fetch the artifact, check it, acknowledge or reject it.
//
// `task_completed` is a worker's claim about its own work. The requester, or a worker type it
// delegates to, is the only party with a reason to look at the result, so receipt lives here.
import { getBytes, getRecord, pin } from './blocks.js';
import { isTextType } from './delivery.js';
import type {
  Check,
  DeliveryOutcome,
  ExpectSpec,
  ResultReceivedEvent,
  ResultRecord,
  ResultRejectedEvent,
  TaskState,
} from './types.js';

export interface Artifact {
  ok: boolean;
  bytes?: Uint8Array;
  text?: string | null;
  contentType: string;
  source: string;
  error?: string;
}

/** Fetch the artifact through whichever tier delivered it. */
export async function fetchArtifact(
  ipfs: any,
  record: ResultRecord | null,
  delivery: DeliveryOutcome | null | undefined,
  { password }: { password?: string } = {},
): Promise<Artifact> {
  const contentType = delivery?.content_type || record?.content_type || 'text/plain';
  if (!delivery || delivery.method === 'inline') {
    if (record && typeof record.output === 'string') {
      return {
        ok: true,
        text: record.output,
        bytes: new TextEncoder().encode(record.output),
        contentType,
        source: 'inline',
      };
    }
    if ((delivery as any)?.method === 'none')
      return { ok: true, text: '', bytes: new Uint8Array(), contentType, source: 'none' };
    return { ok: false, error: 'no inline output in the result record', contentType, source: 'inline' };
  }
  if (delivery.method === 'none') return { ok: true, text: '', bytes: new Uint8Array(), contentType, source: 'none' };
  if (delivery.method === 'ipfs') {
    if (!delivery.artifact_cid)
      return { ok: false, error: 'delivery.method=ipfs but no artifact_cid', contentType, source: 'ipfs' };
    try {
      const bytes = await getBytes(ipfs, delivery.artifact_cid, { password });
      return {
        ok: true,
        bytes,
        text: isTextType(contentType) ? new TextDecoder().decode(bytes) : null,
        contentType,
        source: `ipfs:${delivery.artifact_cid}`,
      };
    } catch (err: any) {
      return {
        ok: false,
        error: `cannot fetch artifact ${delivery.artifact_cid} (${err.message}). The producing node may no longer hold it.`,
        contentType,
        source: 'ipfs',
      };
    }
  }
  return {
    ok: false,
    error: `artifact lives in the "${(delivery as any).method}" mirror only`,
    contentType,
    source: String((delivery as any).method),
  };
}

export async function loadResult(
  ipfs: any,
  task: Pick<TaskState, 'result_cid'>,
  { password }: { password?: string } = {},
) {
  if (!task.result_cid) throw new Error('task has no result_cid');
  return getRecord<ResultRecord>(ipfs, task.result_cid, { password });
}

/** Structural checks run on every receipt, plus the requester's `expect` checks. */
export function validateResult(
  record: ResultRecord | null,
  delivery: DeliveryOutcome | null | undefined,
  artifact: Artifact,
  expect: ExpectSpec = {},
): Check[] {
  const checks: Check[] = [];
  // `blocking` separates "not acceptable" from "worth knowing". Filter on it, not on names.
  const add = (name: string, ok: unknown, detail?: string, blocking = true) =>
    checks.push({ name, ok: !!ok, detail, blocking });

  add('artifact_retrievable', artifact.ok, artifact.error || artifact.source);
  const text = artifact.ok ? (artifact.text ?? null) : (record?.output ?? '');
  const size = artifact.ok ? (artifact.bytes?.length ?? 0) : (text || '').length;
  add('output_present', size > 0, text !== null ? `${text.length} chars` : `${size} bytes (${artifact.contentType})`);

  const truncated = record?.finish_reason === 'length';
  add(
    'not_truncated',
    !truncated,
    truncated
      ? 'finish_reason=length: output was cut off at max_tokens'
      : `finish_reason=${record?.finish_reason || 'n/a'}`,
  );
  add('no_delivery_warnings', !delivery?.warnings?.length, delivery?.warnings?.join(' | ') || 'clean', false);

  const t = text ?? '';
  const textOnly = (name: string) => {
    if (text === null) {
      add(name, false, `cannot check binary output (${artifact.contentType}) against a text rule`);
      return false;
    }
    return true;
  };
  if (expect.min_chars != null && textOnly('min_chars'))
    add('min_chars', t.length >= expect.min_chars, `${t.length} vs min ${expect.min_chars}`);
  if (expect.max_chars != null && textOnly('max_chars'))
    add('max_chars', t.length <= expect.max_chars, `${t.length} vs max ${expect.max_chars}`);
  for (const needle of ([] as string[]).concat(expect.contains || [])) {
    if (textOnly(`contains:${needle}`))
      add(`contains:${needle}`, t.includes(String(needle)), `searched ${t.length} chars`);
  }
  if (expect.regex && textOnly(`regex:${expect.regex}`)) {
    let ok = false;
    let detail;
    try {
      ok = new RegExp(expect.regex, 'm').test(t);
      detail = ok ? 'matched' : 'no match';
    } catch (err: any) {
      detail = `bad regex "${expect.regex}": ${err.message}`;
    }
    add(`regex:${expect.regex}`, ok, detail);
  }
  if (expect.json && textOnly('valid_json')) {
    try {
      JSON.parse(t);
      add('valid_json', true, 'parsed');
    } catch (err: any) {
      add('valid_json', false, err.message);
    }
  }
  return checks;
}

/**
 * Pin an accepted result. OrbitDB replicates log entries, not the blocks they point at, so the
 * node that accepts a result keeps a copy. Never blocking.
 */
export async function retainAccepted(
  ipfs: any,
  task: Pick<TaskState, 'result_cid'>,
  delivery: DeliveryOutcome | null | undefined,
): Promise<Check[]> {
  const name = 'retained';
  const targets: Array<[string, string]> = [];
  if (task.result_cid) targets.push(['result record', task.result_cid]);
  if (delivery?.artifact_cid) targets.push(['artifact block', delivery.artifact_cid]);
  const pinned: string[] = [];
  const failed: string[] = [];
  for (const [label, cid] of targets) {
    try {
      await pin(ipfs, cid);
      pinned.push(`${label} ${cid.slice(0, 12)}…`);
    } catch (err: any) {
      failed.push(`${label}: ${err.message}`);
    }
  }
  if (!targets.length) return [{ name, ok: true, blocking: false, detail: 'nothing to retain (delivery.method=none)' }];
  if (failed.length) return [{ name, ok: false, blocking: false, detail: `could not pin ${failed.join('; ')}` }];
  return [{ name, ok: true, blocking: false, detail: `pinned ${pinned.join(', ')}` }];
}

export function buildReceipt(args: {
  task: Pick<TaskState, 'task_id' | 'result_cid'>;
  checks: Check[];
  by: string;
  role: ResultReceivedEvent['role'];
  delegated_to?: string | null;
  accept: boolean;
  reason?: string;
  retry?: boolean;
}): ResultReceivedEvent | ResultRejectedEvent {
  const { task, checks, by, role, delegated_to, accept, reason, retry = true } = args;
  const failed = checks.filter((c) => !c.ok && c.blocking !== false);
  const base = {
    task_id: task.task_id,
    by,
    role,
    delegated_to: delegated_to || null,
    result_cid: task.result_cid || null,
    checks,
    ts: Date.now(),
  };
  if (accept) return { type: 'result_received', ...base, reason: null };
  return {
    type: 'result_rejected',
    ...base,
    reason: reason || (failed.length ? failed.map((c) => `${c.name}: ${c.detail}`).join('; ') : 'unspecified'),
    retry,
  };
}
