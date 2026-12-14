// command: run a process per task. This is how Python scripts, ComfyUI clients, PDF builders and
// any other CLI take part.
//
// stdin   one JSON object: { "task": {...}, "inputs": { "<task id>": { "label", "contentType", "text" | "base64" } } }
// stdout  format "raw" (default): the output bytes, with contentType from the options.
//         format "json": { "output": "..." } or { "output_base64": "..." }, plus optional
//         "contentType" and "meta".
// exit    0 is success. Anything else fails the task, with the end of stderr as the reason.
import { spawn } from 'node:child_process';
import type { Handler, HandlerContext, Task } from '../handler.js';
import { isTextType } from '../delivery.js';

export interface CommandOptions {
  cmd: string;
  args?: string[] | ((task: Task) => string[]);
  cwd?: string;
  env?: Record<string, string>;
  /** Kill the process after this long. Defaults to 600000. */
  timeoutMs?: number;
  format?: 'raw' | 'json';
  /** Content type of raw stdout. Defaults to text/plain. */
  contentType?: string;
}

export function encodeInputs(inputs: HandlerContext['inputs']) {
  const out: Record<string, { label: string; contentType: string; text?: string; base64?: string }> = {};
  for (const [id, r] of Object.entries(inputs || {})) {
    out[id] =
      r.text !== null && isTextType(r.contentType)
        ? { label: r.label, contentType: r.contentType, text: r.text }
        : { label: r.label, contentType: r.contentType, base64: Buffer.from(r.bytes).toString('base64') };
  }
  return out;
}

export function parseJsonResult(raw: string, source: string) {
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch (e: any) {
    throw new Error(`${source} did not return valid JSON: ${e.message}`, { cause: e });
  }
  if (typeof j?.output === 'string')
    return { output: j.output, contentType: j.contentType || 'text/plain', meta: j.meta };
  if (typeof j?.output_base64 === 'string') {
    return {
      output: new Uint8Array(Buffer.from(j.output_base64, 'base64')),
      contentType: j.contentType || 'application/octet-stream',
      meta: j.meta,
    };
  }
  throw new Error(`${source} returned JSON without "output" or "output_base64"`);
}

export function command(options: CommandOptions): Handler {
  if (!options?.cmd) throw new Error('command() needs "cmd"');
  const timeoutMs = options.timeoutMs ?? 600000;
  const format = options.format || 'raw';
  return (task, ctx) =>
    new Promise((resolve, reject) => {
      if (ctx.signal.aborted) return reject(ctx.signal.reason || new Error('aborted'));
      const args = typeof options.args === 'function' ? options.args(task) : options.args || [];
      const child = spawn(options.cmd, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const out: Buffer[] = [];
      let err = '';
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(() => reject(new Error(`command "${options.cmd}" timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      const onAbort = () => {
        child.kill();
        finish(() => reject(ctx.signal.reason || new Error('aborted')));
      };
      ctx.signal.addEventListener('abort', onAbort);
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => {
        err = (err + d.toString()).slice(-4000);
      });
      child.on('error', (e) => finish(() => reject(new Error(`could not start "${options.cmd}": ${e.message}`))));
      child.on('close', (code) => {
        finish(() => {
          if (code !== 0) {
            reject(
              new Error(
                `command "${options.cmd}" exited with code ${code}: ${err.trim().slice(-1000) || '(no stderr)'}`,
              ),
            );
            return;
          }
          const bytes = Buffer.concat(out);
          try {
            if (format === 'json') resolve(parseJsonResult(bytes.toString('utf8'), `command "${options.cmd}"`));
            else {
              const ct = options.contentType || 'text/plain';
              resolve({ output: isTextType(ct) ? bytes.toString('utf8') : new Uint8Array(bytes), contentType: ct });
            }
          } catch (e) {
            reject(e);
          }
        });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ task, inputs: encodeInputs(ctx.inputs) }));
    });
}
