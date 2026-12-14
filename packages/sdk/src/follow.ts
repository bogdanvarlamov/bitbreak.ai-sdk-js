// The follow feed. A cursor names what a caller has been given, as an opaque string: the log heads
// of the entries the feed returned, and the entries those heads reach that the feed passed over but
// may still return. Following returns, in log order, the valid entries that match the filter and
// that the heads don't reach through their `next` links, and the passed-over entries that have come
// to match it, and then waits for more. An entry that arrives late is still returned, even when it
// sorts before entries the caller has seen, because the cursor names what the caller saw rather
// than a place in the order (15.4). An entry the feed returned can later become invalid, when a late
// entry changes what came before it; callers that need certainty read the views.
import { isHash, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import type { LogGraph } from './log.js';
import {
  entryMatches,
  entryView,
  mayMatchLater,
  toFilter,
  type EntryFilter,
  type EntryView,
  type NamedFilter,
} from './reader.js';
import type { ColonyState } from './replay.js';

export interface FollowOptions {
  /** A cursor the feed gave earlier. Without one, the feed starts at the genesis. */
  cursor?: string;
  filter?: EntryFilter | NamedFilter;
  /** Wait for new entries once the caller has every matching entry. Defaults to true; false ends the feed instead. */
  wait?: boolean;
  /** Ends the feed when it aborts. */
  signal?: AbortSignal;
}

export interface FollowItem {
  entry: EntryView;
  /** Resuming from this cursor returns what the feed would return after this item. */
  cursor: string;
}

/** What the feed reads: the log's replayed state and causal links, which change together. */
export interface FollowSource {
  readonly state: ColonyState;
  readonly graph: LogGraph;
  readonly replays: number;
  refresh(): Promise<ColonyState>;
  changed(after: number, signal?: AbortSignal): Promise<boolean>;
}

/** What a cursor names. */
export interface Cursor {
  /** The heads of the entries the feed returned. */
  heads: Hash[];
  /** Entries the heads reach that the feed passed over, because they didn't match, but that may match later. */
  pending: Hash[];
}

export function encodeCursor({ heads, pending }: Cursor): string {
  const c = { heads: [...heads].sort(), pending: [...pending].sort() };
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Cursor {
  if (cursor === undefined || cursor === '') return { heads: [], pending: [] };
  const hashes = (v: unknown): v is Hash[] => Array.isArray(v) && v.every(isHash);
  try {
    const c = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (hashes(c?.heads) && hashes(c?.pending)) return { heads: c.heads, pending: c.pending };
  } catch {
    // Reported below.
  }
  throw new BitbreakError('bad_request', "the cursor isn't one the follow feed gave", { rule: 'invalid-cursor' });
}

/** The entries `from` reach through `next` links, `from` included: what their writers had seen. */
export function reach(next: Map<Hash, Hash[]>, from: Iterable<Hash>): Set<Hash> {
  const seen = new Set<Hash>();
  const stack = [...from];
  while (stack.length) {
    const h = stack.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    for (const n of next.get(h) ?? []) if (!seen.has(n)) stack.push(n);
  }
  return seen;
}

/**
 * The caller has also seen `hash`, which `seen`, what `heads` reach, doesn't hold. Adds `hash` and
 * what it reaches to `seen`, and returns the entries added and the heads after. The walk stops at
 * entries `seen` holds: heads never reach each other, so the heads `hash` reaches are those it meets.
 */
export function advance(
  next: Map<Hash, Hash[]>,
  heads: Hash[],
  seen: Set<Hash>,
  hash: Hash,
): { heads: Hash[]; added: Hash[] } {
  const met = new Set<Hash>();
  const added: Hash[] = [];
  const stack = [hash];
  while (stack.length) {
    const h = stack.pop()!;
    if (seen.has(h)) {
      met.add(h);
      continue;
    }
    seen.add(h);
    added.push(h);
    stack.push(...(next.get(h) ?? []));
  }
  return { heads: [...heads.filter((h) => !met.has(h)), hash], added };
}

/** Follow a log's valid entries for the member `me`, from a cursor, with a filter. */
export async function* follow(log: FollowSource, me: Key, opts: FollowOptions = {}): AsyncGenerator<FollowItem> {
  const filter = toFilter(opts.filter);
  const cursor = decodeCursor(opts.cursor);
  let heads = cursor.heads;
  const pending = new Set(cursor.pending);
  for (;;) {
    if (opts.signal?.aborted) return;
    await log.refresh();
    // One replay's state and links: they are assigned together, so read them at once.
    const { state, graph, replays } = log;
    const seen = reach(graph.next, heads);
    const valid = new Map(state.entries.map((e) => [e.hash, e]));
    for (const h of pending) if (!seen.has(h) || !valid.has(h)) pending.delete(h);
    for (const e of state.entries) {
      const passed = seen.has(e.hash);
      if (passed && !pending.has(e.hash)) continue;
      if (!entryMatches(state, e, filter, me)) {
        if (passed && !mayMatchLater(state, e, filter, me)) pending.delete(e.hash);
        continue;
      }
      if (passed) pending.delete(e.hash);
      else {
        const step = advance(graph.next, heads, seen, e.hash);
        heads = step.heads;
        // The entries before this one that the feed passed over: it keeps those that may match later.
        for (const h of step.added) {
          const over = h === e.hash ? undefined : valid.get(h);
          if (over && mayMatchLater(state, over, filter, me)) pending.add(h);
        }
      }
      yield { entry: entryView(e), cursor: encodeCursor({ heads, pending: [...pending] }) };
      if (opts.signal?.aborted) return;
    }
    if (opts.wait === false) return;
    if (!(await log.changed(replays, opts.signal))) return;
  }
}
