// The handler contract: what a node runs for each task it claims.
import type { Logger } from './options.js';
import type { AcceptedResult, TaskState } from './types.js';

/** The task as a handler sees it. */
export interface Task {
  task_id: string;
  worker_type: string;
  payload: unknown;
  instructions: string;
  requester_id: string | null;
  plan_id: string | null;
  wave: number | null;
  needs: string[];
  /** The group the task was posted in. */
  group: string;
}

export interface HandlerContext {
  /** Accepted results of the tasks named in `task.needs`, by task id. */
  inputs: Record<string, AcceptedResult>;
  /** Aborted if the lease is lost, the task is settled by someone else, or the node stops. */
  signal: AbortSignal;
  log: Logger;
  /** This node's peer id. */
  workerId: string;
}

export interface HandlerResult {
  output: string | Uint8Array;
  /** Defaults to text/plain for strings and application/octet-stream for bytes. */
  contentType?: string;
  /** Recorded in the result record. */
  meta?: Record<string, unknown>;
  /** Model name, recorded for the requester. */
  model?: string;
  /** `length` makes receipt reject the result as truncated. */
  finishReason?: string | null;
  usage?: unknown;
}

export type Handler = (task: Task, ctx: HandlerContext) => Promise<HandlerResult>;

export interface WorkOptions {
  /** Worker types this registration claims. `generic` matches only tasks that are literally generic. */
  types: string[];
  handler: Handler;
  /** Tasks run at once for this registration. Defaults to 4. */
  concurrency?: number;
}

export type AcceptVerdict = boolean | { ok: boolean; reason?: string; retry?: boolean };

/** Requester-side acceptance. Runs after the built-in checks, only on the node that owns receipt. */
export type AcceptFn = (result: AcceptedResult, task: TaskState) => AcceptVerdict | Promise<AcceptVerdict>;

export function toHandlerTask(t: TaskState, group: string): Task {
  return {
    task_id: t.task_id,
    worker_type: t.worker_type || 'generic',
    payload: t.payload,
    instructions: t.instructions || '',
    requester_id: t.requester_id || null,
    plan_id: t.plan_id || null,
    wave: t.wave ?? null,
    needs: t.needs || [],
    group,
  };
}
