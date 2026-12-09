import type { BoardItem, Device, ExecutionBoard, ScheduledTask, TaskStatus } from './api.ts';

const esc = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const statuses: Record<TaskStatus, string> = {
  pending: '排队中', running: '执行中', waiting_human: '待人工', succeeded: '已完成', failed: '失败', canceled: '已取消',
};
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

function clock(value: string | null) {
  return value ? `<time datetime="${esc(value)}">${clockFormat.format(new Date(value))}</time>` : '—';
}

function renderRows(items: BoardItem[], running: boolean, dispatching: ReadonlySet<string>, now: Date) {
  const title = running ? '正在执行' : '计划任务';
  const rows = items.map(item => {
    const draft = item.status === 'pending' && item.dispatch_mode === 'enqueue';
    const status = draft ? '待发起' : item.status === 'pending' && Date.parse(item.scheduled_at) > now.getTime() ? '待到点' : statuses[item.status];
    const project = [item.project_name, item.role_name].filter(Boolean).join(' · ');
    const unit = esc(item.completion_unit ?? '');
    const count = item.completed_count === undefined
      ? item.target_count === undefined ? '—' : `目标 ${item.target_count} ${unit}`
      : `${item.completed_count}${item.target_count === undefined ? '' : ' / ' + item.target_count} ${unit}`;
    return `<tr><td data-label="${running ? '开始时间' : '计划时间'}">${clock(running ? item.started_at : item.planned_at)}</td>
      <td class="board-task"><a class="task-row-link" href="#tasks/${encodeURIComponent(item.id)}">${esc(item.task_name)}</a>
      ${project ? `<span class="task-id">${esc(project)}</span>` : ''}</td>
      ${running ? `<td data-label="执行 Agent">${esc(item.executor_name ?? '—')}</td>` : ''}<td data-label="当前节点">${esc(item.current_step ?? '—')}</td><td data-label="完成量">${count}</td>
      <td class="board-status"><span class="task-badge" data-state="${item.status}"><i></i>${status}</span>
      ${draft ? `<button type="button" class="btn sm" data-dispatch="${esc(item.id)}" ${dispatching.has(item.id) ? 'disabled' : ''}>发起执行</button>` : ''}</td></tr>`;
  }).join('');
  return rows ? `<div class="panel"><div class="task-table"><table class="tbl" aria-label="${title}"><thead><tr>
      <th>${running ? '开始时间' : '计划时间'}</th><th>执行单</th>${running ? '<th>执行 Agent</th>' : ''}<th>当前节点</th><th>完成量</th><th>状态</th>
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
    <section class="board-section"><div class="section-title"><h2>正在执行</h2><span class="sub">${board.running.length} 单</span></div>
    ${renderRows(board.running, true, dispatching, now) || empty('当前没有正在执行的任务。')}</section>
    <section class="board-section"><div class="section-title"><h2>今日计划</h2><span class="sub">${board.planned.length} 单</span></div>
    ${groups || empty('今天还没有计划执行的任务。')}</section></section>`;
}

export function renderSchedule(board: ExecutionBoard, devices: Device[], day: Date) {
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
      <button type="submit" class="btn primary" disabled>下发今日计划</button></div></form></section>`;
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
