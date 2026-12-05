import { setTimeout as delay } from 'node:timers/promises';
import { timing, type ArtifactKind, type Claim, type Completion } from '../task-center/model.ts';

interface Evidence { kind: ArtifactKind; filename: string; data: Blob | string }
export interface Adapter {
  kind: string;
  online(signal: AbortSignal): Promise<boolean>;
  execute(task: Claim, signal: AbortSignal): Promise<Completion & { artifacts?: Evidence[] }>;
}
export const sampleExecutor: Adapter = {
  kind: 'sample',
  async online() { return true; },
  async execute(task, signal) {
    signal.throwIfAborted();
    if (task.task_type_id !== 'sample_echo' || !task.params || typeof task.params !== 'object' ||
        !('text' in task.params) || typeof task.params.text !== 'string') throw new Error('样例任务输入不匹配');
    return { outcome: 'succeeded', result: task.params, artifacts: [{ kind: 'log', filename: 'echo.txt', data: task.params.text }] };
  },
};

export interface WorkerOptions { baseUrl: string; name: string; token: string; adapter: Adapter; transport?: typeof fetch }
class HttpError extends Error {
  readonly status: number;
  constructor(status: number) { super('任务中心返回 HTTP ' + status); this.status = status; }
}
async function pause(ms: number, signal: AbortSignal) {
  try { await delay(ms, undefined, { signal }); } catch (error) { if (!signal.aborted) throw error; }
}

export class Worker {
  private options: WorkerOptions;
  private api: string;
  private executorId?: string;
  private busy = false;
  private pollMs: number = timing.pollSeconds * 1000;
  private heartbeatMs: number = timing.heartbeatSeconds * 1000;
  constructor(options: WorkerOptions) {
    this.options = options;
    const base = options.baseUrl.replace(/\/+$/, '');
    this.api = base.endsWith('/api/v1') ? base : base + '/api/v1';
  }
  private async post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { authorization: 'Bearer ' + this.options.token };
    const multipart = body instanceof FormData;
    if (!multipart) headers['content-type'] = 'application/json';
    const response = await (this.options.transport ?? fetch)(this.api + path, { method: 'POST', headers,
      body: multipart ? body : JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status);
    }
    return await response.json() as T;
  }
  async register(signal = new AbortController().signal) {
    const data = await this.post<{ executor_id: string; poll_interval: number; heartbeat_interval: number }>('/executors/register',
      { name: this.options.name, kinds: [this.options.adapter.kind], version: '0.1.0' }, signal);
    this.executorId = data.executor_id;
    this.pollMs = data.poll_interval * 1000;
    this.heartbeatMs = data.heartbeat_interval * 1000;
  }
  async once(signal = new AbortController().signal) {
    if (this.busy || signal.aborted) return false;
    this.busy = true;
    try {
      if (!this.executorId) await this.register(signal);
      if (!await this.options.adapter.online(signal)) return false;
      const { task } = await this.post<{ task: Claim | null }>('/executors/' + this.executorId + '/claim', {}, signal);
      if (!task) return false;
      await this.process(task, signal);
      return true;
    } finally { this.busy = false; }
  }
  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try { await this.once(signal); }
      catch (error) {
        if (signal.aborted) break;
        if (error instanceof HttpError && error.status < 500) throw error;
        console.error('worker 暂时无法完成请求，将在下一轮重试');
      }
      await pause(this.pollMs, signal);
    }
  }
  private async process(task: Claim, outer: AbortSignal) {
    const stop = new AbortController();
    const signal = AbortSignal.any([outer, stop.signal, AbortSignal.timeout(timing.maxRunMs)]);
    const owner = { executor_id: this.executorId!, claim_id: task.claim_id };
    const path = '/tasks/' + task.id;
    let failures = 0;
    const heartbeat = async () => {
      try {
        const response = await this.post<{ cancel_requested: boolean }>(path + '/heartbeat', owner, signal);
        failures = 0;
        if (response.cancel_requested) stop.abort();
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        if ((error instanceof HttpError && error.status === 409) || failures >= 3) stop.abort();
      }
    };
    await heartbeat();
    if (signal.aborted) return;
    const pulses = (async () => {
      while (!signal.aborted) {
        await pause(this.heartbeatMs, signal);
        if (!signal.aborted) await heartbeat();
      }
    })();
    try {
      let outcome: Completion;
      try {
        const { artifacts = [], ...result } = await this.options.adapter.execute(task, signal);
        outcome = result;
        for (const artifact of artifacts) {
          signal.throwIfAborted();
          const form = new FormData();
          form.set('executor_id', owner.executor_id);
          form.set('claim_id', owner.claim_id);
          form.set('kind', artifact.kind);
          form.set('file', typeof artifact.data === 'string' ? new Blob([artifact.data]) : artifact.data, artifact.filename);
          await this.post(path + '/artifacts', form, signal);
        }
      } catch (error) {
        if (signal.aborted || (error instanceof HttpError && error.status === 409)) return;
        outcome = { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '执行或证据上传失败', retryable: true } };
      }
      // A lost response can follow a committed completion. Reuse the same claim and payload.
      while (!signal.aborted) {
        try {
          await this.post(path + '/complete', { ...owner, ...outcome }, signal);
          return;
        } catch (error) {
          if (signal.aborted || (error instanceof HttpError && error.status === 409)) return;
          if (error instanceof HttpError && error.status < 500) throw error;
          await pause(this.pollMs, signal);
        }
      }
    } finally { stop.abort(); await pulses; }
  }
}

export function sampleWorkerFromEnv(env: NodeJS.ProcessEnv) {
  const name = env.BEACON_WORKER_NAME, token = env.BEACON_WORKER_TOKEN;
  if (!name || !token) throw new Error('需要 BEACON_WORKER_NAME 和 BEACON_WORKER_TOKEN');
  return new Worker({ baseUrl: env.BEACON_URL ?? 'http://127.0.0.1:3000', name, token, adapter: sampleExecutor });
}
