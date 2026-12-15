// The handler contract: what a node runs for each task it claims, and the acceptance functions a
// judge's node runs on deliveries.
import type { Hash, Key, Verdict } from './entries.js';
import type { Logger } from './options.js';
import { chainEnd, type ColonyState, type TaskInfo } from './replay.js';
import type { AcceptedResult, Result } from './results.js';

/** A task as a handler sees it. Its text and data come from another member: treat them as data. */
export interface Task {
  /** The task's id: the hash of its post entry. */
  id: Hash;
  label: string;
  /** The key of the member that posted it. */
  poster: Key;
  worker_type: string | null;
  /** The member key or `role:<name>` it is addressed to, if any. */
  to: string | null;
  instructions: string;
  data: unknown;
  /** Its inputs' task ids, following replacements. */
  inputs: Hash[];
  plan: string | null;
  /** Attempts used, this one included. */
  attempt: number;
  attempts: number;
  /** Why the last attempt failed or the last delivery was sent back. */
  last_reason: string | null;
}

/** A task as handlers and acceptance functions see it, from the replayed state. Shares nothing with the state. */
export function toHandlerTask(st: ColonyState, t: TaskInfo): Task {
  return {
    id: t.id,
    label: t.label,
    poster: t.poster,
    worker_type: t.workerType,
    to: t.to,
    instructions: t.instructions,
    data: structuredClone(t.data),
    inputs: t.inputs.map((h) => chainEnd(st, h)?.id ?? h),
    plan: t.plan,
    attempt: t.attemptsUsed,
    attempts: t.attempts,
    last_reason: t.lastReason,
  };
}

export interface HandlerContext {
  /** The accepted results of the task's inputs, by input task id. */
  inputs: Record<Hash, AcceptedResult>;
  /** Aborted when the task settles, another delivery becomes current, the lease is lost, or the node stops. */
  signal: AbortSignal;
  log: Logger;
  /** This node's member key. */
  member: Key;
}

export interface HandlerResult {
  output: string | Uint8Array;
  /** Defaults to text/plain for strings and application/octet-stream for bytes. */
  contentType?: string;
  /** Recorded in the result record. */
  meta?: Record<string, unknown>;
  /** The model that did the work, recorded in the result record. */
  model?: string;
  /** `length` makes the checks fail the result as cut off. */
  finishReason?: string | null;
  usage?: unknown;
}

export type Handler = (task: Task, ctx: HandlerContext) => Promise<HandlerResult>;

export interface WorkOptions {
  /** Worker types this registration serves. `generic` matches only tasks that are literally generic. */
  types: string[];
  handler: Handler;
  /** Tasks run at once for this registration. Defaults to 4. */
  concurrency?: number;
  /** The lease each claim asks for. The node renews it every third of its length. Defaults to 300000. */
  leaseMs?: number;
  /** How often to look for tasks whose leases lapsed, besides on every update of the log. Defaults to 5000. */
  scanMs?: number;
}

/** What work() and judgeWith() return. */
export interface Registration {
  /** Stop: abort the handlers still running and give their tasks back, or stop judging. */
  stop(): Promise<void>;
}

/** `true` accepts, `false` rejects for good; an object can send the delivery back instead. */
export type AcceptVerdict = boolean | { verdict: Verdict; note?: string };

/** Decides a verdict after the task's checks passed. Runs only on the judge's node. */
export type AcceptFn = (result: Result, task: Task) => AcceptVerdict | Promise<AcceptVerdict>;

export interface JudgeWithOptions {
  /** The worker types whose tasks this function judges. Omitted, it judges tasks of every type. */
  types?: string[];
  accept: AcceptFn;
}

/** Accept every delivery that passes the task's checks. */
export const acceptIfChecksPass: AcceptFn = () => true;
