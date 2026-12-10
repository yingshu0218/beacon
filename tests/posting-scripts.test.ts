import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { postingEntry, postingScriptNames, readPostingScripts } from '../worker-dsh/native/posting-scripts.ts';

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-scripts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('白名单内文件齐全时标记就绪，并给出唯一入口', async t => {
  const dir = await workspace(t);
  for (const name of postingScriptNames) await writeFile(join(dir, name), `// ${name}\n`, 'utf8');
  const list = readPostingScripts(dir);
  assert.equal(list.ready, true);
  assert.deepEqual(list.missing, []);
  // 入口用相对路径：换机器不用改，也不暴露本机绝对目录
  assert.equal(list.entry, 'vendor/publish-flow.js');
  assert.equal(list.base, 'vendor');
  assert.equal(postingEntry, 'publish-flow.js');
  assert.ok(!list.entry.startsWith('/'), '入口不能是绝对路径');
  assert.equal(list.directory, dir);
});

test('缺文件时明确列出，不当成就绪', async t => {
  const dir = await workspace(t);
  await writeFile(join(dir, 'ops.js'), '// ops\n', 'utf8');
  const list = readPostingScripts(dir);
  assert.equal(list.ready, false);
  assert.ok(list.missing.includes('publish-flow.js'));
  assert.ok(list.missing.includes('ops.json'));
});

test('vendor 里别的任务脚本不影响上架就绪', async t => {
  const dir = await workspace(t);
  for (const name of postingScriptNames) await writeFile(join(dir, name), `// ${name}\n`, 'utf8');
  // 聊天跟进、简历筛选的脚本和上架共用 vendor 目录，不该让上架报异常
  await writeFile(join(dir, 'chat-flow.js'), '// 聊天跟进\n', 'utf8');
  await writeFile(join(dir, 'screen-flow.js'), '// 简历筛选\n', 'utf8');
  const list = readPostingScripts(dir);
  assert.equal(list.ready, true);
  assert.deepEqual(list.missing, []);
  assert.deepEqual(list.files, [...postingScriptNames]);
});

test('真实插件包内的上架脚本必须就绪', async t => {
  const { fileURLToPath } = await import('node:url');
  const list = readPostingScripts(fileURLToPath(new URL('../worker-dsh/native/vendor/', import.meta.url)));
  assert.equal(list.ready, true, '包内少文件：' + JSON.stringify({ missing: list.missing }));
});

test('执行脚本只有 publish-flow 一个入口，不允许指向旧脚本', async t => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../worker-dsh/native/posting.ts', import.meta.url), 'utf8');
  const calls = [...source.matchAll(/bundledScript\('([^']+)'\)/g)].map(m => m[1]);
  assert.deepEqual([...new Set(calls)], ['publish-flow.js'], '执行入口必须唯一');
});

test('面板数据里不出现本机绝对路径', async t => {
  const { fileURLToPath } = await import('node:url');
  const list = readPostingScripts(fileURLToPath(new URL('../worker-dsh/native/vendor/', import.meta.url)));
  assert.doesNotMatch(JSON.stringify({ base: list.base, entry: list.entry, files: list.files }), /\/Users\//);
});

test('插件源码不得写死任何本机路径', async t => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const base = new URL('../worker-dsh/native/', import.meta.url);
  const files = readdirSync(base).filter((name: string) => /\.(ts|js)$/.test(name));
  for (const name of files) {
    const text = readFileSync(new URL(name, base), 'utf8');
    assert.doesNotMatch(text, /\/Users\/[a-z]/, `${name} 含本机绝对路径`);
  }
});

test('四个任务模块都要注册，聊天与筛选不能丢', async () => {
  const { ModuleRegistry } = await import('../worker-dsh/native/registry.ts');
  const { liepinModule } = await import('../worker-dsh/native/liepin.ts');
  const { createPostingModule } = await import('../worker-dsh/native/posting.ts');
  const { createScreeningModule } = await import('../worker-dsh/native/screening.js');
  const { createChatModule } = await import('../worker-dsh/native/chat.js');
  const registry = new ModuleRegistry()
    .register(liepinModule)
    .register(createPostingModule({}))
    .register(createScreeningModule({}))
    .register(createChatModule({}));
  // slots() 带版本号（同一任务有多个版本），只看任务 id 去重
  const ids = [...new Set(registry.slots().map(ref => ref.split('@')[0]))].sort();
  assert.deepEqual(ids, ['liepin_access_check', 'liepin_chat_followup', 'liepin_job_post', 'liepin_screening'].sort());
});
