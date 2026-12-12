import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardItem, CatalogType, Device, TaskCatalog } from '../workbench/api.ts';
import { readSchedule, renderSchedule, scheduleTime } from '../workbench/execution-board.ts';
import { readFile } from 'node:fs/promises';

const day = new Date(2026, 11, 13, 9, 10, 30);
const type: CatalogType = { id: 'template_1', name: '招聘 <跟进>', executor_kind: 'dsh', executor_configured: true,
  instructions: '不要在编排页展示这段非常长的操作步骤', version: 3, site_id: 'site', completion_unit: '次', goal: { default_count: 7 } };
const catalog: TaskCatalog = { accounts: [], task_types: [type, { ...type, id: 'draft', draft: true },
  { ...type, id: 'api', executor_configured: undefined }, { ...type, id: 'xiaohongshu_leads', name: '小红书评论' }] };
const device: Device = { id: 'exe_a', name: '一号机', kinds: ['dsh'], status: 'online', last_heartbeat_at: day.toISOString(),
  supported_task_types: [{ id: type.id, version: 3, ready: true }] };
const draft: BoardItem = { id: 'task_a', task_name: '联系 <候选人>', status: 'pending', dispatch_mode: 'enqueue',
  target_executor_id: device.id, executor_name: device.name, project_name: '不显示项目详情', current_step: '不显示步骤',
  role_name: null, planned_at: null, scheduled_at: day.toISOString(), started_at: null, finished_at: null, wait_reason: null };
const published: BoardItem = { ...draft, id: 'task_b', task_name: '已锁定', dispatch_mode: 'immediate', planned_at: scheduleTime(day, '12:03') };

test('编排时仅显示可建单的模板标签和任务名称，设备时间轴区分已下发和可拖动任务', () => {
  const html = renderSchedule({ running: [], planned: [published], drafts: [draft] },
    [device, { ...device, id: 'exe_b', name: '二号机' }], day, [], catalog);
  assert.match(html, /data-template-chip="template_1"/);
  assert.match(html, /data-template-chip="xiaohongshu_leads"/);
  assert.doesNotMatch(html, /非常长|不显示|默认目标|计量单位|data-template-chip="(?:draft|api)"|template-card/);
  assert.match(html, /招聘 &lt;跟进&gt;/);
  assert.match(html, /联系 &lt;候选人&gt;/);
  assert.match(html, /data-task-chip="task_a"/);
  assert.match(html, /data-lane="exe_a"/);
  assert.match(html, /data-lane="exe_b"/);
  assert.match(html, /00:00[\s\S]*12:00[\s\S]*23:00/);
  assert.match(html, /href="#tasks\/task_b"/);
  assert.doesNotMatch(html, /data-(?:task-chip|schedule-task)="task_b"/);
  assert.match(html, /type="time"[^>]*step="60"/);
  assert.match(html, /每日计划/);
});

test('拖动根据整日时间轴内的位置吸附到五分钟，越界或零高度不安排', async () => {
  const { dropTime } = await import('../workbench/schedule.ts');
  for (const [offset, expected] of [[0, '00:00'], [1, '00:00'], [4, '00:05'], [568, '09:30'],
    [720, '12:00'], [1439, '23:55']] as const) {
    assert.equal(dropTime(offset * 2, 2880), expected);
  }
  for (const offset of [-1, 1440, NaN]) assert.equal(dropTime(offset, 1440), undefined);
  assert.equal(dropTime(0, 0), undefined);
});

test('已有执行单只能调整原设备的待发起任务，模板只可拖到支持当前版本的设备', async () => {
  const { canPlace } = await import('../workbench/schedule.ts');
  assert.ok(canPlace(draft, device));
  assert.ok(!canPlace(draft, { ...device, id: 'exe_b' }));
  assert.ok(!canPlace(published, device));
  assert.ok(!canPlace({ ...draft, status: 'canceled' }, device));
  assert.ok(canPlace(type, device));
  assert.ok(!canPlace({ ...type, version: 2 }, device));
  assert.ok(!canPlace({ ...type, draft: true }, device));
  assert.ok(!canPlace(type, { ...device, kinds: [] }));
  assert.ok(!canPlace(type, { ...device, supported_task_types: [{ id: type.id, version: 3, ready: false }] }));
});

