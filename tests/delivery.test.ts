import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { bearer, fixture, openCenter } from './support.ts';
import { BeaconMcpClient } from '../worker-dsh/native/mcp-client.ts';
import type { Claim, NativeRegistration } from '../task-center/model.ts';

const type = 'liepin_access_check';
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake image')]);
const succeeded = (screenshot_artifact_id: string) => ({ outcome: 'succeeded' as const,
  result: { logged_in: true, management_entry: '职位管理', page_url: 'https://h.liepin.com/job/showlistpage',
    screenshot_artifact_id, completed_count: 1, completed_unit: '次核对' } });
const workflow = [
  { id: 'open_profile', label: '准备执行环境', description: '打开执行器本机的 Ego Profile' },
  { id: 'open_site', label: '打开猎聘招聘端', description: '进入执行器所配置的招聘工作台' },
];

const registration = (): Omit<NativeRegistration, 'plugin_version'> => ({ plugin_id: 'beacon.dsh', protocol_version: 1,
  max_concurrency: null, account_ids: [], supported_task_types: [{ id: type, version: 3, ready: true }] });

/** A real TCP hop in front of the MCP endpoint, so a dropped call looks exactly like a broken link. */
async function setup(t: TestContext, retry: { attempts?: number; baseDelayMs?: number } = {}) {
  const f = await fixture(t);
  const client = { ...f.a, workers: f.a.workers.map(worker => ({ ...worker, mcp_kind: 'dsh' })) };
  const app = await openCenter({ env: { ...f.env, BEACON_CLIENTS: JSON.stringify([client, f.b]) }, now: f.now });
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const target = new URL('/api/v1/mcp', endpoint);
  const calls: string[] = [];
  let drop: ((name: string) => boolean) | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    let name = '';
    try { name = JSON.parse(body.toString('utf8') || '{}')?.params?.name ?? ''; } catch { /* not a JSON-RPC request */ }
    calls.push(name || (req.method ?? 'GET'));
    if (name && drop?.(name)) { req.socket.destroy(); return; }
    const headers = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, String(value)]));
    for (const key of ['host', 'content-length', 'transfer-encoding', 'connection']) delete headers[key];
    const upstream = await fetch(target, { method: req.method,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(body), headers });
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) out[key] = value;
    });
    res.writeHead(upstream.status, out);
    if (upstream.body) Readable.fromWeb(upstream.body as never).pipe(res);
    else res.end();
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;

  const center = new BeaconMcpClient(new URL('http://127.0.0.1:' + port + '/api/v1/mcp'),
    async () => f.worker.token, () => {}, registration(), retry);
  t.after(async () => { await center.close(); });
  const signal = new AbortController().signal;

  async function executorId() {
    const res = await app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(f.a.admin_token) });
    assert.equal(res.statusCode, 200, res.body);
    return (res.json().executors as { id: string; name: string }[]).find(row => row.name === f.worker.name)?.id;
  }
  async function prepare() {
    await center.queueReady(signal);
    const executor = await executorId();
    assert.ok(executor, '设备未登记');
    const made = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.a.admin_token),
      payload: { client_id: f.a.id, task_type_id: type, task_name: '断线演练', target_executor_id: executor, idempotency_key: randomUUID() } });
    assert.equal(made.statusCode, 201, made.body);
    const taskId = made.json().task_id as string;
    const dispatched = await app.inject({ method: 'POST', url: '/api/v1/tasks/' + taskId + '/dispatch',
      headers: bearer(f.a.admin_token), payload: {} });
    assert.equal(dispatched.statusCode, 200, dispatched.body);
    const task = await center.claim('automatic', randomUUID(), signal, { available_account_ids: [], allow_unbound: true });
    assert.equal(task?.id, taskId);
    return { task: task as Claim, executor, taskId };
  }
  async function detail(taskId: string) {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tasks/' + taskId, headers: bearer(f.a.admin_token) });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { task: { status: string }; runs: { steps: { step_id: string; status: string; artifact_ids: string[] }[]; completed_count?: number }[]; events: { to_status: string }[] };
  }
  const dropNext = (base: (name: string) => boolean, times = 1) => {
    let left = times;
    drop = name => base(name) && left-- > 0;
  };
  return { ...f, center, signal, calls, prepare, detail, dropNext, setDrop: (next?: (name: string) => boolean) => { drop = next; },
    app, endpoint };
}

async function run(task: Claim, signal: AbortSignal, center: BeaconMcpClient) {
  await center.step(task, { step_id: 'open_profile', status: 'running', summary: '开始', workflow }, signal);
  await center.step(task, { step_id: 'open_profile', status: 'completed', summary: '已打开' }, signal);
  await center.step(task, { step_id: 'open_site', status: 'running', summary: '进入' }, signal);
  const artifact = await center.artifact(task, 'open_site', png, signal);
  await center.step(task, { step_id: 'open_site', status: 'completed', summary: '已进入' }, signal);
  await center.progress(task, 1, signal);
  return artifact;
}

