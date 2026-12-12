import type { StepDefinition, TaskStep } from './api.ts';
import type { ObservedActionId, ObservedActionRun, PostingProgress, PostingTiming } from '../task-center/native-observation.d.ts';

type ActionStatus = TaskStep['status'] | 'pending' | 'stopped' | 'unreported';
export interface ActionNode {
  label: string; status: ActionStatus; current: boolean;
  description?: string; summary?: string; verifiedBy?: string;
  startedAt?: string; finishedAt?: string | null; durationMs?: number; runningSince?: string; liveLabel?: string;
  riskBranch?: PostingTiming;
}
const statusNames: Record<ActionStatus, string> = {
  pending: '待执行', running: '执行中', completed: '已完成',
  waiting_human: '待人工', failed: '失败', canceled: '已取消', stopped: '已中断', unreported: '未记录',
};
const postingLabels = { prepare: '执行准备', browser: '操作浏览器上架岗位', posted: '上架完成' } satisfies Record<PostingProgress['phase'], string>;
const actionLabels = {
  goto: ['打开发布页', '发布表单可见'],
  'customer.pick': ['选择代招企业', '企业字段与所选项匹配'],
  'title.fill': ['填写职位名称', '字段值与录入一致'],
  'category.pick': ['选择职位类别', '类目名称与所选项一致'],
  'city.pick': ['选择工作城市', '城市字段与所选项一致'],
  'salary.pick': ['设置职位薪资', '薪资范围及薪资月数匹配'],
  'years.pick': ['设置工作年限', '年限范围与所选项匹配'],
  'edu.pick': ['选择学历', '学历字段与所选项匹配'],
  'desc.fill': ['填写职位描述', '文本长度与录入一致'],
  'agreement.check': ['确认协议勾选', '协议复选框处于勾选状态'],
  'screenshot.pre': ['保存提交前截图', '截图文件已在本机保存'],
  submit: ['提交发布', '页面返回职位已提交提示'],
  'screenshot.post': ['保存提交后截图', '截图文件已在本机保存'],
} satisfies Record<ObservedActionId, [string, string]>;
const stopStates = new Set<ActionStatus>(['waiting_human', 'failed', 'canceled', 'stopped']);
const esc = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function taskActionNodes(definitions: StepDefinition[], recorded: TaskStep[], running: boolean): ActionNode[] {
  const progress = new Map(recorded.map(step => [step.step_id, step]));
  return definitions.map(({ id, label, description }) => {
    const record = progress.get(id);
    const status = record?.status ?? 'pending';
    const elapsed = record?.finished_at ? Date.parse(record.finished_at) - Date.parse(record.started_at) : undefined;
    return { label, description, status, current: running && status === 'running',
      summary: record?.summary ?? record?.start_summary ?? undefined, startedAt: record?.started_at,
      finishedAt: record?.finished_at, durationMs: elapsed !== undefined && elapsed >= 0 ? elapsed : undefined };
  });
}

export function observationActionNodes(steps: { summary: string; status: 'pending' | 'in_progress' | 'completed' }[],
  active: boolean): ActionNode[] {
  return steps.map(step => ({ label: step.summary, status: step.status === 'in_progress' ? 'running' : step.status,
    current: active && step.status === 'in_progress' }));
}

export function tracedActionNodes(run: ObservedActionRun, active: boolean): ActionNode[] {
  return (Object.keys(actionLabels) as ObservedActionId[]).map(id => {
    const [label, verifiedBy] = actionLabels[id];
    const recorded = run.steps[id];
    const status = recorded?.status ?? 'pending';
    return { label, verifiedBy, status, durationMs: recorded?.duration_ms,
      current: active && run.status === 'running' && status === 'running' };
  });
}

export function legacyPostingNodes(run: ObservedActionRun, active: boolean): ActionNode[] {
  const posted = run.steps.submit?.status === 'completed';
  return postingNodes(posted ? { phase: 'posted', state: 'completed' }
    : { phase: 'browser', state: run.status === 'completed' ? 'stopped' : run.status }, active);
}

