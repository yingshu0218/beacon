import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { BoardItem, Device, TaskDetail, TaskListItem, TaskPage } from '../workbench/api.ts';

const now = new Date(2026, 11, 12, 14, 36);
const time = (minutes: number) => new Date(+now + minutes * 60_000).toISOString();
const device: Device = { id: 'exe_d', name: '机器 <1>', kinds: ['dsh'], status: 'online', last_heartbeat_at: time(-1) };
const item = (name: string, minutes: number, status: BoardItem['status'] = 'pending'): BoardItem => ({
  id: 'task_' + name, task_name: name, status, dispatch_mode: 'immediate', target_executor_id: device.id,
  executor_name: device.name, project_name: '项目', role_name: null, current_step: null, planned_at: time(minutes),
  scheduled_at: time(minutes), started_at: null, finished_at: null, wait_reason: null,
});
const stopped: TaskListItem = { id: 'task_A', task_name: 'A <暂停>', status: 'waiting_human', task_type_id: 'check',
  task_type_name: '核验', task_type_version: 1, dispatch_mode: 'immediate', attempt: 1, created_at: time(-30),
  updated_at: time(-2), target_executor_id: device.id, target_executor_name: device.name };
const queue: TaskPage = { tasks: [stopped], next_before: 'next' };
const detail: TaskDetail = {
  task: { ...stopped, wait_reason: 'CAPTCHA', account_id: null, error: null, scheduled_at: time(-10),
    planned_at: time(-10), params: {}, result: null, max_attempts: 3, orchestration: null },
  definition: { id: 'check', version: 1, workflow: [{ id: 'check', label: '检查登录', description: '打开页面' },
    { id: 'send', label: '上传回执', description: '回读确认' }] },
  artifacts: [], events: [], runs: [{ claim_id: 'evt_a', executor_id: device.id, executor_name: device.name,
    status: 'waiting_human', started_at: time(-8), finished_at: time(-2), attempt: 1,
    steps: [{ step_id: 'check', status: 'waiting_human', started_at: time(-7), finished_at: time(-2),
      start_summary: null, summary: 'CAPTCHA', artifact_ids: ['art_x'] }] }],
};