test('同一设备上相邻标签错列，后续未重叠时段恢复整列宽度', async () => {
  const { arrangeLabels } = await import('../workbench/schedule.ts');
  const result = arrangeLabels([610, 540, 540, 550, 567], 25);
  assert.deepEqual(result.map(p => p.columns), [1, 3, 3, 3, 3]);
  assert.equal(new Set(result.slice(1, 4).map(p => p.column)).size, 3);
  assert.equal(result[4]?.column, 0);
  assert.deepEqual(arrangeLabels([], 25), []);
});

test('手动改时保留分钟精度，清空后退出本批次，并保留本地日期', () => {
  const times = [{ dataset: { scheduleTask: 'task_a' }, value: '11:47' }, { dataset: { scheduleTask: 'task_b' }, value: '' }];
  const form = { querySelectorAll: () => times } as unknown as HTMLFormElement;
  assert.deepEqual(readSchedule(form, day), [{ task_id: 'task_a', planned_at: new Date(2026, 11, 13, 11, 47).toISOString() }]);
  times[0]!.value = '23:59';
  assert.equal(readSchedule(form, day)[0]?.planned_at, new Date(2026, 11, 13, 23, 59).toISOString());
  times[0]!.value = '';
  assert.deepEqual(readSchedule(form, day), []);
  assert.throws(() => scheduleTime(day, '24:00'));
});

test('工作台图标在禁止内联样式时不挤占编排区高度', async () => {
  const html = await readFile(new URL('../workbench/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<svg [^>]+style=/);
  assert.match(html, /<svg [^>]*width="0"[^>]*hidden[\s>]/);
});

test('拖入模板只创建指派单，时间由批量下发提交，小红书必须选项目和角色', async () => {
  const { scheduleInput } = await import('../workbench/schedule.ts');
  const values = new FormData();
  for (const [k,v] of Object.entries({ task_name: ' 招聘 ', target: 'exe_a', goal: '12', time: '16:41' })) values.set(k,v);
  const input = scheduleInput(type, values);
  assert.deepEqual(input, { task_name: '招聘', task_type_id: type.id, target_executor_id: 'exe_a', goal: { target_count: 12 } });
  const xhs = catalog.task_types.at(-1)!;
  assert.throws(() => scheduleInput(xhs, values), /项目/);
  values.set('project', 'prj_a');
  values.set('role', ' 客户服务 ');
  assert.deepEqual(scheduleInput(xhs, values), { ...input, task_type_id: xhs.id, project_id: 'prj_a', role_name: '客户服务' });
  values.set('goal', '1.5');
  assert.throws(() => scheduleInput(type, values), /数量/);
});

test('刷新恢复当日保存的时间，保留秒数，其他日期不会混进本次下发', async () => {
  const { restoredTime } = await import('../workbench/schedule.ts');
  const at = new Date(2026, 11, 13, 14, 32, 19, 800).toISOString();
  assert.equal(restoredTime(day, at), '14:32');
  assert.equal(restoredTime(day, new Date(2026, 11, 14, 0).toISOString()), '');
  assert.equal(restoredTime(day, new Date(2026, 11, 12, 23, 59).toISOString()), '');
  assert.equal(restoredTime(day, null), '');
  const input = { dataset: { scheduleTask: draft.id, plannedAt: at }, value: '14:32' };
  const form = { querySelectorAll: () => [input] } as unknown as HTMLFormElement;
  assert.equal(readSchedule(form, day)[0]?.planned_at, at);
});

test('改时和移回待安排走同一客户的保存接口，携带上次读取的时间', async () => {
  const { saveScheduleTime } = await import('../workbench/api.ts');
  for (const planned_at of [published.planned_at, null]) {
    const expected_planned_at = planned_at ? null : published.planned_at;
    const saved = await saveScheduleTime('client_demo', 'task_a', planned_at, expected_planned_at, async (url, opts) => {
      assert.equal(url, '/api/v1/tasks/task_a/schedule');
      assert.equal(opts?.method, 'PATCH');
      assert.equal(new Headers(opts?.headers).get('x-beacon-workspace'), 'client_demo');
      assert.deepEqual(JSON.parse(String(opts?.body)), { planned_at, expected_planned_at });
      return Response.json({ task_id: 'task_a', planned_at });
    });
    assert.equal(saved.planned_at, planned_at);
  }
});
