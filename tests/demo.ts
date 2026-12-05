import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { buildApp } from '../task-center/app.ts';
import { readConfig } from '../task-center/config.ts';
import { sampleWorkerFromEnv } from '../worker-dsh/worker.ts';

const root = await mkdtemp(join(tmpdir(), 'beacon-demo-'));
const worker = { name: randomUUID(), token: randomBytes(32).toString('hex') };
const client = { id: 'cli_' + ulid(), name: 'demo', domains: ['sample'],
  admin_token: randomBytes(32).toString('hex'), workers: [worker] };
const app = await buildApp(readConfig({ BEACON_CLIENTS: JSON.stringify([client]), BEACON_DATA_DIR: root }));
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { authorization: 'Bearer ' + client.admin_token, 'content-type': 'application/json' };
  const entry = await fetch(url + '/api/v1/tasks', { method: 'POST', headers, body: JSON.stringify({
    client_id: client.id, task_type_id: 'sample_echo', params: { text: 'hello' }, idempotency_key: randomUUID(),
  }) });
  assert.equal(entry.status, 201);
  const created = await entry.json() as { task_id: string; status: string };
  const runner = sampleWorkerFromEnv({ BEACON_URL: url, BEACON_WORKER_NAME: worker.name, BEACON_WORKER_TOKEN: worker.token });
  assert.ok(await runner.once());
  const query = await fetch(url + '/api/v1/tasks/' + created.task_id, { headers });
  assert.equal(query.status, 200);
  const detail = await query.json() as { task: { status: string; result: unknown }; events: { to_status: string }[]; artifacts: { path: string }[] };
  const states = [created.status, ...detail.events.map(e => e.to_status)];
  assert.deepEqual(states, ['pending', 'running', 'succeeded']);
  assert.deepEqual(detail.task.result, { text: 'hello' });
  assert.equal(detail.artifacts.length, 1);
  const evidence = join(root, 'artifacts', detail.artifacts[0]!.path);
  assert.equal(await readFile(evidence, 'utf8'), 'hello');
  console.log('任务 ID', created.task_id);
  console.log('任务状态', states.join(' → '));
  console.log('执行结果', JSON.stringify(detail.task.result));
  console.log('状态事件', detail.events.length);
  console.log('证据文件', evidence);
  console.log('SQLite', join(root, 'beacon.sqlite'));
} finally { await app.close(); }
