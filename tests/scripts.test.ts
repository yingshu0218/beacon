import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Claim, NativeRegistration, PutScript } from '../task-center/model.ts';
import { bearer, fixture, workerHash, type fixture as Fixture } from './support.ts';

type Center = Awaited<ReturnType<typeof fixture>>;

async function dsh(f: Center, platform: 'darwin' | 'win32', agent = f.worker, version = 1) {
  const who = { role: 'worker' as const, clientId: f.a.id, name: agent.name, hash: workerHash(agent.token) };
  const executor = (await f.service.register(who, agent.name, ['dsh'])).executor_id;
  const registration: NativeRegistration = {
    plugin_version: '1.0.0', supported_task_types: [{ id: 'liepin_job_post', version, ready: true }],
    protocol_version: 1, max_concurrency: null, account_ids: [], platform, script_api: 1,
  };
  await f.service.registerNative(who, executor, registration);
  return { executor, who, agent, registration };
}

function script(overrides: Partial<PutScript> = {}): PutScript {
  return { name: 'liepin-publish-job', version: 1, platform: 'any', entry: 'publish-flow.js', api_version: 1,
    source: 'console.log("center script");', ...overrides };
}

async function createPost(f: Center, executor: string) {
  return f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.a.admin_token), payload: {
    client_id: f.a.id, task_type_id: 'liepin_job_post', task_name: '上架一个岗位',
    target_executor_id: executor, idempotency_key: randomUUID(),
  } });
}

async function claimFor(f: Center, target: Awaited<ReturnType<typeof dsh>>) {
  return (await f.service.claim(target.who, target.executor, { mode: 'manual', request_id: randomUUID(),
    registration: target.registration, availability: { available_account_ids: [], allow_unbound: true } })).task;
}

test('脚本按执行器平台选择：优先精确平台，否则回退 any，并把版本锁进任务', async (t) => {
  const f = await fixture(t, { dsh: true });
  const mac = await dsh(f, 'darwin');
  const any = await f.service.putScript(f.a.id, script({ source: 'console.log("any");' }));
  const darwin = await f.service.putScript(f.a.id, script({ platform: 'darwin', source: 'console.log("darwin");' }));
  assert.notEqual(any.sha256, darwin.sha256);
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });
  const binding = await f.app.inject({ method: 'GET', url: '/api/v1/task-types/liepin_job_post/scripts?version=1',
    headers: bearer(f.a.admin_token) });
  assert.equal(binding.json().binding.script_name, 'liepin-publish-job');

  const created = await createPost(f, mac.executor);
  assert.equal(created.statusCode, 201, created.body);
  const task = await claimFor(f, mac);
  assert.ok(task);
  assert.equal(task.script?.platform, 'darwin');
  assert.equal(task.script?.sha256, darwin.sha256);

  const win = await dsh(f, 'win32', f.a.workers[1]!);
  const second = await createPost(f, win.executor);
  assert.equal(second.statusCode, 201, second.body);
  const fallback = await claimFor(f, win);
  assert.ok(fallback);
  assert.equal(fallback.script?.platform, 'any');
  assert.equal(fallback.script?.sha256, any.sha256);

  const source = await f.service.scriptForClaim(mac.who, mac.executor, task.id, task.claim_id);
  assert.equal(source.source, 'console.log("darwin");');
  await assert.rejects(f.service.scriptForClaim(mac.who, mac.executor, task.id, 'evt_wrong'), /已失去本次任务锁/);
});

test('没有匹配平台包时不可建单，补齐 any 后就绪', async (t) => {
  const f = await fixture(t, { dsh: true });
  const win = await dsh(f, 'win32');
  await f.service.putScript(f.a.id, script({ platform: 'darwin' }));
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });

  assert.deepEqual(await f.service.readyAgents(f.a.id, 'liepin_job_post'), []);
  const rejected = await createPost(f, win.executor);
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.match(rejected.json().error.message, /执行脚本/);

  await f.service.putScript(f.a.id, script({ platform: 'any', source: 'console.log("any");' }));
  assert.deepEqual(await f.service.readyAgents(f.a.id, 'liepin_job_post'), [{ id: win.executor, name: f.worker.name }]);
  const created = await createPost(f, win.executor);
  assert.equal(created.statusCode, 201, created.body);
});

