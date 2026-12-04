export { createNode, BitbreakNode } from './node.js';
export type { Invite, NodeIdentity, OpenWorkingGroupOptions, RunOptions, WorkingGroupSpec } from './node.js';
export type { Activity, ExternalClaim } from './group.js';
export type { AcceptFn, AcceptVerdict, Handler, HandlerContext, HandlerResult, Task, WorkOptions } from './handler.js';
export { consoleLogger, silentLogger, resolveOptions } from './options.js';
export type {
  Logger,
  NodeOptions,
  ResolvedOptions,
  NetworkOptions,
  TrustOptions,
  WriteAccessOptions,
  ChannelOptions,
} from './options.js';
export * from './types.js';
export { buildTaskEvent } from './queue.js';
export { buildPlanEvent, nextPlanAction, planProgress, isStuck } from './plan.js';
export {
  applyEntry,
  evaluateTask,
  receiptAuthority,
  effectiveMaxAttempts,
  parseLogEntry,
  newGroupState,
  shortId,
} from './state.js';
export { normalizeDelivery, isTextType, toOutput } from './delivery.js';
export { validateResult } from './receipt.js';
export { seal, unseal } from './seal.js';

import { command } from './handlers/command.js';
import { http } from './handlers/http.js';
import { mock } from './handlers/mock.js';
import { openaiChat } from './handlers/openai.js';
export type { CommandOptions } from './handlers/command.js';
export type { HttpOptions } from './handlers/http.js';
export type { MockOptions } from './handlers/mock.js';
export type { OpenAIChatOptions } from './handlers/openai.js';

/** Built-in handlers. */
export const handlers = { openaiChat, command, http, mock };
export { openaiChat, command, http, mock };

/** 32 random bytes as 64 hex characters, for network.swarmKey. */
export async function generateSwarmKey(): Promise<string> {
  const { randomBytes } = await import('node:crypto');
  return randomBytes(32).toString('hex');
}
