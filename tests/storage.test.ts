import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, identity, openCenter } from './support.ts';
import { readConfig } from '../task-center/config.ts';
import { initializeSchema } from '../task-center/storage/schema.ts';
import { Store } from '../task-center/storage/store.ts';

test('由环境载入的客户和账号也使用 01 规定的主键', () => {
  const c = identity();
  const config = (client: unknown) => readConfig({ BEACON_CLIENTS: JSON.stringify([client]) });
  assert.throws(() => config({ ...c, id: 'wrong' }), /BEACON_CLIENTS/);
  assert.throws(() => config({ ...c, accounts: [{ ...c.accounts[0], id: c.id }] }), /BEACON_CLIENTS/);
});

test('空库建立项目与执行相关表，WAL 和五秒写等待生效，重复启动保留数据', async (t) => {
  const f = await fixture(t);
  const db = f.app.store.db;
  const tables = ['clients', 'task_types', 'projects', 'project_requests', 'tasks', 'task_events', 'artifacts', 'executors', 'sites', 'accounts'];
  for (const name of tables) assert.equal(await db.schema.hasTable(name), true, name);
  const connection = await db.client.acquireConnection();
  try {
    assert.equal(connection.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(connection.pragma('busy_timeout', { simple: true }), 5000);
  } finally { await db.client.releaseConnection(connection); }
  const again = await openCenter(f);
  t.after(() => again.close());
  assert.deepEqual(await again.store.db('task_types').whereIn('id', ['liepin_access_check', 'sample_echo']).select('id', 'version').orderBy('id').orderBy('version'), [
    { id: 'liepin_access_check', version: 1 }, { id: 'liepin_access_check', version: 2 },
    { id: 'liepin_access_check', version: 3 }, { id: 'sample_echo', version: 1 },
  ]);
});

test('旧任务有事件和证据引用时，追加指派字段仍能迁移且保留旧数据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-migration-'));
  const store = new Store(dir);
  t.after(async () => { await store.db.destroy(); await rm(dir, { recursive: true, force: true }); });
  await store.transaction(async db => {
    await db.schema.createTable('executors', table => { table.text('id').primary(); });
    await db.schema.createTable('tasks', table => {
      table.text('id').primary(); table.text('client_id'); table.text('status'); table.text('dispatch_mode');
    });
    await db.schema.createTable('task_events', table => {
      table.text('id').primary(); table.text('client_id'); table.text('task_id').references('tasks.id'); table.text('request_id');
    });
    await db.schema.createTable('artifacts', table => {
      table.text('id').primary(); table.text('client_id'); table.text('task_id').references('tasks.id'); table.text('upload_key');
    });
    const client_id = identity().id;
    await db('tasks').insert({ id: 'legacy-task', client_id, status: 'succeeded', dispatch_mode: 'immediate' });
    await db('task_events').insert({ id: 'legacy-event', client_id, task_id: 'legacy-task' });
    await db('artifacts').insert({ id: 'legacy-evidence', client_id, task_id: 'legacy-task' });
    await initializeSchema(db);
    const old = await db('tasks').where({ client_id, id: 'legacy-task' }).first();
    assert.equal(old.target_executor_id, null);
    assert.equal(old.task_name, null);
    assert.equal(old.planned_at, null);
    assert.equal(old.orchestration, null);
    assert.equal(old.status, 'succeeded');
    assert.equal((await db('task_events').where({ client_id }).first()).task_id, old.id);
    assert.equal((await db('artifacts').where({ client_id }).first()).task_id, old.id);
    assert.equal(await db.schema.hasColumn('executors', 'native_registration'), true);
  });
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
