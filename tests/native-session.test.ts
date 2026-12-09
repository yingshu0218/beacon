import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { test } from 'node:test';
import { defaultSessionDirectory, readSessionSettings, sessionDirectory, sessionPlan } from '../worker-dsh/native/session-plan.ts';

test('默认给 Beacon 任务一个独立工作区，续接跟随中台', () => {
  const fallback = defaultSessionDirectory();
  assert.ok(isAbsolute(fallback));
  assert.ok(fallback.endsWith('beacon-tasks'));
  const settings = readSessionSettings({}, fallback);
  assert.deepEqual(settings, { defaultDirectory: fallback, directories: {}, policy: 'follow' });
  assert.equal(sessionDirectory(settings, 'liepin_job_post'), fallback);
});

test('任务类型可以覆盖会话目录，未配置的类型回落到默认目录', () => {
  const settings = readSessionSettings({ sessionDirectory: '/tmp/beacon-tasks', sessionDirectories: {
    liepin_job_post: '/work/猎聘操作', liepin_access_check: '/work/猎聘操作' } }, '/unused');
  assert.equal(settings.policy, 'follow');
  assert.equal(sessionDirectory(settings, 'liepin_job_post'), '/work/猎聘操作');
  assert.equal(sessionDirectory(settings, 'liepin_access_check'), '/work/猎聘操作');
  assert.equal(sessionDirectory(settings, 'liepin_job_post_new'), '/tmp/beacon-tasks');
});

test('会话目录与策略配置不合法时插件加载即失败', () => {
  assert.throws(() => readSessionSettings({ sessionDirectory: 'relative/path' }, '/x'), /绝对路径/);
  assert.throws(() => readSessionSettings({ sessionDirectories: [] }, '/x'), /映射必须是对象/);
  assert.throws(() => readSessionSettings({ sessionDirectories: { 'bad key': '/x' } }, '/x'), /映射无效/);
  assert.throws(() => readSessionSettings({ sessionDirectories: { job_post: 'relative' } }, '/x'), /映射无效/);
  assert.throws(() => readSessionSettings({ sessionPolicy: 'always' }, '/x'), /follow 或 fresh/);
});

test('只有中台带续接会话时才续接', () => {
  const follow = readSessionSettings({}, '/x');
  assert.deepEqual(sessionPlan({}, follow), { kind: 'create' });
  assert.deepEqual(sessionPlan({ resume_session_id: undefined }, follow), { kind: 'create' });
  assert.deepEqual(sessionPlan({ resume_session_id: 'session-a' }, follow), { kind: 'resume', sessionId: 'session-a' });
});

test('强制新建不偷换会话：带续接的单直接转人工', () => {
  const fresh = readSessionSettings({ sessionPolicy: 'fresh' }, '/x');
  assert.deepEqual(sessionPlan({ resume_session_id: 'session-a' }, fresh), { kind: 'reject', reason: 'SESSION_REJECTED' });
  // 没有续接要求的单仍正常新建。
  assert.deepEqual(sessionPlan({}, fresh), { kind: 'create' });
});