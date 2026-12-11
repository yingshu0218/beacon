import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { bearer, fixture, openCenter } from './support.ts';

const queueUri = 'beacon://queue';
const typeId = 'liepin_access_check';
const screenshot = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL5sAAAAASUVORK5CYII=';
const profile = 'example-profile';

async function setup(t: TestContext, legacyLiepin: boolean | 'current' = true) {
  const f = await fixture(t, { liepinVersion: legacyLiepin === 'current' ? undefined : legacyLiepin ? 1 : 2 });
  const bindings = [f.a, f.b].map(client => ({ ...client, domains: [...client.domains, 'recruiting'],
    accounts: client.accounts.map(account => ({ ...account, site_id: 'liepin', ego_profile_id: profile })),
    workers: client.workers.map(worker => ({ ...worker, mcp_kind: 'dsh' })),
  }));
  const env = { ...f.env, BEACON_CLIENTS: JSON.stringify(bindings) };
  const app = await openCenter({ env, now: f.now });
  const endpoint = new URL('/api/v1/mcp', await app.listen({ host: '127.0.0.1', port: 0 }));
  t.after(() => app.close());
  async function connect(token = f.worker.token, name = 'beacon-dsh-native') {
    const client = new Client({ name, version: 'test' });
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: bearer(token) } });
    await client.connect(transport);
    t.after(() => client.close());
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    async function value(name: string, args: Record<string, unknown> = {}) {
      const result = await call(name, args);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent as Record<string, any>;
    }
    return { client, transport, call, value, take: (mode: string, request_id = randomUUID()) => value('beacon_claim', { mode, request_id }),
      async available() {
        const content = (await client.readResource({ uri: queueUri })).contents[0]!;
        assert.ok('text' in content);
        return JSON.parse(content.text).available;
      } };
  }
  function create(mode: 'immediate' | 'enqueue', extra = {}, cred = f.a) {
    return f.create({ client_id: cred.id, task_type_id: typeId, params: {}, dispatch_mode: mode, ...extra }, app);
  }
  const get = (path: string, token = f.a.admin_token) => app.inject({ method: 'GET', url: '/api/v1/' + path, headers: bearer(token) });
  return { ...f, app, env, connect, create, get, endpoint };
}

const registration = { plugin_version: '0.2.0', supported_task_types: [{ id: typeId, version: 2, ready: true }] };