export function postingNodes(posting: PostingProgress, active: boolean): ActionNode[] {
  const phases = Object.keys(postingLabels) as PostingProgress['phase'][];
  const current = phases.indexOf(posting.phase);
  const risk = posting.timings?.findLast(row => row.node === 'risk' && row.running_since)
    ?? posting.timings?.findLast(row => row.node === 'risk');
  return phases.map((phase, index) => {
    const timing = posting.timings?.find(row => row.node === phase);
    const status = phase === 'prepare' && (!posting.job || (posting.timings && !timing)) && index < current ? 'unreported'
      : index < current ? 'completed' : index === current ? posting.state : 'pending';
    const riskBranch = risk && (risk.after ?? 'browser') === phase ? risk : undefined;
    return { label: postingLabels[phase], status, current: active && index === current && status === 'running',
      liveLabel: phase === 'posted' ? '确认中' : undefined, durationMs: timing?.duration_ms, runningSince: active ? timing?.running_since : undefined,
      riskBranch };
  });
}

function time(value: string) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf())) return '';
  return `<time datetime="${esc(value)}" title="${esc(parsed.toLocaleString('zh-CN', { hour12: false }))}">
    ${esc(parsed.toLocaleTimeString('zh-CN', { hour12: false }))}</time>`;
}

const statusLabel = (node: ActionNode) => node.status === 'running' ? node.current ? node.liveLabel ?? '执行中' : '上次记录为进行中' : statusNames[node.status];
const elapsedTime = (durationMs: number) => durationMs < 60_000
  ? `${(durationMs / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 秒`
  : `${Math.floor(durationMs / 60_000)} 分 ${Math.floor(durationMs / 1000) % 60} 秒`;

function renderDuration(durationMs?: number, runningSince?: string) {
  const start = runningSince ? Date.parse(runningSince) : NaN;
  if (Number.isFinite(start)) {
    const base = durationMs ?? 0;
    return `<span class="step-duration" data-elapsed-since="${start}" data-elapsed-base="${base}">${elapsedTime(base)}</span>`;
  }
  return durationMs === undefined ? '<span class="step-duration" title="未记录耗时">—</span>'
    : `<span class="step-duration">${elapsedTime(durationMs)}</span>`;
}

export function refreshActionClocks(root: HTMLElement, now = Date.now()) {
  for (const clock of root.querySelectorAll<HTMLElement>('[data-elapsed-since]')) {
    const duration = Number(clock.dataset.elapsedBase) + Math.max(0, now - Number(clock.dataset.elapsedSince));
    if (!Number.isFinite(duration)) continue;
    const rounded = elapsedTime(Math.floor(duration / 1000) * 1000);
    if (clock.textContent !== rounded) clock.textContent = rounded;
  }
}

export function renderActionDetails(nodes: ActionNode[]) {
  if (!nodes.length) return '';
  return `<details class="flow-details" data-action-details><summary>逐动作明细</summary><div class="flow-detail-scroll">
    <table class="tbl"><thead><tr><th>动作</th><th>状态</th><th>回读判据</th><th>实测耗时</th></tr></thead><tbody>
    ${nodes.map(node => `<tr data-state="${node.status}"><th scope="row">${esc(node.label)}</th><td>${statusLabel(node)}</td>
      <td>${node.verifiedBy ? esc(node.verifiedBy) : '—'}</td><td>${node.durationMs === undefined ? '—' : elapsedTime(node.durationMs)}</td></tr>`).join('')}
    </tbody></table></div></details>`;
}

function renderPostingBranches(posting: Pick<PostingProgress, 'decision' | 'timings'>) {
  const { decision, timings } = posting;
  return `<div class="flow-branches" role="group" aria-label="上架后的去向${decision ? '' : '尚未上报'}">
    <div class="flow-branch" data-branch="done" data-selected="${decision === 'done'}"><strong>完成任务</strong>
      ${renderDuration(timings?.find(row => row.node === 'done')?.duration_ms)}</div>
    <div class="flow-branch" data-branch="next" data-selected="${decision === 'next'}"><strong>上架下一个岗位</strong>
      ${renderDuration(timings?.find(row => row.node === 'next')?.duration_ms)}</div></div>`;
}

function renderRiskBranch(branch: PostingTiming, stopped: boolean) {
  const waiting = Boolean(branch.running_since);
  return `<div class="flow-risk-branch"><article class="flow-step" data-state="${waiting ? 'risk' : 'risk-resolved'}" tabindex="-1"${stopped ? ' data-flow-stopped' : ''}>
    <header><h3>遇到风控</h3><span class="step-status">${waiting ? '待人工' : '等待结束'}</span></header>
    <footer class="step-time"><span>等待耗时</span>${renderDuration(branch.duration_ms, branch.running_since)}</footer>
  </article></div>`;
}

