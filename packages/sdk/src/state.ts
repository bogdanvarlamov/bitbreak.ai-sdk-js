// Derive task state from the append-only group log. The log is the source of truth; this builds
// an in-memory view by replaying it. Ported from the PoC's lib/state.js without behavior changes,
// plus the SDK's `task_released` and `needs`.
import { applyPlanEvent } from './plan.js';
import type { GroupState, Receipt, ResultReceivedEvent, ResultRejectedEvent, TaskState } from './types.js';

/** Truncate a peer id for log lines. */
export function shortId(id: string | null | undefined): string {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/**
 * Unwrap an OrbitDB log entry into the event that was written.
 *   db.events.on('update', entry)  oplog Entry: { hash, payload: { value } }
 *   db.all() / db.iterator()       { hash, value }
 *   an already-unwrapped object or a JSON string
 */
export function parseLogEntry(raw: any): any {
  let v = raw;
  if (v != null && typeof v === 'object') {
    if (v.payload != null && typeof v.payload === 'object' && 'value' in v.payload) v = v.payload.value;
    // Iterator rows are { hash, value }. Any { value } wrapper that is not itself an event is
    // unwrapped too (the PoC's local apply passed { value } and was silently ignored).
    else if ('value' in v && !('type' in v)) v = v.value;
  }
  if (v == null) return null;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v;
}

export function newGroupState(): GroupState {
  const s = new Map() as GroupState;
  s.plans = new Map();
  s.groups = new Map();
  return s;
}

/** Applies one entry. Returns true when it decoded into a recognised event. */
export function applyEntry(state: GroupState, entry: any): boolean {
  const evt = parseLogEntry(entry);
  if (evt?.plan_id && typeof evt.type === 'string' && evt.type.startsWith('plan_')) {
    return applyPlanEvent(state.plans, evt);
  }
  if (evt?.group_id && (evt.type === 'group_opened' || evt.type === 'group_closed')) {
    const g = state.groups.get(evt.group_id) || { group_id: evt.group_id, opened: null, closed: null };
    if (evt.type === 'group_opened' && !g.opened) g.opened = evt;
    if (evt.type === 'group_closed' && !g.closed) g.closed = evt;
    state.groups.set(evt.group_id, g);
    return true;
  }
  if (!evt || !evt.task_id || !evt.type) return false;

  const task: TaskState = state.get(evt.task_id) || {
    task_id: evt.task_id,
    status: 'unknown',
    payload: null,
    instructions: null,
    project: null,
    worker_type: null,
    claims: [],
    result_cid: null,
    delivery: null,
    error: null,
  };

  // The reducer is monotonic. Claims are advisory and several workers may run one task, so a late
  // claim, heartbeat or failure must never move a task back from delivered or settled. Only a
  // requester rejection with retry reopens it.
  const terminal = task.status === 'acknowledged' || task.status === 'rejected';
  const open = ['unknown', 'queued', 'claimed', 'failed'].includes(task.status);

  switch (evt.type) {
    case 'task_queued':
      // First queue event wins.
      if (task.payload == null) {
        task.payload = evt.payload;
        task.instructions = evt.instructions;
        task.delivery_spec = evt.delivery || null;
        task.requester_id = evt.requester_id || null;
        task.max_attempts = Number.isInteger(evt.max_attempts) && evt.max_attempts > 0 ? evt.max_attempts : null;
        task.project = evt.project;
        task.worker_type = evt.worker_type;
        task.plan_id = evt.plan_id || null;
        task.wave = Number.isInteger(evt.wave) ? evt.wave : null;
        task.needs = Array.isArray(evt.needs) ? evt.needs.map(String) : [];
        task.queued_entry = typeof entry?.hash === 'string' ? entry.hash : null;
      }
      if (task.status === 'unknown') task.status = 'queued';
      break;
    case 'task_claimed':
      task.claims.push({ worker_id: evt.worker_id, worker_type: evt.worker_type, lease_expires: evt.lease_expires });
      if (open) task.status = 'claimed';
      break;
    case 'task_heartbeat':
      for (const c of task.claims) if (c.worker_id === evt.worker_id) c.lease_expires = evt.lease_expires;
      break;
    case 'task_released': {
      // Drop that worker's most recent claim, so it does not count as an attempt.
      for (let i = task.claims.length - 1; i >= 0; i--) {
        if (task.claims[i].worker_id === evt.worker_id) {
          task.claims.splice(i, 1);
          break;
        }
      }
      if (task.status === 'claimed') {
        const now = typeof evt.ts === 'number' ? evt.ts : Date.now();
        if (!task.claims.some((c) => c.lease_expires > now)) task.status = task.error ? 'failed' : 'queued';
      }
      break;
    }
    case 'task_completed':
      task.completions = (task.completions || 0) + 1;
      // The first delivery is canonical.
      if (open) {
        task.status = 'completed';
        task.result_cid = evt.result_cid;
        task.delivery = evt.delivery;
        task.worker_id = evt.worker_id || null;
        task.worker_addrs = Array.isArray(evt.worker_addrs) ? evt.worker_addrs : [];
      }
      break;
    case 'task_failed':
      if (open) {
        task.status = 'failed';
        task.error = evt.error;
      }
      break;
    case 'result_received':
    case 'result_rejected':
      // A verdict about an older delivery is recorded but changes nothing.
      if (!terminal && task.status === 'completed' && (!evt.result_cid || evt.result_cid === task.result_cid)) {
        applyReceipt(task, evt, evt.type === 'result_received');
      }
      break;
    default:
      break;
  }

  state.set(evt.task_id, task);
  return true;
}

/** Rebuild a group's view from its log. db.all() is oldest-first (causal order). */
export async function rebuildState(db: any): Promise<{ state: GroupState; entries: number; undecoded: number }> {
  const state = newGroupState();
  let entries = 0;
  let undecoded = 0;
  for (const entry of await db.all()) {
    entries++;
    if (!applyEntry(state, entry)) undecoded++;
  }
  return { state, entries, undecoded };
}

function applyReceipt(task: TaskState, evt: ResultReceivedEvent | ResultRejectedEvent, accepted: boolean) {
  const rec: Receipt = {
    by: evt.by || null,
    role: evt.role || 'requester',
    delegated_to: evt.delegated_to || null,
    result_cid: evt.result_cid || null,
    checks: Array.isArray(evt.checks) ? evt.checks : [],
    reason: evt.reason || null,
    ts: evt.ts || null,
  };
  if (accepted) {
    task.status = 'acknowledged';
    task.receipt = rec;
    task.reject_count = 0;
  } else {
    task.status = (evt as ResultRejectedEvent).retry === false ? 'rejected' : 'failed';
    task.receipt = rec;
    task.reject_count = (task.reject_count || 0) + 1;
    task.error = `rejected by ${rec.role}${rec.delegated_to ? ` (${rec.delegated_to})` : ''}: ${rec.reason || 'unspecified'}`;
  }
}

/** The attempt cap for a task: the requester's max_attempts, never above this worker's ceiling (0 = none). */
export function effectiveMaxAttempts(task: Pick<TaskState, 'max_attempts'> | null | undefined, workerCap: number) {
  const own = task?.max_attempts || 0;
  if (own && workerCap > 0) return Math.min(own, workerCap);
  return own || workerCap;
}

export interface EvaluateContext {
  myTypes: string[];
  myId: string;
  requesterId?: string;
  now: number;
  maxAttempts?: number;
}

export type Evaluation = { action: 'claim' | 'skip' | 'receive'; reason: string };

/** Decide what this node should do with a task. The reason exists so callers can log skips. */
export function evaluateTask(task: TaskState | undefined, ctx: EvaluateContext): Evaluation {
  const { myTypes, myId, requesterId = '', now, maxAttempts: workerCap = 3 } = ctx;
  if (!task) return { action: 'skip', reason: 'no such task' };
  const maxAttempts = effectiveMaxAttempts(task, workerCap);

  // Delivered but not acknowledged is not claimable: re-running costs money and proves nothing.
  if (task.status === 'completed') {
    const spec = task.delivery_spec || ({} as any);
    // Delegated receipt goes to a node advertising confirm_by. The requester then leaves it to
    // that node instead of racing it (it can still receive by hand). The PoC let the requester
    // race, which made confirm_by meaningless whenever the requester was online.
    if (spec.confirm && spec.confirm_by && myTypes.includes(spec.confirm_by) && task.worker_id !== myId) {
      return { action: 'receive', reason: `delegated receipt ("${spec.confirm_by}") owed on a delivered task` };
    }
    const iAmRequester =
      task.requester_id && (task.requester_id === myId || (requesterId && task.requester_id === requesterId));
    if (iAmRequester && !spec.confirm_by) {
      return { action: 'receive', reason: 'delivered; this node is the requester' };
    }
    return {
      action: 'skip',
      reason:
        `delivered, awaiting receipt by ${task.requester_id ? `requester ${shortId(task.requester_id)}` : 'the requester'}` +
        (spec.confirm_by ? ` (delegated to "${spec.confirm_by}", not in this worker's types)` : ''),
    };
  }
  if (task.status === 'acknowledged') return { action: 'skip', reason: 'result acknowledged' };
  if (task.status === 'rejected')
    return { action: 'skip', reason: `rejected by requester: ${task.error || 'no reason given'}` };

  if (
    maxAttempts > 0 &&
    (task.status === 'failed' || task.status === 'unknown') &&
    (task.claims?.length || 0) >= maxAttempts
  ) {
    return {
      action: 'skip',
      reason:
        `attempt cap reached (${task.claims.length}/${maxAttempts} claims; ` +
        `${task.reject_count || 0} requester rejection(s)); last error: ${task.error || 'unknown'}. ` +
        `Requeue as a new task_id${task.max_attempts ? ' with a larger max_attempts' : ', or raise maxAttempts'}.`,
    };
  }

  const wt = task.worker_type || 'generic';
  const typeMatch = myTypes.includes(wt) || (myTypes.includes('generic') && wt === 'generic');
  if (!typeMatch) {
    return {
      action: 'skip',
      reason: `worker_type "${wt}" does not match this node's types [${myTypes.join(', ')}]`,
    };
  }

  if (task.status === 'queued') return { action: 'claim', reason: 'queued' };
  if (task.status === 'failed') {
    const n = task.claims?.length || 0;
    return { action: 'claim', reason: `previous attempt failed, retrying (attempt ${n + 1}/${maxAttempts})` };
  }
  if (task.status === 'claimed') {
    const active = (task.claims || []).find((c) => c.lease_expires > now);
    if (active && active.worker_id !== myId) {
      return {
        action: 'skip',
        reason: `lease held by ${shortId(active.worker_id)} until ${new Date(active.lease_expires).toISOString()}`,
      };
    }
    return { action: 'claim', reason: active ? 'renewing our own lease' : 'lease expired, reclaiming' };
  }
  return { action: 'claim', reason: `status=${task.status}` };
}

export type ReceiptAuthority =
  | { ok: true; role: 'requester' | 'self' | 'delegate'; delegated_to?: string; reason?: string }
  | { ok: false; role?: 'producer'; reason: string };

/**
 * Who may acknowledge this task. The requester recorded on task_queued, or a node advertising
 * delivery.confirm_by. A producer may not certify its own output for someone else; a requester
 * that executed its own task may (single-node mode).
 */
export function receiptAuthority(
  task: TaskState,
  { myId, requesterId = '', myTypes }: { myId: string; requesterId?: string; myTypes: string[] },
): ReceiptAuthority {
  const spec = task.delivery_spec || ({} as any);
  if (task.status !== 'completed') return { ok: false, reason: `status=${task.status}, nothing to acknowledge` };
  const requester = task.requester_id;
  const iAmRequester = Boolean(requester && (requester === myId || (requesterId && requester === requesterId)));

  if (task.worker_id && task.worker_id === myId) {
    if (iAmRequester) return { ok: true, role: 'self', reason: 'requester executed its own task' };
    return {
      ok: false,
      role: 'producer',
      reason:
        'producer cannot acknowledge its own result for another requester; receipt belongs to the requester, ' +
        'or to the worker_type named in delivery.confirm_by',
    };
  }
  if (iAmRequester) return { ok: true, role: 'requester' };
  if (spec.confirm_by) {
    if (myTypes.includes(spec.confirm_by)) return { ok: true, role: 'delegate', delegated_to: spec.confirm_by };
    return {
      ok: false,
      reason: `receipt is delegated to worker_type "${spec.confirm_by}"; this node advertises [${myTypes.join(', ')}]`,
    };
  }
  return {
    ok: false,
    reason:
      `only the requester (${requester || 'unrecorded'}) may acknowledge this task` +
      (requester ? '; set delivery.confirm_by to delegate it' : '; no requester_id was recorded on task_queued'),
  };
}