test('入口 MCP 用已有模板创建执行，插件声明步骤，模板汇总独立于分页', async t => {
  const f = await setup(t, 'current');
  const worker = await f.connect();
  const capability = { plugin_version: '0.3.0', supported_task_types: [{ id: typeId, version: 3, ready: true }] };
  const { executor_id } = await worker.value('beacon_register', capability);
  const entry = new URL('/api/v1/entry/mcp', f.endpoint);
  assert.equal((await fetch(entry, { headers: bearer(f.worker.token) })).status, 403);
  const client = new Client({ name: 'entry-agent', version: 'test' });
  await client.connect(new StreamableHTTPClientTransport(entry, { requestInit: { headers: bearer(f.a.admin_token) } }));
  t.after(() => client.close());
  const invoke = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  async function value(name: string, args: Record<string, unknown> = {}) {
    const reply = await invoke(name, args);
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    return reply.structuredContent as Record<string, any>;
  }
  const { templates } = await value('beacon_list_templates');
  const template = templates.find((item: { id: string }) => item.id === typeId);
  assert.ok(template);
  assert.equal(template.version, 3);
  assert.equal(template.completion_unit, '次核对');
  assert.equal('workflow' in template, false);
  const goal = { target_count: 1, due_at: '2026-01-02T00:00:00.000Z' };
  const assignment = { task_type_id: typeId, task_name: '核对猎聘招聘端', target_executor_id: executor_id,
    idempotency_key: randomUUID(), goal };
  assert.equal((await value('beacon_list_agents', { task_type_id: typeId })).agents[0].id, executor_id);
  assert.equal((await invoke('beacon_create_execution', { ...assignment, steps: [] })).isError, true);
  assert.equal((await invoke('beacon_create_execution', { ...assignment, goal: { target_count: 50 } })).isError, true);
  const made = await value('beacon_create_execution', assignment);
  assert.equal((await value('beacon_create_execution', assignment)).task_id, made.task_id);
  assert.equal((await f.get('tasks/' + made.task_id)).json().task.source.entry, 'mcp');
  assert.equal(await worker.available(), false);
  await value('beacon_dispatch_execution', { task_id: made.task_id });
  const { task } = await worker.take('automatic');
  assert.equal(task.id, made.task_id);
  assert.equal(task.definition.workflow, undefined);
  assert.deepEqual(task.params.goal, goal);
  const owner = { task_id: task.id, claim_id: task.claim_id };
  const workflow = [{ id: 'local_check', label: '执行器的自定义核对', description: '执行器定义的动作' }];
  const step = { ...owner, step_id: 'local_check', status: 'running' };
  assert.equal((await worker.call('beacon_step', step)).isError, true);
  await worker.value('beacon_step', { ...step, workflow });
  await worker.value('beacon_step', { ...step, workflow });
  assert.equal((await worker.call('beacon_step', { ...step, workflow: [{ ...workflow[0], label: '更改' }] })).isError, true);
  const list = (await f.get('tasks?limit=1&status=succeeded&task_type_id=' + typeId)).json();
  assert.deepEqual(list.tasks, []);
  assert.deepEqual(list.active_executors, [{ id: executor_id, name: f.worker.name, running_tasks: 1 }]);
  const foreign = (await f.get('tasks?task_type_id=' + typeId, f.b.admin_token)).json();
  assert.deepEqual(foreign.active_executors, []);
  const art = await worker.value('beacon_artifact', { ...owner, step_id: 'local_check', upload_key: randomUUID(), png_base64: screenshot });
  await worker.value('beacon_step', { ...owner, step_id: 'local_check', status: 'completed' });
  const completed = await worker.value('beacon_complete', { ...owner, outcome: 'succeeded', result: {
    logged_in: true, management_entry: '职位管理', page_url: 'https://h.liepin.com/job/showlistpage',
    screenshot_artifact_id: art.artifact_id, completed_count: 1, completed_unit: '次核对',
  } });
  assert.equal(completed.status, 'succeeded');
  assert.deepEqual((await f.get('tasks/' + task.id)).json().runs[0].workflow, workflow);
  const record = (await f.get('tasks?task_type_id=' + typeId)).json();
  assert.equal(record.tasks[0].executor_name, f.worker.name);
  assert.equal(record.summary.completed_tasks, 1);
});

test('新版建单按客户指派已登记 Agent，创建只入队，发起通知目标并在离线恢复后领取', async t => {
  const f = await setup(t, false);
  const chosen = await f.connect();
  const sameClient = await f.connect(f.a.workers[1]!.token);
  const foreign = await f.connect(f.b.workers[0]!.token);
  const { executor_id } = await chosen.value('beacon_status');
  const unconfigured = { ...registration, supported_task_types: [{ id: typeId, version: 2, ready: false }] };
  await sameClient.value('beacon_register', registration);
  const { executor_id: foreignId } = await foreign.value('beacon_register', registration);
  const admin = bearer(f.a.admin_token);
  const payload = { client_id: f.a.id, task_type_id: typeId, task_name: '核对任务一', target_executor_id: executor_id, idempotency_key: randomUUID() };
  const create = (override = {}) => f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: admin, payload: { ...payload, ...override } });
  assert.equal((await create({ target_executor_id: foreignId })).statusCode, 404);
  assert.equal((await create()).statusCode, 422);
  await chosen.value('beacon_register', unconfigured);
  assert.equal((await create()).statusCode, 422);
  assert.equal((await chosen.value('beacon_register', registration)).executor_id, executor_id);
  assert.equal((await create({ params: { ego_profile_id: profile } })).statusCode, 422);
  const legacy = await f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: admin, payload: {
    client_id: f.a.id, task_type_id: typeId, params: {}, idempotency_key: randomUUID(),
  } });
  assert.equal(legacy.statusCode, 422);
  const created = await create();
  assert.equal(created.statusCode, 201, created.body);
  const { task_id } = created.json();
  assert.deepEqual((await create()).json(), created.json());
  const initial = (await f.get('tasks/' + task_id)).json();
  assert.equal(initial.definition.version, 2);
  assert.equal(initial.task.task_name, payload.task_name);
  assert.equal(initial.task.target_executor_id, executor_id);
  assert.equal(initial.task.target_executor_name, f.worker.name);
  assert.deepEqual(initial.task.params, {});
  assert.equal(initial.task.dispatch_mode, 'enqueue');
  assert.equal(await chosen.available(), false);
  assert.equal((await sameClient.take('manual')).task, null);
  assert.equal((await foreign.take('manual')).task, null);
  const run = () => f.app.inject({ method: 'POST', url: `/api/v1/tasks/${task_id}/dispatch`, headers: admin, payload: {} });
  assert.equal((await f.app.inject({ method: 'POST', url: `/api/v1/tasks/${task_id}/dispatch`, headers: bearer(f.b.admin_token), payload: {} })).statusCode, 404);
  let notice = 0, leaked = 0;
  chosen.client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { notice++; });
  sameClient.client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { leaked++; });
  await chosen.client.subscribeResource({ uri: queueUri });
  await sameClient.client.subscribeResource({ uri: queueUri });
  const [dispatched, repeated] = await Promise.all([run(), run()]);
  assert.deepEqual(dispatched.json(), { task_id, status: 'pending', dispatch_mode: 'immediate' });
  assert.deepEqual(repeated.json(), dispatched.json());
  await until(() => notice === 1);
  assert.equal(leaked, 0);
  await chosen.transport.terminateSession();
  const getDevice = async () => (await f.get('executors')).json().executors.find((row: { id: string }) => row.id === executor_id);
  const offline = await getDevice();
  assert.equal(offline.status, 'offline');
  assert.equal(offline.plugin_version, registration.plugin_version);
  assert.equal((await create({ idempotency_key: randomUUID() })).statusCode, 201);
  const reconnected = await f.connect();
  assert.equal(await reconnected.available(), false);
  const upgraded = { ...registration, plugin_version: '0.2.1' };
  assert.equal((await reconnected.value('beacon_register', upgraded)).executor_id, executor_id);
  assert.equal((await getDevice()).plugin_version, upgraded.plugin_version);
  assert.equal(await reconnected.available(), true);
  const first = (await reconnected.take('automatic')).task;
  assert.equal(first.id, task_id);
  assert.equal(first.task_name, payload.task_name);
  assert.equal((await run()).json().status, 'running');
});

