import type { BoardItem, DailyPlan, Device, ExecutionBoard, ScheduledTask, TaskCatalog, TaskListItem, TaskStatus } from './api.ts';
import { calendarDay, connections, escapeText as esc, icon } from './secondary.ts';
import { attention } from './waiting.ts';

const statuses: Record<TaskStatus, string> = {
  pending: '已排队', running: '执行中', waiting_human: '待人工', succeeded: '已完成', failed: '失败', canceled: '已取消',
};
const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateTimeFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' });

export function clock(value: string | null, full = false) {
  return value ? `<time datetime="${esc(value)}">${(full ? dateTimeFormat : clockFormat).format(new Date(value))}</time>` : '—';
}

export function minute(now: Date) {
  const value = clockFormat.format(now);
  return `<time datetime="${value}">${value}</time>`;
}

function completion(item: BoardItem) {
  const { completed_count: count, target_count: target } = item;
  const unit = item.completion_unit ? ` ${esc(item.completion_unit)}` : '';
  if (count === undefined) return target === undefined ? '—' : `目标 ${target}${unit}`;
  if (target === undefined) return `${count}${unit}`;
  const progress = target > 0 ? `<progress aria-label="业务完成量" max="${target}" value="${Math.min(count, target)}"></progress>` : '';
  const percent = target > 0 ? `<span class="completion-percent"> (${Math.round(100 * count / target)}%)</span>` : '';
  return `${count} / ${target}${unit}${percent}${progress}`;
}

export const planAction = `<a href="#execution-board/plan" class="btn primary">${icon('calendar-days')}编排日程</a>`;
export function runningRows(items: BoardItem[], now: Date) {
  return items.map(item => {
    const project = [item.project_name, item.role_name].filter(Boolean).join(' · ');
    const earlier = !!item.started_at && new Date(item.started_at).toDateString() !== now.toDateString();
    return `<a class="running-row" href="#tasks/${encodeURIComponent(item.id)}">
      <span class="op-name"><strong>${esc(item.task_name)}</strong>${project ? `<small>${esc(project)}</small>` : ''}</span>
      <span>${esc(item.current_step ?? '—')}</span><span class="board-count readout">${completion(item)}</span>
      <span class="run-machine"><span>${esc(item.executor_name ?? '—')}</span><span>${item.started_at ? clock(item.started_at, earlier) + ' 开始' : '—'}</span></span></a>`;
  }).join('') || '<p class="op-empty">当前没有正在执行的任务</p>';
}

export function byTime(items: BoardItem[]) {
  return [...items].sort((a, b) => (a.planned_at ?? '~').localeCompare(b.planned_at ?? '~'));
}

export function planState(item: BoardItem, now: Date) {
  if (item.status !== 'pending') return statuses[item.status];
  if (item.dispatch_mode === 'enqueue' && item.target_executor_id) return '待发起';
  return Date.parse(item.scheduled_at) > now.getTime() ? '定时待领取' : '已排队';
}

