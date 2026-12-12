import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ulid } from 'ulid';
import { bearer, fixture, openCenter } from './support.ts';

const type = 'liepin_access_check';
async function setup(t: TestContext) {
  const f = await fixture(t);
  const accounts = Array.from({ length: 4 }, (_, n) => ({
    id: 'acc_' + ulid(), site_id: 'liepin', label: '验收账号 ' + n, worker_name: f.a.workers[n === 3 ? 1 : 0]!.name,
  }));
  const client = { ...f.a, accounts, workers: f.a.workers.map(w => ({ ...w, mcp_kind: 'dsh' })) };
  const app = await openCenter({ env: { ...f.env, BEACON_CLIENTS: JSON.stringify([client, f.b]) }, now: f.now });
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  async function connect(token: string, entry = false) {
    const sdk = new Client({ name: entry ? 'entry-agent' : 'beacon-dsh-native', version: 'test' });
    const transport = new StreamableHTTPClientTransport(new URL('/api/v1/' + (entry ? 'entry/mcp' : 'mcp'), endpoint),
      { requestInit: { headers: bearer(token) } });
    await sdk.connect(transport);
    t.after(() => sdk.close());
    const call = (name: string, args: Record<string, unknown> = {}) => sdk.callTool({ name, arguments: args });
    async function value(name: string, args: Record<string, unknown> = {}) {
      const result = await call(name, args);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent as Record<string, any>;
    }
    return { call, value, transport };
  }
  async function request(method: 'GET' | 'POST' | 'PATCH' | 'PUT', route: string, payload?: Record<string, unknown>, token = f.a.admin_token) {
    return app.inject({ method, url: '/api/v1/' + route, payload, headers: bearer(token) });
  }
  const newProject = (extra: Record<string, unknown> = {}) => request('POST', 'projects', {
    name: '招聘核对项目', objective: '验证工作台的职位管理入口', task_type_id: type, idempotency_key: randomUUID(), ...extra,
  });
  return { ...f, accounts, connect, request, newProject };
}

test('工作空间导入按客户和模板去重，小红书评论模板已启用，其余四个占位任务可建项目并拒绝执行', async t => {
  const f = await setup(t);
  const agent = await f.connect(f.a.admin_token, true);
  const base = { name: '项目一', objective: '目标一', idempotency_key: randomUUID(), source_key: 'a'.repeat(64) };
  const catalog = await agent.value('beacon_list_templates', { include_drafts: true });
  const drafts = catalog.templates.filter((r: { draft?: boolean }) => r.draft);
  assert.deepEqual(drafts.map((r: { name: string }) => r.name).sort(), ['小红书互关', '抖音互关', '抖音获客', '猎头招聘'].sort());
  const selected = drafts[0].id;
  const first = (await agent.value('beacon_import_project', { ...base, task_type_id: selected })).project;
  const second = (await agent.value('beacon_import_project', { ...base, task_type_id: selected,
    name: '项目更新', idempotency_key: randomUUID() })).project;
  const split = (await agent.value('beacon_import_project', { ...base, idempotency_key: randomUUID(), task_type_id: drafts[1].id })).project;
  assert.equal(first.id, second.id);
  assert.equal(second.name, '项目更新');
  assert.equal((await agent.value('beacon_import_project', { ...base, task_type_id: selected })).project.name, '项目更新');
  assert.notEqual(first.id, split.id);
  assert.equal((await f.request('GET', 'projects/' + first.id, undefined, f.b.admin_token)).statusCode, 404);
  const rejected = await f.request('POST', 'tasks', { client_id: f.a.id, task_type_id: selected, idempotency_key: randomUUID(),
    task_name: '尝试执行占位', target_executor_id: 'exe_example', project_id: first.id, role_name: '验收' });
  assert.equal(rejected.statusCode, 422);
  assert.match(rejected.json().error.message, /占位/);
});

