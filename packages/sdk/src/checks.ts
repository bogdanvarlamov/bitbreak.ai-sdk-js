// Task checks: tests a delivery must pass before it can be accepted. The judge's node runs them
// before any verdict, automatic or by hand, and records their results in the verdict.

/** The checks a task names. Text checks fail on binary output. */
export interface ChecksSpec {
  min_chars?: number;
  max_chars?: number;
  contains?: string | string[];
  regex?: string;
  json?: boolean;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
  /** False for checks that inform without blocking acceptance. */
  blocking?: boolean;
}

/** A delivery's result as the checks see it. */
export interface CheckInput {
  /** The result could be fetched. */
  retrievable: boolean;
  /** Why it couldn't, when it couldn't. */
  error?: string;
  /** The output as text, or null for binary output. */
  text: string | null;
  /** Output size in bytes. */
  bytes: number;
  contentType: string;
  /** `length` means a model stopped at its token limit. */
  finishReason?: string | null;
}

const KNOWN = new Set(['min_chars', 'max_chars', 'contains', 'regex', 'json']);

/** The reason a checks spec is malformed, or null when it is valid. */
export function validateChecksSpec(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return 'checks must be an object';
  const s = spec as Record<string, unknown>;
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) return `unknown check "${k}"`;
  for (const k of ['min_chars', 'max_chars'] as const) {
    if (s[k] !== undefined && !(Number.isInteger(s[k]) && (s[k] as number) >= 0)) return `${k} must be a whole number`;
  }
  if (s.contains !== undefined) {
    const list = Array.isArray(s.contains) ? s.contains : [s.contains];
    if (!list.every((x) => typeof x === 'string' && x.length > 0)) return 'contains must be text or a list of text';
  }
  if (s.regex !== undefined) {
    if (typeof s.regex !== 'string') return 'regex must be text';
    try {
      new RegExp(s.regex, 'm');
    } catch (err: any) {
      return `regex does not compile: ${err.message}`;
    }
  }
  if (s.json !== undefined && typeof s.json !== 'boolean') return 'json must be true or false';
  return null;
}

/** Run the basic checks every delivery must pass, then the task's own checks. */
export function runChecks(input: CheckInput, spec: ChecksSpec = {}): Check[] {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string, blocking = true) =>
    checks.push({ name, ok, detail, blocking });

  add('result_retrievable', input.retrievable, input.error);
  add('output_present', input.retrievable && input.bytes > 0, `${input.bytes} bytes (${input.contentType})`);
  const truncated = input.finishReason === 'length';
  add('not_truncated', !truncated, truncated ? 'the model stopped at its token limit' : undefined);

  const text = input.text;
  const textOnly = (name: string) => {
    if (text === null) add(name, false, `can't check ${input.contentType} output against a text rule`);
    return text !== null;
  };
  const t = text ?? '';
  if (spec.min_chars !== undefined && textOnly('min_chars'))
    add('min_chars', t.length >= spec.min_chars, `${t.length} characters, at least ${spec.min_chars}`);
  if (spec.max_chars !== undefined && textOnly('max_chars'))
    add('max_chars', t.length <= spec.max_chars, `${t.length} characters, at most ${spec.max_chars}`);
  for (const needle of spec.contains === undefined ? [] : ([] as string[]).concat(spec.contains)) {
    if (textOnly(`contains:${needle}`)) add(`contains:${needle}`, t.includes(needle));
  }
  if (spec.regex !== undefined && textOnly(`regex:${spec.regex}`)) {
    let ok = false;
    let detail: string | undefined;
    try {
      ok = new RegExp(spec.regex, 'm').test(t);
    } catch (err: any) {
      detail = `regex does not compile: ${err.message}`;
    }
    add(`regex:${spec.regex}`, ok, detail);
  }
  if (spec.json && textOnly('json')) {
    try {
      JSON.parse(t);
      add('json', true);
    } catch (err: any) {
      add('json', false, err.message);
    }
  }
  return checks;
}

/** True when every blocking check passed. */
export function checksPass(checks: Check[]): boolean {
  return checks.every((c) => c.ok || c.blocking === false);
}

/** The failed blocking checks, as one line for a verdict's note. */
export function failedChecks(checks: Check[]): string {
  return checks
    .filter((c) => !c.ok && c.blocking !== false)
    .map((c) => (c.detail ? `${c.name} (${c.detail})` : c.name))
    .join('; ');
}
