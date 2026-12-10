import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bearer, fixture, openCenter } from './support.ts';

const text = `成本专家
Base长春，50-80W/年
工作职责
1.负责成本管理
任职要求
1.本科及以上
2.8年以上乘用车经验或5年以上整车经验
所在部门：控制部
寻访说明
内部要求
公司简介
示例汽车有限公司（简称示例）成立于某年。`;

test('入口 MCP 接收 JD，分离内部信息，保留年薪和复杂经验，不派单', async t => {
  const f = await fixture(t);
  const url = new URL('/api/v1/entry/mcp', await f.app.listen({ host: '127.0.0.1', port: 0 }));
  const sdk = new Client({ name: 'jd-test', version: '1' });
  await sdk.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: bearer(f.a.admin_token) } }));
  t.after(() => sdk.close());
  const name = 'beacon_upload_jd';
  assert.ok((await sdk.listTools()).tools.some(tool => tool.name === name));
  const upload = (args: Record<string, unknown>) => sdk.callTool({ name, arguments: args });
  const result = await upload({ text });
  assert.equal(result.isError, undefined);
  const draft = result.structuredContent as any;
  assert.match(draft.jd_id, /^jd_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.version, 1);
  const get = (args: Record<string, unknown>) => sdk.callTool({ name: 'beacon_get_jd', arguments: args });
  assert.deepEqual((await get({ jd_id: draft.jd_id })).structuredContent, draft);
  assert.equal(draft.source, undefined);
  const list = await sdk.callTool({ name: 'beacon_list_jds', arguments: {} });
  assert.equal((list.structuredContent as any).jds[0].jd_id, draft.jd_id);
  assert.ok(!JSON.stringify(list).includes('内部要求'));
  assert.equal(draft.title, '成本专家');
  assert.equal(draft.city, '长春');
  assert.equal(draft.company, '示例汽车有限公司');
  assert.equal(draft.department, '控制部');
  assert.equal(draft.salary, '50-80W/年');
  assert.match(draft.requirements, /8年以上.*5年以上/);
  assert.equal(draft.sourcing, '内部要求');
  assert.doesNotMatch(draft.public_description, /内部要求|控制部|有限公司/);
  assert.deepEqual((await upload({ text })).structuredContent, draft);
  for (const args of [{ text: '   ' }, { text, docx_base64: 'AAAA' }, { docx_base64: 'AAAA' }, { text, client_id: f.b.id }]) {
    assert.equal((await upload(args)).isError, true);
  }
  assert.equal((await f.app.inject({ method: 'POST', url: url.pathname, headers: bearer(f.worker.token), payload: {} })).statusCode, 403);
  assert.equal((await f.app.inject({ method: 'GET', url: '/api/v1/tasks', headers: bearer(f.a.admin_token) })).json().tasks.length, 0);
  if (process.env.BEACON_TEST_JD) {
    const response = await upload({ docx_base64: (await readFile(process.env.BEACON_TEST_JD)).toString('base64') });
    const parsed = response.structuredContent as any;
    const original = await get({ jd_id: parsed.jd_id, include_source: true });
    assert.equal((original.structuredContent as any).source.docx_base64, (await readFile(process.env.BEACON_TEST_JD)).toString('base64'));
    assert.equal(parsed.title, '整车成本管理专家');
    assert.equal(parsed.company, '一汽-大众汽车有限公司');
    assert.equal(parsed.city, '长春');
    assert.equal(parsed.salary, '50-80W/年');
    assert.equal(parsed.duties.split('\n').length, 6);
    assert.equal(parsed.requirements.split('\n').length, 5);
    assert.equal(parsed.sourcing.split('\n').length, 2);
    assert.doesNotMatch(parsed.public_description, /吉利|比亚迪|控制部|一汽/);
  }
});

