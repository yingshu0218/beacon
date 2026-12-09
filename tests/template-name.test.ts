import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearer, fixture } from './support.ts';
import { renameTemplate } from '../workbench/api.ts';

const catalog = async (app: Awaited<ReturnType<typeof fixture>>['app'], token: string) => {
  const res = await app.inject({ method: 'GET', url: '/api/v1/task-catalog', headers: bearer(token) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ task_types: { id: string; version: number; name: string }[] }>().task_types;
};

const patch = (app: Awaited<ReturnType<typeof fixture>>['app'], token: string, id: string, name: string | null) =>
  app.inject({ method: 'PATCH', url: '/api/v1/task-types/' + id, headers: bearer(token), payload: { name } });

test('任务可改中文名，模板 ID 和版本仍是唯一调用名', async t => {
  const f = await fixture(t);
  const original = (await catalog(f.app, f.a.admin_token)).find(row => row.id === 'sample_echo');
  assert.ok(original);

  const res = await patch(f.app, f.a.admin_token, 'sample_echo', '样品回显');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { id: 'sample_echo', version: original.version, name: '样品回显' });

  const renamed = (await catalog(f.app, f.a.admin_token)).find(row => row.id === 'sample_echo');
  assert.equal(renamed?.name, '样品回显');
  assert.equal(renamed?.version, original.version, '改名不能改版本');

  // 另一个工作台看到自己的名称，不被串改。
  assert.equal((await catalog(f.app, f.b.admin_token)).find(row => row.id === 'sample_echo')?.name, original.name);
});

test('执行单列表与详情使用改名后的中文名', async t => {
  const f = await fixture(t);
  await patch(f.app, f.a.admin_token, 'sample_echo', '样品回显');
  const made = await f.create();
  const list = await f.app.inject({ method: 'GET', url: '/api/v1/tasks', headers: bearer(f.a.admin_token) });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().tasks[0].task_type_name, '样品回显');
  const detail = await f.detail(made.task_id);
  assert.equal(detail.template_name, '样品回显');
  assert.equal(detail.task.task_type_id, 'sample_echo');
});

test('恢复默认名称后回落到定义自带的中文名', async t => {
  const f = await fixture(t);
  const original = (await catalog(f.app, f.a.admin_token)).find(row => row.id === 'sample_echo')!;
  await patch(f.app, f.a.admin_token, 'sample_echo', '样品回显');
  const reset = await patch(f.app, f.a.admin_token, 'sample_echo', null);
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal(reset.json().name, original.name);
  assert.equal((await catalog(f.app, f.a.admin_token)).find(row => row.id === 'sample_echo')?.name, original.name);
});

test('非法中文名和未注册模板被拒绝', async t => {
  const f = await fixture(t);
  assert.equal((await patch(f.app, f.a.admin_token, 'sample_echo', '   ')).statusCode, 422);
  assert.equal((await patch(f.app, f.a.admin_token, 'sample_echo', 'x'.repeat(121))).statusCode, 422);
  assert.equal((await patch(f.app, f.a.admin_token, 'missing_template', '名字')).statusCode, 404);
  assert.equal((await f.app.inject({ method: 'PATCH', url: '/api/v1/task-types/sample_echo',
    headers: bearer(f.a.admin_token), payload: {} })).statusCode, 422);
});

test('工作台改名请求带客户头且只提交名称', async () => {
  const clientId = 'client-example';
  const calls: string[] = [];
  const result = await renameTemplate(clientId, 'liepin_job_post', '诚猎通上架', async (url, init) => {
    calls.push(url + ' ' + init?.method);
    assert.equal(url, '/api/v1/task-types/liepin_job_post');
    assert.equal(init?.method, 'PATCH');
    assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), clientId);
    assert.deepEqual(JSON.parse(String(init?.body)), { name: '诚猎通上架' });
    return Response.json({ id: 'liepin_job_post', name: '诚猎通上架' });
  });
  assert.equal(result.name, '诚猎通上架');
  await renameTemplate(clientId, 'liepin_job_post', null, async (url, init) => {
    assert.equal(JSON.parse(String(init?.body)).name, null);
    return Response.json({ id: 'liepin_job_post', name: '诚猎通岗位上架' });
  });
  assert.deepEqual(calls, ['/api/v1/task-types/liepin_job_post PATCH']);
});