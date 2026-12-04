// Protocol types: the task definitions people post and the events written to a group log.
//
// The log is an OrbitDB events log, one per group. Every state change is an appended event and
// every node derives the current state by replaying them (see state.ts). Event names and field
// names are shared with the proof of concept, so SDK nodes and PoC nodes can share a group.
// Fields added by the SDK are optional, and PoC nodes ignore them.

/** What a requester says about how a result is delivered and who accepts it. */
export interface DeliverySpec {
  /**
   * `auto` (default) picks `inline` for small text and `ipfs` otherwise. `local`, `git` and `s3`
   * are mirrors: extra copies on the producing node only. The primary artifact always goes to a
   * tier peers can fetch.
   */
  method?: DeliveryMethod;
  /** Who owns receipt. Defaults to the posting node's requester id. */
  requester?: string;
  /** Run receipt at all. Defaults to true. */
  confirm?: boolean;
  /** Delegate receipt to any node advertising this worker type. */
  confirm_by?: string;
  /** Acceptance checks run on receipt. */
  expect?: ExpectSpec;
  /** Lower the inline ceiling for this task. Never raises the node's own ceiling. */
  max_inline_bytes?: number;
}

export type DeliveryMethod = 'auto' | 'inline' | 'ipfs' | 'local' | 'git' | 's3' | 'none';

export interface ExpectSpec {
  min_chars?: number;
  max_chars?: number;
  contains?: string | string[];
  regex?: string;
  json?: boolean;
}

/** A task as posted: a file in an inbox, a `post()` call, or one entry of a plan wave. */
export interface TaskDef {
  task_id: string;
  /** Matches workers that advertise this type. Defaults to `generic`. */
  worker_type?: string;
  /** Anything JSON-serializable. Handlers receive it as `task.payload`. */
  payload: unknown;
  /** Prompt text for a model. Never parsed for transport. */
  instructions?: string;
  delivery?: DeliverySpec | DeliveryMethod;
  /** The requester's retry budget. Workers apply the lower of this and their own ceiling. */
  max_attempts?: number;
  /**
   * SDK addition. Task ids from earlier waves of the same plan. The worker receives their
   * accepted results as `ctx.inputs`.
   */
  needs?: string[];
}

export interface PlanDef {
  plan_id: string;
  /** Each wave is `{ tasks: [...] }` or a plain array of tasks. */
  waves: Array<{ tasks: TaskDef[] } | TaskDef[]>;
}

// ---- log events ---------------------------------------------------------------------------

/** A task was posted. The first `task_queued` for an id wins. */
export interface TaskQueuedEvent {
  type: 'task_queued';
  task_id: string;
  project: string;
  worker_type: string;
  payload: unknown;
  instructions: string;
  delivery: NormalizedDeliveryOnLog;
  requester_id: string;
  max_attempts?: number;
  plan_id?: string;
  wave?: number;
  needs?: string[];
  ts: number;
}

/** The delivery spec as written into `task_queued`. */
export interface NormalizedDeliveryOnLog {
  method: DeliveryMethod;
  confirm: boolean;
  confirm_by?: string;
  expect?: ExpectSpec;
  max_inline_bytes?: number;
  requester: string;
}

/** A worker took a task under a lease. Every claim counts as one attempt. */
export interface TaskClaimedEvent {
  type: 'task_claimed';
  task_id: string;
  worker_id: string;
  worker_type: string;
  claimed_at: number;
  lease_ms: number;
  lease_expires: number;
}

/** A worker extended its lease. */
export interface TaskHeartbeatEvent {
  type: 'task_heartbeat';
  task_id: string;
  worker_id: string;
  lease_expires: number;
}

/**
 * SDK addition. A worker gave its claim back without trying. The claim no longer counts as an
 * attempt. PoC nodes ignore this event and wait for the lease to expire instead.
 */
export interface TaskReleasedEvent {
  type: 'task_released';
  task_id: string;
  worker_id: string;
  ts: number;
}

/** A worker delivered a result. This is the worker's claim, not acceptance. */
export interface TaskCompletedEvent {
  type: 'task_completed';
  task_id: string;
  worker_id: string;
  result_cid: string;
  delivery: DeliveryOutcome;
  requester_id: string | null;
  /** SDK addition. Where peers can dial the producer to fetch the result. */
  worker_addrs?: string[];
  ts: number;
}

/** A worker tried and failed. */
export interface TaskFailedEvent {
  type: 'task_failed';
  task_id: string;
  worker_id: string;
  error: string;
  attempts_used: number;
  max_attempts: number;
}

/** The requester, or a delegated reviewer, accepted a delivered result. */
export interface ResultReceivedEvent {
  type: 'result_received';
  task_id: string;
  by: string;
  role: ReceiptRole;
  delegated_to: string | null;
  result_cid: string | null;
  checks: Check[];
  reason: null;
  ts: number;
}

/** The requester, or a delegated reviewer, rejected a delivered result. */
export interface ResultRejectedEvent {
  type: 'result_rejected';
  task_id: string;
  by: string;
  role: ReceiptRole;
  delegated_to: string | null;
  result_cid: string | null;
  checks: Check[];
  reason: string;
  /** `false` ends the task as rejected. Otherwise it returns to the pool. */
  retry: boolean;
  ts: number;
}

/** A plan was posted. Its waves are released one at a time by its requester. */
export interface PlanQueuedEvent {
  type: 'plan_queued';
  plan_id: string;
  requester_id: string;
  waves: TaskDef[][];
  ts: number;
}

