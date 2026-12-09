import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { maxProfile, openTaskProfiles, validProfile } from '../worker-dsh/native/task-profiles.ts';

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'nested', 'task-profiles.json') };
}

test('任务到 Ego Profile 的绑定落盘，重开插件后仍然生效', async t => {
  const { file } = await workspace(t);
  const store = openTaskProfiles(file);
  assert.equal(store.profile('liepin_access_check'), undefined);
  await store.set('liepin_access_check', 'Work');
  const reopened = openTaskProfiles(file);
  assert.equal(reopened.profile('liepin_access_check'), 'Work');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { liepin_access_check: 'Work' });
});

test('恢复默认删除绑定，未绑定的任务保持 undefined', async t => {
  const { file } = await workspace(t);
  const store = openTaskProfiles(file);
  await store.set('a', 'Work');
  await store.reset('a');
  assert.equal(store.profile('a'), undefined);
  await store.reset('never_set');
  assert.deepEqual(store.entries(), {});
});

test('文件缺失或损坏时按未绑定处理，插件仍能启动', async t => {
  const { dir, file } = await workspace(t);
  assert.deepEqual(openTaskProfiles(file).entries(), {});
  await writeFile(join(dir, 'broken.json'), '{oops', 'utf8');
  assert.deepEqual(openTaskProfiles(join(dir, 'broken.json')).entries(), {});
});

test('Profile 名称拒绝空值、换行、控制字符与路径分隔符', async t => {
  const { file } = await workspace(t);
  const store = openTaskProfiles(file);
  for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a/b', 'a\\b', 'x'.repeat(maxProfile + 1)]) {
    await assert.rejects(() => store.set('a', bad), /单行名称/, JSON.stringify(bad));
  }
  await assert.rejects(() => store.set('bad id', 'Work'), /任务 ID 无效/);
  assert.equal(validProfile('Default'), true);
  assert.equal(validProfile('工作 Profile 1'), true);
});