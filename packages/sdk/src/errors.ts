// SDK errors. A node refuses a call with a BitbreakError: a code callers can act on, the protocol
// rule that refused it when there is one, and details such as the failed checks or the colony a
// data dir holds. Entries that fail on replay are never thrown: they are listed as invalid.
import type { ErrorCode } from './replay.js';

export type BitbreakErrorCode =
  | ErrorCode
  | 'checks_failed'
  | 'claimed'
  | 'unsupported_protocol'
  | 'colony_mismatch'
  | 'block_not_found'
  | 'no_colony'
  | 'no_content_key'
  | 'not_found';

export interface BitbreakErrorOptions {
  /** The protocol rule that refused the call. */
  rule?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class BitbreakError extends Error {
  readonly code: BitbreakErrorCode;
  readonly rule: string | null;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: BitbreakErrorCode, message: string, opts: BitbreakErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'BitbreakError';
    this.code = code;
    this.rule = opts.rule ?? null;
    this.details = opts.details;
  }
}
