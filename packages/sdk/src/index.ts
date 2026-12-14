// @bitbreak/sdk 0.2: colonies that live in one log, members that are keys, and a replay every node
// runs that ignores entries their signers weren't allowed to write.
export { SDK_VERSION, PROTOCOL, versionLine } from './version.js';
export { BitbreakError } from './errors.js';
export type { BitbreakErrorCode, BitbreakErrorOptions } from './errors.js';
export { ontologyText, ontologyHash, ONTOLOGY_SHA256, ONTOLOGY_SOURCE } from './ontology.js';
export { createNode, BitbreakNode } from './node.js';
export type {
  FoundOptions,
  JudgeOptions,
  NodeStatus,
  OntologyView,
  OpenOptions,
  PostedPlan,
  PostOptions,
  ProposeOptions,
  RecordOptions,
  ResultOptions,
  TaskSpec,
} from './node.js';
export { NAMED_FILTERS } from './reader.js';
export type { FollowItem, FollowOptions } from './follow.js';
export type {
  ClaimView,
  DeliveryView,
  EntryFilter,
  EntryView,
  NamedFilter,
  NeedsView,
  PlanView,
  TaskQuery,
  TaskRef,
  TaskView,
  VerdictView,
} from './reader.js';
export { formatColonyDetails, parseColonyDetails } from './details.js';
export type { ColonyDetails } from './details.js';
export type { ColonyView, DocumentView, VersionView } from './reader.js';
export type { NetworkOptions, NodeOptions } from './options.js';
export * from './entries.js';
export * from './rules.js';
export * from './checks.js';
export * from './replay.js';
export { fetchArtifact } from './results.js';
export type {
  AcceptedResult,
  Artifact,
  DeliveryMethod,
  DeliveryOutcome,
  DeliverySpec,
  Result,
  ResultRecord,
} from './results.js';
export { acceptIfChecksPass } from './handler.js';
export { DEFAULT_LEASE_MS, LEASE_GRACE_MS } from './leases.js';
export type {
  AcceptFn,
  AcceptVerdict,
  Handler,
  HandlerContext,
  HandlerResult,
  JudgeWithOptions,
  Registration,
  Task,
  WorkOptions,
} from './handler.js';
export { consoleLogger, silentLogger } from './options.js';
export type { Logger, Trust } from './options.js';
export { normalizeDelivery, isTextType, toOutput } from './delivery.js';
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

/** 32 random bytes as 64 hex characters: a private colony's network key. */
export async function generateNetworkKey(): Promise<string> {
  const { randomBytes } = await import('node:crypto');
  return randomBytes(32).toString('hex');
}