export function renderActionFlow(nodes: ActionNode[], empty: string, options?: {
  posting?: Pick<PostingProgress, 'decision' | 'job' | 'timings'>; showProgress?: boolean;
}) {
  if (!nodes.length) return `<div class="empty"><div class="t">${esc(empty)}</div></div>`;
  const completed = nodes.filter(node => node.status === 'completed').length;
  const known = nodes.filter(node => node.status !== 'unreported').length;
  const posting = options?.posting;
  const job = posting?.job;
  const active = nodes.filter(node => node.current);
  const blockingRisk = nodes.find(node => node.riskBranch?.running_since)?.riskBranch;
  const last = blockingRisk ? undefined : nodes.find(node => stopStates.has(node.status));
  const current = active.length ? active.map(node => node.label).join('、') : blockingRisk ? '遇到风控' : last?.label;
  const progressTitle = posting ? posting.decision === 'done' ? '任务已完成' : nodes.at(-1)?.status === 'completed' ? '岗位已上架' : '关键节点进度'
    : completed === nodes.length ? '流程已完成' : '步骤进度';
  const showProgress = options?.showProgress !== false;
  const summary = current ? `<div><span>${active.length ? '当前节点' : '停在节点'}</span><strong>${esc(current)}</strong></div>`
    : showProgress ? `<div><strong>${progressTitle}</strong></div>` : '';
  const position = current ? `<button class="btn sm" type="button" data-flow-locate>定位${active.length ? '当前' : '停止'}节点</button>` : '';
  const cards = nodes.map((node, index) => {
    const connector = index ? `<span class="flow-link" data-state="${nodes[index - 1]!.status}" aria-hidden="true"></span>` : '';
    const duration = renderDuration(node.durationMs, node.runningSince ?? (node.current ? node.startedAt : undefined));
    const stamps = node.startedAt ? `<span>${time(node.startedAt)}${node.finishedAt ? ' 至 ' + time(node.finishedAt) : ''}</span>` : '';
    return `<li class="flow-node" data-state="${node.status}"><div class="flow-milestone">${connector}
      <article class="flow-step" data-state="${node.status}" tabindex="-1" ${node.current ? 'aria-current="step"' : ''}${node === last ? ' data-flow-stopped' : ''}>
        <header><span class="flow-marker" aria-hidden="true">${index + 1}</span><span class="step-status">${statusLabel(node)}</span></header>
        <h3>${esc(node.label)}</h3>
        ${node.description ? `<p class="step-description">${esc(node.description)}</p>` : ''}
        ${node.verifiedBy ? `<p class="step-verification"><strong>回读判据</strong> ${esc(node.verifiedBy)}</p>` : ''}
        ${node.summary ? `<p class="step-summary">${esc(node.summary)}</p>` : ''}
        <footer class="step-time"><span>耗时</span>${duration}</footer>
        ${stamps ? `<div class="step-stamps">${stamps}</div>` : ''}
      </article></div>${node.riskBranch ? renderRiskBranch(node.riskBranch, node.riskBranch === blockingRisk) : ''}</li>`;
  }).join('');
  const progress = job ? `<div class="posting-job"><strong>已上架 ${job.completed}${job.total === undefined ? '' : ' / ' + job.total} 个岗位</strong>
      ${job.completed < job.position ? `<span>当前第 ${job.position} 个岗位</span>` : ''}</div>` : showProgress && known ? `<div class="flow-progress">
      <progress aria-label="已完成动作" max="${known}" value="${completed}"></progress>
      <span>${completed} / ${known} 已完成${known < nodes.length ? '（可追踪节点）' : ''}</span></div>` : '';
  return `<section class="flow" aria-label="动作流">
    ${summary || progress ? `<div class="flow-overview">${summary}${progress}${position}</div>` : ''}
    <div class="flow-canvas" tabindex="0" role="region" aria-label="横向动作画布"><div class="flow-graph">
      <ol class="flow-nodes">${cards}</ol>${posting ? renderPostingBranches(posting) : ''}
    </div></div>
  </section>`;
}

export function locateFlowStep(root: HTMLElement) {
  const target = root.querySelector<HTMLElement>('.flow-step[aria-current="step"]')
    ?? root.querySelector<HTMLElement>('[data-flow-stopped]');
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', inline: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
