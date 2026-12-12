import { authFailure } from './errors.ts';

export function connectionProbe(status: (signal: AbortSignal) => Promise<{status:string; executor_id:string}>, now = Date.now) {
  let confirmed: number | undefined;
  let checked: number | undefined;
  let latency: number | undefined;
  let failure: 'offline' | 'unauthorized' | undefined;
  function heartbeat() { confirmed = now(); failure = undefined; }
  function failed(error: unknown) {
    failure = authFailure(error) ? 'unauthorized' : 'offline';
    latency = undefined;
  }
  async function check(signal: AbortSignal) {
    const start = now();
    try {
      const result = await status(signal);
      signal.throwIfAborted();
      if (result.status !== 'online' || !result.executor_id) throw new Error('设备回执无效');
      heartbeat();
      latency = Math.min(600000, Math.max(0, now() - start));
    } catch (error) { failed(error); }
    checked = now();
  }
  function snapshot() {
    const status = failure ?? (confirmed === undefined ? 'unknown' : now() - confirmed >= 90_000 ? 'stale' : 'online');
    return { status, latency_ms: status === 'online' ? latency : undefined,
      last_success: confirmed === undefined ? undefined : new Date(confirmed).toISOString(),
      checked_at: checked === undefined ? undefined : new Date(checked).toISOString() };
  }
  return { check, heartbeat, failed, snapshot };
}
