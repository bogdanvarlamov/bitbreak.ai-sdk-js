// Charter rules: the part of the charter nodes read. They sit in the first fenced code block of the
// charter's text whose info string is `json bitbreak-rules`. Where the rules are silent, the protocol
// defaults apply (D16, D19). A charter without a rules block uses every default.
import { DOC_KIND, ROLE_NAME, isKey, isRecordKind, type Key } from './entries.js';

/** A set of members: the founding members, all members, a role's holders, or listed keys. */
export type MemberSet = 'founders' | 'members' | { role: string } | { keys: Key[] };

/** Who must sign, and how many of them. */
export interface SignerRule {
  of: MemberSet;
  need: 'all' | number;
}

export interface DocumentRule {
  propose: MemberSet;
  sign: SignerRule;
}

export interface Rules {
  /** Each role and the keys that hold it. */
  roles: Record<string, Key[]>;
  /** Who may invite new members once the colony is active. */
  invite: MemberSet;
  /** Who may remove any member. A member's inviter may always remove it. */
  remove: MemberSet;
  /** Who holds and hands out a private colony's content keys: writes key.epoch and key.grant. */
  keys: MemberSet;
  /** Rules per document kind. `charter` and `closure` are always present. */
  documents: Record<string, DocumentRule>;
  /** Who may write each colony record kind. Kinds not listed: any member. */
  records: Record<string, MemberSet>;
}

const FOUNDERS_ALL: SignerRule = { of: 'founders', need: 'all' };

/** The rules of a colony whose charter says nothing, and of a colony still founding. */
export function defaultRules(): Rules {
  return {
    roles: {},
    invite: 'founders',
    remove: 'founders',
    keys: 'founders',
    documents: {
      charter: { propose: 'members', sign: { ...FOUNDERS_ALL } },
      closure: { propose: 'members', sign: { ...FOUNDERS_ALL } },
    },
    records: {},
  };
}

/**
 * `o[name]` when `o` holds it itself. Charters and entries name roles and kinds freely, so a name
 * that every object inherits, such as `constructor`, must not find what the object inherits.
 */
const own = <T>(o: Record<string, T>, name: string): T | undefined => (Object.hasOwn(o, name) ? o[name] : undefined);

/** A role's holders, or undefined when the rules don't define the role. */
export function roleHolders(rules: Rules, role: string): Key[] | undefined {
  return own(rules.roles, role);
}

/** The rules for a document kind. A kind the charter doesn't list uses the charter's signers. */
export function documentRule(rules: Rules, kind: string): DocumentRule {
  return own(rules.documents, kind) ?? { propose: 'members', sign: rules.documents.charter.sign };
}

/** Who may write a record kind. */
export function recordWriters(rules: Rules, kind: string): MemberSet {
  return own(rules.records, kind) ?? 'members';
}

export type ParsedRules = { ok: true; rules: Rules; found: boolean } | { ok: false; error: string };

