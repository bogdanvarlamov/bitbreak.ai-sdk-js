// http: POST each task to a service already running on this machine or network.
//
// Request   POST <url>, JSON body { "task": {...}, "inputs": {...} } (inputs as in the command handler).
// Response  2xx. A JSON body with "output" or "output_base64" is read like the command handler's
//           json format. Any other body is the output, with the response's Content-Type.
import { isTextType } from '../delivery.js';
import type { Handler } from '../handler.js';
import { encodeInputs, parseJsonResult } from './command.js';

export interface HttpOptions {
  url: string;
  headers?: Record<string, string>;
  /** Defaults to 600000. */
  timeoutMs?: number;
}

export function http(options: HttpOptions): Handler {
  if (!options?.url) throw new Error('http() needs "url"');
  const timeoutMs = options.timeoutMs ?? 600000;
  return async (task, ctx) => {
    let res: Response;
    try {
      res = await fetch(options.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...options.headers },
        body: JSON.stringify({ task, inputs: encodeInputs(ctx.inputs) }),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ctx.signal]),
      });
    } catch (err: any) {
      if (ctx.signal.aborted) throw ctx.signal.reason || err;
      if (err?.name === 'TimeoutError')
        throw new Error(`request to ${options.url} timed out after ${timeoutMs}ms`, { cause: err });
      throw new Error(`request to ${options.url} failed: ${err?.cause?.code || err?.message}`, { cause: err });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok)
      throw new Error(`${options.url} returned HTTP ${res.status}: ${new TextDecoder().decode(bytes).slice(0, 400)}`);
    const ct = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
    if (ct === 'application/json') {
      const text = new TextDecoder().decode(bytes);
      try {
        const j = JSON.parse(text);
        if (j && (typeof j.output === 'string' || typeof j.output_base64 === 'string'))
          return parseJsonResult(text, options.url);
      } catch {}
      return { output: text, contentType: ct };
    }
    return { output: isTextType(ct) ? new TextDecoder().decode(bytes) : bytes, contentType: ct };
  };
}
