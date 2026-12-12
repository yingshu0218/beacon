import type { BoardItem, Device, TaskDetail, TaskListItem, TaskPage } from './api.ts';
import { calendarDay, chevron, connections, escapeText as esc, icon } from './secondary.ts';

const reasons: Record<string, string> = { LOGIN_EXPIRED: '登录失效', RISK_CONTROL: '页面要求人工检查',
  COMMENT_SYNC_FAILED: '已确认发布，评论记录同步失败。请在执行机核对记录，避免重复回复。',
  SITE_CHANGED: '无法可靠识别页面或账号，请检查登录和页面结构。',
  SUBMIT_NOT_CONFIRMED: '请人工核对发送结果，避免重复回复', CAPTCHA: '需要安全验证',
  LEASE_EXPIRED: '任务租约已到期', OUTPUT_INVALID: '结构化结果校验失败', TIMEOUT: '任务执行超时',
  SESSION_UNAVAILABLE: '原 DSH 会话无法续接或正在使用', SESSION_REJECTED: '本机要求新建会话，需在工作台改用新会话重新派发',
  BROWSER_UNAVAILABLE: '项目的浏览器 Profile 暂不可用' };

export const waitReason = (code: string) => Object.hasOwn(reasons, code) ? reasons[code]! : code;
const advice: Record<string, string> = {
  LOGIN_EXPIRED: '请在对应设备重新登录站点，核对账号绑定状态。',
  RISK_CONTROL: '请在执行设备上检查页面提示和账号状态。',
};
const short = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dated = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function updated(at: string, now: Date) {
  const date = new Date(at);
  return `<time datetime="${esc(at)}" title="最近更新 ${esc(date.toLocaleString('zh-CN'))}">${(date.toDateString() === now.toDateString() ? short : dated).format(date)}</time>`;
}

export function attention(items: TaskListItem[], planned: BoardItem[], now: Date) {
  if (!items.length) return '';
  const rows = items.slice(0, 2).map(row => {
    const code = planned.find(task => task.id === row.id && task.status === 'waiting_human')?.wait_reason;
    return `<a class="attention-row" href="#waiting/${encodeURIComponent(row.id)}">
      <strong>${esc(row.task_name || row.task_type_name)}</strong><span>${code ? esc(waitReason(code)) : '查看原因'}</span>
      <span>${esc(row.executor_name || row.target_executor_name || '—')}</span>${updated(row.updated_at, now)}${chevron}</a>`;
  }).join('');
  return `<section class="attention"><div class="op-title"><h2>${icon('triangle-alert')}待人工</h2>
    <a href="#waiting">查看全部 ${chevron}</a></div>${rows}</section>`;
}

