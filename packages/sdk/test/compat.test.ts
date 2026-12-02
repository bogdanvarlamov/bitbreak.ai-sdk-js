// An SDK requester and a proof-of-concept worker complete a task in one group, which shows the
// two share a log format. The PoC is not public, so this runs only when BITBREAK_POC_DIR points
// at its folder (with its node_modules installed).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dialAddr, startNode, stopAll, tmpDir, until } from './helpers.js';

const pocDir = process.env.BITBREAK_POC_DIR || '';
const skip = !pocDir
  ? 'set BITBREAK_POC_DIR to the PoC folder to run this'
  : !fs.existsSync(path.join(pocDir, 'worker.js')) && 'no worker.js in BITBREAK_POC_DIR';

test('an SDK requester and a PoC worker complete a task together', { skip, timeout: 120000 }, async () => {
  const req = await startNode('compat-req');
  const workerDir = await tmpDir('poc-worker');
  let out = '';
  const child = spawn(process.execPath, ['worker.js'], {
    cwd: pocDir,
    env: {
      ...process.env,
      POC_GROUP: 'test',
      POC_WRITE_ACCESS: 'open',
      POC_PRIVATE: '1',
      POC_MDNS: '0',
      POC_BOOTSTRAP: dialAddr(req),
      POC_HARNESS: 'mock',
      POC_DATA_DIR: workerDir,
      POC_DB_PORT: '0',
      POC_WS_PORT: '0',
      POC_SCAN_MS: '300',
      POC_WORKER_TYPES: 'generic',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  try {
    await until(() => /worker ready/.test(out), 60000, `PoC worker to start:\n${out}`);
    const r = await req.run({ task_id: 'compat-1', payload: { mock_output: 'from the PoC' } }, { timeoutMs: 60000 });
    assert.equal(r.text, 'from the PoC');
    assert.equal(req.task('compat-1')!.receipt!.role, 'requester');
    assert.notEqual(req.task('compat-1')!.worker_id, req.myId);
  } finally {
    child.kill();
    await stopAll(req);
  }
});
