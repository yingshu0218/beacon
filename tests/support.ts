import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ulid } from 'ulid';
import { buildApp } from '../task-center/app.ts';
import { readConfig } from '../task-center/config.ts';
import type { Claim, Completion } from '../task-center/model.ts';

export const token = () => randomBytes(32).toString('hex');
export const bearer = (value: string) => ({ authorization: 'Bearer ' + value });
export function identity(dsh = false) {
  const name = randomUUID();
  const client = {
    id: 'cli_' + ulid(), name: randomUUID(), domains: ['sample'], admin_token: token(),
    workers: [{ name, token: token(), ...(dsh ? { mcp_kind: 'dsh' as const } : {}) },
      { name: randomUUID(), token: token(), ...(dsh ? { mcp_kind: 'dsh' as const } : {}) }],
    accounts: [{ id: 'acc_' + ulid(), site_id: 'local_sample', label: randomUUID(), worker_name: name }],
  };
  return client;
}
type Center = Awaited<ReturnType<typeof buildApp>>;
type Setup = { env: NodeJS.ProcessEnv; now: () => Date };
export const openCenter = (s: Setup) => buildApp(readConfig(s.env), s.now);

export const workerHash = (value: string) => createHash('sha256').update(value).digest('hex');
export async function fixture(t: TestContext, options: { liepinVersion?: 1 | 2; dsh?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'beacon-test-'));
  const definitions = join(root, 'definitions');
  await cp(new URL('../definitions/', import.meta.url), definitions, { recursive: true });
  /* 有些测试仍需要「猎聘职位管理核对」这个任务类型做夹具，但它已从中台定义里下线，
   * 所以只在测试目录保留一份，生产环境不会再注册。 */
  await cp(new URL('./fixtures/', import.meta.url), definitions, { recursive: true });
  if (options.liepinVersion) {
    for (let version = options.liepinVersion + 1; version <= 3; version++) {
      await rm(join(definitions, 'task-types', `liepin_access_check-v${version}.json`), { force: true });
    }
  }
  const a = identity(options.dsh), b = identity(options.dsh);
  const env = { BEACON_DATA_DIR: root, BEACON_DEFINITIONS_DIR: definitions, BEACON_CLIENTS: JSON.stringify([a, b]) };
  let instant = Date.parse('2026-01-01T00:00:00Z');
  const now = () => new Date(instant);
  const app = await openCenter({ env, now });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const worker = a.workers[0]!;
  const request = (overrides = {}) => ({
    client_id: a.id, task_type_id: 'sample_echo', params: { text: 'hello' }, idempotency_key: randomUUID(), ...overrides,
  });
  async function create(overrides = {}, server = app) {
    const res = await server.inject({ method: 'POST', url: '/api/v1/tasks', headers: bearer(a.admin_token), payload: request(overrides) });
    assert.ok([200, 201].includes(res.statusCode), res.body);
    return res.json<{ task_id: string; status: string }>();
  }
  async function register(server = app, agent = worker, kinds = ['sample']) {
    const res = await server.inject({ method: 'POST', url: '/api/v1/executors/register', headers: bearer(agent.token),
      payload: { name: agent.name, kinds, version: '0.1.0' } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<{ executor_id: string }>().executor_id;
  }
  async function take(id: string, server = app, agent = worker) {
    const res = await server.inject({ method: 'POST', url: '/api/v1/executors/' + id + '/claim', headers: bearer(agent.token), payload: {} });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<{ task: Claim | null }>().task;
  }
  async function claim(id: string, server = app) {
    const task = await take(id, server);
    assert.ok(task);
    return task;
  }
  function finish(id: string, task: Claim, outcome: Completion, server = app) {
    return server.inject({ method: 'POST', url: '/api/v1/tasks/' + task.id + '/complete', headers: bearer(worker.token),
      payload: { executor_id: id, claim_id: task.claim_id, ...outcome } });
  }
  async function detail(id: string, server: Center = app) {
    const res = await server.inject({ method: 'GET', url: '/api/v1/tasks/' + id, headers: bearer(a.admin_token) });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  }
  function heartbeat(id: string, task: Claim, server = app) {
    return server.inject({ method: 'POST', url: '/api/v1/tasks/' + task.id + '/heartbeat', headers: bearer(worker.token),
      payload: { executor_id: id, claim_id: task.claim_id, progress: 'working' } });
  }
  return { root, definitions, env, now, service: app.service, store: app.store, advance: (ms: number) => { instant += ms; }, app, a, b, worker, request, create, register,
    take, claim, finish, detail, heartbeat,
    complete: (id: string, task: Claim, result: unknown, server = app) => finish(id, task, { outcome: 'succeeded', result }, server) };
}