test('实时业务量按领取累计，重试保留历史，成功统计覆盖筛选及分页', async t => {
  const f = await setup(t, false);
  const device = await f.connect();
  const { executor_id } = await device.value('beacon_register', registration);
  const requested = await f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.a.admin_token), payload: {
    client_id: f.a.id, task_type_id: typeId, task_name: '核对数量', target_executor_id: executor_id, idempotency_key: randomUUID(),
  } });
  assert.equal(requested.statusCode, 201, requested.body);
  const taskId = requested.json().task_id;
  const first = (await device.take('manual')).task;
  assert.equal(first.id, taskId);
  const owner = (claim: string) => ({ task_id: taskId, claim_id: claim });
  const count = (claim: string, completed_count: number) => device.value('beacon_progress', { ...owner(claim), completed_count });
  for (const n of [1, 1, 0]) assert.equal((await count(first.claim_id, n)).completed_count, 1);
  assert.equal((await f.get('tasks/' + taskId)).json().runs[0].completed_count, 1);
  await device.value('beacon_complete', { ...owner(first.claim_id), outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '测试', retryable: true } });
  f.advance(300_000);
  const second = (await device.take('manual')).task;
  assert.equal((await device.call('beacon_progress', { ...owner(first.claim_id), completed_count: 7 })).isError, true);
  assert.deepEqual((await f.get('tasks/' + taskId)).json().runs.map((run: { completed_count: number }) => run.completed_count), [1, 0]);
  const claim = owner(second.claim_id);
  let artifactId: string | undefined;
  for (const { id: step_id } of second.definition.workflow) {
    await device.value('beacon_step', { ...claim, step_id, status: 'running' });
    if (step_id === 'return_evidence') artifactId = (await device.value('beacon_artifact', {
      ...claim, step_id, upload_key: randomUUID(), png_base64: screenshot,
    })).artifact_id;
    await device.value('beacon_step', { ...claim, step_id, status: 'completed' });
  }
  const final = { ...claim, outcome: 'succeeded', result: { completed_count: 1, completed_unit: '次核对', logged_in: true,
    management_entry: '职位管理', page_url: 'https://h.liepin.com/job/showlistpage', screenshot_artifact_id: artifactId } };
  assert.equal((await device.value('beacon_complete', final)).status, 'succeeded');
  assert.equal((await device.value('beacon_complete', final)).status, 'succeeded');
  const list = (await f.get('tasks?limit=1&status=waiting_human')).json();
  assert.deepEqual(list.tasks, []);
  assert.deepEqual(list.summary, { completed_tasks: 1 });
  assert.deepEqual((await f.get('tasks', f.b.admin_token)).json().summary, { completed_tasks: 0 });
});

