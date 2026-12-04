// Turn a task definition into a task_queued event. Used for single tasks and for plan waves, so
// both validate the same way.
import { LEGACY_TRANSPORT_WORDS, normalizeDelivery } from './delivery.js';
import type { TaskDef, TaskQueuedEvent } from './types.js';

export interface TaskBuildContext {
  group: string;
  /** Who owns receipt unless the task's delivery names someone else. */
  requesterId: string;
  plan?: { plan_id: string; wave: number } | null;
}

/** Throws on an invalid task, before anything is appended or any tokens are spent. */
export function buildTaskEvent(taskDef: TaskDef, ctx: TaskBuildContext) {
  if (!taskDef || typeof taskDef !== 'object') throw new Error('task must be a JSON object');
  if (!taskDef.task_id || taskDef.payload === undefined) throw new Error('task must include "task_id" and "payload"');

  const delivery = normalizeDelivery(taskDef.delivery, { strict: true });
  const requesterId = delivery.requester || ctx.requesterId;

  let maxAttempts: number | undefined;
  if (taskDef.max_attempts !== undefined) {
    maxAttempts = Number(taskDef.max_attempts);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('"max_attempts" must be a positive integer');
  }

  let needs: string[] | undefined;
  if (taskDef.needs !== undefined) {
    if (!Array.isArray(taskDef.needs)) throw new Error('"needs" must be an array of task ids');
    if (taskDef.needs.length && !ctx.plan) {
      throw new Error('"needs" is only allowed on tasks inside a plan, naming tasks from earlier waves');
    }
    needs = taskDef.needs.map(String);
  }

  const warnings: string[] = [];
  if (taskDef.instructions && LEGACY_TRANSPORT_WORDS.test(taskDef.instructions)) {
    warnings.push(
      `"${taskDef.instructions.match(LEGACY_TRANSPORT_WORDS)![0]}" appears in instructions, which is sent to the model ` +
        `as prompt text. Transport belongs in "delivery": { "method": ... }; this task uses delivery.method="${delivery.method}".`,
    );
  }

  const event: TaskQueuedEvent = {
    type: 'task_queued',
    task_id: String(taskDef.task_id),
    project: ctx.group,
    worker_type: taskDef.worker_type || 'generic',
    payload: taskDef.payload,
    instructions: taskDef.instructions || '',
    delivery: {
      method: delivery.method,
      confirm: delivery.confirm,
      ...(delivery.confirm_by ? { confirm_by: delivery.confirm_by } : {}),
      ...(delivery.expect ? { expect: delivery.expect } : {}),
      ...(typeof taskDef.delivery === 'object' && taskDef.delivery?.max_inline_bytes
        ? { max_inline_bytes: delivery.max_inline_bytes }
        : {}),
      requester: requesterId,
    },
    requester_id: requesterId,
    ...(maxAttempts ? { max_attempts: maxAttempts } : {}),
    ...(ctx.plan ? { plan_id: ctx.plan.plan_id, wave: ctx.plan.wave } : {}),
    ...(needs?.length ? { needs } : {}),
    ts: Date.now(),
  };
  return { event, delivery, requesterId, warnings };
}