test('同一台已升级 DSH 同时运行三条，角色和步骤可追溯，项目串行不阻塞其他项目', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  const other = await f.connect(f.a.workers[1]!.token);
  const register = (ids: string[], max_concurrency: number | null) => ({
    plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '0.4.0', account_ids: ids, max_concurrency,
    supported_task_types: [{ id: type, version: 3, ready: true }],
  });
  const ids = f.accounts.slice(0, 3).map(a => a.id);
  const { executor_id } = await worker.value('beacon_register', register(ids, null));
  const second = await other.value('beacon_register', register([f.accounts[3]!.id], 1));
  assert.notEqual(second.executor_id, executor_id);
  const observation = { title: '指定 DSH 会话', status: 'running', steps: [{ summary: '核对中', status: 'in_progress' }] };
  await worker.value('beacon_presence', { browser: 'ready', ordinary_running: 2, observed_session: observation });
  assert.equal((await worker.call('beacon_presence', { browser: 'ready', ordinary_running: 2,
    observed_session: { ...observation, transcript: '不能提交' } })).isError, true);
  const projects = await Promise.all(ids.map((account_id, i) => f.newProject({ account_id, name: '项目 ' + i,
    allow_parallel: i !== 0 }).then(response => { assert.equal(response.statusCode, 201, response.body); return response.json().project; })));
  async function create(i: number, title: string, fields: Record<string, unknown> = {}) {
    const made = await f.request('POST', 'tasks', { client_id: f.a.id, task_type_id: type, task_name: title, role_name: title,
      project_id: projects[i]!.id, target_executor_id: executor_id, idempotency_key: randomUUID(), ...fields });
    assert.equal(made.statusCode, 201, made.body);
    assert.equal((await f.request('POST', 'tasks/' + made.json().task_id + '/dispatch', {})).statusCode, 200);
    return made.json().task_id as string;
  }
  const first = await create(0, '角色一');
  const queued = await create(0, '应保持排队');
  const third = await create(1, '角色二');
  const fourth = await create(2, '角色三');
  const claim = () => worker.value('beacon_claim', { mode: 'automatic', request_id: randomUUID(),
    available_account_ids: ids, allow_unbound: false });
  const tasks = await Promise.all([claim(), claim(), claim()]);
  assert.deepEqual(tasks.map(r => r.task.id).sort(), [first, third, fourth].sort());
  const owner = (entry: typeof tasks[number]) => ({ task_id: entry.task.id, claim_id: entry.task.claim_id });
  const original = tasks.find(t => t.task.id === first)!;
  const session_id = 'session-' + randomUUID();
  await worker.value('beacon_session', { ...owner(original), session_id });
  assert.equal((await worker.call('beacon_session', { ...owner(tasks.find(t => t.task.id === third)!), session_id })).isError, true);
  await worker.value('beacon_step', { ...owner(original), step_id: 'scope', status: 'running',
    workflow: [{ id: 'scope', label: '执行器的实际步骤', description: '测试现场' }] });
  const { executors } = (await f.request('GET', 'executors')).json();
  const row = executors.find((item: { id: string }) => item.id === executor_id);
  assert.equal(row.presence.ordinary_running, 2);
  assert.deepEqual(row.presence.observed_session, observation);
  assert.deepEqual((await f.request('GET', 'executors', undefined, f.b.admin_token)).json().executors, []);
  assert.equal(row.active_executions.length, 3);
  assert.equal(row.active_executions.find((item: { id: string }) => item.id === first).step, '执行器的实际步骤');
  assert.equal((await f.request('GET', 'tasks?project_id=' + projects[1].id, undefined, f.b.admin_token)).statusCode, 404);
  await worker.value('beacon_register', register(ids, 2));
  await worker.value('beacon_complete', { ...owner(original), outcome: 'failed',
    error: { code: 'EXECUTOR_ERROR', message: '测试结束', retryable: false } });
  assert.equal((await claim()).task, null);
  await worker.value('beacon_register', register(ids, null));
  const freed = await claim();
  assert.equal(freed.task.id, queued);
  await worker.value('beacon_complete', { ...owner(freed), outcome: 'waiting_human', wait_reason: 'TEST' });
  const resumed = await create(0, '续接角色', { resume_from: owner(original) });
  const resumedTask = await worker.value('beacon_claim', { mode: 'automatic', request_id: randomUUID(),
    available_account_ids: [ids[0]], allow_unbound: false });
  assert.equal(resumedTask.task.id, resumed);
  assert.equal(resumedTask.task.resume_session_id, session_id);
  await worker.value('beacon_session', { ...owner(resumedTask), session_id });
  const detail = (await f.request('GET', 'tasks/' + resumed)).json();
  assert.equal(detail.task.resume_session_id, session_id);
  assert.equal((await f.request('GET', 'tasks/' + third)).json().task.status, 'running');
  f.advance(90_001);
  const stale = (await f.request('GET', 'executors')).json().executors.find((item: { id: string }) => item.id === executor_id);
  assert.equal(stale.presence, undefined);
});