test('传输中断一次后自动重连补发，步骤顺序与证据不变', async t => {
  const f = await setup(t, { baseDelayMs: 5 });
  const { task, taskId } = await f.prepare();
  f.dropNext(name => name === 'beacon_step');
  const artifact = await run(task, f.signal, f.center);
  await f.center.complete(task, succeeded(artifact), f.signal);
  assert.ok(f.calls.filter(name => name === 'beacon_step').length > 4, '中断没有触发补发');
  const detail = await f.detail(taskId);
  assert.equal(detail.task.status, 'succeeded');
  assert.deepEqual(detail.runs.at(-1)!.steps.map(step => [step.step_id, step.status]),
    [['open_profile', 'completed'], ['open_site', 'completed']]);
  assert.deepEqual(detail.runs.at(-1)!.steps.at(-1)!.artifact_ids, [artifact]);
  assert.equal(detail.runs.at(-1)!.completed_count, 1);
});

test('中断超过重试窗口时停止执行且不回写', async t => {
  const f = await setup(t, { attempts: 2, baseDelayMs: 5 });
  const { task, taskId } = await f.prepare();
  f.setDrop(name => name === 'beacon_step');
  await f.center.step(task, { step_id: 'open_profile', status: 'running', summary: '开始', workflow }, f.signal)
    .then(() => assert.fail('断线后仍然完成了写入'), error => assert.ok(error));
  const detail = await f.detail(taskId);
  assert.equal(detail.task.status, 'running');
  assert.deepEqual(detail.runs.at(-1)!.steps, []);
});

test('回执丢失后重发完成请求，中台只处理一次', async t => {
  const f = await setup(t, { baseDelayMs: 5 });
  const { task, taskId } = await f.prepare();
  const artifact = await run(task, f.signal, f.center);
  const result = succeeded(artifact);
  await f.center.complete(task, result, f.signal);
  await f.center.complete(task, result, f.signal);
  const detail = await f.detail(taskId);
  assert.equal(detail.task.status, 'succeeded');
  assert.equal(detail.events.filter(event => event.to_status === 'succeeded').length, 1);
});

test('同一 MCP 连接可撤销和恢复就绪，设备身份保持不变', async t => {
  const { app, a, center, signal } = await setup(t);
  await center.queueReady(signal);
  async function state() {
    const response = await app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(a.admin_token) });
    assert.equal(response.statusCode, 200);
    return response.json().executors[0];
  }
  const original = await state();
  for (const ready of [false, true]) {
    await center.refreshCapabilities([{ id: type, version: 3, ready }], signal);
    const current = await state();
    assert.equal(current.id, original.id);
    assert.equal(current.supported_task_types[0].ready, ready);
  }
});

test('提高最低插件版本后旧会话继续续租和回写，新任务等升级后再领取', async t => {
  const { app, a, center, signal, prepare, detail } = await setup(t);
  const { task, executor } = await prepare();
  const create = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(a.admin_token),
    payload: { client_id: a.id, task_type_id: type, task_name: '升级后领取', target_executor_id: executor, idempotency_key: randomUUID() } });
  assert.equal(create.statusCode, 201);
  const taskId = create.json().task_id;
  const dispatch = await app.inject({ method: 'POST', url: '/api/v1/tasks/' + taskId + '/dispatch',
    headers: bearer(a.admin_token), payload: {} });
  assert.equal(dispatch.statusCode, 200);
  await app.store.write(repo => repo.publishPluginRelease(a.id,
    { payload: JSON.stringify({ minimum: '99.0.0' }), signature: 'fixture' }, new Date().toISOString()));
  assert.equal((await center.heartbeat(task, signal)).cancel_requested, false);
  await center.complete(task, succeeded(await run(task, signal, center)), signal);
  assert.equal((await detail(task.id)).task.status, 'succeeded');
  assert.equal(await center.queueReady(signal), false);
  for (const mode of ['automatic', 'manual'] as const) {
    assert.equal(await center.claim(mode, randomUUID(), signal, { available_account_ids: [], allow_unbound: true }), null);
  }
  assert.equal((await detail(taskId)).task.status, 'pending');
  await app.store.write(repo => repo.publishPluginRelease(a.id,
    { payload: JSON.stringify({ minimum: '1.0.0' }), signature: 'fixture' }, new Date().toISOString()));
  assert.equal(await center.queueReady(signal), true);
  assert.equal((await center.claim('automatic', randomUUID(), signal, { available_account_ids: [], allow_unbound: true }))?.id, taskId);
});
