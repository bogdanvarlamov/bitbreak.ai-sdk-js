// Built-in handlers: openaiChat against a local fake OpenAI server, command with Node and Python
// scripts, http against a local server, and mock. Binary output larger than the inline limit goes
// through a real node, whose worker runtime runs the handler and whose judge runtime accepts it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  acceptIfChecksPass,
  command,
  http as httpHandler,
  mock,
  openaiChat,
  type AcceptedResult,
  type Handler,
  type HandlerContext,
  type Task,
} from '../src/index.js';
import { resolveBaseUrl } from '../src/handlers/openai.js';
import { key, tmpDir } from './colony.js';
import { startNode, stopNodes, until } from './peers.js';

const task = (extra: Partial<Task> = {}): Task => ({
  id: 'zdpuTaskHaiku',
  label: 'haiku',
  poster: key(1),
  worker_type: 'writer',
  to: null,
  instructions: 'write a haiku',
  data: { topic: 'autumn' },
  inputs: [],
  plan: null,
  attempt: 1,
  attempts: 3,
  last_reason: null,
  ...extra,
});

const ctx = (extra: Partial<HandlerContext> = {}): HandlerContext => ({
  inputs: {},
  signal: new AbortController().signal,
  log: { info() {}, warn() {}, error() {} },
  member: key(2),
  ...extra,
});

/** An input's accepted result, as the worker runtime gives it to a handler. */
const input = (label: string, text: string): AcceptedResult => ({
  task: `zdpuTask${label}`,
  label,
  delivery: `zdpuDelivery${label}`,
  result: 'bafyResultRecord',
  contentType: 'text/plain',
  bytes: new TextEncoder().encode(text),
  text,
  record: { task: `zdpuTask${label}`, label, worker: key(2), worker_type: 'writer', completed_at: 0 },
});

/** A PNG-shaped output bigger than the 32 KiB inline limit. */
const bigPng = () => {
  const b = Buffer.alloc(40000, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  return b;
};

/**
 * Run a handler through a real node: the node serves `image`, posts an image task, accepts what
 * passes the checks, and returns the accepted result and the task.
 */
async function throughNode(name: string, handler: Handler) {
  const n = await startNode(name);
  try {
    n.work({ types: ['image'], handler });
    n.judgeWith({ types: ['image'], accept: acceptIfChecksPass });
    await n.found({ name, private: true });
    const id = await n.post({ label: 'img', worker_type: 'image', instructions: 'Make an image' });
    await until(async () => (await n.task(id))?.state === 'accepted', 30000, 'the node to accept the image');
    return { result: await n.result(id), view: (await n.task(id))! };
  } finally {
    await stopNodes(n);
  }
}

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
    assert.equal(r.model, 'm');
    assert.deepEqual(r.usage, { total_tokens: 5 });
    const last = requests.at(-1);
    assert.equal(last.headers.authorization, 'Bearer k');
    assert.equal(last.body.messages[0].content, 'You write haiku.');
    assert.match(last.body.messages[1].content, /write a haiku/);
  });

  test('the prompt carries the task, its data, the last reason and the inputs by label', async () => {
    replies = [okReply];
    const inputs = { zdpuTaskoutline: input('outline', 'leaves, wind, cold') };
    await openaiChat({ baseUrl: base, apiKey: 'k' })(task({ last_reason: 'too many syllables' }), ctx({ inputs }));
    const user: string = requests.at(-1).body.messages[1].content;
    assert.match(user, /^Task: haiku$/m);
    assert.match(user, /^Type: writer$/m);
    assert.match(user, /^Data: \{"topic":"autumn"\}$/m);
    assert.match(user, /sent back or failed because: too many syllables/);
    assert.match(user, /Input from task outline:\nleaves, wind, cold/);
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

  test('aborting the signal stops a hung request with its reason', async () => {
    replies = [() => ({ hang: true })];
    const ac = new AbortController();
    const p = openaiChat({ baseUrl: base, apiKey: 'k' })(task(), ctx({ signal: ac.signal }));
    setTimeout(() => ac.abort(new Error('the task is withdrawn')), 200);
    await assert.rejects(p, /the task is withdrawn/);
  });

  test('live endpoint (opt-in: npm run test:live)', { skip: process.env.BITBREAK_LIVE_TEST !== '1' }, async () => {
    const r = await openaiChat({ maxTokens: 4096 })(task({ instructions: 'Reply with the single word: pong' }), ctx());
    assert.ok(String(r.output).length > 0);
  });
});

