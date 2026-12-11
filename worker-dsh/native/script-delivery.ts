import type { Claim } from '../../task-center/model.ts';
import type { NativeCenter } from './runner.ts';

export const scriptApiVersion = 1;

export class ScriptError extends Error {
  readonly scriptCode: 'SCRIPT_API_UNSUPPORTED' | 'SCRIPT_UNAVAILABLE';
  constructor(code: ScriptError['scriptCode'], message: string) {
    super(message);
    this.scriptCode = code;
  }
}

/** Read the authoritative source using this claim's authenticated MCP connection. */
export async function loadClaimScript(center: NativeCenter, task: Claim, signal: AbortSignal) {
  if (!task.script) return undefined;
  if (task.script.api_version !== scriptApiVersion) throw new ScriptError('SCRIPT_API_UNSUPPORTED', '脚本接口版本不兼容');
  const reply = await center.script?.(task, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (typeof reply?.source !== 'string' || !reply.source.length) {
    throw new ScriptError('SCRIPT_UNAVAILABLE', '中台未返回本次领取的脚本');
  }
  return reply.source;
}