test('执行器的脚本接口版本与绑定不同时不可建单', async (t) => {
  const f = await fixture(t, { dsh: true });
  const mac = await dsh(f, 'darwin');
  await f.service.putScript(f.a.id, script({ api_version: 2 }));
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 2 });

  const devices = await f.app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(f.a.admin_token) });
  assert.equal(devices.statusCode, 200);
  const [capability] = devices.json().executors[0].supported_task_types;
  assert.deepEqual(capability, { id: 'liepin_job_post', version: 1, ready: false });
  assert.deepEqual(await f.service.readyAgents(f.a.id, 'liepin_job_post'), []);
  const rejected = await createPost(f, mac.executor);
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.match(rejected.json().error.message, /脚本/);
});

test('发布新版等待旧领取结束，排队任务使用当前版本，历史源码不能再领取', async t => {
  const f = await fixture(t, { dsh: true });
  const mac = await dsh(f, 'darwin');
  const win = await dsh(f, 'win32', f.a.workers[1]!);
  await f.service.putScript(f.a.id, script({ version: 1, source: 'console.log(1);' }));
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });
  assert.equal((await createPost(f, mac.executor)).statusCode, 201);
  const queued = await createPost(f, win.executor);
  assert.equal(queued.statusCode, 201);
  const old = await claimFor(f, mac);
  assert.ok(old);
  assert.equal(old.script?.version, 1);

  await f.service.putScript(f.a.id, script({ version: 2, source: 'console.log(2);' }));
  assert.deepEqual((await f.service.listScripts(f.a.id)).map(row => row.version), [1]);
  assert.equal(await claimFor(f, win), null);
  assert.equal((await f.service.scriptForClaim(mac.who, mac.executor, old.id, old.claim_id)).source, 'console.log(1);');
  await f.service.complete(mac.who, mac.executor, old.id, old.claim_id, { outcome: 'waiting_human', wait_reason: 'TEST' });

  assert.deepEqual((await f.service.listScripts(f.a.id)).map(row => row.version), [2]);
  const current = await claimFor(f, win);
  assert.ok(current);
  assert.equal(current.id, queued.json().task_id);
  assert.equal(current.script?.version, 2);
  assert.equal((await f.service.scriptForClaim(win.who, win.executor, current.id, current.claim_id)).source, 'console.log(2);');
  await assert.rejects(f.service.scriptForClaim(mac.who, mac.executor, old.id, old.claim_id), /已失去本次任务锁/);
});

test('只从当前发布版本选择平台包，旧平台包不可下发或固定', async t => {
  const f = await fixture(t, { dsh: true });
  const mac = await dsh(f, 'darwin');
  await f.service.putScript(f.a.id, script({ platform: 'darwin', source: 'console.log(1);' }));
  await f.service.putScript(f.a.id, script({ version: 2, source: 'console.log(2);' }));
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });
  const pinned = await f.app.inject({ method: 'PUT', url: '/api/v1/task-types/liepin_job_post/scripts',
    headers: bearer(f.a.admin_token), payload: { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1, pinned_version: 1 } });
  assert.equal(pinned.statusCode, 422);
  assert.equal((await createPost(f, mac.executor)).statusCode, 201);
  assert.equal((await claimFor(f, mac))?.script?.version, 2);
});

test('没有绑定脚本的模板保持内置脚本回退', async (t) => {
  const f = await fixture(t, { dsh: true });
  const mac = await dsh(f, 'darwin');
  const created = await createPost(f, mac.executor);
  assert.equal(created.statusCode, 201, created.body);
  const task = await claimFor(f, mac);
  assert.ok(task);
  assert.equal(task.script, undefined);
});

test('脚本上传接口幂等且拒绝同版本改内容', async (t) => {
  const f = await fixture(t, { dsh: true });
  const payload = script({ source: 'console.log("upload");' });
  const first = await f.app.inject({ method: 'POST', url: '/api/v1/scripts', headers: bearer(f.a.admin_token), payload });
  assert.equal(first.statusCode, 201, first.body);
  const again = await f.app.inject({ method: 'POST', url: '/api/v1/scripts', headers: bearer(f.a.admin_token), payload });
  assert.equal(again.statusCode, 201, again.body);
  assert.equal(again.json().script.sha256, first.json().script.sha256);
  const changed = await f.app.inject({ method: 'POST', url: '/api/v1/scripts', headers: bearer(f.a.admin_token),
    payload: { ...payload, source: 'console.log("different");' } });
  assert.equal(changed.statusCode, 409, changed.body);
  const list = await f.app.inject({ method: 'GET', url: '/api/v1/scripts', headers: bearer(f.a.admin_token) });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().scripts.length, 1);
  assert.equal(list.json().scripts[0].source, undefined);
  assert.deepEqual(await f.service.listScripts(f.b.id), []);
});

