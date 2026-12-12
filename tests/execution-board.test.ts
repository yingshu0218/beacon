import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bearer, fixture, openCenter } from './support.ts';

const type = 'liepin_access_check';
const orchestration = { schema_version: 1, steps: [
  { id: 'check', action: 'check_login', label: '核对登录', description: '确认已登录的工作台' },
  { id: 'evidence', action: 'verify_access', label: '保存证据', description: '核对入口并留下证据' },
] };
const planned_at = '2026-01-01T00:02:00.000Z';
const boardPath = 'execution-board?from=2026-01-01T00:00:00Z&until=2026-01-02T00:00:00Z';

async function setup(t: TestContext) {
  const f = await fixture(t);
  const a = { ...f.a, workers: f.a.workers.map(w => ({ ...w, mcp_kind: 'dsh' })) };
  const b = { ...f.b, workers: f.b.workers.map(w => ({ ...w, mcp_kind: 'dsh' })) };
  const app = await openCenter({ env: { ...f.env, BEACON_CLIENTS: JSON.stringify([a, b]) }, now: f.now });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  function request(method: 'GET' | 'POST' | 'PATCH', route: string, payload?: object, token = a.admin_token) {
    return app.inject({ method, url: '/api/v1/' + route, payload, headers: bearer(token) });
  }
  async function connect(token: string, actions?: string[], supportsWaits = false) {
    const client = new Client({ name: 'beacon-dsh-native', version: 'test' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/api/v1/mcp', url), { requestInit: { headers: bearer(token) } }));
    t.after(() => client.close());
    async function call(name: string, args: Record<string, unknown> = {}, expectedError = false) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), expectedError, JSON.stringify(result));
      return result.structuredContent as Record<string, any>;
    }
    const { executor_id } = await call('beacon_register', { plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '1.0.0',
      max_concurrency: 1, account_ids: [], ...(supportsWaits ? { step_waits: true } : {}),
      supported_task_types: [{ id: type, version: 3, ready: true, ...(actions ? { workflow_actions: actions } : {}) }] });
    const claim = (mode = 'automatic', request_id = randomUUID()) => call('beacon_claim', { mode, request_id, available_account_ids: [], allow_unbound: true });
    const available = async () => {
      const value = (await client.readResource({ uri: 'beacon://queue' })).contents[0]!;
      assert.ok('text' in value);
      return JSON.parse(value.text).available;
    };
    return { executor_id, call, claim, available };
  }
  return { ...f, a, b, app, connect, request };
}

test('每日计划按当地日期只生成一张已下发执行单，跨日重新安排，暂停可重复提交', async t => {
  const f = await setup(t);
  const actions = ['check_login', 'verify_access'];
  const worker = await f.connect(f.a.workers[0]!.token, actions, true);
  const step_waits = [{ step_id: 'evidence', min_ms: 5000, jitter_ms: 2000 }];
  const plan = { task_type_id: type, task_name: '每日核对', target_executor_id: worker.executor_id,
    local_time: '08:02', time_zone: 'Asia/Shanghai', jitter_seconds: 30,
    idempotency_key: 'daily-check', orchestration, step_waits };
  assert.equal((await f.request('POST', 'daily-plans', { ...plan, local_time: '23:59', jitter_seconds: 60 })).statusCode, 422);
  const made = await f.request('POST', 'daily-plans', plan);
  assert.equal(made.statusCode, 201, made.body);
  const { id } = made.json().plan;
  assert.equal((await f.request('POST', 'daily-plans', plan)).json().plan.id, id);
  assert.deepEqual((await f.request('GET', 'daily-plans', undefined, f.b.admin_token)).json(), { plans: [] });
  assert.equal((await f.request('PATCH', 'daily-plans/' + id, { enabled: false }, f.b.admin_token)).statusCode, 404);
  assert.equal((await f.app.service.scheduleDaily()).length, 0);
  f.advance(120000);
  await Promise.all([f.app.service.scheduleDaily(), f.app.service.scheduleDaily()]);
  const first = (await f.request('GET', boardPath)).json().planned;
  assert.equal(first.length, 1);
  assert.equal(first[0].dispatch_mode, 'immediate');
  assert.ok(first[0].planned_at >= '2026-01-01T00:02:00.000Z' && first[0].planned_at <= '2026-01-01T00:02:30.000Z');
  f.advance(30000);
  const old = await f.connect(f.a.workers[0]!.token, actions);
  assert.equal((await old.claim()).task, null);
  const updated = await f.connect(f.a.workers[0]!.token, actions, true);
  const { task } = await updated.claim();
  assert.deepEqual(task.step_waits, step_waits);
  assert.equal(task.id, first[0].id);
  f.advance(86400000);
  await f.app.service.scheduleDaily();
  const second = (await f.request('GET', 'execution-board?from=2026-01-02T00:00:00Z&until=2026-01-03T00:00:00Z')).json().planned;
  assert.equal(second.length, 1);
  assert.notEqual(second[0].id, first[0].id);
  assert.equal((await f.request('PATCH', 'daily-plans/' + id, { enabled: false })).json().plan.enabled, false);
  f.advance(86400000);
  assert.deepEqual(await f.app.service.scheduleDaily(), []);
});

