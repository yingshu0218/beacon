import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { ulid } from 'ulid';
import { buildApp } from '../task-center/app.ts';
import { readConfig } from '../task-center/config.ts';
import { bearer, fixture } from './support.ts';

const url = '/api/v1/session';
const site = { host: 'beacon.test', origin: 'https://beacon.test' };
async function setup(t: TestContext) {
  const f = await fixture(t);
  const password = randomBytes(32).toString('base64url'), salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
  const password_hash = ['scrypt-v1', salt.toString('hex'), key.toString('hex')].join('$');
  const users = [[f.a.id], [f.a.id, f.b.id]].map(client_ids => ({
    id: 'usr_' + ulid(), username: randomUUID(), role: 'admin', password_hash, client_ids,
  }));
  const env = { ...f.env, BEACON_WEB_USERS: JSON.stringify(users) };
  const app = await buildApp(readConfig(env), f.now);
  t.after(() => app.close());
  const user = users[0]!;
  const login = (username = user.username, value = password, origin = site.origin) => app.inject({ method: 'POST', url,
    headers: { ...site, origin }, payload: { username, password: value } });
  const get = (path: string, cookie: string, clientId?: string) => app.inject({ method: 'GET', url: path,
    headers: { ...site, cookie, ...(clientId && { 'x-beacon-workspace': clientId }) } });
  return { f, app, env, users, user, password, login, get };
}

test('网页用账号密码登录并恢复会话，退出立即失效，机器令牌各自独立', async t => {
  const { f, app, user, login, get } = await setup(t);
  const before = await app.inject({ method: 'GET', url, headers: bearer(f.a.admin_token) });
  assert.equal(before.statusCode, 401);
  assert.equal((await login(user.username, randomUUID())).statusCode, 401);
  assert.equal((await login(randomUUID())).statusCode, 401);
  const signed = await login();
  assert.equal(signed.statusCode, 200);
  assert.deepEqual(signed.json(), { user: { id: user.id, username: user.username, role: 'admin' },
    workspaces: [{ id: f.a.id, name: f.a.name }] });
  const header = String(signed.headers['set-cookie']);
  for (const attr of ['__Host-beacon_session=', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(header.includes(attr));
  assert.equal(signed.headers['cache-control'], 'no-store');
  const cookie = header.split(';')[0]!;
  assert.deepEqual((await get(url, cookie)).json(), signed.json());
  assert.equal((await get('/api/v1/executors', cookie)).statusCode, 200);
  assert.ok([401, 403].includes((await get('/api/v1/mcp', cookie)).statusCode));
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/executors', headers: bearer(f.a.admin_token) })).statusCode, 200);
  const logout = await app.inject({ method: 'DELETE', url, headers: { ...site, cookie } });
  assert.equal(logout.statusCode, 204);
  assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
  assert.equal((await get(url, cookie)).statusCode, 401);
  assert.equal((await get('/api/v1/executors', cookie)).statusCode, 401);
});

test('每个用户只看到获授权的工作台，每个业务请求都核对工作台', async t => {
  const { f, app, users, login, get } = await setup(t);
  const own = await f.create(), other = await f.create();
  const foreign = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.b.admin_token),
    payload: f.request({ client_id: f.b.id }) });
  assert.equal(foreign.statusCode, 201);
  const one = (await login()).cookies[0]!;
  const onlyA = one.name + '=' + one.value;
  const path = '/api/v1/tasks/';
  assert.equal((await get(path + own.task_id, onlyA)).statusCode, 200);
  assert.equal((await get(path + foreign.json().task_id, onlyA)).statusCode, 404);
  assert.equal((await get(path + foreign.json().task_id, onlyA, f.b.id)).statusCode, 403);
  const otherUser = await login(users[1]!.username);
  assert.equal(otherUser.json().workspaces.length, 2);
  const both = String(otherUser.headers['set-cookie']).split(';')[0]!;
  assert.equal((await get(path + foreign.json().task_id, both, f.b.id)).statusCode, 200);
  assert.equal((await get(path + other.task_id, both, f.a.id)).statusCode, 200);
  assert.equal((await get(url, onlyA)).json().workspaces.length, 1);
  assert.throws(() => readConfig({ ...f.env, BEACON_WEB_USERS: JSON.stringify([{ ...users[0], client_ids: ['cli_' + ulid()] }]) }));
});

test('浏览器写请求要求同源，过期或已轮换的会话不可复用，错误密码受限', async t => {
  const { f, app, user, password, login, get } = await setup(t);
  assert.equal((await login(user.username, password, 'https://other.invalid')).statusCode, 403);
  const first = String((await login()).headers['set-cookie']).split(';')[0]!;
  const second = await app.inject({ method: 'POST', url, headers: { ...site, cookie: first },
    payload: { username: user.username, password } });
  const cookie = String(second.headers['set-cookie']).split(';')[0]!;
  assert.notEqual(first, cookie);
  assert.equal((await get(url, first)).statusCode, 401);
  const body = f.request();
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...site, cookie, origin: 'https://other.invalid' }, payload: body })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...site, cookie }, payload: body })).statusCode, 201);
  const refused = await app.inject({ method: 'DELETE', url, headers: { ...site, cookie, origin: 'https://other.invalid' } });
  assert.equal(refused.statusCode, 403);
  assert.equal((await get(url, cookie)).statusCode, 200);
  f.advance(12 * 60 * 60 * 1000);
  assert.equal((await get(url, cookie)).statusCode, 401);
  for (let i = 0; i < 8; i++) assert.equal((await login(user.username, randomUUID())).statusCode, 401);
  assert.equal((await login()).statusCode, 429);
  f.advance(10 * 60 * 1000);
  assert.equal((await login()).statusCode, 200);
});
