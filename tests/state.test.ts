import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, openCenter } from './support.ts';
import { allowedTransition } from '../task-center/state.ts';
import { Repository } from '../task-center/storage/store.ts';
import { statuses, type Claim, type Status } from '../task-center/model.ts';

test('状态机仅接受 02 中的十条流转与对应触发方', () => {
  const edges = ['pending/running/worker', 'pending/canceled/entry', 'pending/canceled/human',
    'running/succeeded/worker', 'running/pending/worker', 'running/pending/system', 'running/failed/worker',
    'running/failed/system', 'running/waiting_human/worker', 'running/canceled/entry', 'running/canceled/human',
    'waiting_human/pending/human', 'waiting_human/canceled/human', 'failed/pending/human'];
  for (const from of statuses) for (const to of statuses) for (const actor of ['entry', 'worker', 'system', 'human'] as const) {
    assert.equal(allowedTransition(from, to, actor), edges.includes([from, to, actor].join('/')), [from, to, actor].join('/'));
  }
});

test('每次领取唯一标识，重复回写在重新领取和服务重开后仍返回首次结果', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  await f.create();
  const first = await f.claim(id);
  const failure = { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: 'temporary', retryable: true } } as const;
  assert.equal((await f.finish(id, first, failure)).json().status, 'pending');
  assert.equal(await f.take(id), null);
  f.advance(300_000);
  const second = await f.claim(id);
  assert.notEqual(first.claim_id, second.claim_id);
  assert.equal(second.attempt, 2);
  await f.app.close();
  const restart = await openCenter(f);
  t.after(() => restart.close());
  assert.equal((await f.finish(id, first, failure, restart)).json().status, 'pending');
  assert.equal((await f.heartbeat(id, first, restart)).statusCode, 409);
  assert.equal((await f.detail(second.id, restart)).task.claim_id, second.claim_id);
  const peer = await openCenter(f);
  t.after(() => peer.close());
  const done = await Promise.all([f.complete(id, second, { text: 'ok' }, peer), f.complete(id, second, { text: 'ok' }, restart)]);
  assert.deepEqual(done.map(r => [r.statusCode, r.json().status]), [[200, 'succeeded'], [200, 'succeeded']]);
  assert.equal((await f.detail(second.id, restart)).events.length, 4);
});

test('事件写入失败时回滚领取、状态和账号更新', async (t) => {
  const f = await fixture(t);
  const executor = await f.register();
  const account_id = f.a.accounts[0]!.id;
  const created = await f.create({ account_id });
  const failEvents = () => t.mock.method(Repository.prototype, 'appendEvent', () => { throw new Error('injected write failure'); });
  const firstFault = failEvents();
  const claim = await f.app.inject({ method: 'POST', url: '/api/v1/executors/' + executor + '/claim',
    headers: { authorization: 'Bearer ' + f.worker.token }, payload: {} });
  assert.equal(claim.statusCode, 500);
  firstFault.mock.restore();
  assert.equal((await f.detail(created.task_id)).task.attempt, 0);
  const held = await f.claim(executor);
  const secondFault = failEvents();
  const failed = await f.finish(executor, held, { outcome: 'waiting_human', wait_reason: 'LOGIN_EXPIRED' });
  assert.equal(failed.statusCode, 500);
  secondFault.mock.restore();
  const detail = await f.detail(held.id);
  assert.equal(detail.task.status, 'running');
  assert.equal(detail.events.length, 1);
  const account = await f.app.store.db('accounts').where({ client_id: f.a.id, id: account_id }).first();
  assert.equal(account.status, 'active');
});

test('锁失效拒绝续租和回写，扫描后重领时旧请求无法影响新持有者', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  await f.create();
  const old = await f.claim(id);
  f.advance(30_000);
  const hb = await f.heartbeat(id, old);
  assert.equal(hb.json().lease_expires_at, new Date(f.now().getTime() + 120_000).toISOString());
  f.advance(120_000);
  assert.equal((await f.heartbeat(id, old)).statusCode, 409);
  assert.equal((await f.complete(id, old, {})).statusCode, 409);
  await f.app.service.sweep();
  const after = await f.detail(old.id);
  assert.equal(after.task.error.code, 'LEASE_EXPIRED');
  assert.equal(after.task.status, 'pending');
  f.advance(300_000);
  const fresh = await f.claim(id);
  assert.equal((await f.complete(id, old, { text: 'late' })).statusCode, 409);
  assert.equal((await f.detail(fresh.id)).task.claim_id, fresh.claim_id);
});

