import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ONTOLOGY_SHA256,
  PROTOCOL,
  SDK_VERSION,
  buildEnvelope,
  checksPass,
  decodeEntry,
  defaultRules,
  documentRule,
  extractRulesBlock,
  ontologyHash,
  ontologyText,
  parseRules,
  roleHolders,
  runChecks,
  validateChecksSpec,
  versionLine,
} from '../src/index.js';
import { K, rulesCharter } from './colony.js';

describe('versions and the ontology', () => {
  test('the protocol is on the 0.4 version line; the SDK version is set by the release commit', () => {
    assert.equal(versionLine(PROTOCOL), '0.4');
    assert.equal(versionLine(SDK_VERSION), '0.3');
  });

  test('the bundled ontology matches its recorded hash and is version 0.4', () => {
    assert.equal(ontologyHash(), ONTOLOGY_SHA256);
    assert.match(ontologyText(), /\*\*Version:\*\* 0\.4/);
  });
});

describe('entries', () => {
  const ok = (p: unknown) => decodeEntry(p).ok;
  const rule = (p: unknown) => {
    const d = decodeEntry(p);
    return d.ok ? null : d.rule;
  };
  const base = { v: 1, ts: 1, refs: {} };

  test('every protocol kind has a schema, and unknown kinds are invalid', () => {
    assert.equal(rule({ ...base, kind: 'task.teleport', body: {} }), 'schema:unknown-kind');
    assert.equal(rule({ ...base, kind: 'genesis', body: { name: 'x' } }), 'schema:protocol');
    const invite = { as: 'member', ticket: 'A'.repeat(43), uses: 1, expires: 1, approval: 'manual' };
    assert.equal(ok({ ...base, kind: 'member.invite', body: invite }), true);
    assert.equal(rule({ ...base, kind: 'member.invite', body: { ...invite, as: 'boss' } }), 'schema:as');
    assert.equal(rule({ ...base, kind: 'member.invite', body: { ...invite, ticket: 'short' } }), 'schema:ticket');
    assert.equal(rule({ ...base, kind: 'member.invite', body: { ...invite, uses: 1001 } }), 'schema:uses');
    assert.equal(rule({ ...base, kind: 'member.invite', body: { ...invite, approval: 'maybe' } }), 'schema:approval');
    assert.equal(rule({ ...base, kind: 'member.invite', body: { ...invite, role: 'Lead' } }), 'schema:role');
    const admit = { key: K[1], peer: '12D3KooWpeer', enc: 'A'.repeat(43) };
    assert.equal(rule({ ...base, kind: 'member.admit', refs: { invitation: 'hash000001' }, body: admit }), null);
    assert.equal(
      rule({ ...base, kind: 'member.admit', refs: { invitation: 'hash000001' }, body: { ...admit, enc: 'x' } }),
      'schema:enc',
    );
    assert.equal(rule({ ...base, kind: 'member.remove', body: { key: 'nope' } }), 'schema:key');
    assert.equal(
      rule({ ...base, kind: 'member.join', refs: { invitation: 'hash000001' }, body: {} }),
      'schema:unexpected-ref:invitation',
    );
  });

  test('references are checked by name and shape', () => {
    assert.equal(rule({ ...base, kind: 'task.claim', body: { lease_ms: 60000 } }), 'schema:missing-ref:task');
    assert.equal(
      rule({ ...base, kind: 'task.claim', refs: { task: 'x' }, body: { lease_ms: 60000 } }),
      'schema:ref:task',
    );
    assert.equal(
      rule({
        ...base,
        kind: 'task.claim',
        refs: { task: 'hash000001', extra: 'hash000002' },
        body: { lease_ms: 60000 },
      }),
      'schema:unexpected-ref:extra',
    );
    for (const name of ['constructor', 'toString'])
      assert.equal(
        rule({ ...base, kind: 'task.claim', refs: { task: 'hash000001', [name]: 'x' }, body: { lease_ms: 60000 } }),
        `schema:unexpected-ref:${name}`,
        'a name every object inherits is no reference of the kind',
      );
  });

  test('a task post needs its charter version, a label and attempts', () => {
    const post = { ...base, kind: 'task.post', under: null, body: { label: 'a', instructions: '', attempts: 3 } };
    assert.equal(ok(post), true);
    assert.equal(rule({ ...post, under: undefined }), 'schema:under');
    assert.equal(rule({ ...post, body: { ...post.body, attempts: 0 } }), 'schema:attempts');
    assert.equal(rule({ ...post, body: { ...post.body, label: 'two\nlines' } }), 'schema:label');
    assert.equal(rule({ ...post, body: { ...post.body, checks: { maxchars: 3 } } }), 'schema:checks');
    assert.equal(rule({ ...post, to: 'role:Bad Name' }), 'schema:to');
  });

  test('record kinds are namespaced, and the bitbreak namespace is reserved', () => {
    assert.equal(ok({ ...base, kind: 'rec:books/progress', body: { pages: 3 } }), true);
    assert.equal(rule({ ...base, kind: 'rec:bitbreak/other', body: {} }), 'schema:reserved-namespace');
    assert.equal(rule({ ...base, kind: 'books/progress', body: {} }), 'schema:unknown-kind');
  });

  test('buildEnvelope applies the same checks', () => {
    assert.throws(() => buildEnvelope('task.claim', {}, { lease_ms: 60000 }), /schema:missing-ref:task/);
    const env = buildEnvelope('task.post', {}, { label: 'a', instructions: 'go', attempts: 1 }, { under: null });
    assert.equal(env.under, null);
  });
});