test('单张执行单保存选定的启动时间，幂等重放和领取保留步骤等待', async t => {
  const f = await setup(t);
  const who = await f.connect(f.a.workers[0]!.token, ['check_login', 'verify_access'], true);
  const input = { client_id: f.a.id, task_type_id: type, task_name: '单次等待',
    target_executor_id: who.executor_id, idempotency_key: 'one-wait', orchestration,
    planned_at, start_jitter_seconds: 30, step_waits: [{ step_id: 'evidence', min_ms: 5000, jitter_ms: 2000 }] };
  assert.equal((await f.request('POST', 'tasks', { ...input, planned_at: undefined })).statusCode, 422);
  assert.equal((await f.request('POST', 'tasks', { ...input, step_waits: [{ step_id: 'check', min_ms: 1, jitter_ms: 0 }] })).statusCode, 422);
  const made = await f.request('POST', 'tasks', input);
  assert.equal(made.statusCode, 201, made.body);
  const route = 'tasks/' + made.json().task_id;
  const detail = (await f.request('GET', route)).json().task;
  assert.ok(detail.planned_at >= planned_at && detail.planned_at <= '2026-01-01T00:02:30.000Z');
  assert.equal((await f.request('POST', 'tasks', input)).statusCode, 200);
  assert.equal((await f.request('GET', route)).json().task.planned_at, detail.planned_at);
  assert.equal((await f.request('POST', route + '/dispatch', {})).statusCode, 200);
  f.advance(150000);
  assert.deepEqual((await who.claim()).task.step_waits, input.step_waits);
});

