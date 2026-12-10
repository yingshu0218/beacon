import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contentFile, contentNames, isContentName, readContentIndex, syncContent } from '../worker-dsh/native/content-sync.ts';

function centerWith(rows: Record<string, { version: number; payload: unknown }>) {
  const fetched: string[] = [];
  return {
    fetched,
    async contentList() { return { contents: Object.entries(rows).map(([name, row]) => ({
      name, version: row.version, sha256: 'sha-' + row.version })) }; },
    async contentGet(name: string) {
      fetched.push(name);
      const row = rows[name];
      if (!row) throw new Error('missing');
      return { name, version: row.version, sha256: 'sha-' + row.version, payload: row.payload };
    },
  };
}

test('数据名白名单与落地路径', () => {
  assert.equal(isContentName('chat.jobs'), true);
  assert.equal(isContentName('../../x'), false);
  assert.deepEqual([...contentNames], ['chat.jobs', 'chat.reply-templates', 'screening.job-companies', 'posting.queue']);
  assert.equal(contentFile('/s', 'chat.jobs'), join('/s', 'chat.jobs.json'));
  assert.throws(() => contentFile('/s', 'evil'), /未知的运营数据/);
});

test('首次同步拉全部下发的数据，写入索引', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-content-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const center = centerWith({ 'chat.jobs': { version: 1, payload: { jobs: { A: { company: 'B' } } } } });
  const result = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(result.fetched, ['chat.jobs']);
  assert.ok(result.missing.includes('chat.reply-templates'));
  const written = JSON.parse(await readFile(contentFile(dir, 'chat.jobs'), 'utf8'));
  assert.deepEqual(written.jobs, { A: { company: 'B' } });

  const index = await readContentIndex(dir);
  assert.equal(index.find(row => row.name === 'chat.jobs')?.version, 1);
});

test('版本与摘要都没变时不重复拉取', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-content-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = { 'chat.jobs': { version: 1, payload: { jobs: {} } } };
  const center = centerWith(rows);
  await syncContent({ directory: dir, center, signal: AbortSignal.timeout(5000) });
  center.fetched.length = 0;
  const second = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(second.unchanged, ['chat.jobs']);
  assert.deepEqual(center.fetched, []);
});

test('版本变化会重新拉取并覆盖旧文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-content-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows: Record<string, { version: number; payload: unknown }> = { 'chat.jobs': { version: 1, payload: { jobs: { A: {} } } } };
  const center = centerWith(rows);
  await syncContent({ directory: dir, center, signal: AbortSignal.timeout(5000) });
  rows['chat.jobs'] = { version: 2, payload: { jobs: { B: {} } } };
  const result = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(result.fetched, ['chat.jobs']);
  const written = JSON.parse(await readFile(contentFile(dir, 'chat.jobs'), 'utf8'));
  assert.deepEqual(Object.keys(written.jobs), ['B']);
});

test('中台连不上时返回 failed，不破坏已有缓存', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-content-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(contentFile(dir, 'chat.jobs'), '{"jobs":{"keep":1}}', 'utf8');
  const result = await syncContent({ directory: dir, signal: AbortSignal.timeout(5000),
    center: { async contentList() { throw new Error('offline'); }, async contentGet() { throw new Error('offline'); } } });
  assert.equal(result.failed.length, 1);
  const kept = JSON.parse(await readFile(contentFile(dir, 'chat.jobs'), 'utf8'));
  assert.deepEqual(kept.jobs, { keep: 1 });
});