test('MCP 动作快照拒绝日志原文并只对本客户可见，兼容不带动作快照的插件', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  await worker.value('beacon_register', { plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '0.4.2',
    max_concurrency: null, account_ids: [], supported_task_types: [] });
  const run = { run_id: '0123456789abcdef01234567', status: 'running', steps: { goto: { status: 'completed', duration_ms: 1200 },
    'title.fill': { status: 'running' } } };
  const present = (runs?: unknown[]) => ({ browser: 'ready', ordinary_running: 1, observed_session: {
    status: 'running', title: '指定观察', steps: [], ...(runs ? { action_runs: runs } : {}) } });
  await worker.value('beacon_presence', present([run]));
  assert.equal((await worker.call('beacon_presence', present([{ ...run, steps: { goto: { status: 'completed', readback: 'private' } } }]))).isError, true);
  assert.equal((await worker.call('beacon_presence', present([{ ...run, steps: { 'unknown.action': { status: 'completed' } } }]))).isError, true);
  assert.deepEqual((await f.request('GET', 'executors')).json().executors[0].presence.observed_session.action_runs, [run]);
  assert.deepEqual((await f.request('GET', 'executors', undefined, f.b.admin_token)).json().executors, []);
  await worker.value('beacon_presence', present());
  assert.equal((await f.request('GET', 'executors')).json().executors[0].presence.observed_session.action_runs, undefined);
});

test('执行器只向本客户上报岗位阶段和计数，拒绝无依据的批次去向与私有字段', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  await worker.value('beacon_register', { plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '0.4.3',
    max_concurrency: null, account_ids: [], supported_task_types: [] });
  const browser = { phase: 'browser', state: 'running', job: { position: 1, completed: 0, total: 2 } };
  const posted = { phase: 'posted', state: 'completed', job: { position: 1, completed: 1, total: 2 }, decision: 'next' };
  const present = (posting: unknown) => ({ browser: 'ready', ordinary_running: 1,
    observed_session: { title: '指定观察', status: 'running', steps: [], posting } });
  await worker.value('beacon_presence', present(browser));
  assert.equal((await worker.call('beacon_presence', present({ ...browser, decision: 'done' }))).isError, true);
  assert.equal((await worker.call('beacon_presence', present({ ...posted, decision: 'done' }))).isError, true);
  assert.equal((await worker.call('beacon_presence', present({ ...posted, job: { ...posted.job, completed: 2 } }))).isError, true);
  assert.equal((await worker.call('beacon_presence', present({ ...posted, run_key: randomUUID() }))).isError, true);
  assert.deepEqual((await f.request('GET', 'executors')).json().executors[0].presence.observed_session.posting, browser);
  await worker.value('beacon_presence', present(posted));
  const observation = (await f.request('GET', 'executors')).json().executors[0].presence.observed_session;
  assert.deepEqual(observation.posting, posted);
  assert.equal(observation.action_runs, undefined);
  assert.deepEqual((await f.request('GET', 'executors', undefined, f.b.admin_token)).json().executors, []);
});

