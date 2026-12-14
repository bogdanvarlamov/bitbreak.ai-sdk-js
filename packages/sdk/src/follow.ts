// The follow feed. A cursor is the set of log heads a caller has been given, written as an opaque
// string. Following returns, in log order, the valid entries those heads don't reach through their
// `next` links, that match the filter, and then waits for more. An entry that arrives late is still
// returned, even when it sorts before entries the caller has seen, because the cursor names what the
// caller saw rather than a place in the order (15.4). An entry the feed returned can later become
// invalid, when a late entry changes what came before it; callers that need certainty read the views.
import { isHash, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import type { LogGraph } from './log.js';
import { entryMatches, entryView, toFilter, type EntryFilter, type EntryView, type NamedFilter } from './reader.js';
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
  /** Resuming from this cursor returns the entries after this one. */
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

export function encodeCursor(heads: Hash[]): string {
  return Buffer.from(JSON.stringify([...heads].sort()), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Hash[] {
  if (cursor === undefined || cursor === '') return [];
  try {
    const heads = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (Array.isArray(heads) && heads.every(isHash)) return heads;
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

/** The heads after the caller has also seen `hash`, which `heads` don't reach. */
export function advance(next: Map<Hash, Hash[]>, heads: Hash[], hash: Hash): Hash[] {
  const past = reach(next, [hash]);
  return [...heads.filter((h) => !past.has(h)), hash];
}

/** Follow a log's valid entries for the member `me`, from a cursor, with a filter. */
export async function* follow(log: FollowSource, me: Key, opts: FollowOptions = {}): AsyncGenerator<FollowItem> {
  const filter = toFilter(opts.filter);
  let heads = decodeCursor(opts.cursor);
  for (;;) {
    if (opts.signal?.aborted) return;
    await log.refresh();
    // One replay's state and links: they are assigned together, so read them at once.
    const { state, graph, replays } = log;
    const seen = reach(graph.next, heads);
    for (const e of state.entries) {
      if (seen.has(e.hash) || !entryMatches(state, e, filter, me)) continue;
      heads = advance(graph.next, heads, e.hash);
      yield { entry: entryView(e), cursor: encodeCursor(heads) };
      if (opts.signal?.aborted) return;
    }
    if (opts.wait === false) return;
    if (!(await log.changed(replays, opts.signal))) return;
  }
}
