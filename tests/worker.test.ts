import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './support.ts';
import { Worker, sampleExecutor, type Adapter } from '../worker-dsh/worker.ts';

test('真实 HTTP 样例 worker 提交原始结果与可读证据，离线时不领取', async (t) => {
  const f = await fixture(t);
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 });
  const created = await f.create();
  let online = false;
  const adapter: Adapter = { ...sampleExecutor, async online() { return online; } };
  const worker = new Worker({ baseUrl: url, name: f.worker.name, token: f.worker.token, adapter });
  await worker.register();
  assert.equal(await worker.once(), false);
  assert.equal((await f.detail(created.task_id)).task.attempt, 0);
  online = true;
  assert.equal(await worker.once(), true);
  const detail = await f.detail(created.task_id);
  assert.deepEqual(detail.task.result, { text: 'hello' });
  assert.deepEqual(detail.events.map((e: { to_status: string }) => e.to_status), ['running', 'succeeded']);
  assert.equal(detail.artifacts.length, 1);
  assert.equal(detail.artifacts[0].kind, 'log');
  assert.match(detail.artifacts[0].path, /^art_[0-9A-Z]+\.txt$/);
  assert.equal(await readFile(join(f.root, 'artifacts', detail.artifacts[0].path), 'utf8'), 'hello');
});

test('另一执行器或已失效的领取不能上传证据，失败上传清理文件', async (t) => {
  const f = await fixture(t);
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 });
  const first = await f.register();
  const other = f.a.workers[1]!;
  const second = await f.register(f.app, other);
  await f.create();
  const task = await f.claim(first);
  async function upload(executor: string, value: string) {
    const body = new FormData();
    body.set('file', new Blob(['evidence']), 'evidence.txt');
    body.set('executor_id', executor);
    body.set('claim_id', task.claim_id);
    body.set('kind', 'log');
    return fetch(url + '/api/v1/tasks/' + task.id + '/artifacts', {
      method: 'POST', headers: { authorization: 'Bearer ' + value }, body,
    });
  }
  assert.equal((await upload(second, other.token)).status, 409);
  f.advance(120_000);
  assert.equal((await upload(first, f.worker.token)).status, 409);
  assert.deepEqual((await f.detail(task.id)).artifacts, []);
  assert.deepEqual(await readdir(join(f.root, 'artifacts')), []);
});

test('心跳收到取消、409 或连续三次错误时中止执行并停止回写', async () => {
  for (const mode of ['cancel', 'lost', 'fail'] as const) {
    let beats = 0, finishes = 0;
    const transport: typeof fetch = async (input) => {
      const path = String(input);
      if (path.endsWith('/register')) return Response.json({ executor_id: 'executor', poll_interval: 0.001, heartbeat_interval: 0.005 });
      if (path.endsWith('/claim')) return Response.json({ task: { id: 'task', claim_id: 'claim', params: {} } });
      if (path.endsWith('/heartbeat')) {
        beats++;
        if (beats === 1) return Response.json({ cancel_requested: false });
        if (mode === 'cancel') return Response.json({ cancel_requested: true });
        return Response.json({ error: { code: 'ERROR', message: 'unavailable' } }, { status: mode === 'lost' ? 409 : 503 });
      }
      finishes++;
      return Response.json({ status: 'succeeded' });
    };
    let stopped = false;
    const adapter: Adapter = { kind: 'sample', async online() { return true; }, async execute(_task, signal) {
      try { await delay(2000, undefined, { signal }); } finally { stopped = signal.aborted; }
      return { outcome: 'succeeded', result: {} };
    } };
    const worker = new Worker({ baseUrl: 'http://localhost', token: 'unused-' + crypto.randomUUID(), name: 'local', adapter, transport });
    await worker.register();
    await worker.once();
    assert.equal(stopped, true, mode);
    assert.equal(finishes, 0, mode);
    assert.equal(beats, mode === 'fail' ? 4 : 2);
  }
});

test('worker 串行执行，丢失回写响应时重发同一次领取的结果', async (t) => {
  const f = await fixture(t);
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 });
  const task = await f.create();
  let submissions = 0;
  const transport: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith('/register')) {
      const registration = await response.json() as { executor_id: string; heartbeat_interval: number };
      return Response.json({ ...registration, poll_interval: 0.001 });
    }
    if (String(input).endsWith('/complete') && ++submissions === 1) {
      await response.text();
      throw new TypeError('response lost');
    }
    return response;
  };
  const worker = new Worker({ baseUrl: url, name: f.worker.name, token: f.worker.token, adapter: sampleExecutor, transport });
  assert.deepEqual(await Promise.all([worker.once(), worker.once()]), [true, false]);
  assert.equal(submissions, 2);
  const detail = await f.detail(task.task_id);
  assert.equal(detail.task.status, 'succeeded');
  assert.equal(detail.events.length, 2);
  assert.equal(detail.artifacts.length, 1);
});