/** The plan's requester queued the tasks of one wave (1-based). */
export interface PlanWaveReleasedEvent {
  type: 'plan_wave_released';
  plan_id: string;
  wave: number;
  ts: number;
}

/** Every wave of the plan was accepted. */
export interface PlanCompletedEvent {
  type: 'plan_completed';
  plan_id: string;
  ts: number;
}

/** A working group was opened (recorded in the parent group, never with its keys). */
export interface GroupOpenedEvent {
  type: 'group_opened';
  group_id: string;
  address: string;
  network: 'public' | 'private';
  purpose: string;
  by: string;
  ts: number;
}

/** A working group was closed. In the parent it carries the copied results. */
export interface GroupClosedEvent {
  type: 'group_closed';
  group_id: string;
  address?: string;
  heads?: string[];
  results?: Array<{ task_id: string; status: string; result_cid?: string }>;
  log_cid?: string;
  by: string;
  ts: number;
}

export type LogEvent =
  | TaskQueuedEvent
  | TaskClaimedEvent
  | TaskHeartbeatEvent
  | TaskReleasedEvent
  | TaskCompletedEvent
  | TaskFailedEvent
  | ResultReceivedEvent
  | ResultRejectedEvent
  | PlanQueuedEvent
  | PlanWaveReleasedEvent
  | PlanCompletedEvent
  | GroupOpenedEvent
  | GroupClosedEvent;

// ---- channel events (solicitations) -------------------------------------------------------

/** An orchestrator asks for workers for one of its working groups. */
export interface SolicitationEvent {
  type: 'solicitation';
  sol_id: string;
  group_id: string;
  title: string;
  description: string;
  worker_types: string[];
  max_workers: number;
  accept: 'auto' | 'manual';
  by: string;
  enc_pub: string;
  ts: number;
}

/** A worker applies to a solicitation. */
export interface ApplicationEvent {
  type: 'application';
  sol_id: string;
  applicant: string;
  write_identity: string;
  enc_pub: string;
  worker_types: string[];
  ts: number;
}

/** An invite sealed to one applicant's public key. */
export interface InvitationEvent {
  type: 'invitation';
  sol_id: string;
  to: string;
  sealed: SealedBox;
  ts: number;
}

export interface SolicitationClosedEvent {
  type: 'solicitation_closed';
  sol_id: string;
  ts: number;
}

export interface SealedBox {
  v: 1;
  epk: string;
  iv: string;
  ct: string;
  tag: string;
}

// ---- derived state ------------------------------------------------------------------------

export type TaskStatus = 'unknown' | 'queued' | 'claimed' | 'failed' | 'completed' | 'acknowledged' | 'rejected';
export type ReceiptRole = 'requester' | 'self' | 'delegate';

export interface Claim {
  worker_id: string;
  worker_type: string;
  lease_expires: number;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
  blocking?: boolean;
}

export interface Receipt {
  by: string | null;
  role: string;
  delegated_to: string | null;
  result_cid: string | null;
  checks: Check[];
  reason: string | null;
  ts: number | null;
}

/** What a worker's delivery produced, as recorded in `task_completed`. */
export interface DeliveryOutcome {
  method: 'inline' | 'ipfs' | 'none';
  retrievable_by_peers: boolean;
  detail?: string;
  inline?: boolean;
  bytes?: number;
  artifact_cid?: string;
  encrypted?: boolean;
  pinned?: boolean;
  verified?: boolean;
  content_type?: string;
  mirror?: { method: string; ok: boolean; retrievable_by_peers: false; detail?: string; error?: string };
  warnings?: string[];
}

/** The derived view of one task. */
export interface TaskState {
  task_id: string;
  status: TaskStatus;
  payload: unknown;
  instructions: string | null;
  project: string | null;
  worker_type: string | null;
  claims: Claim[];
  result_cid: string | null;
  delivery: DeliveryOutcome | null;
  delivery_spec?: NormalizedDeliveryOnLog | null;
  requester_id?: string | null;
  max_attempts?: number | null;
  plan_id?: string | null;
  wave?: number | null;
  needs?: string[];
  error: string | null;
  completions?: number;
  worker_id?: string | null;
  worker_addrs?: string[];
  receipt?: Receipt;
  reject_count?: number;
  /** Hash of the log entry that queued the task. Used to check who posted it. */
  queued_entry?: string | null;
}

export interface PlanState {
  plan_id: string;
  waves: TaskDef[][] | null;
  requester_id: string | null;
  released: Set<number>;
  completed: boolean;
  ts?: number | null;
}

export interface GroupRecord {
  group_id: string;
  opened: GroupOpenedEvent | null;
  closed: GroupClosedEvent | null;
}

/** The replayed state of one group: tasks by id, plus plans and working groups. */
export interface GroupState extends Map<string, TaskState> {
  plans: Map<string, PlanState>;
  groups: Map<string, GroupRecord>;
}

/** The record a worker stores under `result_cid`. Field names match the PoC. */
export interface ResultRecord {
  task_id: string;
  worker_id: string;
  worker_type: string;
  summary: string;
  /** Inline text output. Absent when the artifact is a separate block. */
  output?: string;
  model?: string;
  endpoint?: string;
  finish_reason?: string | null;
  usage?: unknown;
  completed_at: number;
  content_type?: string;
  meta?: Record<string, unknown>;
  delivery?: DeliveryOutcome;
}

/** An accepted result, fetched and ready to use. */
export interface AcceptedResult {
  task_id: string;
  result_cid: string;
  contentType: string;
  bytes: Uint8Array;
  /** The output decoded as UTF-8, when it is text. */
  text: string | null;
  record: ResultRecord;
}