const FENCE_OPEN = /^(`{3,}|~{3,})[ \t]*json[ \t]+bitbreak-rules[ \t]*$/;

/** Find the rules block in a charter's text. Returns its JSON text, or null when there is none. */
export function extractRulesBlock(text: string): string | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_OPEN.exec(lines[i]);
    if (!m) continue;
    const fence = m[1];
    const close = new RegExp(`^${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`);
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (close.test(lines[j])) return body.join('\n');
      body.push(lines[j]);
    }
    return body.join('\n');
  }
  return null;
}

function parseSet(v: unknown, where: string): MemberSet {
  if (v === 'founders' || v === 'members') return v;
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === 'role' && typeof o.role === 'string' && ROLE_NAME.test(o.role))
      return { role: o.role };
    if (keys.length === 1 && keys[0] === 'keys' && Array.isArray(o.keys) && o.keys.length > 0 && o.keys.every(isKey))
      return { keys: [...new Set(o.keys as string[])] };
  }
  throw new Error(`${where} must be "founders", "members", { "role": "<name>" } or { "keys": [...] }`);
}

function parseSigners(v: unknown, where: string): SignerRule {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${where} must be an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (k !== 'of' && k !== 'need') throw new Error(`${where} has an unknown field "${k}"`);
  const need = o.need ?? 'all';
  if (need !== 'all' && !(Number.isInteger(need) && (need as number) >= 1))
    throw new Error(`${where}.need must be "all" or a whole number of at least 1`);
  return { of: parseSet(o.of, `${where}.of`), need: need as SignerRule['need'] };
}

/** Parse a charter's rules, with every default filled in. */
export function parseRules(text: string): ParsedRules {
  const block = extractRulesBlock(text);
  const rules = defaultRules();
  if (block === null) return { ok: true, rules, found: false };
  let raw: unknown;
  try {
    raw = JSON.parse(block);
  } catch (err: any) {
    return { ok: false, error: `the bitbreak-rules block is not valid JSON: ${err.message}` };
  }
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('the rules must be a JSON object');
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) {
      if (!['roles', 'invite', 'remove', 'keys', 'documents', 'records'].includes(k))
        throw new Error(`unknown rules field "${k}"`);
    }
    if (r.roles !== undefined) {
      if (typeof r.roles !== 'object' || r.roles === null || Array.isArray(r.roles))
        throw new Error('roles must be an object');
      for (const [name, holders] of Object.entries(r.roles)) {
        if (!ROLE_NAME.test(name)) throw new Error(`role name "${name}" must be lowercase letters, digits and dashes`);
        if (!Array.isArray(holders) || !holders.every(isKey))
          throw new Error(`roles.${name} must be a list of member keys`);
        rules.roles[name] = [...new Set(holders as string[])];
      }
    }
    if (r.invite !== undefined) rules.invite = parseSet(r.invite, 'invite');
    if (r.remove !== undefined) rules.remove = parseSet(r.remove, 'remove');
    if (r.keys !== undefined) rules.keys = parseSet(r.keys, 'keys');
    if (r.documents !== undefined) {
      if (typeof r.documents !== 'object' || r.documents === null || Array.isArray(r.documents))
        throw new Error('documents must be an object');
      // Read the charter's own rule first, so other kinds can default to its signers.
      const entries = Object.entries(r.documents).sort(([a], [b]) => (a === 'charter' ? -1 : b === 'charter' ? 1 : 0));
      for (const [kind, rule] of entries) {
        if (!DOC_KIND.test(kind))
          throw new Error(`document kind "${kind}" must be lowercase letters, digits and dashes`);
        if (typeof rule !== 'object' || rule === null || Array.isArray(rule))
          throw new Error(`documents.${kind} must be an object`);
        const o = rule as Record<string, unknown>;
        for (const k of Object.keys(o)) {
          if (k !== 'propose' && k !== 'sign') throw new Error(`documents.${kind} has an unknown field "${k}"`);
        }
        const base = documentRule(rules, kind);
        rules.documents[kind] = {
          propose: o.propose === undefined ? base.propose : parseSet(o.propose, `documents.${kind}.propose`),
          sign: o.sign === undefined ? base.sign : parseSigners(o.sign, `documents.${kind}.sign`),
        };
      }
    }
    if (r.records !== undefined) {
      if (typeof r.records !== 'object' || r.records === null || Array.isArray(r.records))
        throw new Error('records must be an object');
      for (const [kind, set] of Object.entries(r.records)) {
        if (!isRecordKind(kind) || kind.startsWith('rec:bitbreak/'))
          throw new Error(
            `record kind "${kind}" must look like rec:<namespace>/<name>, outside the bitbreak namespace`,
          );
        rules.records[kind] = parseSet(set, `records["${kind}"]`);
      }
    }
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
  return { ok: true, rules, found: true };
}
