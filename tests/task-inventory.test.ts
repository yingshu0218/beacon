import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTaskInventoryModule } from '../worker-dsh/native/task-inventory.ts';
import { ModuleRegistry, sessionInstruction } from '../worker-dsh/native/registry.ts';
import type { Claim, Definition } from '../task-center/model.ts';
import { BeaconRunner, type NativeCenter } from '../worker-dsh/native/runner.ts';
import { BeaconMcpClient } from '../worker-dsh/native/mcp-client.ts';
import { bearer, fixture, openCenter } from './support.ts';
import definitionJson from '../definitions/task-types/dsh_task_inventory.json' with { type: 'json' };

const definition = definitionJson as Definition;
const task: Claim = { id: 'task_demo', claim_id: 'evt_demo', client_id: 'cli_demo', task_type_id: definition.id, task_type_version: 1,
  attempt: 1, params: {}, definition, account: null, site: { id: 'local_sample', notes: '' }, lease_expires_at: new Date().toISOString() };
function centerWithStep(step: NativeCenter['step']): NativeCenter {
  return {
    step,
    queueReady: async () => true,
    claim: async () => null,
    heartbeat: async () => ({ lease_expires_at: task.lease_expires_at, cancel_requested: false }),
    progress: async () => {},
    artifact: async () => '',
    complete: async () => {},
  };
}

const report = { tasks: [{ name: '页面核对', objective: '核对入口', trigger: '人工发起', inputs: ['账号标签'],
  steps: [{ id: 'check', action: '核对入口', actor: 'script', success: '入口可见' }],
  output: '核对结果', recovery: '核对现有回执后重试', reusable: ['入口检查'], project_config: ['账号标签'],
  evidence: [{ source_id: 's1', strength: 'documented', basis: '流程说明' }], gaps: [] }], gaps: [] };