test('已编排执行单到点由兼容会话领取，快照、实时节点与原计划在重试中保留', async t => {
  const f = await setup(t);
  const old = await f.connect(f.a.workers[0]!.token);
  const other = await f.connect(f.a.workers[1]!.token, ['check_login', 'verify_access']);
  const input = { client_id: f.a.id, task_type_id: type, task_name: '编排验收', target_executor_id: old.executor_id,
    idempotency_key: 'schedule-run', planned_at, orchestration };
  assert.equal((await f.request('POST', 'tasks', input)).statusCode, 422, '最后登记的旧插件未声明编排能力');
  let who = await f.connect(f.a.workers[0]!.token, ['check_login', 'verify_access']);
  assert.equal(who.executor_id, old.executor_id);
  const rejected = await f.request('POST', 'tasks', { ...input, orchestration: { ...orchestration, steps: [{ ...orchestration.steps[0], action: 'unknown' }] } });
  assert.equal(rejected.statusCode, 422);
  const made = await f.request('POST', 'tasks', input);
  assert.equal(made.statusCode, 201, made.body);
  const taskId = made.json().task_id;
  assert.equal((await f.request('POST', 'tasks', input)).json().task_id, taskId);
  let board = (await f.request('GET', boardPath)).json();
  assert.equal(board.planned[0].dispatch_mode, 'enqueue');
  assert.equal(board.planned[0].planned_at, planned_at);
  assert.equal((await who.claim('manual')).task, null);
  const dispatch = await f.request('POST', 'tasks/' + taskId + '/dispatch', {});
  assert.equal(dispatch.statusCode, 200);
  assert.equal(await who.available(), false);
  assert.equal((await who.claim('manual')).task, null);
  f.advance(60000);
  await Promise.all([who.available(), other.available()]);
  f.advance(60000);
  assert.equal(await who.available(), true);
  const reconnectedOld = await f.connect(f.a.workers[0]!.token);
  assert.equal(await reconnectedOld.available(), false);
  assert.equal((await reconnectedOld.claim()).task, null);
  assert.equal((await other.claim()).task, null);
  who = await f.connect(f.a.workers[0]!.token, ['check_login', 'verify_access']);
  const key = randomUUID();
  const { task } = await who.claim('automatic', key);
  assert.equal(task.id, taskId);
  assert.deepEqual(task.orchestration, orchestration);
  assert.equal(task.task_type_version, 3);
  assert.equal((await who.claim('automatic', key)).task.claim_id, task.claim_id);
  const owner = { task_id: task.id, claim_id: task.claim_id };
  await who.call('beacon_step', { ...owner, step_id: 'evidence', status: 'running' }, true);
  await who.call('beacon_step', { ...owner, step_id: 'check', status: 'running' });
  await who.call('beacon_progress', { ...owner, completed_count: 1 });
  board = (await f.request('GET', boardPath)).json();
  assert.equal(board.running[0].current_step, '核对登录');
  assert.equal(board.running[0].completed_count, 1);
  assert.equal(board.planned[0].status, 'running');
  assert.deepEqual((await f.request('GET', boardPath, undefined, f.b.admin_token)).json(), { running: [], planned: [] });
  assert.equal((await f.request('GET', boardPath, undefined, f.worker.token)).statusCode, 403);
  await who.call('beacon_complete', { ...owner, outcome: 'failed', error: { code: 'TEST', message: '测试', retryable: true } });
  board = (await f.request('GET', boardPath)).json();
  assert.deepEqual(board.running, []);
  assert.equal(board.planned[0].planned_at, planned_at);
  assert.equal(board.planned[0].scheduled_at, '2026-01-01T00:07:00.000Z');
  assert.equal(board.planned[0].status, 'pending');
  assert.deepEqual((await f.request('GET', 'tasks/' + taskId)).json().task.orchestration, orchestration);
  f.advance(300000);
  who = await f.connect(f.a.workers[0]!.token, ['check_login', 'verify_access']);
  const retry = (await who.claim()).task;
  assert.notEqual(retry.claim_id, task.claim_id);
  assert.deepEqual(retry.orchestration, orchestration);
  const retryOwner = { task_id: retry.id, claim_id: retry.claim_id };
  await who.call('beacon_step', { ...retryOwner, step_id: 'check', status: 'running' });
  await who.call('beacon_step', { ...retryOwner, step_id: 'check', status: 'completed' });
  await who.call('beacon_step', { ...retryOwner, step_id: 'evidence', status: 'running' });
  const { artifact_id } = await who.call('beacon_artifact', { ...retryOwner, step_id: 'evidence', upload_key: randomUUID(),
    png_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==' });
  await who.call('beacon_step', { ...retryOwner, step_id: 'evidence', status: 'completed' });
  const finished = await who.call('beacon_complete', { ...retryOwner, outcome: 'succeeded', result: { completed_count: 1,
    completed_unit: '次核对', logged_in: true, management_entry: '职位管理', page_url: 'https://h.liepin.com/job/showlistpage', screenshot_artifact_id: artifact_id } });
  assert.equal(finished.status, 'succeeded');
  board = (await f.request('GET', boardPath)).json();
  assert.equal(board.planned[0].completed_count, 1, '成功后以已校验结果为准，即使最后一次领取没有上报中间计数');
  assert.equal(board.planned[0].target_count, 1);
});

test('看板采用原计划半开区间，包含任意日期的有效运行，旧插件可领取未编排定时单', async t => {
  const f = await setup(t);
  const who = await f.connect(f.worker.token);
  const input = { client_id: f.a.id, task_type_id: type, task_name: '普通计划', target_executor_id: who.executor_id };
  async function make(key: string, fields: object = {}) {
    const res = await f.request('POST', 'tasks', { ...input, idempotency_key: key, ...fields });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().task_id;
  }
  const now = await make('now');
  const later = await make('later', { planned_at });
  const draft = await make('draft', { planned_at });
  await make('tomorrow', { planned_at: '2026-01-02T00:00:00.000Z' });
  await f.request('POST', 'tasks/' + now + '/dispatch', {});
  await f.request('POST', 'tasks/' + later + '/dispatch', {});
  const { task } = await who.claim();
  assert.equal(task.id, now);
  assert.equal(task.orchestration, undefined);
  const today = (await f.request('GET', boardPath)).json();
  assert.deepEqual(today.planned.map((row: { id: string }) => row.id), [now, later, draft]);
  const tomorrow = (await f.request('GET', 'execution-board?from=2026-01-02T00:00:00Z&until=2026-01-03T00:00:00Z')).json();
  assert.equal(tomorrow.planned.length, 1);
  assert.equal(tomorrow.running[0].id, now);
  assert.equal((await f.request('GET', 'execution-board?from=2026-01-02T00:00:00Z&until=2026-01-02T00:00:00Z')).statusCode, 422);
  await who.call('beacon_complete', { task_id: now, claim_id: task.claim_id, outcome: 'waiting_human', wait_reason: 'TEST' });
  f.advance(120000);
  const reconnected = await f.connect(f.worker.token);
  const claim = await reconnected.claim();
  assert.equal(claim.task.id, later);
  await reconnected.call('beacon_complete', { task_id: later, claim_id: claim.task.claim_id, outcome: 'waiting_human', wait_reason: 'TEST' });
  assert.equal((await reconnected.claim('manual')).task, null, '到点也不能手动领取尚未发起的定时单');
});

test('今日按设备排两张具体执行单，批量下发原子且在各自时刻领取', async t => {
  const f = await setup(t);
  const a = await f.connect(f.worker.token);
  const a2 = await f.connect(f.a.workers[1]!.token);
  const b = await f.connect(f.b.workers[0]!.token);
  const make = async (client: typeof f.a, target: string, title: string) => {
    const made = await f.request('POST', 'tasks', { client_id: client.id, task_type_id: type, task_name: title,
      target_executor_id: target, idempotency_key: randomUUID() }, client.admin_token);
    assert.equal(made.statusCode, 201);
    return made.json().task_id as string;
  };
  const morning = await make(f.a, a.executor_id, '早班核对');
  const afternoon = await make(f.a, a2.executor_id, '午班核对');
  const foreign = await make(f.b, b.executor_id, '其他客户核对');
  const planned = [
    { task_id: morning, planned_at: '2026-01-01T00:01:00Z' },
    { task_id: afternoon, planned_at: planned_at },
  ];
  const publish = (tasks: typeof planned) => f.request('POST', 'execution-board/dispatch', { tasks });
  const list = (await f.request('GET', boardPath + '&include_drafts=true')).json();
  assert.equal(list.planned.length, 0);
  assert.deepEqual(new Map(list.drafts.map((task: { id: string; target_executor_id: string }) => [task.id, task.target_executor_id])),
    new Map([[morning, a.executor_id], [afternoon, a2.executor_id]]));
  assert.equal((await publish([planned[0]!, { ...planned[1]!, task_id: foreign }])).statusCode, 404);
  assert.equal((await publish([planned[0]!, { ...planned[0]! }])).statusCode, 422);
  assert.equal((await f.request('GET', 'tasks/' + morning)).json().task.planned_at, null, '坏记录导致整批回滚');
  const dispatched = await publish(planned);
  assert.equal(dispatched.statusCode, 200, dispatched.body);
  assert.deepEqual(dispatched.json().tasks.map((task: { task_id: string }) => task.task_id), [morning, afternoon]);
  assert.equal((await publish(planned)).statusCode, 200);
  assert.equal((await publish([{ ...planned[0]!, planned_at }])).statusCode, 409);
  assert.equal((await a.claim()).task, null);
  f.advance(60_000);
  assert.equal((await a.claim()).task.id, morning);
  assert.equal((await a2.claim()).task, null);
  f.advance(60_000);
  assert.equal((await a2.claim()).task.id, afternoon);
  assert.equal((await publish(planned)).statusCode, 200, '跨过执行时间重复下发仍返回同一记录');
  const board = (await f.request('GET', boardPath + '&include_drafts=true')).json();
  assert.deepEqual(board.planned.map((task: { id: string }) => task.id), [morning, afternoon]);
  assert.equal(board.running.length, 2);
  assert.deepEqual(board.drafts, []);
});

test('插件可以发起本机的具体执行单并读取中台状态，其他执行器和客户不能读写', async t => {
  const f = await setup(t);
  const mine = await f.connect(f.worker.token);
  const other = await f.connect(f.a.workers[1]!.token);
  const foreign = await f.connect(f.b.workers[0]!.token);
  const made = await f.request('POST', 'tasks', { client_id: f.a.id, task_type_id: type, task_name: '插件发起验收',
    target_executor_id: mine.executor_id, idempotency_key: 'device-start' });
  assert.equal(made.statusCode, 201);
  const { task_id } = made.json();
  assert.equal((await mine.call('beacon_list_assigned_tasks', { task_id })).tasks[0].dispatch_mode, 'enqueue');
  for (const worker of [other, foreign]) {
    assert.deepEqual((await worker.call('beacon_list_assigned_tasks')).tasks, []);
    assert.deepEqual((await worker.call('beacon_list_assigned_tasks', { task_id })).tasks, []);
    assert.equal((await worker.call('beacon_dispatch_task', { task_id }, true)).error.status, 404);
  }
  const [initiated, web] = await Promise.all([mine.call('beacon_dispatch_task', { task_id }),
    f.request('POST', 'tasks/' + task_id + '/dispatch', {})]);
  assert.equal(initiated.task_id, task_id);
  assert.equal(web.json().task_id, task_id);
  const { task } = await mine.claim();
  assert.equal(task.id, task_id);
  assert.equal((await mine.claim()).task, null);
  await mine.call('beacon_complete', { task_id, claim_id: task.claim_id, outcome: 'waiting_human', wait_reason: 'TEST' });
  const row = (await mine.call('beacon_list_assigned_tasks', { task_id })).tasks[0];
  assert.equal(row.status, 'waiting_human');
  assert.equal(row.wait_reason, 'TEST');
  const board = (await f.request('GET', boardPath)).json();
  assert.equal(board.planned[0].status, row.status);
});

test('日程自动保存可回读、取消和重复提交，客户隔离，未下发的计划到点也不领取', async t => {
  const f = await setup(t);
  const a = await f.connect(f.worker.token);
  const made = await f.request('POST', 'tasks', { client_id: f.a.id, task_type_id: type, task_name: '时间轴保存',
    target_executor_id: a.executor_id, idempotency_key: 'save-timeline' });
  assert.equal(made.statusCode, 201);
  const { task_id } = made.json();
  const url = 'tasks/' + task_id + '/schedule';
  const save = (next: string | null, before: string | null, token = f.a.admin_token) =>
    f.request('PATCH', url, { planned_at: next, expected_planned_at: before }, token);
  const read = async () => (await f.request('GET', 'tasks/' + task_id)).json();
  const initial = await read();
  assert.equal((await save(planned_at, null, f.b.admin_token)).statusCode, 404);
  assert.equal((await save(planned_at, null, f.worker.token)).statusCode, 403);
  for (const bad of ['2025-12-31T23:59:00Z', '2026-02-31T08:03:00Z', '2026-01-02T08:00:00+08:00']) {
    assert.equal((await save(bad, null)).statusCode, 422);
  }
  assert.equal((await f.request('PATCH', url, { planned_at, expected_planned_at: null, target_executor_id: 'changed' })).statusCode, 422);
  assert.equal((await f.request('PATCH', url, { planned_at })).statusCode, 422);
  const saved = await save(planned_at, null);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), { task_id, planned_at });
  const first = await read();
  assert.equal(first.task.dispatch_mode, 'enqueue');
  assert.equal(first.task.status, 'pending');
  assert.equal(first.task.scheduled_at, planned_at);
  assert.deepEqual(first.events, initial.events);
  f.advance(1000);
  assert.equal((await save(planned_at, null)).statusCode, 200);
  assert.equal((await read()).task.updated_at, first.task.updated_at);
  const board = (await f.request('GET', boardPath + '&include_drafts=true')).json();
  assert.equal(board.drafts[0].planned_at, planned_at);
  assert.equal(board.planned[0].id, task_id);
  const next = '2026-01-01T00:03:21.000Z';
  assert.equal((await save(next, null)).statusCode, 409);
  assert.equal((await save(next, planned_at)).statusCode, 200);
  assert.equal((await save(null, planned_at)).statusCode, 409);
  assert.equal((await save(null, next)).statusCode, 200);
  assert.equal((await save(null, next)).statusCode, 200);
  const cleared = await read();
  assert.equal(cleared.task.planned_at, null);
  assert.equal(cleared.task.scheduled_at, f.now().toISOString());
  assert.equal(cleared.task.dispatch_mode, 'enqueue');
  assert.equal((await save(planned_at, null)).statusCode, 200);
  f.advance(125_000);
  assert.equal(await a.available(), false);
  assert.equal((await a.claim()).task, null);
  assert.equal((await a.claim('manual')).task, null);
  assert.equal((await save(next, planned_at)).statusCode, 200);
  const send = (time: string) => f.request('POST', 'execution-board/dispatch',
    { tasks: [{ task_id, planned_at: time, expected_planned_at: time }] });
  assert.equal((await send('2026-01-01T00:04:00Z')).statusCode, 409);
  assert.equal((await read()).task.dispatch_mode, 'enqueue');
  assert.equal((await send(next)).statusCode, 200);
  assert.equal((await send(next)).statusCode, 200);
  assert.equal((await save(null, next)).statusCode, 409);
  assert.equal((await save(next, next)).statusCode, 409);
  f.advance(80000);
  assert.equal((await a.claim()).task.id, task_id);
});

test('两个窗口同时拖同一张执行单仅一个成功，不覆盖更晚的改时', async t => {
  const f = await setup(t);
  const a = await f.connect(f.worker.token);
  const input = { client_id: f.a.id, task_type_id: type, task_name: '冲突核对', target_executor_id: a.executor_id,
    idempotency_key: 'time-race', planned_at };
  const { task_id } = (await f.request('POST', 'tasks', input)).json();
  const saves = await Promise.all(['2026-01-01T01:00:00Z', '2026-01-01T02:00:00Z'].map(time =>
    f.request('PATCH', 'tasks/' + task_id + '/schedule', { planned_at: time, expected_planned_at: planned_at })));
  assert.deepEqual(saves.map(r => r.statusCode).sort(), [200, 409]);
  const winner = saves.find(r => r.statusCode === 200)!.json().planned_at;
  assert.equal((await f.request('GET', 'tasks/' + task_id)).json().task.planned_at, winner);
  assert.equal((await f.request('POST', 'tasks', input)).json().task_id, task_id);
  assert.equal((await f.request('GET', 'tasks/' + task_id)).json().task.planned_at, winner);
});
