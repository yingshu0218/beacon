import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardItem, Device, TaskDetail } from '../workbench/api.ts';

const at = '2026-01-02T08:00:00.000Z';

test('执行详情按领取记录显示完成量，未领取时保留目标且不编造完成量', async () => {
  const { renderDetail } = await import('../workbench/tasks.ts');
  const detail: TaskDetail = {
    task: { id: 'task_example', task_type_id: 'check', task_type_version: 3, task_name: '执行核对', status: 'pending',
      dispatch_mode: 'enqueue', attempt: 0, created_at: at, updated_at: at, scheduled_at: at, planned_at: null,
      target_executor_id: 'exe_example', target_executor_name: 'Agent <一>', account_id: null, error: null, wait_reason: null,
      params: { goal: { target_count: 5 } }, result: null, max_attempts: 3, orchestration: null },
    definition: { id: 'check', name: '核对', version: 3, executor_configured: true, completion_unit: '次', goal: { default_count: 5 } },
    artifacts: [], events: [], runs: [],
  };
  const pending = renderDetail(detail);
  assert.match(pending, /aria-label="页面路径"/);
  assert.match(pending, /<dt>执行 Agent<\/dt><dd>Agent &lt;一&gt;<\/dd>/);
  assert.match(pending, /<dt>目标数量<\/dt><dd>5 次<\/dd>/);
  assert.doesNotMatch(pending, /本次(?:实时|上报)完成量/);
  detail.runs = [
    { claim_id: 'evt_previous', attempt: 1, executor_id: 'exe_example', executor_name: '旧 Agent', started_at: at, finished_at: at,
      status: 'pending', completed_count: 2, steps: [] },
    { claim_id: 'evt_current', attempt: 2, executor_id: 'exe_example', executor_name: '新 Agent', started_at: at, finished_at: null,
      status: 'running', completed_count: 0, steps: [] },
  ];
  detail.task.status = 'running';
  assert.match(renderDetail(detail, 'evt_previous'), /<dt>本次上报完成量<\/dt><dd>2 次<\/dd>/);
  assert.match(renderDetail(detail), /<dt>本次实时完成量<\/dt><dd>0 次<\/dd>/);
});

test('编排页按设备区分待填写时间、已下发及每日计划，下发仍只选择填了时间的单', async () => {
  const { renderSchedule } = await import('../workbench/execution-board.ts');
  const device: Device = { id: 'exe_example', name: 'DSH <一>', kinds: ['dsh'], status: 'online', last_heartbeat_at: at };
  const pending: BoardItem = { id: 'task_draft', task_name: '待排班任务', status: 'pending', dispatch_mode: 'enqueue',
    target_executor_id: device.id, executor_name: device.name, project_name: null, role_name: null, current_step: null,
    planned_at: null, scheduled_at: at, started_at: null, finished_at: null, wait_reason: null };
  const published = { ...pending, id: 'task_published', task_name: '已下发任务', planned_at: at, dispatch_mode: 'immediate' as const };
  const html = renderSchedule({ running: [], drafts: [pending], planned: [published] }, [device], new Date(at));
  assert.match(html, /aria-label="页面路径"/);
  assert.match(html, /按设备编排[\s\S]*DSH &lt;一&gt;[\s\S]*待安排[\s\S]*data-schedule-task="task_draft"[\s\S]*今日已下发[\s\S]*#tasks\/task_published/);
  assert.equal((html.match(/data-schedule-task=/g) ?? []).length, 1);
  assert.match(html, /<span id="schedule-selection"[^>]*>已安排 0 单<\/span>/);
  assert.match(html, /<button type="submit"[^>]*disabled>下发今日计划<\/button>/);
});
