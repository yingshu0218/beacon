import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, identity, openCenter } from './support.ts';
import { readConfig } from '../task-center/config.ts';

test('由环境载入的客户和账号也使用 01 规定的主键', () => {
  const c = identity();
  const config = (client: unknown) => readConfig({ BEACON_CLIENTS: JSON.stringify([client]) });
  assert.throws(() => config({ ...c, id: 'wrong' }), /BEACON_CLIENTS/);
  assert.throws(() => config({ ...c, accounts: [{ ...c.accounts[0], id: c.id }] }), /BEACON_CLIENTS/);
});

test('空库建立八张表，WAL 和五秒写等待生效，重复启动保留数据', async (t) => {
  const f = await fixture(t);
  const db = f.app.store.db;
  const tables = ['clients', 'task_types', 'tasks', 'task_events', 'artifacts', 'executors', 'sites', 'accounts'];
  for (const name of tables) assert.equal(await db.schema.hasTable(name), true, name);
  const connection = await db.client.acquireConnection();
  try {
    assert.equal(connection.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(connection.pragma('busy_timeout', { simple: true }), 5000);
  } finally { await db.client.releaseConnection(connection); }
  const again = await openCenter(f);
  t.after(() => again.close());
  assert.equal((await again.store.db('task_types').select()).length, 1);
});

test('任务锁定创建时的版本，移除旧定义文件后仍能领取并按旧结构校验', async (t) => {
  const f = await fixture(t);
  const original = await f.create();
  const file = join(f.definitions, 'task-types', 'sample_echo.json');
  const definition = JSON.parse(await readFile(file, 'utf8'));
  definition.version = 2;
  definition.output_schema = { type: 'number' };
  await writeFile(file, JSON.stringify(definition));
  const next = await openCenter(f);
  t.after(() => next.close());
  const executor = await f.register(next);
  const claim = await f.claim(executor, next);
  assert.equal(claim.id, original.task_id);
  assert.equal(claim.task_type_version, 1);
  assert.equal((await f.complete(executor, claim, { text: 'hello' }, next)).json().status, 'succeeded');
  const newer = await f.create({}, next);
  assert.equal((await f.detail(newer.task_id, next)).task.task_type_version, 2);
});

test('原版本内容变化时拒绝覆盖已有任务定义', async (t) => {
  const f = await fixture(t);
  const file = join(f.definitions, 'task-types', 'sample_echo.json');
  const definition = JSON.parse(await readFile(file, 'utf8'));
  definition.instructions += ' changed';
  await writeFile(file, JSON.stringify(definition));
  await assert.rejects(openCenter(f), /version|版本/i);
});
