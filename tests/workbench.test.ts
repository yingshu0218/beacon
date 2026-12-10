import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { createTask, dispatchTask, loadArtifact, loadExecutorOverview, loadExecutors, loadTaskList } from '../workbench/api.ts';

test('工作台只从管理接口取当前客户的设备，鉴权失败或网络故障不能变成空列表', async () => {
  const credential = randomBytes(32).toString('hex');
  const response = await loadExecutors(credential, async (url, init) => {
    assert.equal(url, '/api/v1/executors');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + credential);
    assert.equal(init?.cache, 'no-store');
    return Response.json({ executors: [] });
  });
  assert.deepEqual(response, []);
  for (const status of [401, 403, 502]) {
    await assert.rejects(loadExecutors(credential, async () => new Response(null, { status })));
  }
  await assert.rejects(loadExecutors(credential, async () => Response.json({})));
});

test('网页登录后从同源会话读取授权工作台，无需向 JavaScript 提供管理令牌', async () => {
  const clientId = randomBytes(16).toString('hex');
  const devices = await loadExecutors({ clientId }, async (url, init) => {
    assert.equal(url, '/api/v1/executors');
    assert.equal(init?.credentials, 'same-origin');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-beacon-workspace'), clientId);
    return Response.json({ executors: [] });
  });
  assert.deepEqual(devices, []);
});

test('工作台从管理响应读取中台连接器版本及执行器最后登记的版本', async () => {
  const executor = { id: 'exe_example', name: 'DSH', kinds: ['dsh'], status: 'offline',
    last_heartbeat_at: '2026-01-02T00:00:00.000Z', plugin_version: '1.5.0' };
  assert.deepEqual(await loadExecutorOverview({ clientId: 'client-example' }, async () =>
    Response.json({ executors: [executor] }, { headers: { 'x-beacon-connector-version': '0.1.0' } })),
  { connectorVersion: '0.1.0', executors: [executor] });
});

test('工作台的列表、建单与证据请求均带当前客户，建单使用显式模式及幂等键', async () => {
  const clientId = 'client-example';
  const check = (init?: RequestInit) => assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), clientId);
  const list = await loadTaskList(clientId, { status: 'waiting_human', before: 'task_cursor' }, async (url, init) => {
    check(init);
    assert.equal(url, '/api/v1/tasks?status=waiting_human&before=task_cursor');
    return Response.json({ tasks: [], next_before: null });
  });
  assert.deepEqual(list.tasks, []);
  const input = { task_type_id: 'liepin_access_check', params: {}, account_id: null, dispatch_mode: 'immediate', idempotency_key: 'test-order' } as const;
  const created = await createTask(clientId, input, async (url, init) => {
    check(init);
    assert.equal(url, '/api/v1/tasks');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { client_id: clientId, ...input });
    return Response.json({ task_id: 'task_example' }, { status: 201 });
  });
  assert.equal(created.task_id, 'task_example');
  const artifact = await loadArtifact(clientId, 'task_example', 'art_example', async (url, init) => {
    check(init);
    assert.equal(url, '/api/v1/tasks/task_example/artifacts/art_example');
    return new Response('png', { headers: { 'content-type': 'image/png' } });
  });
  assert.equal(artifact.type, 'image/png');
});

test('新版表单只提交业务字段，列表发起使用独立接口', async () => {
  const clientId = 'client-example';
  const input = { task_type_id: 'liepin_access_check', task_name: '核对', target_executor_id: 'exe_example', idempotency_key: 'test-job',
    goal: { target_count: 1, due_at: '2026-01-02T00:00:00.000Z' } };
  await loadTaskList(clientId, { template: input.task_type_id }, async (url, init) => {
    assert.equal(url, '/api/v1/tasks?task_type_id=liepin_access_check');
    assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), clientId);
    return Response.json({ tasks: [], next_before: null, active_executors: [] });
  });
  await createTask(clientId, input, async (url, init) => {
    assert.equal(url, '/api/v1/tasks');
    assert.deepEqual(JSON.parse(String(init?.body)), { client_id: clientId, ...input });
    return Response.json({ task_id: 'task_example' }, { status: 201 });
  });
  const outcome = await dispatchTask(clientId, 'task_example', async (url, init) => {
    assert.equal(url, '/api/v1/tasks/task_example/dispatch');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), clientId);
    assert.deepEqual(JSON.parse(String(init?.body)), {});
    return Response.json({ task_id: 'task_example', status: 'pending', dispatch_mode: 'immediate' });
  });
  assert.equal(outcome.dispatch_mode, 'immediate');
});

test('设备批准和版本发布沿用当前工作台权限', async () => {
  const { approveDevice, publishRelease } = await import('../workbench/api.ts');
  const calls: string[] = [];
  const send: typeof fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), 'client-example');
    calls.push(init?.method + ' ' + url);
    return Response.json({});
  };
  await approveDevice('client-example', 'dev_a', send);
  await publishRelease('client-example', { payload: '{}', signature: 'invalid' }, send);
  assert.deepEqual(calls, ['POST /api/v1/device-enrollments/dev_a/approve', 'PUT /api/v1/plugin-release']);
});

test('执行器列表区分需升级、可升级、当前版本和更高版本', async () => {
  const { pluginStatus } = await import('../workbench/api.ts');
  const policy = { target: '1.23.0', minimum: '1.20.0', devices: [] };
  assert.equal(pluginStatus('1.9.0', policy), '暂停新领单');
  assert.equal(pluginStatus('1.20.0-rc.1', policy), '暂停新领单');
  assert.equal(pluginStatus('1.22.0', policy), '可升级');
  assert.equal(pluginStatus('1.23.0', policy), '已同步');
  assert.equal(pluginStatus('1.24.0', policy), '高于正式版');
  assert.equal(pluginStatus(undefined, policy), '未登记版本');
  assert.equal(pluginStatus('1.20.0'), '');
});
