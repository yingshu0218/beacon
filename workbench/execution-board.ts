import type { BoardItem, DailyPlan, Device, ExecutionBoard, ScheduledTask, TaskStatus } from './api.ts';

const esc = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const statuses: Record<TaskStatus, string> = {
  pending: '排队中', running: '执行中', waiting_human: '待人工', succeeded: '已完成', failed: '失败', canceled: '已取消',
};
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateTimeFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' });

function clock(value: string | null, full = false) {
  return value ? `<time datetime="${esc(value)}">${(full ? dateTimeFormat : clockFormat).format(new Date(value))}</time>` : '—';
}

function completion(item: BoardItem) {
  const { completed_count: count, target_count: target } = item;
  const unit = item.completion_unit ? ` ${esc(item.completion_unit)}` : '';
  if (count === undefined) return target === undefined ? '—' : `目标 ${target}${unit}`;
  if (target === undefined) return `${count}${unit}`;
  const progress = target > 0 ? `<progress aria-label="业务完成量" max="${target}" value="${Math.min(count, target)}"></progress>` : '';
  return `${count} / ${target}${unit}${progress}`;
}

function renderRows(items: BoardItem[], running: boolean, dispatching: ReadonlySet<string>, now: Date) {
  const title = running ? '正在执行' : '计划任务';
  const rows = items.map(item => {
    const draft = item.status === 'pending' && item.dispatch_mode === 'enqueue';
    const scheduled = !draft && item.status === 'pending' && Date.parse(item.scheduled_at) > now.getTime();
    const status = draft ? '待发起' : scheduled ? '待到点' : statuses[item.status];
    const project = [item.project_name, item.role_name].filter(Boolean).join(' · ');
    return `<tr><th scope="row"><a class="task-row-link" href="#tasks/${encodeURIComponent(item.id)}">${esc(item.task_name)}</a>
      ${project ? `<span class="task-id">${esc(project)}</span>` : ''}</th>
      <td data-label="当前节点">${esc(item.current_step ?? '—')}</td><td class="board-count readout" data-label="完成量">${completion(item)}</td>
      ${running ? `<td data-label="执行 Agent">${esc(item.executor_name ?? '—')}</td>` : ''}
      <td class="readout" data-label="${running ? '开始时间' : '计划时间'}">${clock(running ? item.started_at : item.planned_at, running)}</td>
      <td class="board-status"><span class="task-badge" data-state="${item.status}"${scheduled ? ' data-tone="scheduled"' : ''}><i></i>${status}</span>
      ${draft ? `<button type="button" class="btn sm" data-dispatch="${esc(item.id)}" ${dispatching.has(item.id) ? 'disabled' : ''}>发起执行</button>` : ''}</td></tr>`;
  }).join('');
  return rows ? `<div class="panel"><div class="task-table"><table class="tbl stack-table" data-board="${running ? 'running' : 'planned'}" aria-label="${title}">
    <colgroup><col class="board-col-task"><col class="board-col-step"><col class="board-col-count">${running ? '<col class="board-col-agent">' : ''}<col class="board-col-time"><col></colgroup><thead><tr>
      <th>执行单</th><th>当前节点</th><th>完成量</th>${running ? '<th>执行 Agent</th>' : ''}<th>${running ? '开始时间' : '计划时间'}</th><th>状态</th>
    </tr></thead><tbody>${rows}</tbody></table></div></div>` : '';

}

