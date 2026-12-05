import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearer, fixture, openCenter } from './support.ts';

test('重复注册复用 ID，两连接并发领取同一任务只有一个赢家', async (t) => {
  const f = await fixture(t);
  const second = await openCenter(f);
  t.after(() => second.close());
  const id = await f.register();
  assert.equal(await f.register(second), id);
  const another = f.a.workers[1]!;
  const id2 = await f.register(second, another);
  const created = await f.create();
  const claims = await Promise.all([f.take(id), f.take(id2, second, another)]);
  const won = claims.filter(task => task !== null);
  assert.equal(won.length, 1);
  assert.equal(won[0]!.id, created.task_id);
  const { task, events } = await f.detail(created.task_id);
  assert.equal(task.attempt, 1);
  assert.equal(events.length, 1);
  assert.equal(won[0]!.claim_id, events[0].id);
  assert.equal(task.lease_expires_at, new Date(f.now().getTime() + 120_000).toISOString());
});

test('领取按客户、能力、计划时间、优先级及时间先后匹配', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  const other = f.b.workers[0]!;
  const otherId = await f.register(f.app, other);
  const low = await f.create();
  f.advance(1000);
  const high = await f.create();
  f.advance(1000);
  const later = await f.create();
  const future = await f.create();
  const scoped = () => f.app.store.db('tasks').where('client_id', f.a.id);
  await scoped().whereIn('id', [high.task_id, later.task_id]).update({ priority: 2 });
  await scoped().where({ id: future.task_id }).update({ priority: 10, scheduled_at: '2030-01-01T00:00:00.000Z' });
  assert.equal(await f.take(otherId, f.app, other), null);
  const reg = (kinds: string[]) => f.app.inject({ method: 'POST', url: '/api/v1/executors/register', headers: bearer(f.worker.token),
    payload: { name: f.worker.name, kinds, version: '1' } });
  await reg(['different']);
  assert.equal(await f.take(id), null);
  await reg(['sample']);
  for (const task of [high, later, low]) {
    const claim = await f.claim(id);
    assert.equal(claim.id, task.task_id);
    await f.complete(id, claim, { text: 'x' });
  }
  assert.equal(await f.take(id), null);
});

test('账号执行机、并发、最短间隔和每小时上限均参与领取', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  const other = f.a.workers[1]!;
  const id2 = await f.register(f.app, other);
  const account_id = f.a.accounts[0]!.id;
  await f.app.store.db('sites').where({ id: 'local_sample' }).update({ max_tasks_per_hour: 2, min_interval_seconds: 10 });
  for (let ix = 0; ix < 3; ix++) await f.create({ account_id });
  assert.equal(await f.take(id2, f.app, other), null);
  const first = await f.claim(id);
  assert.equal(first.account?.id, account_id);
  assert.equal(await f.take(id), null);
  await f.complete(id, first, { text: 'x' });
  assert.equal(await f.take(id), null);
  f.advance(11_000);
  const second = await f.claim(id);
  await f.complete(id, second, { text: 'y' });
  f.advance(11_000);
  assert.equal(await f.take(id), null);
  f.advance(3_600_000);
  assert.ok(await f.take(id));
});