test('持续续租也遵守单次执行 6 小时上限', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  await f.create();
  const task = await f.claim(id);
  for (let minute = 1; minute < 360; minute++) {
    f.advance(60_000);
    assert.equal((await f.heartbeat(id, task)).statusCode, 200);
  }
  f.advance(60_000);
  await f.app.service.sweep();
  assert.equal((await f.detail(task.id)).task.error.code, 'TIMEOUT');
});

test('不合规输出重试，耗尽后手动重跑清零并产生全新的领取标识', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  const created = await f.create();
  let first: Claim | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claimed = await f.claim(id);
    first ??= claimed;
    const r = await f.complete(id, claimed, { invalid: true });
    assert.equal(r.json().status, attempt < 3 ? 'pending' : 'failed');
    assert.equal((await f.detail(created.task_id)).task.error.code, 'OUTPUT_INVALID');
    f.advance(300_000);
  }
  await f.app.service.operator(f.a.id, created.task_id, 'pending', 'human', 'operator');
  const rerun = await f.claim(id);
  assert.equal(rerun.attempt, 1);
  assert.notEqual(rerun.claim_id, first!.claim_id);
  assert.equal((await f.complete(id, first!, { invalid: true })).json().status, 'pending');
  assert.equal((await f.detail(rerun.id)).task.status, 'running');
});

test('登录过期同步账号，验证码转人工，非法操作拒绝且不写额外事件', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  const account_id = f.a.accounts[0]!.id;
  await f.create({ account_id });
  const task = await f.claim(id);
  assert.equal((await f.finish(id, task, { outcome: 'waiting_human', wait_reason: 'LOGIN_EXPIRED' })).json().status, 'waiting_human');
  const account = await f.app.store.db('accounts').where({ client_id: f.a.id, id: account_id }).first();
  assert.equal(account.status, 'login_expired');
  await f.create({ account_id });
  await f.register();
  assert.equal(await f.take(id), null);
  await f.app.service.operator(f.a.id, task.id, 'pending', 'human', 'human');
  assert.equal(await f.take(id), null);
  await f.app.service.operator(f.a.id, task.id, 'canceled', 'entry', 'entry');
  await assert.rejects(f.app.service.operator(f.a.id, task.id, 'pending', 'human', 'human'), { statusCode: 409 });

  await f.create();
  const captcha = await f.claim(id);
  assert.equal((await f.finish(id, captcha, { outcome: 'waiting_human', wait_reason: 'CAPTCHA' })).json().status, 'waiting_human');
  await f.app.service.operator(f.a.id, captcha.id, 'canceled', 'human', 'operator');
  assert.equal((await f.detail(captcha.id)).events.length, 3);
});

test('运行中取消、不可重试的失败及回写参数校验', async (t) => {
  const f = await fixture(t);
  const id = await f.register();
  await f.create();
  const task = await f.claim(id);
  await f.app.service.operator(f.a.id, task.id, 'canceled', 'entry', 'entry');
  assert.equal((await f.heartbeat(id, task)).statusCode, 409);
  assert.equal((await f.complete(id, task, { text: 'late' })).statusCode, 409);
  await f.create();
  const next = await f.claim(id);
  const invalid = await f.app.inject({ method: 'POST', url: '/api/v1/tasks/' + next.id + '/complete',
    headers: { authorization: 'Bearer ' + f.worker.token }, payload: { outcome: 'failed', claim_id: next.claim_id, executor_id: id } });
  assert.equal(invalid.statusCode, 422);
  const res = await f.finish(id, next, { outcome: 'failed', error: { code: 'PAGE_CHANGED', message: 'changed', retryable: false } });
  assert.equal(res.json().status, 'failed' satisfies Status);
});
