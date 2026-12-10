import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEgoProbe, parseEgoVersion, probeEgoEnvironment } from '../worker-dsh/native/environment.ts';

const sample = 'ego-browser 0.6.4.33\n  chromium 158.0.8127.89\n  node v26.13.0\n';

test('解析 ego --version 输出', () => {
  assert.deepEqual(parseEgoVersion(sample), { version: '0.6.4.33', chromium: '158.0.8127.89', node: 'v26.13.0' });
  assert.deepEqual(parseEgoVersion('garbage'), { version: undefined, chromium: undefined, node: undefined });
});

test('找得到且能跑：返回路径与版本', async () => {
  const env = await probeEgoEnvironment({
    command: '/opt/ego/ego-browser',
    exists: path => path === '/opt/ego/ego-browser',
    run: async () => sample,
  });
  assert.equal(env.found, true);
  assert.equal(env.path, '/opt/ego/ego-browser');
  assert.equal(env.version, '0.6.4.33');
  assert.equal(env.tried.length, 0);
});

test('找不到时给出已尝试的候选位置', async () => {
  const env = await probeEgoEnvironment({ platform: 'linux', home: '/home/u', exists: () => false });
  assert.equal(env.found, false);
  assert.ok(env.tried.length >= 2, '要列出试过的位置');
  assert.match(env.error ?? '', /egoCommand/);
});

test('能跑但版本解析不出，也算不可用', async () => {
  const env = await probeEgoEnvironment({
    command: '/opt/ego/ego-browser', exists: () => true, run: async () => 'usage: ego-browser',
  });
  assert.equal(env.found, false);
  assert.match(env.error ?? '', /无法解析/);
});

test('执行失败时带回 stderr', async () => {
  const env = await probeEgoEnvironment({
    command: '/opt/ego/ego-browser', exists: () => true,
    run: async () => { const error = new Error('spawn failed'); (error as { stderr?: string }).stderr = 'bad interpreter'; throw error; },
  });
  assert.equal(env.found, false);
  assert.match(env.error ?? '', /bad interpreter/);
});

test('探测结果带缓存，force 会重新探测', async () => {
  let calls = 0;
  const probe = createEgoProbe(async () => {
    calls += 1;
    return { found: true, path: '/e', version: '1.0.0', checkedAt: new Date().toISOString(),
      cached: false, tried: [] };
  }, 60_000);
  const first = await probe();
  const second = await probe();
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  await probe(true);
  assert.equal(calls, 2);
});
