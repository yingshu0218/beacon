import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ledgerFile, migrateLedger, readLedgerSummary } from '../worker-dsh/native/ledger.ts';

test('台账文件名只接受任务类型 id', () => {
  const dir = '/tmp/ledger-test';
  assert.equal(ledgerFile(dir, 'liepin_chat_followup'), join(dir, 'liepin_chat_followup.json'));
  assert.throws(() => ledgerFile(dir, '../escape'), /任务类型无效/);
  assert.throws(() => ledgerFile(dir, 'a/b'), /任务类型无效/);
});

test('摘要统计 people/threads 条目数，文件缺失时不抛错', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = await readLedgerSummary(join(dir, 'none.json'));
  assert.deepEqual({ exists: missing.exists, entries: missing.entries }, { exists: false, entries: 0 });

  const file = join(dir, 'liepin_chat_followup.json');
  await writeFile(file, JSON.stringify({ updatedAt: '2026-12-10T00:00:00Z', people: { a: {}, b: {}, c: {} },
    threads: { t1: {} } }), 'utf8');
  const summary = await readLedgerSummary(file);
  assert.equal(summary.exists, true);
  assert.equal(summary.entries, 3, '取最大的集合长度');
  assert.equal(summary.updatedAt, '2026-12-10T00:00:00Z');
});

test('首次迁移只做一次，并保留来源标记', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const legacy = join(dir, 'workspace', 'ledger.json');
  await writeFile(legacy, JSON.stringify({ people: { a: {} } }), 'utf8').catch(async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'workspace'), { recursive: true });
    await writeFile(legacy, JSON.stringify({ people: { a: {} } }), 'utf8');
  });

  const first = await migrateLedger(join(dir, 'state'), 'liepin_chat_followup', legacy);
  assert.equal(first.migrated, true);
  const second = await migrateLedger(join(dir, 'state'), 'liepin_chat_followup', legacy);
  assert.equal(second.migrated, false, '已有台账不再覆盖');

  const content = JSON.parse(await readFile(first.file, 'utf8'));
  assert.equal(content.migratedFrom, legacy);
  assert.ok(content.migratedAt);
  assert.deepEqual(Object.keys(content.people), ['a']);
});

test('工作区没有旧台账时迁移是空操作', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await migrateLedger(join(dir, 'state'), 'liepin_screening', join(dir, 'absent.json'));
  assert.equal(result.migrated, false);
});