function byDevice(tasks: BoardItem[]) {
  const groups = new Map<string, BoardItem[]>();
  for (const task of tasks) {
    const key = task.target_executor_id ?? '';
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return groups;
}

export function renderExecutionBoard(board: ExecutionBoard, dispatching: ReadonlySet<string>, error: string | undefined,
  now: Date, waiting: TaskListItem[] = [], devices?: Device[]) {
  const marker = `<li class="plan-now">${minute(now)}<span>现在</span></li>`;
  const items = byTime(board.planned);
  const next = items.findIndex(item => item.planned_at && Date.parse(item.planned_at) > +now);
  const timeline = items.map((item, index) => {
    const status = planState(item, now);
    const link = waiting.some(row => row.id === item.id) && item.status === 'waiting_human' ? '#waiting/' : '#tasks/';
    const action = status === '待发起' ? `<button type="button" class="btn sm" data-dispatch="${esc(item.id)}" ${dispatching.has(item.id) ? 'disabled' : ''}>发起执行</button>` : '';
    return `${index === next ? marker : ''}<li class="plan-item" data-state="${item.status}">
      <a href="${link}${encodeURIComponent(item.id)}">${clock(item.planned_at)}
        <span class="op-name"><strong>${esc(item.task_name)}</strong><small>${esc(item.executor_name ?? '未指定执行器')}</small></span>
        <span>${status}</span></a>${action}</li>`;
  }).join('');
  const [day, weekday] = calendarDay(now).split(' ');
  return `<section class="page operations execution-board">
    <header class="op-head"><div class="op-date"><h1>${day}</h1>${weekday}<a class="today-tag" href="#overview">今天</a></div>${planAction}</header>
    ${error ? `<p class="notice" role="alert">${esc(error)}</p>` : ''}
    <div class="board-layout"><section><div class="op-title"><h2>今日计划 <small>${items.length} 单</small></h2>
      <small>${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}</small></div>
      ${timeline ? `<ol class="plan-line">${timeline}${next < 0 ? marker : ''}</ol>` : '<p class="op-empty">今天还没有计划执行的任务。</p>'}</section>
    <aside><div class="op-title"><h2>正在执行</h2></div>${runningRows(board.running, now)}
      ${attention(waiting, items, now)}
      <a class="board-connections" href="#executors">${icon('monitor')}${connections(devices)}</a></aside></div></section>`;
}

export function renderDailyPlans(plans: DailyPlan[], devices: Device[]) {
  const rows = plans.map(plan => {
    const name = devices.find(device => device.id === plan.assignment.target_executor_id)?.name ?? '执行器暂不可用';
    const window = plan.jitter_seconds ? ` · 最多延后 ${plan.jitter_seconds} 秒` : '';
    return `<tr><th scope="row"><strong>${esc(plan.assignment.task_name)}</strong><span class="task-id">${esc(name)}</span></th>
      <td data-label="执行时间" class="readout">${esc(plan.local_time)} · ${esc(plan.time_zone)}${window}</td>
      <td data-label="状态"><span class="task-badge" data-state="${plan.enabled ? 'succeeded' : 'pending'}"><i></i>${plan.enabled ? '已启用' : '已暂停'}</span></td>
      <td><button type="button" class="btn sm" data-daily-plan="${esc(plan.id)}" data-enable="${!plan.enabled}">${plan.enabled ? '暂停' : '启用'}</button></td></tr>`;
  }).join('');
  return `<section class="panel daily-plan-panel"><div class="secondary-toolbar"><div><h2 id="daily-plan-title">每日计划</h2>
    <p class="sub">暂停后停止生成新单。已下发的执行单在执行看板中查看。</p></div>
    <a class="btn" href="#tasks/new/daily">创建每日计划</a></div>
    ${rows ? `<div class="task-table"><table class="tbl stack-table" aria-labelledby="daily-plan-title"><thead><tr>
      <th>计划名称</th><th>执行时间</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : '<div class="empty">还没有每日计划。</div>'}<p role="alert" class="notice" id="daily-plans-error"></p></section>`;
}

const grip = '<span class="schedule-grip" aria-hidden="true"></span>';

export function renderTaskPool(drafts: BoardItem[], devices: Device[]) {
  const awaiting = byDevice(drafts);
  return devices.map(device => {
    const tasks = awaiting.get(device.id);
    if (!tasks?.length) return '';
    return `<section class="task-pool" data-pool-device="${esc(device.id)}"><h3>${esc(device.name)}<span>待安排 ${tasks.length}</span></h3>
      <div class="chip-list">${tasks.map(task => `<div class="pool-item">
        <button type="button" class="task-chip" data-task-chip="${esc(task.id)}" title="${esc(task.task_name)} · 点击设置时间">
          ${grip}<span>${esc(task.task_name)}</span>${icon('clock')}</button>
        <input hidden type="time" step="60" data-schedule-task="${esc(task.id)}" aria-label="${esc(task.task_name)}的执行时间"></div>`).join('')}</div></section>`;
  }).join('');
}

function timeAxis(devices: Device[], board: ExecutionBoard, day: Date) {
  const hours = Array.from({ length: 25 }, (_, hour) => String(hour).padStart(2, '0') + ':00');
  const published = byDevice(byTime(board.planned.filter(task => task.dispatch_mode === 'immediate' && task.planned_at)));
  return `<div class="time-scroll" tabindex="0" role="region" aria-label="今日时间轴">
    <div class="time-grid">
      <div class="time-scale"><div class="lane-head"><button type="button" data-now>现在</button></div>
        <div class="hour-labels">${hours.map(label => `<span>${label}</span>`).join('')}<time class="now-time"></time></div></div>
      ${devices.map(device => `<section class="time-column">
        <h3 class="lane-head"><i data-online="${device.status === 'online'}" aria-label="${device.status === 'online' ? '在线' : '离线'}"></i>
          <span title="${esc(device.name)}">${esc(device.name)}</span></h3>
        <div class="time-lane" data-lane="${esc(device.id)}" aria-label="${esc(device.name)}的日程">
          <div class="time-past"></div>
          ${(published.get(device.id) ?? []).map(task => `<a class="time-chip sent" data-published title="今日已下发 · ${esc(task.task_name)} · ${planState(task,day)}"
            href="#tasks/${encodeURIComponent(task.id)}">${clock(task.planned_at)}<span>${esc(task.task_name)}</span></a>`).join('')}
        </div></section>`).join('')}
    </div></div>`;
}

export function renderSchedule(board: ExecutionBoard, devices: Device[], day: Date, plans: DailyPlan[] = [], catalog?: TaskCatalog) {
  const awaiting = new Set(board.drafts?.map(task => task.target_executor_id));
  const ordered = [...devices].sort((a, b) => Number(awaiting.has(b.id)) - Number(awaiting.has(a.id)));
  const templates = catalog?.task_types.filter(type => type.executor_configured && !type.draft) ?? [];
  const labels = templates.map(type => `<button type="button" class="task-chip" data-template-chip="${esc(type.id)}"
    title="${esc(type.name)} · 点击创建执行单">${grip}<span>${esc(type.name)}</span></button>`).join('');
  return `<section class="page schedule-page secondary-page">
    <header class="planner-top"><h1>日程编排</h1><span>${calendarDay(day)} <small>${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}</small></span>
      <nav class="schedule-tabs" aria-label="页面路径">
        <button type="button" data-plan-mode="once" aria-pressed="true">今日编排</button>
        <button type="button" data-plan-mode="daily" aria-pressed="false">每日计划</button>
      </nav></header>
    <form id="execution-schedule">
      <div class="schedule-tools"><h2>按设备编排</h2><span>拖到时间轴，或点击标签设置时间</span>
        <a href="#execution-board">查看今日计划 ${icon('arrow-up-right')}</a></div>
      <div class="planner-body">
        <aside class="schedule-pool" aria-label="可编排的任务">
          <section><h2>任务模板</h2><div class="chip-list">${labels || '<span class="sub">暂无可用模板</span>'}</div></section>
          <div id="schedule-pool">${renderTaskPool(board.drafts ?? [], ordered)}</div>
          <p class="pool-empty" ${board.drafts?.length ? 'hidden' : ''}>暂无待安排的执行单</p>
        </aside>
        ${ordered.length ? timeAxis(ordered, board, day) : '<div class="empty">当前没有已登记的 AI 员工。</div>'}
      </div>
      <div class="schedule-footer">
        <span id="schedule-selection" role="status">已安排 0 单</span>
        <span class="save-status" role="status"></span>
        <details class="schedule-review"><summary>下发前复核 ${icon('chevron-down')}</summary>
          <div id="schedule-review-list">${renderScheduleReview([], board)}</div></details>
        <span class="schedule-key"><i></i>待下发<i></i>今日已下发</span>
        <button type="submit" class="btn primary" disabled>下发今日计划</button>
      </div>
      <p role="alert" class="notice" id="execution-schedule-error"></p>
    </form>
    <dialog class="schedule-dialog" aria-labelledby="schedule-dialog-title"></dialog>
    <div id="daily-plans" hidden>${renderDailyPlans(plans, devices)}</div></section>`;
}

export function scheduleConflicts(entries: ScheduledTask[], board: ExecutionBoard) {
  const available = new Set(board.drafts?.map(task => task.id));
  return entries.filter(row => !available.has(row.task_id)).map(row => row.task_id);
}

export function validateSchedule(entries: ScheduledTask[], now: Date) {
  if (!entries.length || entries.length > 100) throw new Error('每次可下发 1 至 100 单。');
  if (new Set(entries.map(row => row.task_id)).size !== entries.length) throw new Error('同一执行单不能重复下发。');
  if (entries.some(row => !(Date.parse(row.planned_at) > +now))) throw new Error('计划时间须晚于当前时间。');
}

export function renderScheduleReview(entries: ScheduledTask[], board: ExecutionBoard, excluded?: ReadonlySet<string>) {
  if (!entries.length) return '<p class="sub">尚未安排执行单。</p>';
  const tasks = new Map(board.drafts?.map(task => [task.id, task]));
  return [...entries].sort((a, b) => a.planned_at.localeCompare(b.planned_at)).map(entry => {
    const task = tasks.get(entry.task_id);
    const name = esc(task?.task_name ?? entry.task_id);
    const checkbox = excluded ? `<input type="checkbox" data-include="${esc(entry.task_id)}" aria-label="下发${name}" ${excluded.has(entry.task_id) ? '' : 'checked'}>` : '';
    return `<div>${checkbox}${clock(entry.planned_at)}<span>${name}
      <small>${esc(task?.executor_name ?? '未指定执行器')}</small></span></div>`;
  }).join('');
}

export function scheduleTime(day: Date, time: string) {
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) throw new Error('执行时间须精确到时分。');
  const hour = Number(time.slice(0, 2)), minute = Number(time.slice(3, 5));
  const planned = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
  if (planned.getHours() !== hour || planned.getMinutes() !== minute) throw new Error('所选时间在工作台时区不存在。');
  return planned.toISOString();
}

export function readSchedule(form: HTMLFormElement, day: Date): ScheduledTask[] {
  return [...form.querySelectorAll<HTMLInputElement>('[data-schedule-task]')].filter(input => input.value).map(input =>
    ({ task_id: input.dataset.scheduleTask!, planned_at: input.dataset.plannedAt || scheduleTime(day, input.value) }));
}
