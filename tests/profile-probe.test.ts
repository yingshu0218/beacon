import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProfileProbe } from '../worker-dsh/native/profile-probe.ts';

test('探测结果在有效期内命中缓存，过期后重新探测', async () => {
  let calls = 0;
  const probe = createProfileProbe(async () => { calls += 1; return ['Default', 'Work']; }, 1_000);
  const first = await probe();
  assert.deepEqual(first.profiles, ['Default', 'Work']);
  assert.equal(first.cached, false);
  const second = await probe();
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  const forced = await probe(true);
  assert.equal(forced.cached, false);
  assert.equal(calls, 2);
});

test('并发调用共用一次探测，不会重复拉起命令行', async () => {
  let calls = 0;
  const probe = createProfileProbe(async () => { calls += 1; return ['A']; }, 5_000);
  const [a, b, c] = await Promise.all([probe(), probe(), probe()]);
  assert.equal(calls, 1);
  assert.deepEqual(a.profiles, ['A']);
  assert.deepEqual(b.profiles, ['A']);
  assert.deepEqual(c.profiles, ['A']);
});

test('探测失败时抛出，调用方自行降级，且失败结果不进缓存', async () => {
  let calls = 0;
  const probe = createProfileProbe(async () => {
    calls += 1;
    if (calls === 1) throw new Error('Ego 未运行');
    return ['Default'];
  }, 5_000);
  await assert.rejects(() => probe(), /Ego 未运行/);
  const recovered = await probe();
  assert.deepEqual(recovered.profiles, ['Default']);
  assert.equal(calls, 2);
});