async function until(condition: () => boolean) {
  for (let n = 0; n < 100; n++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('未收到队列资源更新通知');
}

test('立即单通过客户隔离的订阅唤起，离线后补查，只入队需要手动领取', async t => {
  const f = await setup(t);
  const queued = await f.create('enqueue');
  const immediate = await f.create('immediate');
  const primary = await f.connect();
  const backup = await f.connect();
  const other = await f.connect(f.b.workers[0]!.token);
  const ordinary = await f.connect(f.worker.token, 'dsh');
  assert.deepEqual((await ordinary.client.listTools()).tools.map(tool => tool.name), ['beacon_status']);
  assert.equal(await primary.available(), true);
  assert.equal(await other.available(), false);

  const key = randomUUID();
  const [{ task }, concurrent] = await Promise.all([primary.take('automatic', key), backup.take('automatic', key)]);
  assert.equal(task.id, immediate.task_id);
  assert.equal(concurrent.task.claim_id, task.claim_id);
  assert.equal((await primary.take('manual')).task, null);
  assert.equal((await other.take('manual')).task, null);
  const owner = { task_id: task.id, claim_id: task.claim_id };
  await primary.value('beacon_complete', { ...owner, outcome: 'failed', error: { code: 'PAGE_CHANGED', message: '测试', retryable: false } });
  assert.equal(await primary.available(), false);
  assert.equal((await primary.take('automatic')).task, null);
  assert.equal((await primary.take('manual')).task.id, queued.task_id);

  let notice = 0, leaked = 0;
  primary.client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { notice++; });
  other.client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { leaked++; });
  await primary.client.subscribeResource({ uri: queueUri });
  await other.client.subscribeResource({ uri: queueUri });
  await f.create('immediate');
  await until(() => notice === 1);
  assert.equal(leaked, 0);
  assert.equal(await primary.available(), false);
  await primary.transport.terminateSession();
  const reconnected = await f.connect();
  assert.equal((await reconnected.value('beacon_status')).executor_id, (await backup.value('beacon_status')).executor_id);
  assert.equal((await reconnected.take('manual')).task, null);
});

test('任务列表、创建目录和详情按客户授权，旧任务读取创建时版本', async t => {
  const f = await setup(t);
  const device = await f.connect();
  await device.value('beacon_status');
  const account_id = f.a.accounts[0]!.id;
  const one = await f.create('immediate', { account_id });
  const two = await f.create('enqueue');
  const list = (await f.get('tasks?limit=1')).json();
  assert.deepEqual(list.tasks.map((row: { id: string }) => row.id), [two.task_id]);
  const next = (await f.get('tasks?limit=1&before=' + list.next_before)).json();
  assert.deepEqual(next.tasks.map((row: { id: string }) => row.id), [one.task_id]);
  assert.deepEqual((await f.get('tasks', f.b.admin_token)).json().tasks, []);
  const catalog = (await f.get('task-catalog')).json();
  assert.ok(catalog.task_types.some((row: { id: string }) => row.id === typeId));
  assert.deepEqual(catalog.accounts.map((row: { id: string }) => row.id), [account_id]);
  assert.deepEqual((await f.get('task-catalog', f.b.admin_token)).json().accounts, []);
  const stored = (await f.get('tasks/' + one.task_id)).json();
  assert.equal(stored.task.params.ego_profile_id, profile);
  assert.equal(stored.task.dispatch_mode, 'immediate');
  assert.equal(stored.definition.version, 1);
  assert.deepEqual(stored.runs, []);

  const original = JSON.parse(await readFile(join(f.definitions, 'task-types', typeId + '.json'), 'utf8'));
  const versionTwo = { ...original, version: 2, workflow: [{ ...original.workflow[0], label: '新版标题' }, ...original.workflow.slice(1)] };
  await writeFile(join(f.definitions, 'task-types', typeId + '-2.json'), JSON.stringify(versionTwo));
  const restarted = await openCenter(f);
  t.after(() => restarted.close());
  const detail = await f.detail(one.task_id, restarted);
  assert.equal(detail.definition.version, 1);
  assert.notEqual(detail.definition.workflow[0].label, '新版标题');
  assert.equal((await restarted.service.catalog(f.a.id)).task_types.find(row => row.id === typeId)?.version, 2);
});