test('标签、空行及未识别备注不进入公开描述，缺少字段保留待确认', async () => {
  const { parseJd } = await import('../task-center/jd.ts');
  const draft = parseJd({ text: '职位名称：结构工程师\n所在部门：研发部\n工作地点：武汉\n年薪：30万\n【岗位职责】\n完成结构设计\n任职资格：本科\n内部备注：限内部查看' });
  assert.equal(draft.title, '结构工程师');
  assert.equal(draft.city, '武汉');
  assert.equal(draft.salary, '年薪30万');
  assert.equal(draft.requirements, '本科');
  assert.equal(draft.duties, '完成结构设计');
  assert.ok(draft.review.includes('company'));
  assert.doesNotMatch(draft.public_description, /内部查看/);
  const incomplete = parseJd({ text: '岗位职责：维护服务\n任职要求：熟悉 Linux' });
  assert.ok(incomplete.review.includes('title'));
  assert.equal(incomplete.requirements, '熟悉 Linux');
});

test('DOCX 合并 Word 拆分的文字，解码实体，拒绝损坏的正文', async () => {
  const { parseJd } = await import('../task-center/jd.ts');
  // Minimal ZIP containing only word/document.xml with two runs and an escaped ampersand.
  const data = Buffer.from('UEsDBBQAAAAIAH23il1Gm4djrQAAAPoAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK1GoyM3JK7Yqt1XKKCkpsNLXL07OSM1NLNbLL0jNA8ql5RflJpYAuUXp+uX5RSkFRfnJqcXFmXnpuTn6RgYGZvq5iZl5SnY25VZJ+SmVILoARBSBiBK75wumPO2faKMPYoPIIiS5p9uXPl/R/XRHB4q0PtSAAlSVT/bOedHY82LL4vd7Zr1Yt+/FuoUKaom5BdYKT/c0oNsAMUIf5iJ9hG/tAFBLAQIUAxQAAAAIAH23il1Gm4djrQAAAPoAAAARAAAAAAAAAAAAAACAAQAAAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAQABAD8AAADcAAAAAAA=', 'base64');
  const draft = parseJd({ docx_base64: data.toString('base64') });
  assert.equal(draft.title, '研发工程师');
  assert.equal(draft.duties, '设计 & 开发');
  data[60] = data[60]! ^ 1;
  assert.throws(() => parseJd({ docx_base64: data.toString('base64') }), /DOCX/);
});

test('JD 原件跨客户隔离，并发去重，版本回读和重启后可恢复', async t => {
  const f = await fixture(t);
  const service = f.app.service;
  const a = f.a.id, b = f.b.id;
  const [first, same] = await Promise.all([service.uploadJd(a, { text }), service.uploadJd(a, { text })]);
  assert.deepEqual(first, same);
  const jd_id = first.jd_id;
  await assert.rejects(service.getJd(b, { jd_id, include_source: true }), { statusCode: 404 });
  await assert.rejects(service.uploadJd(b, { jd_id, text }), { statusCode: 404 });
  assert.notEqual((await service.uploadJd(b, { text })).jd_id, jd_id);
  const revised = await service.uploadJd(a, { jd_id, text: text.replace('成本专家', '成本主管') });
  assert.equal(revised.version, 2);
  assert.deepEqual(await service.uploadJd(a, { text }), first);
  const second = await service.uploadJd(a, { text: '另一个岗位' });
  await assert.rejects(service.uploadJd(a, { jd_id: second.jd_id, text }), { statusCode: 409 });
  const page = await service.listJds(a, { limit: 1 });
  assert.equal(page.jds[0]!.jd_id, second.jd_id);
  assert.equal((await service.listJds(a, { before: page.next_before! })).jds[0]!.jd_id, jd_id);
  await f.app.close();
  const restored = await openCenter(f);
  t.after(() => restored.close());
  assert.deepEqual(await restored.service.getJd(a, { jd_id }), revised);
  assert.deepEqual(await restored.service.getJd(a, { jd_id, version: 1, include_source: true }), { ...first, source: { text } });
});