test('上架区间在中台换算，重报稳定，前后矛盾和执行器自报耗时被拒绝', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  await worker.value('beacon_register', { plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '0.4.4',
    max_concurrency: null, account_ids: [], supported_task_types: [] });
  const at = (s: number) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + s * 1000).toISOString();
  const timeline = [
    { node: 'prepare', started_at: at(1), finished_at: at(3) }, { node: 'browser', started_at: at(3), finished_at: at(8) },
    { node: 'risk', started_at: at(8), finished_at: at(20) }, { node: 'browser', started_at: at(20), finished_at: at(24) },
    { node: 'posted', started_at: at(24), finished_at: at(27) }, { node: 'next', started_at: at(27), finished_at: at(27) },
  ];
  const posting = { phase: 'posted', state: 'completed', job: { position: 1, completed: 1, total: 2 }, decision: 'next', timeline };
  const presence = (snapshot: unknown) => ({ browser: 'ready', ordinary_running: 1,
    observed_session: { title: '指定观察', status: 'running', steps: [], posting: snapshot } });
  await worker.value('beacon_presence', presence(posting));
  await worker.value('beacon_presence', presence(posting));
  assert.equal((await worker.call('beacon_presence', presence({ ...posting, timings: [] }))).isError, true);
  assert.equal((await worker.call('beacon_presence', presence({ ...posting, timeline: [timeline[1], timeline[0]] }))).isError, true);
  const received = (await f.request('GET', 'executors')).json().executors[0].presence.observed_session.posting;
  assert.equal(received.timeline, undefined);
  assert.deepEqual(received.timings, [{ node: 'prepare', duration_ms: 2000 }, { node: 'browser', duration_ms: 9000 },
    { node: 'risk', duration_ms: 12_000 }, { node: 'posted', duration_ms: 3000 }, { node: 'next', duration_ms: 0 }]);
});

test('小红书共用动作模板，跨项目锁定资料和账号，按登记领取且不暴露资料给其他客户', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  const task_type_id = 'xiaohongshu_leads';
  const reg = (account_ids: string[]) => worker.value('beacon_register', {
    plugin_id: 'beacon.dsh', protocol_version: 1, plugin_version: '1.30.0', account_ids, max_concurrency: null, platform: 'win32', arch: 'x64', script_api: 1,
    supported_task_types: [{ id: task_type_id, version: 2, ready: true }],
  });
  const { executor_id } = await reg([]);
  const ids: string[] = [];
  const materials = (tag: string) => ({ keywords: [tag], references: [{ name: '指南.md', text: tag }], talk_tracks: ['话术' + tag] });
  for (const tag of ['甲','乙']) {
    const body = { label: tag, executor_id, site_id: 'xiaohongshu' };
    const made = await f.request('POST','accounts',body);
    assert.equal(made.statusCode,201,made.body);
    ids.push(made.json().account.id);
    assert.equal((await f.request('POST','accounts',body)).json().account.id,ids.at(-1));
    assert.equal((await f.request('POST','accounts',body,f.b.admin_token)).statusCode,404);
  }
  assert.notEqual(ids[0],ids[1]);
  await reg(ids);
  assert.deepEqual((await worker.value("beacon_account_list")).accounts.map((a: {id:string}) => a.id).sort(), [...ids].sort());
  const another = await f.connect(f.a.workers[1]!.token);
  assert.deepEqual((await another.value("beacon_account_list")).accounts, []);
  assert.equal((await f.request('POST','scripts',{name:'xiaohongshu-leads',version:1,platform:'any',entry:'xhs-flow.js',api_version:1,source:'// test'})).statusCode,201);
  const binding = await f.request('PUT','task-types/'+task_type_id+'/scripts',{task_type_version:2,script_name:'xiaohongshu-leads',api_version:1});
  assert.equal(binding.statusCode,200,binding.body);
  const base = {client_id:f.a.id,task_type_id,task_name:'验证',target_executor_id:executor_id};
  assert.equal((await f.request('POST','tasks',{...base,idempotency_key:randomUUID()})).statusCode,422);
  assert.equal((await f.newProject({materials:materials('无效')})).statusCode,422);
  for (const [i,tag] of ['甲','乙'].entries()) {
    const response = await f.newProject({task_type_id,name:tag,objective:tag,account_id:ids[i],materials:materials(tag)});
    assert.equal(response.statusCode,201,response.body);
    const project_id = response.json().project.id;
    assert.equal((await f.request('GET','projects/'+project_id,undefined,f.b.admin_token)).statusCode,404);
    const task = await f.request('POST','tasks',{...base,project_id,role_name:tag,idempotency_key:randomUUID()});
    assert.equal(task.statusCode,201,task.body);
    assert.equal((await f.request('PATCH','projects/'+project_id,{materials:materials('新版')})).statusCode,200);
    assert.deepEqual((await f.request('GET','projects/'+project_id)).json().project.materials,materials('新版'));
    assert.equal((await f.request('POST','tasks/'+task.json().task_id+'/dispatch',{})).statusCode,200);
  }
  assert.doesNotMatch((await f.request('GET','projects')).body,/话术新版/);
  for (const [i,tag] of ['甲','乙'].entries()) {
    const { task } = await worker.value('beacon_claim',{mode:'automatic',request_id:randomUUID(),available_account_ids:[ids[i]],allow_unbound:false});
    assert.equal(task.account.id,ids[i]);
    assert.deepEqual(task.params.materials,materials(tag));
    assert.equal(task.params.objective,tag);
    assert.equal(task.script.name,'xiaohongshu-leads');
    const owner = { task_id:task.id, claim_id:task.claim_id };
    assert.equal((await worker.value('beacon_script_get',owner)).source,'// test');
    for (const step of task.definition.workflow) {
      await worker.value('beacon_step',{ ...owner, step_id:step.id, status:'running' });
      await worker.value('beacon_step',{ ...owner, step_id:step.id, status:'completed' });
    }
    await worker.value('beacon_complete',{ ...owner, outcome:'succeeded',
      result:{completed_count:0,completed_unit:'条评论',dry_run:true} });
    assert.equal((await f.request('GET','tasks/'+task.id)).json().task.status,'succeeded');
  }
});

