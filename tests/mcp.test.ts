import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bearer, fixture } from './support.ts';
import { buildApp } from '../task-center/app.ts';
import { readConfig } from '../task-center/config.ts';

async function setup(t: TestContext) {
  const f = await fixture(t);
  const bindings = [f.a, f.b].map(client => ({
    ...client, workers: client.workers.map((worker, i) => i === 0 ? { ...worker, mcp_kind: 'dsh' } : worker),
  }));
  const app = await buildApp(readConfig({ ...f.env, BEACON_CLIENTS: JSON.stringify(bindings) }), f.now);
  const endpoint = new URL('/api/v1/mcp', await app.listen({ host: '127.0.0.1', port: 0 }));
  t.after(() => app.close());
  async function connect(token = f.worker.token) {
    const client = new Client({ name: 'dsh', version: 'test' });
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: bearer(token) } });
    await client.connect(transport);
    t.after(() => client.close());
    return { client, transport };
  }
  const list = (token = f.a.admin_token) => app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(token) });
  return { f, app, endpoint, connect, list };
}

test('MCP 从真实协议握手注册，管理列表按客户隔离，工具返回本机身份', async t => {
  const { f, endpoint, connect, list } = await setup(t);
  assert.deepEqual((await list()).json(), { executors: [] });
  assert.equal((await list(f.worker.token)).statusCode, 403);
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: bearer(f.a.admin_token) })).status, 403);
  assert.equal((await fetch(endpoint, { headers: bearer(f.a.workers[1]!.token) })).status, 403);
  const { client, transport } = await connect();
  const connectorVersion = client.getServerVersion()?.version;
  assert.ok(connectorVersion);
  assert.equal((await list()).headers['x-beacon-connector-version'], connectorVersion);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'beacon_status'));
  const reply = await client.callTool({ name: 'beacon_status', arguments: {} });
  assert.notEqual(reply.isError, true);
  const [device] = (await list()).json().executors;
  assert.deepEqual(device, { id: device.id, name: f.worker.name, kinds: ['dsh'], status: 'online', last_heartbeat_at: f.now().toISOString() });
  assert.match(device.id, /^exe_/);
  assert.ok(JSON.stringify(reply.content).includes(device.id));
  assert.deepEqual((await list(f.b.admin_token)).json(), { executors: [] });
  const cross = await fetch(endpoint, { method: 'DELETE', headers: {
    ...bearer(f.b.workers[0]!.token), 'mcp-session-id': transport.sessionId!,
  } });
  assert.equal(cross.status, 404);
  await transport.terminateSession();
  assert.equal((await list()).json().executors[0].status, 'offline');
});

test('同一设备可重连，旧会话断开不影响新会话，页面轮询不续命', async t => {
  const { f, connect, list } = await setup(t);
  const first = await connect();
  const other = await connect();
  await other.client.listTools();
  await first.transport.terminateSession();
  const initial = (await list()).json().executors;
  assert.equal(initial.length, 1);
  assert.equal(initial[0].status, 'online');
  f.advance(89_999);
  assert.equal((await list()).json().executors[0].status, 'online');
  f.advance(1);
  const expired = (await list()).json().executors[0];
  assert.equal(expired.status, 'offline');
  assert.equal(expired.last_heartbeat_at, initial[0].last_heartbeat_at);
  await other.transport.terminateSession();
  const fresh = await connect();
  await fresh.client.listTools();
  assert.deepEqual((await list()).json().executors.map((row: { id: string }) => row.id), [initial[0].id]);
  await fresh.transport.terminateSession();
});

test('空闲探测收到客户端回复才刷新时间，关闭客户端即可离线', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { f, endpoint, app, connect, list } = await setup(t);
  const current = await connect();
  await current.client.listTools();
  const fakeRegistration = await app.inject({ method: 'POST', url: '/api/v1/executors/register',
    headers: bearer(f.worker.token), payload: { name: f.worker.name, kinds: ['dsh'], version: 'test' } });
  assert.equal(fakeRegistration.statusCode, 403);
  const wrongOrigin = await fetch(endpoint, { method: 'DELETE', headers: {
    ...bearer(f.worker.token), origin: 'https://other.invalid', 'mcp-session-id': current.transport.sessionId!,
  } });
  assert.equal(wrongOrigin.status, 403);
  const until = async (condition: () => Promise<boolean>) => {
    for (let i = 0; i < 80; i++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('设备状态未按协议更新');
  };
  f.advance(30_000);
  t.mock.timers.tick(30_000);
  await until(async () => (await list()).json().executors[0].last_heartbeat_at === f.now().toISOString());
  await current.client.close();
  await until(async () => (await list()).json().executors[0].status === 'offline');
});

test('服务重启把遗留的直连状态置为离线，保留心跳时间及其他执行器', async t => {
  const f = await fixture(t);
  const first = await f.register();
  const second = await f.register(f.app, f.a.workers[1]!);
  const last = f.now().toISOString();
  f.advance(1000);
  const config = readConfig({ ...f.env, BEACON_CLIENTS: JSON.stringify([{ ...f.a, workers: f.a.workers.map((w, index) =>
    index === 0 ? { ...w, mcp_kind: 'dsh' } : w) }, f.b]) });
  const app = await buildApp(config, f.now);
  t.after(() => app.close());
  const row = await app.store.db('executors').where({ id: first }).first('status', 'last_heartbeat_at');
  assert.deepEqual(row, { status: 'offline', last_heartbeat_at: last });
  assert.equal((await app.store.db('executors').where({ id: second }).first('status')).status, 'online');
  const res = await app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(f.a.admin_token) });
  assert.deepEqual(res.json().executors.map((s: { status: string }) => s.status), ['offline']);
});

test('原生插件使用实际会话检查中台、同步和上报版本状态',async t=>{
  const { BeaconMcpClient } = await import('../worker-dsh/native/mcp-client.ts');
  const { f, endpoint, list } = await setup(t);
  const client = new BeaconMcpClient(endpoint, async()=>f.worker.token,()=>{}, {
    plugin_id:'beacon.dsh',protocol_version:1,step_waits:true,max_concurrency:1,account_ids:[],
    supported_task_types:[{id:'xiaohongshu_leads',version:2,ready:false}],
  });
  t.after(()=>client.close());
  const signal = AbortSignal.timeout(10000);
  assert.equal((await client.status(signal)).status,'online');
  assert.equal((await client.syncStatus(signal)).templates[0]?.version,2);
  await client.presence({browser:'offline',ordinary_running:0,maintenance:{update:'drain',paused:true,sync:'partial'}},signal);
  assert.equal((await list()).json().executors[0].presence.maintenance.update,'drain');
});