describe('charter rules', () => {
  test('a charter without a rules block uses the defaults', () => {
    const r = parseRules('# Charter\n');
    assert.ok(r.ok);
    assert.deepEqual(r.rules, defaultRules());
    assert.equal(r.found, false);
  });

  test('the first json bitbreak-rules block is read, with defaults for what it leaves out', () => {
    const r = parseRules(
      rulesCharter({ roles: { lead: [K[1]] }, documents: { charter: { sign: { of: 'members', need: 2 } } } }),
    );
    assert.ok(r.ok);
    assert.deepEqual(r.rules.roles, { lead: [K[1]] });
    assert.deepEqual(r.rules.documents.charter.sign, { of: 'members', need: 2 });
    assert.deepEqual(r.rules.documents.closure.sign, { of: 'founders', need: 'all' });
    assert.deepEqual(documentRule(r.rules, 'playbook').sign, { of: 'members', need: 2 });
    assert.equal(r.rules.invite, 'founders');
  });

  test('names that every object inherits, such as constructor, are ordinary role and kind names', () => {
    const defaults = defaultRules();
    assert.equal(roleHolders(defaults, 'constructor'), undefined);
    assert.deepEqual(documentRule(defaults, 'constructor'), {
      propose: 'members',
      sign: { of: 'founders', need: 'all' },
    });
    const r = parseRules(
      rulesCharter({ roles: { constructor: [K[1]] }, documents: { constructor: { propose: 'founders' } } }),
    );
    assert.ok(r.ok);
    assert.deepEqual(roleHolders(r.rules, 'constructor'), [K[1]]);
    assert.deepEqual(documentRule(r.rules, 'constructor'), {
      propose: 'founders',
      sign: { of: 'founders', need: 'all' },
    });
  });

  test('unknown fields, bad sets and bad JSON are refused', () => {
    assert.equal(parseRules(rulesCharter({ voting: true })).ok, false);
    assert.equal(parseRules(rulesCharter({ invite: 'everyone' })).ok, false);
    assert.equal(parseRules(rulesCharter({ documents: { charter: { sign: { of: 'members', need: 0 } } } })).ok, false);
    assert.equal(parseRules('```json bitbreak-rules\n{ nope\n```').ok, false);
  });

  test('fences longer than three characters, and tildes, are recognized', () => {
    assert.equal(extractRulesBlock('````json bitbreak-rules\n{}\n````\n'), '{}');
    assert.equal(extractRulesBlock('~~~ json bitbreak-rules\n{"invite":"members"}\n~~~'), '{"invite":"members"}');
    assert.equal(extractRulesBlock('```json\n{}\n```'), null);
  });
});

describe('checks', () => {
  const text = (t: string) => ({ retrievable: true, text: t, bytes: Buffer.byteLength(t), contentType: 'text/plain' });

  test('basic checks fail empty, missing and cut-off results', () => {
    assert.equal(checksPass(runChecks(text('ok'))), true);
    assert.equal(checksPass(runChecks(text(''))), false);
    assert.equal(checksPass(runChecks({ ...text('x'), retrievable: false, error: 'gone' })), false);
    assert.equal(checksPass(runChecks({ ...text('x'), finishReason: 'length' })), false);
  });

  test("the task's own checks", () => {
    const spec = { min_chars: 3, max_chars: 10, contains: ['moon'], regex: '^the', json: false };
    assert.equal(checksPass(runChecks(text('the moon'), spec)), true);
    assert.equal(checksPass(runChecks(text('a moon'), spec)), false);
    assert.equal(checksPass(runChecks(text('{"a":1}'), { json: true })), true);
    assert.equal(
      checksPass(runChecks({ retrievable: true, text: null, bytes: 4, contentType: 'image/png' }, { min_chars: 1 })),
      false,
    );
  });

  test('malformed specs are reported', () => {
    assert.equal(validateChecksSpec({ min_chars: 1 }), null);
    assert.match(validateChecksSpec({ regex: '(' }) ?? '', /regex/);
    assert.match(validateChecksSpec({ size: 1 }) ?? '', /unknown check/);
  });
});