function empty(message: string) {
  return `<div class="panel"><div class="empty"><div class="t">${esc(message)}</div></div></div>`;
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

export function renderExecutionBoard(board: ExecutionBoard, dispatching: ReadonlySet<string>, error: string | undefined, now: Date) {
  const groups = [...byDevice(board.planned).values()].map(tasks => `<section class="board-device">
    <h3>${esc(tasks[0]?.executor_name ?? '未指定执行器')}</h3>${renderRows(tasks, false, dispatching, now)}</section>`).join('');
  return `<section class="page execution-board"><header class="page-head"><div><h1>任务执行看板</h1>
    <p class="sub">${dateFormat.format(now)} · ${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}</p></div>
    <div class="right"><a href="#execution-board/plan" class="btn primary">编排今日任务</a></div></header>
    ${error ? `<p class="notice" role="alert">${esc(error)}</p>` : ''}
    <section class="board-section"><div class="section-title"><h2>正在执行</h2><span class="section-count">${board.running.length} 单</span></div>
    ${renderRows(board.running, true, dispatching, now) || empty('当前没有正在执行的任务。')}</section>
    <section class="board-section"><div class="section-title"><h2>今日计划</h2><span class="section-count">${board.planned.length} 单</span></div>
    ${groups || empty('今天还没有计划执行的任务。')}</section></section>`;
}

export function renderDailyPlans(plans: DailyPlan[], devices: Device[]) {
  const rows = plans.map(plan => {
    const name = devices.find(device => device.id === plan.assignment.target_executor_id)?.name ?? '执行器暂不可用';
    const window = plan.jitter_seconds ? ` · 最多延后 ${plan.jitter_seconds} 秒` : '';
    return `<div class="schedule-draft"><div><strong>${esc(plan.assignment.task_name)}</strong>
      <p class="sub">${esc(name)} · 每天 ${esc(plan.local_time)} · ${esc(plan.time_zone)}${window} · ${plan.enabled ? '已启用' : '已暂停'}</p></div>
      <button type="button" class="btn sm" data-daily-plan="${esc(plan.id)}" data-enable="${!plan.enabled}">${plan.enabled ? '暂停' : '启用'}</button>
    </div>`;
  }).join('');
  return `<section class="board-section"><div class="section-title"><h2>每日计划</h2>
    <a class="btn sm" href="#tasks/new/daily">创建每日计划</a></div>
    <p class="sub">暂停后停止生成新单。已下发的执行单在执行看板中查看。</p>
    <div class="panel">${rows || empty('还没有每日计划。')}</div><p role="alert" class="notice" id="daily-plans-error"></p></section>`;
}

export function renderSchedule(board: ExecutionBoard, devices: Device[], day: Date, plans: DailyPlan[] = []) {
  const published = byDevice(board.planned.filter(task => task.dispatch_mode === 'immediate'));
  const awaiting = byDevice(board.drafts ?? []);
  const rows = devices.map(device => {
    const tasks = awaiting.get(device.id) ?? [];
    const planned = published.get(device.id) ?? [];
    return `<section class="panel schedule-device"><header><h2>${esc(device.name)}</h2>
      <span class="task-badge" data-state="${device.status === 'online' ? 'succeeded' : 'pending'}"><i></i>${device.status === 'online' ? '在线' : '离线'}</span></header>
      ${planned.length ? `<ul class="schedule-published" aria-label="今日已下发">${planned.map(task =>
        `<li>${clock(task.planned_at)} <a href="#tasks/${encodeURIComponent(task.id)}">${esc(task.task_name)}</a></li>`).join('')}</ul>` : ''}
      ${tasks.length ? `<div class="schedule-drafts">${tasks.map(task => `<div class="schedule-draft">
        <div><a class="task-row-link" href="#tasks/${encodeURIComponent(task.id)}">${esc(task.task_name)}</a>
        ${task.project_name ? `<span class="task-id">${esc(task.project_name)}</span>` : ''}</div>
        <input type="time" class="input" step="60" data-schedule-task="${esc(task.id)}" aria-label="${esc(task.task_name)}的执行时间"></div>`).join('')}</div>`
        : '<p class="sub schedule-empty">没有待安排的执行单。</p>'}</section>`;
  }).join('');
  return `<section class="page schedule-page"><a class="task-back" href="#execution-board">‹ 返回任务执行看板</a>
    <header class="page-head"><div><h1>今日任务编排</h1>
    <p class="sub">${dateFormat.format(day)} · ${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}</p></div>
    <div class="right"><a class="btn" href="#tasks/new">创建待排班任务</a></div></header>
    <form id="execution-schedule"><p class="sub">给需要下发的执行单填写时间。未填写时间的执行单继续待安排。</p>
    <div class="schedule-grid">${rows || empty('当前没有已登记的 AI 员工。')}</div>
    <p role="alert" class="notice" id="execution-schedule-error"></p>
    <div class="schedule-footer"><span id="schedule-selection" class="sub">已安排 0 单</span>
      <button type="submit" class="btn primary" disabled>下发今日计划</button></div></form>
    <div id="daily-plans">${renderDailyPlans(plans, devices)}</div></section>`;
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
    ({ task_id: input.dataset.scheduleTask!, planned_at: scheduleTime(day, input.value) }));
}
