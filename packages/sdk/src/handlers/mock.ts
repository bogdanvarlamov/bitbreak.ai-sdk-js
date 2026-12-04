// mock: deterministic output for tests and dry runs. No model calls.
//
// The task payload can override the options: `mock_output` sets the output, `mock_delay_ms`
// simulates a long task, and `mock_fail` makes it throw. This matches the PoC's mock harness.
import type { Handler, Task } from '../handler.js';

export interface MockOptions {
  /** A fixed output, or a function of the task and its inputs. */
  output?: string | Uint8Array | ((task: Task, inputs: Parameters<Handler>[1]['inputs']) => string | Uint8Array);
  contentType?: string;
  delayMs?: number;
}

export function mock(options: MockOptions = {}): Handler {
  return async (task, ctx) => {
    const p: any = task.payload && typeof task.payload === 'object' ? task.payload : {};
    const delay = p.mock_delay_ms ?? options.delayMs;
    if (delay) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delay);
        ctx.signal.addEventListener(
          'abort',
          () => (clearTimeout(t), reject(ctx.signal.reason || new Error('aborted'))),
          { once: true },
        );
      });
    }
    if (p.mock_fail) throw new Error(String(p.mock_fail));
    let output: string | Uint8Array;
    if (p.mock_output !== undefined) output = String(p.mock_output);
    else if (typeof options.output === 'function') output = options.output(task, ctx.inputs);
    else output = options.output ?? `mock result for task ${task.task_id}`;
    return { output, contentType: options.contentType, model: 'mock', finishReason: 'stop' };
  };
}
