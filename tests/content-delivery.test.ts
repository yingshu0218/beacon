import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentLimit, contentNames, isContentName } from '../task-center/service.ts';
import { fixture } from './support.ts';

const jobs = JSON.stringify({ updatedAt: '2026-12-10', jobs: { 车联网运营专家: { company: '一汽丰田', city: '天津' } } });

test('运营数据名称白名单与大小上限', () => {
  assert.deepEqual([...contentNames].sort(), ['chat.jobs', 'chat.reply-templates', 'posting.queue', 'screening.job-companies']);
  assert.equal(isContentName('chat.jobs'), true);
  assert.equal(isContentName('../../etc/passwd'), false);
  assert.equal(contentLimit, 512 * 1024);
});

test('下发后执行器能按名称读取，版本必须递增', async t => {
  const center = await fixture(t);
  const first = await center.service.putContent(center.a.id, { name: 'chat.jobs', version: 1, payload: jobs });
  assert.equal(first?.name, 'chat.jobs');
  assert.match(first?.sha256 ?? '', /^[0-9a-f]{64}$/);

  const list = await center.service.listContents(center.a.id);
  assert.deepEqual(list.contents.map(row => [row.name, row.version]), [['chat.jobs', 1]]);

  const fetched = await center.service.getContent(center.a.id, 'chat.jobs');
  assert.equal(fetched.version, 1);
  assert.deepEqual(fetched.payload, JSON.parse(jobs));

  await assert.rejects(async () => center.service.putContent(center.a.id, { name: 'chat.jobs', version: 1, payload: jobs }), /版本/);
  const next = await center.service.putContent(center.a.id, { name: 'chat.jobs', version: 2, payload: jobs });
  assert.equal(next?.version, 2);
});

test('拒绝非法数据：非 JSON、超限、未知名称', async t => {
  const center = await fixture(t);
  await assert.rejects(async () => center.service.putContent(center.a.id,
    { name: 'chat.jobs', version: 1, payload: 'not json' }), /JSON/);
  await assert.rejects(async () => center.service.putContent(center.a.id,
    { name: 'chat.jobs', version: 1, payload: JSON.stringify({ x: 'a'.repeat(contentLimit) }) }), /512KB/);
  await assert.rejects(async () => center.service.getContent(center.a.id, 'unknown' as never), /不支持的运营数据/);
});
