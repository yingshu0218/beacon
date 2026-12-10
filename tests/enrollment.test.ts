import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearer, fixture, openCenter, token } from './support.ts';

test('新设备待审时无权限，工作台隔离，批准后复用身份并支持服务重启', async t => {
  const f = await fixture(t);
  const setup = { now: f.now, env: { ...f.env, BEACON_ENROLLMENT_CLIENT_ID: f.a.id } };
  let app = await openCenter(setup);
  t.after(async () => { await app.close(); });
  const url = '/api/v1/device-enrollments';
  const device = bearer('dsh_' + token());
  const enroll = () => app.inject({ method: 'POST', url, headers: device, payload: { platform: 'win32', name: 'Desktop' } });
  const list = (admin: string) => app.inject({ method: 'GET', url, headers: bearer(admin) });
  const check = () => app.inject({ method: 'GET', url: '/api/v1/plugin-release', headers: device });
  const first = await enroll();
  assert.equal(first.statusCode, 200, first.body);
  const { id, status } = first.json();
  assert.equal(status, 'pending');
  assert.equal((await enroll()).json().id, id);
  assert.equal((await check()).statusCode, 401);
  assert.equal((await list(f.a.admin_token)).json().devices.length, 1);
  assert.deepEqual((await list(f.b.admin_token)).json().devices, []);
  const approve = (admin: string) => app.inject({ method: 'POST', url: url + '/' + id + '/approve', headers: bearer(admin), payload: {} });
  assert.equal((await approve(f.b.admin_token)).statusCode, 404);
  assert.equal((await approve(f.a.admin_token)).statusCode, 200);
  assert.equal((await approve(f.a.admin_token)).statusCode, 200);
  assert.equal((await check()).statusCode, 200);
  assert.equal((await enroll()).json().status, 'approved');
  await app.close();
  app = await openCenter(setup);
  assert.equal((await check()).statusCode, 200);
  assert.equal((await list(f.a.admin_token)).json().devices.length, 0);
});

test('首次启动生成的申请凭据仅保存在进程环境，同一服务重试复用，隔离不同服务', async () => {
  const { enrollmentCredential } = await import('../worker-dsh/native/enrollment.ts');
  const env: NodeJS.ProcessEnv = {};
  const endpoint = new URL('https://example.org/api/v1/mcp');
  const token = enrollmentCredential(endpoint, env);
  assert.match(token, /^dsh_[a-f0-9]{64}$/);
  assert.equal(enrollmentCredential(endpoint, env), token);
  assert.notEqual(enrollmentCredential(new URL('https://other.example.org/api/v1/mcp'), env), token);
});

test('Windows 同一用户重启 DSH 后恢复同一设备凭据，切换服务时隔离', async () => {
  const { windowsCredential } = await import('../worker-dsh/native/enrollment.ts');
  const stored = new Map<string, string>();
  const persist = async (name: string, candidate: string) => {
    if (!stored.has(name)) stored.set(name, candidate);
    return stored.get(name)!;
  };
  const url = new URL('https://example.org/api/v1/mcp');
  const first = await windowsCredential(url, {}, persist);
  assert.equal(await windowsCredential(url, {}, persist), first);
  assert.notEqual(await windowsCredential(new URL('https://other.example.org/api/v1/mcp'), {}, persist), first);
  await assert.rejects(windowsCredential(url, {}, async () => 'invalid'));
});

test('真实 MCP 审批后登记，关闭新申请入口并重启仍可用原身份接入', async t => {
  const { BeaconMcpClient } = await import('../worker-dsh/native/mcp-client.ts');
  const f = await fixture(t);
  const setup = { now: f.now, env: { ...f.env, BEACON_ENROLLMENT_CLIENT_ID: f.a.id } };
  const credential = 'dsh_' + token();
  let app = await openCenter(setup);
  t.after(async () => { await app.close(); });
  const enrollment = () => app.inject({ method: 'POST', url: '/api/v1/device-enrollments',
    headers: bearer(credential), payload: { name: 'Windows', platform: 'win32' } });
  const first = (await enrollment()).json();
  const response = await app.inject({ method: 'POST', url: '/api/v1/device-enrollments/' + first.id + '/approve',
    headers: bearer(f.a.admin_token), payload: {} });
  assert.equal(response.statusCode, 200);
  async function connect() {
    const endpoint = new URL('/api/v1/mcp', await app.listen({ host: '127.0.0.1', port: 0 }));
    const center = new BeaconMcpClient(endpoint, async () => credential, () => {}, {
      plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: null, account_ids: [],
      supported_task_types: [{ id: 'liepin_access_check', version: 3, ready: true }],
    });
    try {
      await center.queueReady(new AbortController().signal);
      const list = await app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(f.a.admin_token) });
      const devices = list.json().executors;
      assert.equal(devices.length, 1);
      assert.equal(devices[0].status, 'online');
      assert.equal(devices[0].supported_task_types[0].ready, true);
      return devices[0].id;
    } finally { await center.close(); }
  }
  const id = await connect();
  await app.close();
  app = await openCenter(f);
  assert.equal((await enrollment()).json().status, 'approved');
  assert.equal(await connect(), id);
});

test('待审设备超时后不可批准，重试生成新申请', async t => {
  const f = await fixture(t);
  const app = await openCenter({ now: f.now, env: { ...f.env, BEACON_ENROLLMENT_CLIENT_ID: f.a.id } });
  t.after(() => app.close());
  const headers = bearer('dsh_' + token());
  const url = '/api/v1/device-enrollments';
  const enroll = () => app.inject({ method: 'POST', url, headers, payload: { name: 'Windows', platform: 'win32' } });
  const first = (await enroll()).json();
  f.advance(24 * 3600_000);
  const admin = bearer(f.a.admin_token);
  assert.deepEqual((await app.inject({ method: 'GET', url, headers: admin })).json().devices, []);
  assert.equal((await app.inject({ method: 'POST', url: url + '/' + first.id + '/approve', headers: admin, payload: {} })).statusCode, 404);
  assert.notEqual((await enroll()).json().id, first.id);
});