test('上传脚本命令使用文件名作为入口并绑定模板', async (t) => {
  const f = await fixture(t, { dsh: true });
  const file = join(f.root, 'publish-flow.js');
  await writeFile(file, script().source);
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 });
  const command = fileURLToPath(new URL('../scripts/upload-script.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [command, '--file', file, '--name', 'liepin-publish-job',
    '--task-type', 'liepin_job_post', '--task-version', '1'], {
    env: { ...process.env, BEACON_URL: url, BEACON_ADMIN_TOKEN: f.a.admin_token },
  });

  const [stored] = await f.service.listScripts(f.a.id);
  assert.equal(stored?.entry, 'publish-flow.js');
  const binding = await f.app.inject({ method: 'GET', url: '/api/v1/task-types/liepin_job_post/scripts?version=1',
    headers: bearer(f.a.admin_token) });
  assert.equal(binding.statusCode, 200);
  assert.equal(binding.json().binding.script_name, stored?.name);
});


test('MCP 领取带脚本，并按本次领取读取源码', async (t) => {
  const f = await fixture(t, { dsh: true });
  const body = script({ source: 'console.log("mcp script");' });
  const stored = await f.service.putScript(f.a.id, body);
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });
  const endpoint = new URL('/api/v1/mcp', await f.app.listen({ host: '127.0.0.1', port: 0 }));
  const client = new Client({ name: 'beacon-dsh-native', version: 'test' });
  const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: bearer(f.worker.token) } });
  await client.connect(transport);
  t.after(() => client.close());
  const registered = await client.callTool({ name: 'beacon_register', arguments: {
    plugin_version: '1.0.0', plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: null, account_ids: [], platform: 'darwin', script_api: 1,
    supported_task_types: [{ id: 'liepin_job_post', version: 1, ready: true }],
  } });
  assert.notEqual(registered.isError, true);
  const executor = (registered.structuredContent as { executor_id: string }).executor_id;
  const created = await createPost(f, executor);
  assert.equal(created.statusCode, 201, created.body);
  const claimed = await client.callTool({ name: 'beacon_claim', arguments: {
    mode: 'manual', request_id: randomUUID(), available_account_ids: [], allow_unbound: true,
  } });
  assert.notEqual(claimed.isError, true);
  const task = (claimed.structuredContent as { task: Claim }).task;
  assert.equal(task.script?.sha256, stored.sha256);
  const got = await client.callTool({ name: 'beacon_script_get', arguments: { task_id: task.id, claim_id: task.claim_id } });
  assert.equal((got.structuredContent as { source: string }).source, body.source);
  const wrong = await client.callTool({ name: 'beacon_script_get', arguments: { task_id: task.id, claim_id: 'evt_wrong' } });
  assert.equal(wrong.isError, true);

  f.advance(Date.parse(task.lease_expires_at) - f.now().getTime());
  const expired = await client.callTool({ name: 'beacon_script_get', arguments: { task_id: task.id, claim_id: task.claim_id } });
  assert.equal(expired.isError, true);
  assert.equal((expired.structuredContent as { source?: string } | undefined)?.source, undefined);
});


test('没有声明脚本接口版本的旧插件不会被派到带脚本的单', async (t) => {
  const f = await fixture(t, { dsh: true });
  const old = await dsh(f, 'darwin');
  await f.service.registerNative(old.who, old.executor, { ...old.registration, script_api: undefined });
  await f.service.putScript(f.a.id, script({ platform: 'any' }));
  await f.service.bindScript(f.a.id, 'liepin_job_post', { task_type_version: 1, script_name: 'liepin-publish-job', api_version: 1 });
  assert.deepEqual(await f.service.readyAgents(f.a.id, 'liepin_job_post'), []);
  const rejected = await createPost(f, old.executor);
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.match(rejected.json().error.message, /脚本/);
});
