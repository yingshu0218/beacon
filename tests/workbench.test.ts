import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createTask, dispatchTask, loadArtifact, loadExecutorOverview, loadExecutors, loadTaskList } from '../workbench/api.ts';

test('总览从同一批设备计算在线数，并区分无上报与执行数为零', async () => {
  const { renderOverview } = await import('../workbench/overview.ts');
  const now = new Date('2026-01-02T08:00:00Z');
  const base = { kinds: ['dsh'], last_heartbeat_at: now.toISOString() };
  const html = renderOverview([
    { ...base, id: 'exe_online', name: '上海 <01>', status: 'online', active_executions: [],
      presence: { browser: 'ready', ordinary_running: 3, reported_at: now.toISOString() } },
    { ...base, id: 'exe_offline', name: '杭州', status: 'offline' },
  ], now);
  assert.match(html, /已接入[\s\S]*?<strong>2<\/strong>/);
  assert.match(html, /在线[\s\S]*?<strong>1<\/strong>/);
  assert.match(html, /离线[\s\S]*?<strong>1<\/strong>/);
  assert.match(html, /上海 &lt;01&gt;/);
  assert.match(html, /浏览器就绪[\s\S]*?data-label="执行中">0<\/td>/);
  assert.match(html, /浏览器状态未知[\s\S]*?data-label="执行中">—<\/td>/);
  assert.match(renderOverview([], now), /等待第一台执行器接入/);
});

test('看板仅在同时知道目标和实际完成量时展示进度条', async () => {
  const { renderExecutionBoard } = await import('../workbench/execution-board.ts');
  const now = new Date('2026-01-02T08:00:00Z');
  const at = now.toISOString();
  const row = { id: 'task_example', task_name: '核对任务', status: 'running', dispatch_mode: 'immediate',
    scheduled_at: at, started_at: at, planned_at: null, finished_at: null, wait_reason: null, executor_name: 'DSH',
    target_executor_id: 'exe_example', project_name: null, role_name: null, current_step: '核对入口', completion_unit: '次' } as const;
  const render = (counts: { completed_count?: number; target_count?: number }) =>
    renderExecutionBoard({ running: [{ ...row, ...counts }], planned: [] }, new Set(), undefined, now);
  assert.match(render({ completed_count: 0, target_count: 5 }), /0 \/ 5 次[\s\S]*?<progress[^>]*max="5"[^>]*value="0"/);
  assert.match(render({ completed_count: 7, target_count: 5 }), /7 \/ 5 次[\s\S]*?<progress[^>]*max="5"[^>]*value="5"/);
  assert.match(render({ target_count: 5 }), /目标 5 次/);
  assert.doesNotMatch(render({ target_count: 5 }), /<progress/);
  assert.doesNotMatch(render({ completed_count: 3 }), /<progress/);
});

test('安装指令按系统提供同源安装脚本，并且可以直接发给 DSH', async () => {
  const { pluginInstallInstruction } = await import('../workbench/plugin-install.ts');
  const instruction = pluginInstallInstruction('https://beacon.example');
  assert.match(instruction, /使用本机 Shell/);
  const { version } = JSON.parse(readFileSync(new URL('../worker-dsh/native/package.json', import.meta.url), 'utf8'));
  const scripts = 'https://beacon.example/downloads/beacon-dsh/install-' + version;
  assert.ok(instruction.includes('Windows 下载并运行 ' + scripts + '.ps1'));
  assert.ok(instruction.includes('macOS 下载并用 Bash 运行 ' + scripts + '.sh'));
  assert.match(instruction, /Profile/);
  assert.match(instruction, /重启 DeepSeek Harness/);
});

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

test('执行器版本列明确区分待重启、更新失败和未上报',async()=>{
  const { maintenanceText } = await import('../workbench/api.ts');
  assert.equal(maintenanceText(), '');
  assert.match(maintenanceText({ update:'restart_required', paused:true, target:'1.31.0', sync:'ok', latency_ms:28 }),/1\.31\.0.*待重启.*28 ms/);
  assert.match(maintenanceText({ update:'failed',paused:true,sync:'partial' }),/更新失败.*暂停领取/);
});