test('侧栏分三组保留八个主入口，窄屏可打开，视图另收起', async () => {
  const html = await readFile(new URL('../workbench/index.html', import.meta.url), 'utf8');
  const nav = html.split('id="workbench-nav"')[1]!.split('</nav>')[0]!;
  assert.deepEqual([...nav.matchAll(/<a [^>]*href="(#.*?)"/g)].map(m => m[1]),
    ['#overview', '#waiting', '#execution-board/plan', '#projects', '#tasks', '#employees', '#executors', '#accounts']);
  assert.match(nav, /运行[\s\S]*任务[\s\S]*资源/);
  assert.match(html, /aria-controls="sidebar"/);
  assert.match(html, /切换视图[\s\S]*#client[\s\S]*#screen/);
});

test('今日按待人工、执行、接下来预览，跨日异常独立，同一单可属于两组，不误算总数', async () => {
  const { renderOverview } = await import('../workbench/overview.ts');
  const run = { ...item('处理中', -5, 'running'), current_step: '收集资料', completed_count: 2, target_count: 8 };
  const board = { running: [run], planned: [item('第三单', 15), item('明细', -8, 'succeeded'), run,
    item('第二单', 10), item('第一单', 2)] };
  const html = renderOverview([device], now, board, queue.tasks);
  assert.match(html, /待人工[\s\S]*#waiting\/task_A[\s\S]*A &lt;暂停&gt;[\s\S]*正在执行[\s\S]*收集资料[\s\S]*今日计划[\s\S]*第一单[\s\S]*第二单/);
  assert.doesNotMatch(html, /第三单|明细|<暂停>|进入待人工|登录失效/);
  assert.match(html, /<progress[^>]*max="8"[^>]*value="2"/);
  assert.match(html, /href="#execution-board"/);
  assert.match(html, /<details[^>]*>[\s\S]*执行器状态/);
  assert.doesNotMatch(renderOverview([], now, board, []), /class="attention"/);
  const mismatch = { ...item('A', -40, 'succeeded'), wait_reason: 'CAPTCHA' };
  const render = (row: BoardItem) => renderOverview([], now, { ...board, planned: [row] }, queue.tasks);
  assert.doesNotMatch(render(mismatch), /需要安全验证/);
  assert.match(render({ ...mismatch, status: 'waiting_human' }), /需要安全验证/);
});

test('全天计划按原计划时间混排所有设备，只标一次现在，保留发起与定时语义', async () => {
  const { renderExecutionBoard } = await import('../workbench/execution-board.ts');
  const a = { ...item('迟到', -3), scheduled_at: time(6) };
  const b = { ...item('早班', -25, 'succeeded'), target_executor_id: 'exe_b' };
  const draft = { ...item('待排班', 30), dispatch_mode: 'enqueue' as const };
  const html = renderExecutionBoard({ planned: [draft, a, b], running: [] }, new Set([draft.id]), undefined, now);
  assert.match(html, /早班[\s\S]*迟到[\s\S]*定时待领取[\s\S]*现在[\s\S]*待排班[\s\S]*待发起/);
  assert.equal(html.match(/>现在</g)?.length, 1);
  assert.match(html, /data-dispatch="task_待排班"[^>]*disabled/);
  assert.doesNotMatch(html, /board-device|<progress/);
});

test('待人工分栏按实际领取显示卡点、证据与未开始步骤，无空操作列', async () => {
  const { renderWaiting } = await import('../workbench/waiting.ts');
  const html = renderWaiting(queue, false, stopped.id, detail);
  for (const word of ['A &lt;暂停&gt;', '机器 &lt;1&gt;', '需要安全验证', '检查登录', '未开始', 'art_x', '#tasks/task_A', '下一页'])
    assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, /<th>操作|<暂停>|创建时间|手动重跑|进入待人工时间/);
  assert.doesNotMatch(renderWaiting(queue, false, 'task_other', detail), /art_x|需要安全验证/);
  assert.match(renderWaiting({ tasks: [], next_before: null }, true, ''), /上一页/);
});

test('历史详情仅显示本次领取和无归属的证据，保留目标设备及历史计量', async () => {
  const { renderDetail } = await import('../workbench/tasks.ts');
  const run = detail.runs[0]!;
  const old = { ...run, claim_id: 'evt_old', executor_name: '先前设备', status: 'pending' as const,
    steps: [{ ...run.steps[0]!, status: 'failed' as const, summary: null, artifact_ids: ['art_old'] }] };
  const html = renderDetail({ ...detail, runs: [old, run],
    artifacts: ['art_old', 'art_x', 'art_task'].map(id => ({ id, kind: 'screenshot', created_at: time(-3) })) }, old.claim_id);
  for (const word of ['先前设备','机器 &lt;1&gt;', 'art_old', 'art_task']) assert.ok(html.includes(word),word);
  assert.doesNotMatch(html, /art_x|需要安全验证/);
});

test('项目目录可直达，模板目录省略插件指令，缺少项目资料时给出明确入口', async () => {
  const { renderProjects, renderTemplates, projectGaps } = await import('../workbench/tasks.ts');
  const type = { id: 'xiaohongshu_leads', version: 2, name: '获客', instructions: '只用 beacon_xhs，逐次调用。',
    executor_configured: true as const, executor_kind: 'dsh', site_id: 'xiaohongshu', completion_unit: '条评论' };
  const catalog = { task_types: [type], accounts: [] };
  const project = { id: 'prj_a', account_id: null, name: '<华东>', objective: '', allow_parallel: false, task_type_id: type.id };
  assert.match(renderProjects([project], catalog), /#projects\/prj_a[\s\S]*&lt;华东&gt;/);
  assert.deepEqual(projectGaps(project), ['站点账号', '业务目标', '关键词', '参考文件', '话术']);
  const html = renderTemplates(catalog);
  assert.match(html, /话术[\s\S]*条评论[\s\S]*从项目建单/);
  assert.doesNotMatch(html, /beacon_xhs/);
});

test('编排优先显示有待安排单的设备，复核包含设备、时间和单名，拒绝无效批次', async () => {
  const { renderSchedule, renderScheduleReview, validateSchedule } = await import('../workbench/execution-board.ts');
  const draft = { ...item('排班<二>', 5), dispatch_mode: 'enqueue' as const };
  const board = { running: [], planned: [], drafts: [draft] };
  const html = renderSchedule(board, [{ ...device, name: '空设备', id: 'none' }, device], now);
  assert.ok(html.indexOf('机器 &lt;1&gt;') < html.indexOf('空设备'));
  assert.match(html, /id="schedule-review-list"/);
  const entry = { task_id: draft.id, planned_at: time(5) };
  assert.doesNotThrow(() => validateSchedule([entry],now));
  assert.throws(() => validateSchedule([entry,entry],now), /重复/);
  assert.throws(() => validateSchedule([{...entry,planned_at:time(-1)}],now),/未来|晚于/);
  assert.throws(() => validateSchedule(Array(101).fill(entry),now),/100/);
  const review = renderScheduleReview([entry],board);
  for (const word of ['机器 &lt;1&gt;', '14:41', '排班&lt;二&gt;']) assert.ok(review.includes(word),word);
});

test('待人工预览只取两条且携带当前工作台，队列无步骤时仍可核对原因原码和领取', async () => {
  const { loadTaskList } = await import('../workbench/api.ts');
  const { renderWaiting } = await import('../workbench/waiting.ts');
  const data = await loadTaskList('cli_demo', { limit: 2, status: 'waiting_human' }, async (url, init) => {
    const query = new URL(String(url), 'https://workbench.invalid').searchParams;
    assert.equal(query.get('limit'), '2');
    assert.equal(query.get('status'), 'waiting_human');
    assert.equal(new Headers(init?.headers).get('x-beacon-workspace'), 'cli_demo');
    return Response.json(queue);
  });
  const html = renderWaiting(data, false, stopped.id, { ...detail, definition: { id: 'check', version: 1 },
    runs: [{ ...detail.runs[0]!, steps: [] }] }, now, '项目', [device]);
  assert.match(html, /1 台在线/);
  assert.match(html, /第 1 次领取/);
  assert.match(html, /需要安全验证[\s\S]*CAPTCHA/);
  assert.doesNotMatch(html, /未开始/);
});

test('项目和模板执行列表仅在有可发起的指派单时显示操作列', async () => {
  const { renderTaskRecords } = await import('../workbench/tasks.ts');
  const pending = { ...stopped, status: 'pending' as const, dispatch_mode: 'enqueue' as const };
  assert.doesNotMatch(renderTaskRecords([stopped, { ...pending, target_executor_id: null }], new Set()), /<th>操作|发起执行/);
  const html = renderTaskRecords([stopped, pending], new Set([pending.id]));
  assert.match(html, /<th>操作[\s\S]*disabled>发起执行/);
});

test('冲突复核标出已变化的单，按原输入时间提示，仍待发起的单不误报', async () => {
  const { scheduleConflicts } = await import('../workbench/execution-board.ts');
  const draft = { ...item('待安排', 2), dispatch_mode: 'enqueue' as const };
  const changed = item('已下发', 3);
  const entries = [draft, changed].map(row => ({ task_id: row.id, planned_at: time(20) }));
  assert.deepEqual(scheduleConflicts(entries, { running: [], planned: [changed], drafts: [draft] }), ['task_已下发']);
});

test('待人工深链接已不在当前页时不代选其他执行单，仍能查阅目标详情', async () => {
  const { renderWaiting } = await import('../workbench/waiting.ts');
  const html = renderWaiting(queue, false, 'task_other', detail);
  assert.match(html, /不在当前页/);
  assert.match(html, /href="#tasks\/task_other"/);
  assert.doesNotMatch(html, /aria-pressed="true"|art_x|需要安全验证/);
});

test('同一分钟内相同数据产生相同页面，轮询不重建当前焦点', async () => {
  const { renderOverview } = await import('../workbench/overview.ts');
  const { renderExecutionBoard } = await import('../workbench/execution-board.ts');
  const board = { running: [], planned: [item('下午', 30)] };
  const later = new Date(+now + 2000);
  assert.equal(renderOverview([device], now, board), renderOverview([device], later, board));
  assert.equal(renderExecutionBoard(board, new Set(), undefined, now), renderExecutionBoard(board, new Set(), undefined, later));
});

test('连接提示区分首载、任务刷新失败、设备读取失败和恢复', async () => {
  const { connectionLabel } = await import('../workbench/secondary.ts');
  assert.equal(connectionLabel(true, false, false, false), '读取中');
  assert.equal(connectionLabel(true, true, false, true), '刷新失败');
  assert.equal(connectionLabel(true, true, true, false), '连接异常');
  assert.equal(connectionLabel(true, true, false, false), '已连接');
  assert.equal(connectionLabel(false, false, false, false), '待登录');
});

test('换工作台从当前分区重新开始，清除任务、设备和项目的深链接', async () => {
  const { workspaceRoute } = await import('../workbench/secondary.ts');
  for (const [from, to] of [
    ['waiting/task_abc', 'waiting'], ['tasks/task_abc', 'tasks'], ['employees/exe_aaa/job-3', 'employees'],
    ['projects/prj_abc/comments/task_abc', 'projects'], ['execution-board/plan', 'execution-board/plan'],
    ['tasks/template/check', 'tasks/template/check'], ['overview', 'overview'],
  ] as const) assert.equal(workspaceRoute(from), to);
});