test('步骤和截图幂等，租约失效后保留前次时间与证据，新领取重新记录', async t => {
  const f = await setup(t);
  const created = await f.create('immediate');
  const another = await f.create('enqueue');
  const device = await f.connect();
  const { task } = await device.take('automatic');
  const owner = { task_id: task.id, claim_id: task.claim_id };
  const [first, second, check, last] = task.definition.workflow.map((row: { id: string }) => row.id);
  const start = { ...owner, step_id: first, status: 'running', summary: '打开浏览器' };
  assert.equal((await device.call('beacon_step', { ...start, step_id: second })).isError, true);
  const a = await device.value('beacon_step', start);
  f.advance(1000);
  assert.deepEqual(await device.value('beacon_step', start), a);
  await device.value('beacon_step', { ...start, status: 'completed', summary: '已打开' });
  for (const step_id of [second, check]) {
    await device.value('beacon_step', { ...owner, step_id, status: 'running' });
    await device.value('beacon_step', { ...owner, step_id, status: 'completed' });
  }
  await device.value('beacon_step', { ...owner, step_id: last, status: 'running' });
  const upload = { ...owner, step_id: last, upload_key: randomUUID(), png_base64: screenshot };
  const art = await device.value('beacon_artifact', upload);
  assert.deepEqual(await device.value('beacon_artifact', upload), art);
  const before = (await f.get('tasks/' + created.task_id)).json();
  assert.equal(before.artifacts.length, 1);
  assert.equal(before.runs[0].steps[0].started_at, a.step.started_at);
  assert.equal(before.runs[0].steps[0].finished_at, f.now().toISOString());
  assert.deepEqual(before.runs[0].steps.at(-1).artifact_ids, [art.artifact_id]);
  const bytes = await f.get(`tasks/${task.id}/artifacts/${art.artifact_id}`);
  assert.equal(bytes.statusCode, 200);
  assert.match(String(bytes.headers['content-type']), /^image\/png/);
  assert.deepEqual(bytes.rawPayload, Buffer.from(screenshot, 'base64'));
  assert.equal((await f.get(`tasks/${task.id}/artifacts/${art.artifact_id}`, f.b.admin_token)).statusCode, 404);
  assert.equal((await f.get(`tasks/${another.task_id}/artifacts/${art.artifact_id}`)).statusCode, 404);

  f.advance(30_000);
  const pulse = await device.value('beacon_heartbeat', owner);
  f.advance(120_000);
  const denied = await device.call('beacon_step', { ...owner, step_id: last, status: 'completed' });
  assert.equal(denied.isError, true);
  assert.equal((denied.structuredContent as any).error.status, 409);
  await f.app.service.sweep();
  let detail = (await f.get('tasks/' + created.task_id)).json();
  assert.equal(detail.runs[0].steps.at(-1).status, 'failed');
  assert.equal(detail.runs[0].steps.at(-1).summary, 'LEASE_EXPIRED');
  assert.equal(detail.runs[0].finished_at, pulse.lease_expires_at);
  f.advance(300_000);
  const retry = (await device.take('automatic')).task;
  const retryOwner = { task_id: retry.id, claim_id: retry.claim_id };
  assert.notEqual(retry.claim_id, task.claim_id);
  await device.value('beacon_step', { ...retryOwner, step_id: first, status: 'running' });
  await device.value('beacon_step', { ...retryOwner, step_id: first, status: 'waiting_human', summary: '遇到验证码' });
  const wait = { ...retryOwner, outcome: 'waiting_human', wait_reason: 'CAPTCHA' };
  assert.deepEqual(await device.value('beacon_complete', wait), await device.value('beacon_complete', wait));
  detail = (await f.get('tasks/' + created.task_id)).json();
  assert.equal(detail.task.status, 'waiting_human');
  assert.equal(detail.runs.length, 2);
  assert.equal(detail.runs[0].steps.at(-1).artifact_ids[0], art.artifact_id);
  assert.equal(detail.runs[1].steps.length, 1);
  assert.equal(detail.runs[1].steps[0].summary, '遇到验证码');
});
