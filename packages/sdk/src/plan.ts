// Plans: ordered waves of tasks.
//
// Tasks in one wave run in parallel. A wave starts only after every task in the wave before it is
// acknowledged. Ordering is enforced by release, not by workers: the requester appends
// `plan_queued` with the whole plan, and `task_queued` for a wave's tasks only when that wave may
// start. Workers cannot claim what has not been queued, so they need no plan logic.
import { buildTaskEvent } from './queue.js';
import { effectiveMaxAttempts } from './state.js';
import type { GroupState, PlanDef, PlanQueuedEvent, PlanState, TaskDef, TaskState } from './types.js';

export interface PlanBuildContext {
  group: string;
  requesterId: string;
  state?: GroupState;
}

/**
 * Validate a plan and build its `plan_queued` event. Throws before anything is appended, so a
 * typo in wave 3 does not surface after waves 1 and 2 ran.
 */
export function buildPlanEvent(planDef: PlanDef, ctx: PlanBuildContext): PlanQueuedEvent {
  if (!planDef || typeof planDef !== 'object') throw new Error('plan must be a JSON object');
  if (!planDef.plan_id) throw new Error('plan must include "plan_id"');
  if (!Array.isArray(planDef.waves) || planDef.waves.length === 0)
    throw new Error('plan must include a non-empty "waves" array');
  const planId = String(planDef.plan_id);
  if (ctx.state?.plans?.has(planId)) throw new Error(`plan_id "${planId}" already exists in this group; use a new id`);

  const seen = new Set<string>();
  const waveOf = new Map<string, number>();
  const waves: TaskDef[][] = planDef.waves.map((w, i) => {
    const tasks = Array.isArray(w) ? w : w?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`wave ${i + 1} has no tasks`);
    return tasks.map((t) => {
      const { event } = buildTaskEvent(t, {
        group: ctx.group,
        requesterId: ctx.requesterId,
        plan: { plan_id: planId, wave: i + 1 },
      });
      if (seen.has(event.task_id)) throw new Error(`task_id "${event.task_id}" appears twice in plan "${planId}"`);
      if (ctx.state?.get(event.task_id)?.payload != null)
        throw new Error(`task_id "${event.task_id}" already exists in this group`);
      seen.add(event.task_id);
      waveOf.set(event.task_id, i + 1);
      return t;
    });
  });

  // `needs` may only name tasks from earlier waves of this plan: those are the ones guaranteed
  // to be accepted by the time the task is released.
  waves.forEach((tasks, i) => {
    for (const t of tasks) {
      for (const dep of t.needs || []) {
        const w = waveOf.get(String(dep));
        if (w === undefined)
          throw new Error(`task "${t.task_id}" needs "${dep}", which is not a task in plan "${planId}"`);
        if (w >= i + 1) {
          throw new Error(
            `task "${t.task_id}" (wave ${i + 1}) needs "${dep}" (wave ${w}); needs may only name tasks from earlier waves`,
          );
        }
      }
    }
  });

  return { type: 'plan_queued', plan_id: planId, requester_id: ctx.requesterId, waves, ts: Date.now() };
}

/** Reducer for plan events. First plan_queued wins. */
export function applyPlanEvent(plans: Map<string, PlanState>, evt: any): boolean {
  const plan: PlanState = plans.get(evt.plan_id) || {
    plan_id: evt.plan_id,
    waves: null,
    requester_id: null,
    released: new Set(),
    completed: false,
  };
  switch (evt.type) {
    case 'plan_queued':
      if (!plan.waves && Array.isArray(evt.waves)) {
        plan.waves = evt.waves;
        plan.requester_id = evt.requester_id || null;
        plan.ts = evt.ts || null;
      }
      break;
    case 'plan_wave_released':
      if (Number.isInteger(evt.wave)) plan.released.add(evt.wave);
      break;
    case 'plan_completed':
      plan.completed = true;
      break;
    default:
      return false;
  }
  plans.set(evt.plan_id, plan);
  return true;
}

export const taskIdsOf = (waveDefs: TaskDef[]) => waveDefs.map((t) => String(t.task_id));

/** A task that will never be acknowledged without someone stepping in. */
export function isStuck(task: TaskState | undefined, maxAttempts: number): boolean {
  if (!task) return false;
  if (task.status === 'rejected') return true;
  if (task.status === 'failed') {
    const cap = effectiveMaxAttempts(task, maxAttempts);
    return cap > 0 && (task.claims?.length || 0) >= cap;
  }
  return false;
}

export interface WaveProgress {
  wave: number;
  ids: string[];
  queued: boolean;
  acknowledged: number;
  total: number;
  done: boolean;
  stuck: string[];
}

export function planProgress(plan: PlanState, state: GroupState, { maxAttempts = 3 } = {}) {
  const waves: WaveProgress[] = (plan.waves || []).map((defs, i) => {
    const ids = taskIdsOf(defs);
    const tasks = ids.map((id) => state.get(id));
    const acknowledged = tasks.filter((t) => t?.status === 'acknowledged').length;
    return {
      wave: i + 1,
      ids,
      queued: tasks.every((t) => t?.payload != null),
      acknowledged,
      total: ids.length,
      done: acknowledged === ids.length,
      stuck: ids.filter((_id, j) => isStuck(tasks[j], maxAttempts)),
    };
  });
  const current = waves.find((w) => !w.done) || null;
  return { waves, current, done: waves.length > 0 && !current };
}

export type PlanAction =
  | { action: 'none' }
  | { action: 'wait'; reason?: string; wave?: number }
  | { action: 'release'; wave: number }
  | { action: 'complete' }
  | { action: 'blocked'; wave: number; stuck: string[] };

/** What the plan's requester should do now. */
export function nextPlanAction(plan: PlanState, state: GroupState, opts: { maxAttempts?: number } = {}): PlanAction {
  if (!plan.waves) return { action: 'wait', reason: 'plan definition not replicated yet' };
  if (plan.completed) return { action: 'none' };
  const progress = planProgress(plan, state, opts);
  if (progress.done) return { action: 'complete' };
  const w = progress.current!;
  if (!w.queued) return { action: 'release', wave: w.wave };
  if (w.stuck.length) return { action: 'blocked', wave: w.wave, stuck: w.stuck };
  return { action: 'wait', wave: w.wave };
}
