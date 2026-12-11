import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EgoBrowser } from '../worker-dsh/native/ego.ts';
import { pluginVersion } from '../worker-dsh/native/mcp-client.ts';

/* 「猎聘职位管理核对」任务 2026-12-10 下线，围绕它跑的流程测试随之删除。
 * 这里保留与具体任务无关的：安装包声明、Ego CLI 适配、版本一致性。 */

test('DSH 安装包声明原生 Bundle，由 Bundle 插入插件条目', async () => {
  const root = new URL('../worker-dsh/native/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.ok(manifest.dsh?.bundle?.patch);
  const patch = await readFile(new URL(manifest.dsh.bundle.patch, root), 'utf8');
  assert.match(patch, /^- insert:\s*\n\s*- id: beacon-native\s*\n\s*name: ['"]@beacon\/dsh-plugin['"]/m);
  assert.ok(manifest.files.includes('cordis.patch.yml'));
});

test('DSH 安装包允许分发官方任务上报 Skill', async () => {
  const manifest = JSON.parse(await readFile(new URL('../worker-dsh/native/package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files.includes('skills/beacon-task-report/SKILL.md'));
});

test('Ego Browser 适配实际 CLI 写到 stderr 的结构化响应', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-ego-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, 'ego');
  await writeFile(command, '#!/bin/sh\ncase "$3" in *"await (async"*) exit 12;; esac\nprintf \'BEACON_RESULT ["example-profile"]\\n\' >&2\n', { mode: 0o700 });
  assert.deepEqual(await new EgoBrowser(command).profiles(new AbortController().signal), ['example-profile']);
});
