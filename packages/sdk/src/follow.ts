// The follow feed. A cursor names what a caller has been given, as an opaque string: the log heads
// of the entries the feed returned, and, for the two Needs You filters, the items it returned that
// are still open. Following returns, in log order, the valid entries that match the filter and that
// the heads don't reach through their `next` links, and then waits for more. An entry that arrives
// late is still returned, even when it sorts before entries the caller has seen, because the cursor
// names what the caller saw rather than a place in the order (15.4). An entry the feed returned can
// later become invalid, when a late entry changes what came before it; callers that need certainty
// read the views.
//
// With `addressed-to-me` or `verdicts-i-owe`, the feed follows the member's Needs You instead: it
// returns each item's entry when the item is in Needs You and the cursor doesn't hold it, so it also
// returns items that start to need the member after their entries were written (15.4, 15.5).
import { isHash, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import type { LogGraph } from './log.js';
import {
  entryMatches,
  entryView,
  needsItems,
  needsParts,
  nextLapse,
  openItemKeys,
  toFilter,
  type EntryFilter,
  type EntryView,
  type NamedFilter,
  type NeedsPart,
} from './reader.js';
import type { ColonyState } from './replay.js';

/** The longest the feed waits for a lease to lapse before it looks at Needs You again. */
const MAX_LAPSE_WAIT_MS = 3_600_000;

export interface FollowOptions {
  /** A cursor the feed gave earlier. Without one, the feed starts at the genesis. */
  cursor?: string;
  /**
   * Which entries to return. With `addressed-to-me` or `verdicts-i-owe`, the feed returns the
   * entries of the items in the member's Needs You as they come into it.
   */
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
  /** The Needs You items the feed returned that are still open, by their keys (see taskItemKey). */
  given: string[];
}

const ITEM_KEY = /^[A-Za-z0-9]{8,200}(#\d{1,9})?$/;

export function encodeCursor({ heads, given }: Cursor): string {
  const c = { heads: [...heads].sort(), given: [...given].sort() };
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Cursor {
  if (cursor === undefined || cursor === '') return { heads: [], given: [] };
  const keys = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((k) => typeof k === 'string' && ITEM_KEY.test(k));
  try {
    const c = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (Array.isArray(c?.heads) && c.heads.every(isHash) && keys(c?.given)) return { heads: c.heads, given: c.given };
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

/**
 * Follow a log's valid entries for the member `me`, from a cursor, with a filter. `clock` is this
 * node's clock, which Needs You judges leases by.
 */
export async function* follow(
  log: FollowSource,
  me: Key,
  opts: FollowOptions = {},
  clock: () => number = Date.now,
): AsyncGenerator<FollowItem> {
  const filter = toFilter(opts.filter);
  const cursor = decodeCursor(opts.cursor);
  const parts = needsParts(filter);
  if (parts) yield* followNeeds(log, me, opts, { ...filter, named: undefined }, parts, cursor, clock);
  else yield* followEntries(log, opts, filter, cursor);
}

/** The entries that match the filter and that the cursor's heads don't reach, in log order. */
async function* followEntries(
  log: FollowSource,
  opts: FollowOptions,
  filter: EntryFilter,
  cursor: Cursor,
): AsyncGenerator<FollowItem> {
  let heads = cursor.heads;
  for (;;) {
    if (opts.signal?.aborted) return;
    await log.refresh();
    // One replay's state and links: they are assigned together, so read them at once.
    const { state, graph, replays } = log;
    const seen = reach(graph.next, heads);
    for (const e of state.entries) {
      if (seen.has(e.hash) || !entryMatches(state, e, filter)) continue;
      heads = advance(graph.next, heads, seen, e.hash).heads;
      yield { entry: entryView(e), cursor: encodeCursor({ heads, given: cursor.given }) };
      if (opts.signal?.aborted) return;
    }
    if (opts.wait === false) return;
    if (!(await log.changed(replays, opts.signal))) return;
  }
}

/**
 * The entries of the items in `me`'s Needs You that the cursor doesn't hold, in log order. The
 * cursor keeps the items it returned while they stay open, so an item is returned once, and again
 * only when it comes back with a new key (a task after a failure, a release or a send-back).
 */
async function* followNeeds(
  log: FollowSource,
  me: Key,
  opts: FollowOptions,
  fields: EntryFilter,
  parts: readonly NeedsPart[],
  cursor: Cursor,
  clock: () => number,
): AsyncGenerator<FollowItem> {
  const given = new Set(cursor.given);
  for (;;) {
    if (opts.signal?.aborted) return;
    await log.refresh();
    const { state, replays } = log;
    const now = clock();
    const open = openItemKeys(state);
    for (const k of given) if (!open.has(k)) given.delete(k);
    for (const item of needsItems(state, me, now, parts)) {
      if (given.has(item.key) || !entryMatches(state, item.entry, fields)) continue;
      given.add(item.key);
      yield { entry: entryView(item.entry), cursor: encodeCursor({ heads: cursor.heads, given: [...given] }) };
      if (opts.signal?.aborted) return;
    }
    if (opts.wait === false) return;
    // A task can come into Needs You without an entry, when another member's lease lapses.
    const lapse = parts.includes('tasks') ? nextLapse(state, me, now) : null;
    if (!(await changedOrLapsed(log, replays, opts.signal, lapse === null ? null : lapse - now + 1))) return;
  }
}

/**
 * Wait for a replay after `after`, or for `ms` to pass. Resolves false when the log closes or the
 * signal aborts first.
 */
async function changedOrLapsed(
  log: FollowSource,
  after: number,
  signal: AbortSignal | undefined,
  ms: number | null,
): Promise<boolean> {
  if (ms === null || signal?.aborted) return log.changed(after, signal);
  const ac = new AbortController();
  let lapsed = false;
  const timer = setTimeout(
    () => {
      lapsed = true;
      ac.abort();
    },
    Math.min(Math.max(ms, 0), MAX_LAPSE_WAIT_MS),
  );
  const stop = () => ac.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return (await log.changed(after, ac.signal)) || (lapsed && !signal?.aborted);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
