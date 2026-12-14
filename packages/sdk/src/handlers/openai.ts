// openaiChat: the PoC's harness as a handler. Speaks the OpenAI chat-completions API, so it works
// with OpenAI, Ollama, LM Studio, llama.cpp --server, vLLM and Unsloth Studio.
import type { Handler } from '../handler.js';

export interface OpenAIChatOptions {
  /** Must end at /v1. Defaults to OPENAI_BASE_URL, then https://api.openai.com/v1. */
  baseUrl?: string;
  /** Defaults to OPENAI_API_KEY. Blank sends no Authorization header. */
  apiKey?: string;
  /** Defaults to OPENAI_MODEL, then gpt-4o-mini. */
  model?: string;
  /** The system prompt for this worker. */
  system?: string;
  /** Sent as max_tokens. Defaults to OPENAI_MAX_TOKENS. Set it for local servers and thinking models. */
  maxTokens?: number;
  temperature?: number;
  /** Abort a request after this long. Defaults to OPENAI_TIMEOUT_MS, then 600000. */
  timeoutMs?: number;
  /** Builds the user message. Defaults to the task's label, type, instructions, data, last reason and inputs. */
  prompt?: (task: Parameters<Handler>[0], inputs: Parameters<Handler>[1]['inputs']) => string;
}

const DEFAULT_SYSTEM = 'You are an AI worker processing a task. Complete it and return the result.';

/**
 * Validates a base URL and returns it without a trailing slash. Catches the shapes that otherwise
 * surface as an opaque fetch error: "localhost:8888/v1" parses with the scheme "localhost:" and an
 * empty host.
 */
export function resolveBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (err: any) {
    throw new Error(
      `base URL "${raw}" is not a valid absolute URL (${err.code || err.message}). It needs a scheme, e.g. http://${raw.replace(/^\/+/, '')}`,
      { cause: err },
    );
  }
  if (!url.hostname)
    throw new Error(
      `base URL "${raw}" parses to an empty host (protocol "${url.protocol}"). Add a scheme: http://${raw}`,
    );
  return url.toString().replace(/\/$/, '');
}

function defaultPrompt(task: Parameters<Handler>[0], inputs: Parameters<Handler>[1]['inputs']) {
  const parts = [
    `Task: ${task.label}`,
    task.worker_type ? `Type: ${task.worker_type}` : '',
    task.instructions ? `Instructions: ${task.instructions}` : '',
    task.data != null ? `Data: ${JSON.stringify(task.data)}` : '',
    task.last_reason ? `The last attempt was sent back or failed because: ${task.last_reason}` : '',
  ];
  for (const r of Object.values(inputs || {})) {
    parts.push(`Input from task ${r.label}:\n${r.text ?? `(${r.bytes.length} bytes of ${r.contentType})`}`);
  }
  return parts.filter(Boolean).join('\n');
}

export function openaiChat(options: OpenAIChatOptions = {}): Handler {
  const env = process.env;
  const baseUrl = resolveBaseUrl(options.baseUrl || env.OPENAI_BASE_URL || 'https://api.openai.com/v1');
  const apiKey = options.apiKey ?? env.OPENAI_API_KEY ?? '';
  const model = options.model || env.OPENAI_MODEL || 'gpt-4o-mini';
  const envMax = parseInt(env.OPENAI_MAX_TOKENS || '', 10);
  const maxTokens = options.maxTokens ?? (Number.isFinite(envMax) ? envMax : undefined);
  const timeoutMs = options.timeoutMs ?? (parseInt(env.OPENAI_TIMEOUT_MS || '', 10) || 600000);
  const system = options.system || DEFAULT_SYSTEM;
  const temperature = options.temperature ?? 0.2;
  const url = `${baseUrl}/chat/completions`;

  return async (task, ctx) => {
    if (!apiKey && baseUrl.includes('api.openai.com')) {
      throw new Error(`no LLM endpoint configured: the base URL is ${baseUrl} and no API key is set`);
    }
    const user = (options.prompt || defaultPrompt)(task, ctx.inputs);

    const callOnce = async (max: number | undefined) => {
      let res: Response;
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ctx.signal]);
      try {
        res = await fetch(url, {
          signal,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature,
            ...(Number.isFinite(max) ? { max_tokens: max } : {}),
          }),
        });
      } catch (err: any) {
        if (err?.name === 'TimeoutError')
          throw new Error(`LLM request to ${url} timed out after ${timeoutMs}ms`, { cause: err });
        if (ctx.signal.aborted) throw ctx.signal.reason || err;
        const cause = err?.cause?.code || err?.code || err?.message;
        if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|UND_ERR_|ETIMEDOUT/i.test(String(cause))) {
          throw new Error(
            `cannot reach LLM endpoint ${url} (${cause}). Is the server up? Inside a container, localhost is the container ` +
              'itself: use host.docker.internal instead.',
            { cause: err },
          );
        }
        throw new Error(`LLM request to ${url} failed: ${cause}`, { cause: err });
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`LLM error ${res.status} from ${url} (model="${model}"): ${text.slice(0, 400)}`);
      }
      let json: any;
      try {
        json = await res.json();
      } catch {
        throw new Error(`LLM endpoint ${url} returned HTTP ${res.status} with a non-JSON body`);
      }
      const choice = json.choices && json.choices[0];
      return { msg: choice && choice.message, finishReason: choice && choice.finish_reason, usage: json.usage };
    };

    let attempt = await callOnce(maxTokens);
    const hasContent = (a: typeof attempt) => ((a.msg && a.msg.content) || '').trim().length > 0;

    // A thinking model can spend the whole budget on reasoning and return empty content with
    // finish_reason=length. Retry once with more room.
    if (!hasContent(attempt) && attempt.finishReason === 'length' && Number.isFinite(maxTokens)) {
      const bigger = Math.min(Math.max(maxTokens! * 4, 4096), 8192);
      if (bigger > maxTokens!) {
        ctx.log.warn(
          `⚠️  empty content at max_tokens=${maxTokens} (finish_reason=length); retrying once with max_tokens=${bigger}`,
        );
        attempt = await callOnce(bigger);
      }
    }

    const msg = attempt.msg;
    const output: string = (msg && msg.content) || '';
    if (!output.trim()) {
      const reasoning = msg && (msg.reasoning_content || msg.reasoning);
      throw new Error(
        reasoning
          ? `model returned only reasoning content (${reasoning.length} chars) and no answer (finish_reason=${attempt.finishReason}). ` +
              'Disable thinking for this model or raise maxTokens.'
          : `empty completion from ${url} (model="${model}", finish_reason=${attempt.finishReason})`,
      );
    }
    return {
      output,
      contentType: 'text/plain',
      model,
      finishReason: attempt.finishReason || null,
      usage: attempt.usage || null,
    };
  };
}