test('账号恢复限本客户和小红书站点，重放保持幂等', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  const { executor_id } = await worker.value('beacon_register',{plugin_version:'1.30.0',supported_task_types:[]});
  const made = await f.request('POST','accounts',{site_id:'xiaohongshu',label:'甲',executor_id});
  const path = 'accounts/'+made.json().account.id;
  assert.equal((await f.request('PATCH',path,{status:'active'},f.b.admin_token)).statusCode,404);
  assert.equal((await f.request('PATCH','accounts/'+f.accounts[0]!.id,{status:'active'})).statusCode,404);
  for (let i=0;i<2;i++) assert.equal((await f.request('PATCH',path,{status:'active'})).json().account.status,'active');
});

test('DSH 主动核对已登记模板及脚本，仅回报白名单内的维护状态', async t => {
  const f = await setup(t);
  const worker = await f.connect(f.worker.token);
  const { executor_id } = await worker.value('beacon_register', {
    plugin_id:'beacon.dsh',protocol_version:1,plugin_version:'1.31.0',account_ids:[],max_concurrency:null,
    supported_task_types:[{id:'xiaohongshu_leads',version:2,ready:false}],
  });
  const result = await worker.value('beacon_sync_status');
  assert.deepEqual(result.templates,[{id:'xiaohongshu_leads',version:2,compatible:true,script:'unavailable'}]);
  const maintenance = { update:'restart_required',paused:true,target:'1.32.0',sync:'ok',latency_ms:10 };
  const report = { browser:'unconfigured',ordinary_running:0,maintenance };
  await worker.value('beacon_presence',report);
  const row = (await f.request('GET','executors')).json().executors.find((v:{id:string})=>v.id===executor_id);
  assert.deepEqual(row.presence.maintenance,maintenance);
  for (const bad of [{path:'private'},{target:'invalid'},{latency_ms:-1},{update:'unknown'}]) {
    assert.equal((await worker.call('beacon_presence',{...report,maintenance:{...maintenance,...bad}})).isError,true);
  }
});