test('盘点任务只读批准目录，回传带来源的草案并保持步骤顺序', async t => {
  const root = await mkdtemp(join(tmpdir(), 'beacon-inventory-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, 'approved');
  await mkdir(directory);
  const external = join(root, 'external.md');
  await writeFile(external, '不应读取的内容');
  await writeFile(join(directory, 'procedure.md'), '核对入口。联系 qa@example.test。');
  await writeFile(join(directory, '.env'), '不应读取的文件');
  await symlink(external, join(directory, 'symlink.md'));

  const module = createTaskInventoryModule(directory);
  assert.equal(module.ready(1, { accounts: [] }), true);
  assert.match(sessionInstruction(task, module), /finish/);
  const events: string[] = [];
  const center = centerWithStep(async (_task, update) => { events.push(update.step_id + ':' + update.status); });
  const signal = new AbortController().signal;
  const browser = { profiles: async () => { throw Error('不应读取浏览器'); }, open: async () => { throw Error('不应打开浏览器'); } };
  const run = (args: unknown) => module.run({ task, center, signal, browser, profiles: [], args });

  assert.equal((await run({ op: 'finish', report })).outcome, 'failed');
  const collected = await run({ op: 'collect', path: external });
  assert.equal(collected.outcome, 'succeeded');
  assert.match(JSON.stringify(collected), /procedure\.md/);
  assert.doesNotMatch(JSON.stringify(collected), /external|symlink|\.env|qa@example\.test|不应读取/);
  assert.deepEqual(await run({ op: 'collect' }), collected);
  const result = await run({ op: 'finish', report });
  assert.equal(result.outcome, 'succeeded');
  assert.match(JSON.stringify(result), /"status":"draft"/);
  assert.doesNotMatch(JSON.stringify(result), /核对入口。|qa@example/);
  assert.deepEqual(events, ['collect_sources:running', 'collect_sources:completed', 'draft_report:running', 'draft_report:completed']);
});

test('空资料目录不登记就绪，领取后资料消失时转人工', async t => {
  const root = await mkdtemp(join(tmpdir(), 'beacon-inventory-empty-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const module = createTaskInventoryModule(root);
  assert.equal(module.ready(1, { accounts: [] }), false);
  const events: string[] = [];
  const center = centerWithStep(async (_task, update) => { events.push(update.status); });
  const browser = { profiles: async () => [], open: async () => { throw Error('不应打开浏览器'); } };
  const ctx = { task, center, signal: new AbortController().signal, browser, profiles: [] };
  assert.equal((await module.run({ ...ctx, args: { op: 'collect' } })).outcome, 'waiting_human');
  assert.equal((await module.run({ ...ctx, args: { op: 'finish' } })).outcome, 'waiting_human');
  assert.deepEqual(events, ['running', 'waiting_human']);
});

test('草案引用未读取的来源时拒绝收尾', async t => {
  const root = await mkdtemp(join(tmpdir(), 'beacon-inventory-evidence-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(join(root, 'notes.txt'), '已确认的业务流程');
  const module = createTaskInventoryModule(root);
  const center = centerWithStep(async () => {});
  const browser = { profiles: async () => [], open: async () => { throw Error('不应打开浏览器'); } };
  const ctx = { task, center, signal: new AbortController().signal, browser, profiles: [] };
  await module.run({ ...ctx, args: { op: 'collect' } });
  const result = await module.run({ ...ctx, args: { op: 'finish', report: { tasks: [
    { ...report.tasks[0], evidence: [{ source_id: 's42', strength: 'documented', basis: '不存在的来源' }] },
  ], gaps: [] } } });
  assert.equal(result.outcome, 'failed');
});

test('工作台派发盘点任务，原生插件领取并回传可见的规范草案', async t => {
  const f = await fixture(t);
  const a = { ...f.a, workers: f.a.workers.map(w => ({ ...w, mcp_kind: 'dsh' })) };
  const app = await openCenter({ env: { ...f.env, BEACON_CLIENTS: JSON.stringify([a, f.b]) }, now: () => new Date() });
  t.after(() => app.close());
  const directory = join(f.root, 'approved');
  await mkdir(directory);
  await writeFile(join(directory, 'procedure.md'), '核对入口');
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const modules = new ModuleRegistry().register(createTaskInventoryModule(directory));
  const center = new BeaconMcpClient(new URL('/api/v1/mcp', url), async () => f.worker.token, () => {}, {
    plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: 1, account_ids: [],
    supported_task_types: modules.supported({ accounts: [] }),
  });
  t.after(() => center.close());
  await center.queueReady(AbortSignal.timeout(6000));
  const headers = bearer(f.a.admin_token);
  const agents = await app.inject({ method: 'GET', url: '/api/v1/executors', headers });
  const executor = agents.json().executors[0];
  const made = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers, payload: {
    client_id: a.id, task_type_id: definition.id, task_name: '盘点验收',
    target_executor_id: executor.id, idempotency_key: 'inventory-test',
  } });
  assert.equal(made.statusCode, 201, made.body);
  const path = '/api/v1/tasks/' + made.json().task_id;
  assert.equal((await app.inject({ method: 'POST', url: path + '/dispatch', headers, payload: {} })).statusCode, 200);
  const browser = { profiles: async () => ['test'], open: async () => { throw Error('不应打开浏览器'); } };
  const runner = new BeaconRunner(center, browser, async (_task, _module, run, signal) => {
    assert.equal((await run(signal, { op: 'collect' })).outcome, 'succeeded');
    return run(signal, { op: 'finish', report });
  }, modules, { accountProfiles: {} });
  assert.equal((await runner.take('automatic')).status, 'started');
  await runner.idle();
  const detail = (await app.inject({ method: 'GET', url: path, headers })).json();
  assert.equal(detail.task.status, 'succeeded');
  assert.equal(detail.task.result.status, 'draft');
  assert.equal(detail.task.result.tasks[0].name, '页面核对');
  assert.equal(detail.task.result.sources[0].id, 's1');
  assert.deepEqual(detail.runs[0].steps.map((step: { status: string }) => step.status), ['completed', 'completed']);
  assert.doesNotMatch(JSON.stringify(detail.task.result), /excerpt/);
});