function waitingDetail(detail: TaskDetail, project?: string) {
  const { task, definition, runs } = detail;
  const run = runs.at(-1);
  const steps = run?.workflow ?? task.orchestration?.steps ?? definition.workflow ?? [];
  const labels = { completed: '已完成', running: '执行中', waiting_human: '待人工', failed: '失败', canceled: '已取消' };
  const flow = steps.map((step, index) => {
    const record = run?.steps.find(row => row.step_id === step.id);
    const evidence = record?.artifact_ids.map((id, i) =>
      `<button type="button" class="link-btn" data-artifact="${esc(id)}">查看证据${record.artifact_ids.length > 1 ? i + 1 : ''} ${icon('arrow-up-right')}</button>`).join('') || '';
    const summary = record?.summary || record?.start_summary;
    return `<li data-state="${record?.status ?? 'pending'}">
      <span>${record?.status === 'completed' ? icon('check') : record?.status === 'waiting_human' ? icon('circle-pause') : index + 1}</span>
      <div><strong>${esc(step.label)}</strong>${summary && summary !== task.wait_reason ? `<p>${esc(summary)}</p>` : ''}${evidence}</div>
      <small>${record ? labels[record.status] : '未开始'}</small></li>`;
  }).join('');
  const code = task.wait_reason;
  const title = detail.template_name || definition.name || definition.id;
  const machine = run?.executor_name || task.target_executor_name;
  const guide = code === 'CAPTCHA' ? `请在${machine || '对应执行设备'}的浏览器中完成验证。`
    : code && Object.hasOwn(advice, code) ? advice[code] : null;
  return `<div class="case-heading"><p class="case-path">${project ? esc(project) + chevron : ''}${esc(title)}</p>
    <h2>${esc(task.task_name || title)}</h2>
    <p class="case-meta">${icon('monitor')}${esc(machine || '未指定执行器')}${task.role_name ? ' · ' + esc(task.role_name) : ''}${run ? ' · 第 ' + run.attempt + ' 次领取' : ''}</p></div>
    <div class="case-note">${icon('triangle-alert')}<div><strong>${esc(code ? waitReason(code) : task.error?.message || '等待人工核对')}</strong>
      ${guide ? `<p>${esc(guide)}</p>` : ''}</div></div>
    ${flow ? `<section><h3>执行步骤</h3><ol class="case-flow">${flow}</ol></section>` : '<p class="sub">这次执行没有步骤记录。</p>'}
    ${run || code ? `<details data-result-panel="run-${esc(run?.claim_id ?? task.id)}" class="case-log"><summary>执行记录 ${chevron}</summary>
      ${code ? `<p>原因代码 · <code>${esc(code)}</code></p>` : ''}
      ${run ? `<p>领取时间 · ${esc(new Date(run.started_at).toLocaleString('zh-CN'))}</p>` : ''}
      ${run?.finished_at ? `<p>本次执行结束 · ${esc(new Date(run.finished_at).toLocaleString('zh-CN'))}</p>` : ''}</details>` : ''}
    <a class="btn primary" href="#tasks/${encodeURIComponent(task.id)}">查看完整详情 ${icon('arrow-up-right')}</a>`;
}

export function renderWaiting(page: TaskPage, previous: boolean, selectedId: string, detail?: TaskDetail,
  now = new Date(), project?: string, devices?: Device[]) {
  const items = page.tasks.map(row => `<button type="button" data-waiting="${esc(row.id)}" aria-pressed="${row.id === selectedId}">
    <strong>${esc(row.task_name || row.task_type_name)}</strong>
    <span>${esc(row.executor_name || row.target_executor_name || '—')} · ${esc(row.task_type_name)}</span>${updated(row.updated_at, now)}</button>`).join('');
  const missing = selectedId && !page.tasks.some(row => row.id === selectedId);
  const valid = selectedId && !missing &&
    detail?.task.id === selectedId && detail.task.status === 'waiting_human';
  return `<section class="page waiting-page"><div class="queue"><header><h1>待人工</h1>
    <p class="sub">${calendarDay(now)}</p><small>${short.format(now)} 更新</small></header>
    <div class="queue-list">${items}</div>
    ${previous || page.next_before ? `<div class="task-pager">
      <button type="button" data-task-page="prev" class="btn sm" ${previous ? '' : 'disabled'}>上一页</button>
      <button type="button" data-task-page="next" class="btn sm" ${page.next_before ? '' : 'disabled'}>下一页</button></div>` : ''}
    ${devices ? `<a class="queue-connections" href="#executors">${connections(devices)}</a>` : ''}</div>
    <article class="case-detail">${missing ? `<div class="empty"><p>这张执行单已不在当前页。</p>
      <a href="#tasks/${encodeURIComponent(selectedId)}">查看原执行单</a></div>` : valid ? waitingDetail(detail, project) : items ? '<p role="status">正在读取执行记录…</p>'
      : `<div class="empty"><div class="t">${previous ? '本页已无待人工任务' : '当前没有待人工任务'}</div><a href="#overview">返回今日</a></div>`}</article></section>`;
}
