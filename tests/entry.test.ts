import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { bearer, fixture, openCenter, token } from './support.ts';

test('同一客户并发创建同一幂等键只产生一个任务，另一客户可复用该键', async (t) => {
  const f = await fixture(t);
  const other = await openCenter(f);
  t.after(() => other.close());
  const idempotency_key = randomUUID();
  const [x, y] = await Promise.all([f.create({ idempotency_key }), f.create({ idempotency_key }, other)]);
  assert.deepEqual(x, y);
  assert.match(x.task_id, /^task_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(x.status, 'pending');
  const z = await f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.b.admin_token),
    payload: f.request({ client_id: f.b.id, idempotency_key }) });
  assert.equal(z.statusCode, 201);
  assert.notEqual(z.json().task_id, x.task_id);
  const detail = await f.detail(x.task_id);
  assert.deepEqual(detail.task.params, { text: 'hello' });
  assert.deepEqual(detail.events, []);
  assert.deepEqual(detail.artifacts, []);
  assert.equal(detail.task.attempt, 0);
});

test('入口和执行器鉴权按客户与角色区分，查询详情不能跨客户', async (t) => {
  const f = await fixture(t);
  const { task_id } = await f.create();
  const url = '/api/v1/tasks/' + task_id;
  for (const [value, status] of [[token(), 401], [f.worker.token, 403], [f.b.admin_token, 404]] as const) {
    const res = await f.app.inject({ method: 'GET', url, headers: bearer(value) });
    assert.equal(res.statusCode, status);
    assert.equal(typeof res.json().error.code, 'string');
  }
  const mismatch = await f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.b.admin_token), payload: f.request() });
  assert.equal(mismatch.statusCode, 403);
  const id = await f.register();
  const wrong = await f.app.inject({ method: 'POST', url: '/api/v1/executors/' + id + '/claim', headers: bearer(f.b.workers[0]!.token), payload: {} });
  assert.equal(wrong.statusCode, 403);
});

test('创建时校验任务类型、输入结构和账号归属', async (t) => {
  const f = await fixture(t);
  await f.register(f.app, f.b.workers[0]!);
  for (const [overrides, status] of [[{ task_type_id: 'missing' }, 404], [{ params: { text: 2 } }, 422],
    [{ account_id: f.b.accounts[0]!.id }, 404]] as const) {
    const res = await f.app.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(f.a.admin_token), payload: f.request(overrides) });
    assert.equal(res.statusCode, status, res.body);
  }
});
