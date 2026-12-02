// Built-in handlers: openaiChat against a local fake OpenAI server, command with Node and Python
// scripts, and http against a local server. Includes binary output larger than the inline limit.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { command, http as httpHandler, openaiChat, type HandlerContext, type Task } from '../src/index.js';
import { resolveBaseUrl } from '../src/handlers/openai.js';
import { startNode, stopAll, tmpDir } from './helpers.js';

const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 't1',
  worker_type: 'generic',
  payload: { topic: 'autumn' },
  instructions: 'write a haiku',
  requester_id: null,
  plan_id: null,
  wave: null,
  needs: [],
  group: 'g',
  ...extra,
});
const ctx = (signal = new AbortController().signal): HandlerContext => ({
  inputs: {},
  signal,
  workerId: 'w',
  log: { info() {}, warn() {}, error() {} },
});

/** A PNG-shaped payload bigger than the 32 KiB inline limit. */
const bigPng = () => {
  const b = Buffer.alloc(40000, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  return b;
};

describe('openaiChat', () => {
  let server: http.Server;
  let base = '';
  const requests: any[] = [];
  // Scripted replies, consumed in order.
  type Reply = (body: any) => { status?: number; json?: any; hang?: boolean };
  const okReply: Reply = () => ({ json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] } });
  let replies: Reply[] = [];
  before(async () => {
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => {
        const body = JSON.parse(data || '{}');
        requests.push({ headers: req.headers, body });
        const r = (replies.shift() || okReply)(body);
        if (r.hang) return;
        res.writeHead(r.status || 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.json ?? {}));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  test('a normal answer, with the system prompt and auth header', async () => {
    replies = [
      () => ({
        json: { choices: [{ message: { content: 'leaves fall' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } },
      }),
    ];
    const h = openaiChat({ baseUrl: base, apiKey: 'k', model: 'm', system: 'You write haiku.' });
    const r = await h(task(), ctx());
    assert.equal(r.output, 'leaves fall');
    assert.equal(r.finishReason, 'stop');
    const last = requests.at(-1);
    assert.equal(last.headers.authorization, 'Bearer k');
    assert.equal(last.body.messages[0].content, 'You write haiku.');
    assert.match(last.body.messages[1].content, /write a haiku/);
  });

  test('empty content with finish_reason=length retries once with a bigger budget', async () => {
    replies = [
      () => ({ json: { choices: [{ message: { content: '' }, finish_reason: 'length' }] } }),
      (body) => ({ json: { choices: [{ message: { content: `budget ${body.max_tokens}` }, finish_reason: 'stop' }] } }),
    ];
    const r = await openaiChat({ baseUrl: base, apiKey: 'k', maxTokens: 128 })(task(), ctx());
    assert.equal(r.output, 'budget 4096');
  });

  test('reasoning-only answers fail', async () => {
    replies = [
      () => ({ json: { choices: [{ message: { content: '', reasoning_content: 'hmm' }, finish_reason: 'stop' }] } }),
    ];
    await assert.rejects(openaiChat({ baseUrl: base, apiKey: 'k' })(task(), ctx()), /only reasoning content/);
  });

  test('HTTP errors name the endpoint and model', async () => {
    replies = [() => ({ status: 404, json: { error: 'model not found' } })];
    await assert.rejects(
      openaiChat({ baseUrl: base, apiKey: 'k', model: 'nope' })(task(), ctx()),
      /404 .*model="nope"/,
    );
  });

  test('a bad base URL is rejected up front', () => {
    assert.throws(() => resolveBaseUrl('localhost:8888/v1'), /empty host|valid absolute URL/);
    assert.throws(() => resolveBaseUrl('172.16.0.5:8888/v1'), /valid absolute URL|empty host/);
    assert.equal(resolveBaseUrl('http://host:1/v1/'), 'http://host:1/v1');
  });

  test('aborting the signal stops a hung request', async () => {
    replies = [() => ({ hang: true })];
    const ac = new AbortController();
    const p = openaiChat({ baseUrl: base, apiKey: 'k' })(task(), ctx(ac.signal));
    setTimeout(() => ac.abort(new Error('lease lost')), 200);
    await assert.rejects(p, /lease lost|aborted/);
  });

  test('live endpoint (opt-in: npm run test:live)', { skip: process.env.BITBREAK_LIVE_TEST !== '1' }, async () => {
    const r = await openaiChat({ maxTokens: 4096 })(task({ instructions: 'Reply with the single word: pong' }), ctx());
    assert.ok(String(r.output).length > 0);
  });
});

describe('command', () => {
  let dir = '';
  before(async () => {
    dir = await tmpDir('cmd');
    fs.writeFileSync(
      path.join(dir, 'echo.mjs'),
      `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {task}=JSON.parse(s);process.stdout.write('topic='+task.payload.topic)})`,
    );
    fs.writeFileSync(path.join(dir, 'fail.mjs'), `process.stderr.write('model server down');process.exit(3)`);
    fs.writeFileSync(
      path.join(dir, 'png.py'),
      [
        'import sys, json, base64',
        'json.load(sys.stdin)',
        `data = bytes([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]) + bytes([7]) * 39992`,
        `print(json.dumps({"output_base64": base64.b64encode(data).decode(), "contentType": "image/png", "meta": {"by": "python"}}))`,
      ].join('\n'),
    );
  });

  test('raw stdout is the output; the task arrives on stdin', async () => {
    const r = await command({ cmd: process.execPath, args: [path.join(dir, 'echo.mjs')] })(task(), ctx());
    assert.equal(r.output, 'topic=autumn');
  });

  test('a non-zero exit fails with the end of stderr', async () => {
    await assert.rejects(
      command({ cmd: process.execPath, args: [path.join(dir, 'fail.mjs')] })(task(), ctx()),
      /code 3: model server down/,
    );
  });

  const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);
  test(
    'a Python script returns a PNG over the inline limit through a real node',
    { skip: !python && 'python not found', timeout: 60000 },
    async () => {
      const n = await startNode('cmd-node');
      try {
        n.work({
          types: ['image'],
          handler: command({ cmd: python!, args: [path.join(dir, 'png.py')], format: 'json' }),
        });
        const r = await n.run({ task_id: 'img', worker_type: 'image', payload: {} }, { timeoutMs: 30000 });
        assert.equal(r.contentType, 'image/png');
        assert.equal(r.bytes.length, 40000);
        assert.equal(r.text, null);
        assert.equal(n.task('img')!.delivery!.method, 'ipfs');
        assert.deepEqual(r.record.meta, { by: 'python' });
      } finally {
        await stopAll(n);
      }
    },
  );
});

describe('http', () => {
  let server: http.Server;
  let base = '';
  before(async () => {
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => {
        const { task: t } = JSON.parse(data);
        if (req.url === '/text') {
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
          res.end(`# ${t.payload.topic}`);
        } else if (req.url === '/png') {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(bigPng());
        } else {
          res.writeHead(500);
          res.end('boom');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  test('text responses keep their content type', async () => {
    const r = await httpHandler({ url: `${base}/text` })(task(), ctx());
    assert.equal(r.output, '# autumn');
    assert.equal(r.contentType, 'text/markdown');
  });

  test('a 500 fails the task', async () => {
    await assert.rejects(httpHandler({ url: `${base}/err` })(task(), ctx()), /HTTP 500: boom/);
  });

  test('a binary response over the inline limit is delivered through a real node', { timeout: 60000 }, async () => {
    const n = await startNode('http-node');
    try {
      n.work({ types: ['image'], handler: httpHandler({ url: `${base}/png` }) });
      const r = await n.run({ task_id: 'png', worker_type: 'image', payload: {} }, { timeoutMs: 30000 });
      assert.equal(r.contentType, 'image/png');
      assert.deepEqual(Buffer.from(r.bytes), bigPng());
      assert.equal(n.task('png')!.delivery!.method, 'ipfs');
    } finally {
      await stopAll(n);
    }
  });
});
