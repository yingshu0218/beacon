import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { applyPostingUpdate, postingFromTrace, postingProgressTool } from '../worker-dsh/native/posting-progress.ts';

test('DSH 每个岗位随阶段更新，上架计量幂等，下一岗位和完成整单独立确认', () => {
  const run_key = randomUUID();
  const event = (event: string, position = 1) => ({ run_key, position, total: 2, event });
  const prepared = applyPostingUpdate(undefined, event('preparing'));
  assert.deepEqual(prepared.progress, { phase: 'prepare', state: 'running', job: { position: 1, completed: 0, total: 2 } });
  const browser = applyPostingUpdate(prepared, event('publishing'));
  const posted = applyPostingUpdate(browser, event('posted'));
  assert.equal(posted.progress.job?.completed, 1);
  assert.deepEqual(applyPostingUpdate(posted, event('posted')), posted);
  assert.throws(() => applyPostingUpdate(posted, event('finished')));
  assert.throws(() => applyPostingUpdate(posted, event('publishing', 2)));
  const next = applyPostingUpdate(posted, event('next'));
  assert.equal(next.progress.decision, 'next');
  const second = applyPostingUpdate(next, event('publishing', 2));
  assert.deepEqual(second.progress, { phase: 'browser', state: 'running', job: { position: 2, completed: 1, total: 2 } });
  const complete = applyPostingUpdate(applyPostingUpdate(second, event('posted', 2)), event('finished', 2));
  assert.equal(complete.progress.decision, 'done');
  assert.equal(complete.progress.job?.completed, 2);
  assert.deepEqual(applyPostingUpdate(complete, event('finished', 2)), complete);
  assert.throws(() => applyPostingUpdate(complete, event('next', 2)));
  assert.throws(() => applyPostingUpdate(undefined, { ...event('preparing'), title: '不传入参' }));
  assert.doesNotMatch(JSON.stringify(complete.progress), new RegExp(run_key));
});

test('本机报告工具只在获准 DSH 会话可用，其他会话无法提交', async () => {
  const allowed = { session: { id: 'approved' } };
  const outside = { session: { id: 'another' } };
  let state: unknown;
  const { definition, options } = postingProgressTool(allowed.session.id, update => { state = update; });
  const args = { run_key: randomUUID(), event: 'preparing', position: 1 };
  const signal = new AbortController().signal;
  assert.equal(options.when({ agent: allowed }), true);
  assert.equal(options.when({ agent: outside }), false);
  await assert.rejects(() => definition.execute(args, { agent: outside, signal }));
  assert.equal(state, undefined);
  await definition.execute(args, { agent: allowed, signal });
  assert.equal(state, args);
});

test('浏览器日志只投影关键状态，表单内部动作变化不会生成新的业务进度', () => {
  const run_id = '0123456789abcdef01234567';
  const first = postingFromTrace({ run_id, status: 'running', steps: { goto: { status: 'running' } } });
  const later = postingFromTrace({ run_id, status: 'running', steps: {
    goto: { status: 'completed', duration_ms: 4200 }, 'title.fill': { status: 'running' },
  } });
  assert.deepEqual(first, { phase: 'browser', state: 'running' });
  assert.deepEqual(later, first);
  assert.deepEqual(postingFromTrace({ run_id, status: 'running', steps: { submit: { status: 'completed' } } }),
    { phase: 'posted', state: 'completed' });
  assert.deepEqual(postingFromTrace({ run_id, status: 'stopped', steps: { goto: { status: 'stopped' } } }),
    { phase: 'browser', state: 'stopped' });
});

test('已确认的风控冻结浏览器时间，重复上报保持起点，重新执行时结束等待', () => {
  const run_key = randomUUID();
  const at = (second: number) => `2026-01-02T03:04:${String(second).padStart(2, '0')}.000Z`;
  const event = (event: string, second: number) => ({ run_key, position: 1, total: 1, event, occurred_at: at(second) });
  const prepare = applyPostingUpdate(undefined, event('preparing', 1));
  const browser = applyPostingUpdate(prepare, event('publishing', 4));
  const paused = applyPostingUpdate(browser, event('risk_control', 10));
  assert.equal(paused.progress.state, 'waiting_human');
  assert.equal(paused.timeline.at(-1)?.node, 'risk');
  assert.deepEqual(applyPostingUpdate(paused, event('risk_control', 13)), paused);
  assert.throws(() => applyPostingUpdate(paused, event('posted', 14)));
  assert.throws(() => applyPostingUpdate(paused, event('publishing', 9)));
  const resumed = applyPostingUpdate(paused, event('publishing', 20));
  const posted = applyPostingUpdate(resumed, event('posted', 24));
  const done = applyPostingUpdate(posted, event('finished', 26));
  assert.deepEqual(done.timeline.map(t => [t.node, t.started_at, t.finished_at]), [
    ['prepare', at(1), at(4)], ['browser', at(4), at(10)], ['risk', at(10), at(20)],
    ['browser', at(20), at(24)], ['posted', at(24), at(26)], ['done', at(26), at(26)],
  ]);
});

test('提交后单独核验，风控保留原阶段，实际确认才计量', () => {
  const run_key = randomUUID();
  const at = (second: number) => `2026-01-02T03:04:${String(second).padStart(2, '0')}.000Z`;
  const event = (event: string, second: number) => ({ run_key, position: 5, total: 6, event, occurred_at: at(second) });
  const browser = applyPostingUpdate(undefined, event('publishing', 4), 4);
  const confirming = applyPostingUpdate(browser, event('confirming', 10));
  assert.equal(confirming.progress.phase, 'posted');
  assert.equal(confirming.progress.state, 'running');
  assert.equal(confirming.progress.job.completed, 4);
  const risk = applyPostingUpdate(confirming, event('risk_control', 12));
  assert.equal(risk.timeline.at(-1)?.after, 'posted');
  assert.throws(() => applyPostingUpdate(risk, event('publishing', 15)));
  const resume = applyPostingUpdate(risk, event('confirming', 20));
  const posted = applyPostingUpdate(resume, event('posted', 23));
  assert.equal(posted.progress.job.completed, 5);
  assert.equal(posted.timeline.at(-1)?.finished_at, at(23));
  assert.equal(applyPostingUpdate(posted, event('next', 23)).progress.decision, 'next');
});

test('执行失败后只读复核遇到明确风控，进入待人工且不重开浏览器计时', () => {
  const run_key = randomUUID();
  const state = (event: string, second: string) => ({ run_key, position: 1, total: 1, event, occurred_at: `2026-01-02T03:04:${second}.000Z` });
  const prepared = applyPostingUpdate(undefined, state('preparing', '01'));
  const browser = applyPostingUpdate(prepared, state('publishing', '02'));
  const failed = applyPostingUpdate(browser, state('failed', '06'));
  const blocked = applyPostingUpdate(failed, state('risk_control', '10'));
  assert.equal(blocked.progress.state, 'waiting_human');
  assert.deepEqual(blocked.timeline.slice(-2).map(row => [row.node, row.finished_at]), [['browser', '2026-01-02T03:04:06.000Z'], ['risk', undefined]]);
});