describe('command', () => {
  const dir = tmpDir('cmd');
  const script = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, name), body);
    return path.join(dir, name);
  };
  const stdin = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {task,inputs}=JSON.parse(s);`;
  const echo = script('echo.mjs', `${stdin}process.stdout.write('topic='+task.data.topic)})`);
  const context = script(
    'context.mjs',
    `${stdin}process.stdout.write(JSON.stringify({output:[task.last_reason,...Object.values(inputs).map(i=>i.label+':'+i.text)].join('|'),meta:{attempt:task.attempt}}))})`,
  );
  const failing = script('fail.mjs', `process.stderr.write('model server down');process.exit(3)`);
  const slow = script('slow.mjs', `setTimeout(()=>process.stdout.write('late'),60000)`);
  const png = script(
    'png.py',
    [
      'import sys, json, base64',
      'json.load(sys.stdin)',
      `data = bytes([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]) + bytes([7]) * 39992`,
      `print(json.dumps({"output_base64": base64.b64encode(data).decode(), "contentType": "image/png", "meta": {"by": "python"}}))`,
    ].join('\n'),
  );

  test('raw stdout is the output; the task arrives on stdin', async () => {
    const r = await command({ cmd: process.execPath, args: [echo] })(task(), ctx());
    assert.equal(r.output, 'topic=autumn');
    assert.equal(r.contentType, 'text/plain');
  });

  test('the last reason and the inputs arrive on stdin, and json output carries meta', async () => {
    const inputs = { zdpuTaskoutline: input('outline', 'leaves, wind, cold') };
    const r = await command({ cmd: process.execPath, args: [context], format: 'json' })(
      task({ last_reason: 'too long', attempt: 2 }),
      ctx({ inputs }),
    );
    assert.equal(r.output, 'too long|outline:leaves, wind, cold');
    assert.deepEqual(r.meta, { attempt: 2 });
  });

  test('a non-zero exit fails with the end of stderr', async () => {
    await assert.rejects(
      command({ cmd: process.execPath, args: [failing] })(task(), ctx()),
      /code 3: model server down/,
    );
  });

  test('aborting the signal kills the process, and an aborted signal starts none', async () => {
    const ac = new AbortController();
    const p = command({ cmd: process.execPath, args: [slow] })(task(), ctx({ signal: ac.signal }));
    setTimeout(() => ac.abort(new Error('the lease was lost')), 200);
    await assert.rejects(p, /the lease was lost/);
    await assert.rejects(
      command({ cmd: process.execPath, args: [slow] })(task(), ctx({ signal: AbortSignal.abort(new Error('gone')) })),
      /gone/,
    );
  });

  const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);
  test(
    'a Python script returns a PNG over the inline limit through a real node',
    { skip: !python && 'python not found', timeout: 60000 },
    async () => {
      const { result, view } = await throughNode('cmd-node', command({ cmd: python!, args: [png], format: 'json' }));
      assert.equal(result.contentType, 'image/png');
      assert.equal(result.bytes.length, 40000);
      assert.equal(result.text, null);
      assert.equal(result.record.delivery?.method, 'ipfs');
      assert.deepEqual(result.record.meta, { by: 'python' });
      assert.equal(view.deliveries[0].contentType, 'image/png');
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
        const { task: t, inputs } = JSON.parse(data);
        if (req.url === '/text') {
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
          res.end(`# ${t.data.topic}`);
        } else if (req.url === '/echo') {
          res.writeHead(200, { 'content-type': 'application/json' });
          const labels = Object.values(inputs).map((i: any) => `${i.label}:${i.text}`);
          res.end(JSON.stringify({ output: [t.last_reason, ...labels].join('|') }));
        } else if (req.url === '/png') {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(bigPng());
        } else if (req.url === '/hang') {
          // Never answers.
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

  test('the request carries the task with its last reason, and the inputs', async () => {
    const inputs = { zdpuTaskoutline: input('outline', 'leaves, wind, cold') };
    const r = await httpHandler({ url: `${base}/echo` })(task({ last_reason: 'too long' }), ctx({ inputs }));
    assert.equal(r.output, 'too long|outline:leaves, wind, cold');
  });

  test('a 500 fails the task', async () => {
    await assert.rejects(httpHandler({ url: `${base}/err` })(task(), ctx()), /HTTP 500: boom/);
  });

  test('aborting the signal stops the request with its reason', async () => {
    const ac = new AbortController();
    const p = httpHandler({ url: `${base}/hang` })(task(), ctx({ signal: ac.signal }));
    setTimeout(() => ac.abort(new Error('the task is withdrawn')), 200);
    await assert.rejects(p, /^Error: the task is withdrawn$/);
  });

  test('a binary response over the inline limit is delivered through a real node', { timeout: 60000 }, async () => {
    const { result } = await throughNode('http-node', httpHandler({ url: `${base}/png` }));
    assert.equal(result.contentType, 'image/png');
    assert.deepEqual(Buffer.from(result.bytes), bigPng());
    assert.equal(result.record.delivery?.method, 'ipfs');
  });
});

describe('mock', () => {
  test('a fixed output, the default output, and an output made from the task and its inputs', async () => {
    assert.equal((await mock({ output: 'fixed' })(task(), ctx())).output, 'fixed');
    const r = await mock()(task(), ctx());
    assert.deepEqual([r.output, r.model, r.finishReason], ['mock result for task haiku', 'mock', 'stop']);
    const inputs = { zdpuTaskoutline: input('outline', 'leaves') };
    const made = mock({ output: (t, ins) => `${t.label} from ${Object.values(ins)[0].text}` });
    assert.equal((await made(task(), ctx({ inputs }))).output, 'haiku from leaves');
  });

  test("the task's data overrides the output, or makes it fail", async () => {
    assert.equal(
      (await mock({ output: 'fixed' })(task({ data: { mock_output: 'from data' } }), ctx())).output,
      'from data',
    );
    await assert.rejects(mock()(task({ data: { mock_fail: 'mock failure' } }), ctx()), /mock failure/);
  });

  test('a delay ends early when the signal aborts, and an aborted signal ends it at once', async () => {
    const ac = new AbortController();
    const started = Date.now();
    const p = mock({ delayMs: 60000 })(task(), ctx({ signal: ac.signal }));
    setTimeout(() => ac.abort(new Error('the task settled')), 100);
    await assert.rejects(p, /the task settled/);
    assert.ok(Date.now() - started < 10000);
    await assert.rejects(
      mock()(task({ data: { mock_delay_ms: 60000 } }), ctx({ signal: AbortSignal.abort(new Error('gone')) })),
      /gone/,
    );
  });

  test('a mock handler runs through a real node', { timeout: 60000 }, async () => {
    const { result } = await throughNode(
      'mock-node',
      mock({ output: 'an image, of sorts', contentType: 'text/plain' }),
    );
    assert.equal(result.text, 'an image, of sorts');
    assert.equal(result.record.model, 'mock');
  });
});
