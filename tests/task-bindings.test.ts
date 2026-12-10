import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { maxProfile, openTaskBindings, validProfile, validSessionDirectory, directoryExists } from '../worker-dsh/native/task-bindings.ts';

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'nested', 'task-profiles.json') };
}

test('任务到 Ego Profile 的绑定落盘，重开插件后仍然生效', async t => {
  const { file } = await workspace(t);
  const store = openTaskBindings(file);
  assert.equal(store.profile('liepin_access_check'), undefined);
  await store.setProfile('liepin_access_check', 'Work');
  const reopened = openTaskBindings(file);
  assert.equal(reopened.profile('liepin_access_check'), 'Work');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { liepin_access_check: { profile: 'Work' } });
});

test('恢复默认删除绑定，未绑定的任务保持 undefined', async t => {
  const { file } = await workspace(t);
  const store = openTaskBindings(file);
  await store.setProfile('a', 'Work');
  await store.resetProfile('a');
  assert.equal(store.profile('a'), undefined);
  await store.resetProfile('never_set');
  assert.deepEqual(store.entries(), {});
});

test('文件缺失或损坏时按未绑定处理，插件仍能启动', async t => {
  const { dir, file } = await workspace(t);
  assert.deepEqual(openTaskBindings(file).entries(), {});
  await writeFile(join(dir, 'broken.json'), '{oops', 'utf8');
  assert.deepEqual(openTaskBindings(join(dir, 'broken.json')).entries(), {});
});

test('Profile 名称拒绝空值、换行、控制字符与路径分隔符', async t => {
  const { file } = await workspace(t);
  const store = openTaskBindings(file);
  for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a/b', 'a\\b', 'x'.repeat(maxProfile + 1)]) {
    await assert.rejects(() => store.setProfile('a', bad), /单行名称/, JSON.stringify(bad));
  }
  await assert.rejects(() => store.setProfile('bad id', 'Work'), /任务 ID 无效/);
  assert.equal(validProfile('Default'), true);
  assert.equal(validProfile('工作 Profile 1'), true);
});
test('会话目录与 Profile 各自独立，互不覆盖', async t => {
  const { file } = await workspace(t);
  const dir = await mkdtemp(join(tmpdir(), 'beacon-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openTaskBindings(file);
  await store.setProfile('liepin_access_check', 'Work');
  await store.setSessionDirectory('liepin_access_check', dir);
  assert.deepEqual(store.binding('liepin_access_check'), { profile: 'Work', sessionDirectory: dir });

  await store.resetProfile('liepin_access_check');
  assert.equal(store.profile('liepin_access_check'), undefined);
  assert.equal(store.sessionDirectory('liepin_access_check'), dir, '清 Profile 不能带走会话目录');

  await store.resetSessionDirectory('liepin_access_check');
  assert.deepEqual(store.binding('liepin_access_check'), {});
});

test('会话目录必须是存在的绝对路径', async t => {
  const { file } = await workspace(t);
  const dir = await mkdtemp(join(tmpdir(), 'beacon-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openTaskBindings(file);
  await assert.rejects(() => store.setSessionDirectory('a', 'relative/path'), /绝对路径/);
  await assert.rejects(() => store.setSessionDirectory('a', dir + '/不存在'), /不存在/);
  assert.equal(validSessionDirectory(dir), true);
  assert.equal(validSessionDirectory('rel'), false);
  assert.equal(directoryExists(dir), true);
});

test('旧格式（纯字符串 = 只有 Profile）仍能读，并补上会话目录', async t => {
  const { dir, file } = await workspace(t);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ liepin_access_check: 'Work' }), 'utf8');
  const store = openTaskBindings(file);
  assert.equal(store.profile('liepin_access_check'), 'Work');
  assert.equal(store.sessionDirectory('liepin_access_check'), undefined);
  const workspaceDir = await mkdtemp(join(tmpdir(), 'beacon-session-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  await store.setSessionDirectory('liepin_access_check', workspaceDir);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')),
    { liepin_access_check: { profile: 'Work', sessionDirectory: workspaceDir } });
});
