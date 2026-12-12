import { registerXhsAccount, ApiFailure, createTask, dispatchTask, loadArtifact, loadDailyPlans, loadExecutionBoard, loadExecutors, loadProject, loadProjects,
  loadTaskCatalog, loadTaskDetail, loadTaskList, renameTemplate, saveDailyPlan, saveProject, setDailyPlanEnabled,
  type AssignedTaskInput, type CatalogType, type Device, type DispatchMode, type ExecutionBoard, type ExecutionGoal, type Project, type TaskCatalog, type TaskDetail,
  type DailyPlan, type TaskListItem, type TaskPage, type TaskStatus } from './api.ts';
import { refreshActionClocks, renderActionFlow, taskActionNodes } from './action-flow.ts';
import { renderDailyPlans, renderExecutionBoard, renderSchedule } from './execution-board.ts';
import { canPlace, mountSchedule } from './schedule.ts';
import { breadcrumbs, chevron, escapeText as esc } from './secondary.ts';
import { renderWaiting, waitReason } from './waiting.ts';
import { renderOverview } from './overview.ts';

const statuses = { pending: '待领取', running: '执行中', waiting_human: '待人工', succeeded: '已完成', failed: '失败', canceled: '已取消' };
const stepStatuses = { ...statuses, completed: '已完成', pending: '等待执行', waiting_human: '等待人工' };
const modes: Record<DispatchMode, string> = { immediate: '立即执行', enqueue: '仅入队' };
const clock = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const fullTime = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false });
const timestamp = (at: string, short = false) => `<time datetime="${esc(at)}" title="${esc(fullTime(at))}">${esc(short ? clock(at) : fullTime(at))}</time>`;
const taskLink = (taskId: string) => '#tasks/' + encodeURIComponent(taskId);
const templateLink = (template: string) => '#tasks/template/' + encodeURIComponent(template);
const projectLink = (project: string) => '#projects/' + encodeURIComponent(project);
const tasksHome = { label: '任务模板', href: '#tasks' };
const templateCrumb = (type: CatalogType) => ({ label: type.name, href: templateLink(type.id) });
const projectCrumb = (project: Project) => ({ label: project.name, href: projectLink(project.id) });
const scheduleCrumb = { label: '今日任务编排', href: '#execution-board/plan' };
const mayDispatch = (task: Pick<TaskListItem, 'status' | 'target_executor_id' | 'dispatch_mode'>) =>
  task.status === 'pending' && Boolean(task.target_executor_id) && task.dispatch_mode === 'enqueue';
const badge = (task: Pick<TaskListItem, 'status' | 'target_executor_id' | 'dispatch_mode'>) =>
  `<span class="task-badge" data-state="${task.status}"><i></i>${mayDispatch(task) ? '待发起' : statuses[task.status]}</span>`;
const json = (value: unknown) => '<pre class="task-json">' + esc(JSON.stringify(value, null, 2)) + '</pre>';
const templateModes = {
  workbench: { order: 0, label: '支持建单' }, api: { order: 1, label: '仅通过接口建单' }, draft: { order: 2, label: '待定义执行' },
};
const templateMode = (type: CatalogType): keyof typeof templateModes =>
  type.draft ? 'draft' : type.executor_configured ? 'workbench' : 'api';
const capability = (mode: keyof typeof templateModes) => `<span class="template-capability" data-mode="${mode}">${templateModes[mode].label}</span>`;
const goalLabel = (goal: NonNullable<CatalogType['goal']>) => goal.fixed ? '单次目标' : '默认目标';
const goalValue = (goal: NonNullable<CatalogType['goal']>, unit?: string) => `${goal.default_count}${unit ? ' ' + esc(unit) : ''}`;

function purpose(type: CatalogType) {
  switch (`${type.id}@${type.version}`) {
    case 'xiaohongshu_leads@2': return '筛选有明确需求的评论，按项目话术回复。';
    case 'liepin_job_post@1': return '上架指定岗位，以平台明确回执为准。';
    case 'dsh_task_inventory@1': return '整理获准资料，生成待审定的任务清单。';
    default: return type.instructions;
  }
}

export function renderTemplates(catalog: TaskCatalog) {
  const rows = catalog.task_types.map(type => ({ type, mode: templateMode(type) }))
    .sort((a, b) => templateModes[a.mode].order - templateModes[b.mode].order);
  const list = rows.map(({ type, mode }, index) => `<li><a class="catalog-row" href="${templateLink(type.id)}" aria-labelledby="catalog-name-${index}">
    <strong id="catalog-name-${index}">${esc(type.name)}</strong>
    <span class="catalog-goal">${esc(purpose(type))}</span>
    <span class="catalog-metric">${type.goal ? `${goalLabel(type.goal)} ${goalValue(type.goal, type.completion_unit)}`
      : type.completion_unit ? esc(type.completion_unit) : type.draft ? '尚未定义' : '无数量目标'}</span>
    ${mode === 'workbench' && type.id === 'xiaohongshu_leads' ? '<span class="template-capability" data-mode="workbench">从项目建单</span>' : capability(mode)}${chevron}</a></li>`).join('');
  return `<section class="page template-catalog"><header class="page-head"><h1>任务模板</h1></header>
    <div class="catalog-panel">${list ? `<div class="catalog-columns" aria-hidden="true"><span>模板名称</span><span>业务目标</span><span>计量</span><span>建单能力</span></div>
    <ul class="catalog-list" aria-label="任务模板目录">${list}</ul>` : '<div class="empty">当前没有任务模板。</div>'}</div></section>`;
}

export function renderProjects(projects: Project[], catalog: TaskCatalog) {
  const rows = projects.map(row => {
    const type = catalog.task_types.find(item => item.id === row.task_type_id);
    const account = catalog.accounts.find(item => item.id === row.account_id);
    return `<li><a class="catalog-row" href="${projectLink(row.id)}"><strong>${esc(row.name)}</strong>
      <span class="catalog-goal">${esc(row.objective || '待填写业务目标')}</span>
      <span>${esc(type?.name ?? row.task_type_id)}</span><span data-account="${account?.status ?? ''}">${account ?
        esc(account.label) + (account.status === 'login_expired' ? ' · 登录失效' : account.status === 'disabled' ? ' · 已停用' : '')
        : row.account_id ? '已关联账号' : '待关联账号'}</span>${chevron}</a></li>`;
  }).join('');
  return `<section class="page template-catalog"><header class="page-head"><h1>项目</h1>
    <a class="btn primary" href="#tasks">选择模板创建项目</a></header>
    ${rows ? `<div class="catalog-panel"><div class="catalog-columns" aria-hidden="true"><span>项目名称</span><span>业务目标</span><span>任务模板</span><span>站点账号</span></div>
      <ul class="catalog-list" aria-label="项目目录">${rows}</ul></div>` : '<div class="empty">还没有项目。选择任务模板即可创建。</div>'}</section>`;
}

export function projectGaps(project: Project) {
  const missing: string[] = [];
  if (!project.account_id) missing.push('站点账号');
  if (!project.objective.trim()) missing.push('业务目标');
  if (project.task_type_id === 'xiaohongshu_leads') {
    if (!project.materials?.keywords.length) missing.push('关键词');
    if (!project.materials?.references.length) missing.push('参考文件');
    if (!project.materials?.talk_tracks.length) missing.push('话术');
  }
  return missing;
}

function chooseDailyTemplate(catalog: TaskCatalog) {
  const links = catalog.task_types.filter(type => type.executor_configured && !type.draft).map(type => {
    const project = type.id === 'xiaohongshu_leads';
    const href = templateLink(type.id) + (project ? '' : '/new/daily');
    return `<li><a href="${href}"><strong>${esc(type.name)}</strong>
      <span>${project ? '从项目创建' : '创建每日计划'}</span>${chevron}</a></li>`;
  }).join('');
  return `<section class="page secondary-page">${breadcrumbs([{ label: '每日计划', href: '#execution-board/plan/daily' }], '选择任务模板')}
    <header class="page-head"><h1>选择任务模板</h1></header>
    ${links ? `<ul class="daily-templates">${links}</ul>` : '<p>当前没有可派单的任务模板。</p>'}</section>`;
}
function templateEditor(type: CatalogType) {
  return `<details class="template-editor" id="template-editor"><summary class="btn">编辑名称</summary>
    <form class="panel template-rename" id="template-rename">
    <div class="field"><label for="template-name">任务中文名</label>
      <input id="template-name" name="name" class="input" required maxlength="120" value="${esc(type.name)}"></div>
    <div class="template-rename-foot">
      <p class="template-callname">唯一调用名 <code>${esc(type.id)}</code> · 版本 v${type.version}（改名不影响调用名和版本）</p>
      <span><button class="btn sm" type="button" data-template-reset>恢复默认</button>
      <button class="btn sm primary" type="submit">保存名称</button></span></div>
    <p class="notice" role="alert"></p></form></details>`;
}
function templateProjects(rows: Project[]) {
  return `<section class="panel template-projects" aria-labelledby="template-projects-title"><div class="secondary-toolbar"><h2 id="template-projects-title">项目</h2></div>
    ${rows.length ? `<ul class="project-list">${rows.map(project => `<li><a href="${projectLink(project.id)}">
      <span><strong>${esc(project.name)}</strong><span>${esc(project.objective)}</span></span>${chevron}</a></li>`).join('')}</ul>`
      : '<div class="empty">此模板还没有项目。</div>'}</section>`;
}

function executionAgents(agents: NonNullable<TaskPage['active_executors']>) {
  return agents.length ? `<ul class="template-agents">${agents.map(agent => `<li><strong>${esc(agent.name)}</strong>
      <span>${agent.running_tasks} 单执行中</span></li>`).join('')}</ul>` : '<p class="sub">当前没有 Agent 在执行。</p>';
}

function templateInfo(type: CatalogType, agents: NonNullable<TaskPage['active_executors']>) {
  return `<aside class="panel template-info" aria-labelledby="template-info-title"><h2 id="template-info-title">模板信息</h2>
    <dl><div><dt>调用名</dt><dd><code>${esc(type.id)}</code></dd></div>
    <div><dt>版本</dt><dd>v${type.version}</dd></div>
    <div><dt>建单能力</dt><dd>${capability(templateMode(type))}</dd></div>
    ${type.completion_unit ? `<div><dt>计量单位</dt><dd>${esc(type.completion_unit)}</dd></div>` : ''}
    ${type.goal ? `<div><dt>${goalLabel(type.goal)}</dt><dd>${goalValue(type.goal, type.completion_unit)}</dd></div>` : ''}</dl>
    <details data-result-panel="instructions"><summary>完整执行说明</summary><p>${esc(type.instructions)}</p></details>
    <section><h3>正在执行的 Agent</h3>${executionAgents(agents)}</section></aside>`;
}

export function renderTaskRecords(tasks: TaskListItem[], dispatching: ReadonlySet<string>) {
  const hasActions = tasks.some(mayDispatch);
  const rows = tasks.map(item => `<tr><th scope="row"><a class="task-row-link" href="${taskLink(item.id)}">${esc(item.task_name ?? item.task_type_name)}</a>
    <span class="task-id">${item.role_name ? esc(item.role_name) + ' · ' : ''}${esc(item.task_type_name)} · v${item.task_type_version}</span></th>
    <td data-label="执行 Agent">${esc(item.executor_name ?? item.target_executor_name ?? '—')}</td><td data-label="状态">${badge(item)}</td>
    <td data-label="尝试" class="readout">${item.attempt || '—'}</td><td data-label="创建时间" class="readout">${timestamp(item.created_at)}</td>
    ${hasActions ? `<td>${mayDispatch(item) ?
      `<button type="button" class="btn sm" data-dispatch="${esc(item.id)}" ${dispatching.has(item.id) ? 'disabled' : ''}>发起执行</button>` : ''}</td>` : ''}</tr>`).join('');
  return rows ? `<div class="task-table"><table class="tbl stack-table" aria-label="执行记录"><thead><tr><th>任务</th><th>执行 Agent</th><th>状态</th>
    <th>尝试</th><th>创建时间</th>${hasActions ? '<th>操作</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`
    : '<div class="empty"><div class="t">没有符合条件的任务</div></div>';
}

function renderList(data: TaskPage, state: View) {
  const selector = `<label class="task-filter">状态<select class="input" id="task-status-filter">
    <option value="">全部状态</option>${Object.entries(statuses).map(([id, label]) =>
      `<option value="${id}" ${id === state.status ? 'selected' : ''}>${id === 'pending' ? '待发起或待领取' : label}</option>`).join('')}</select></label>`;
  const content = renderTaskRecords(data.tasks, state.dispatching);
  const previous = state.before.length > 0;
  const type = state.template;
  const project = state.project;
  const agents = data.active_executors ?? [];
  const account = project?.account_id && state.catalog?.accounts.find(row => row.id === project.account_id);
  const gaps = project && type?.executor_configured && !type.draft ? projectGaps(project) : [];
  const activity = project ? `<div class="panel secondary-overview"><section><h2>业务目标</h2><p>${esc(project.objective)}</p></section>
    <section><details data-result-panel="project"><summary>执行设置</summary><p>${account ? esc(account.label) : project.account_id ? '已关联站点账号' : '待关联站点账号'}</p>
    ${type?.id === 'xiaohongshu_leads' ? `<p class="sub">${project.materials ? `${project.materials.keywords.length} 个关键词 · ${project.materials.references.length} 份参考文件 · ${project.materials.talk_tracks.length} 条话术` : '请编辑项目补齐资料'}</p>` : ''}
    <p class="sub">${project.allow_parallel ? '允许并发' : '本项目串行'}</p>${type?.draft ? '<p class="sub">待定义执行</p>' : ''}</details></section>
    <section><h2>正在执行的 Agent</h2>${executionAgents(agents)}</section></div>`
    : type ? `<div class="secondary-columns template-layout">${templateProjects(state.projects ?? [])}${templateInfo(type, agents)}</div>` : '';
  return `<section class="page${type ? ' secondary-page' : ''}">${type ? breadcrumbs(project ? [{ label: '项目', href: '#projects' }, templateCrumb(type)] : [tasksHome], project?.name ?? type.name) : ''}
    <header class="page-head"><div><h1>${project ? esc(project.name) : type ? esc(type.name) : '待处理'}</h1>
    ${type ? project ? `<p class="sub">${esc(type.name)} · v${type.version}</p>` : `<p class="sub template-description">${esc(purpose(type))}</p>` : ''}</div>
    ${project ? `<div class="right">${!gaps.length ? `<a class="btn" href="${projectLink(project.id)}/edit">编辑项目</a>` : ''}
      ${gaps.length ? `<a class="btn primary" href="${projectLink(project.id)}/edit">补齐项目资料</a>` : type?.executor_configured && !type.draft ? `<a class="btn primary" href="${projectLink(project.id)}/new">创建执行单</a>` : ''}</div>`
    : type ? `<div class="right">${templateEditor(type)}<a class="btn primary" href="${templateLink(type.id)}/project">创建项目</a></div>` : ''}</header>
    ${gaps.length ? `<p class="task-callout" data-state="waiting_human">还需补齐${gaps.join('、')}。</p>` : ''}
    ${activity}
    <p class="notice" role="alert">${esc(state.actionError ?? '')}</p><div class="panel task-records">
    ${type ? `<div class="secondary-toolbar"><div class="task-record-title"><h2>${project ? '执行记录' : '全部执行记录'}</h2>
    ${data.summary ? `<span class="sub">已完成 <strong>${data.summary.completed_tasks}</strong> 单</span>` : ''}</div>${selector}</div>` : ''}
    ${content}${previous || data.next_before ? `<div class="panel-foot task-pages">
    <button class="btn sm" type="button" data-task-page="prev" ${previous ? '' : 'disabled'}>上一页</button>
    <button class="btn sm" type="button" data-task-page="next" ${data.next_before ? '' : 'disabled'}>下一页</button></div>` : ''}</div></section>`;
}

function projectMaterials(project?: Project) {
  const materials = project?.materials;
  return `<section class="form-section"><h2>项目资料</h2>
    <p class="sub">资料仅供本项目使用。已创建的执行单保留原内容，每日计划在生成新单时读取最新资料。</p>
    <div class="form-grid">
      <div class="field"><label for="keywords">搜索关键词 · 每行一个</label>
        <textarea class="input" id="keywords" name="keywords" required>${esc(materials?.keywords.join('\n') ?? '')}</textarea></div>
      <div class="field"><label for="talk-tracks">话术库 · 每行一条</label>
        <textarea class="input" id="talk-tracks" name="talk_tracks" required>${esc(materials?.talk_tracks.join('\n') ?? '')}</textarea>
        <label for="track-file">从文件导入并替换话术</label><input id="track-file" type="file" accept=".txt,.md"></div>
      <div class="field form-wide"><label for="reference-files">参考文件 · 最多 8 份</label>
        ${(materials?.references ?? []).map((file, i) => `<details><summary>${esc(file.name)}</summary>
          <textarea class="input" name="ref-${i}" aria-label="${esc(file.name)}">${esc(file.text)}</textarea>
          <label><input type="checkbox" name="remove-${i}"> 移除此文件</label></details>`).join('')}
        <input id="reference-files" name="references" type="file" multiple accept=".txt,.md,.csv,.json" ${materials ? '' : 'required'}>
        <p class="sub">支持 UTF-8 的 TXT、MD、CSV、JSON。同名文件会被替换。项目资料合计不超过 32 KiB。</p></div>
    </div></section>`;
}
async function textFile(file: File) {
  if (file.size > 32768 || !/\.(txt|md|csv|json)$/i.test(file.name)) throw new Error('请选择不超过 32 KiB 的文本文件');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  if (!text.trim() || text.includes('\0')) throw new Error('参考文件必须是非空的 UTF-8 文本');
  return text;
}
async function readMaterials(data: FormData, project?: Project) {
  const files = new Map<string,string>();
  project?.materials?.references.forEach(({name}, i) => {
    if (!data.has('remove-' + i)) files.set(name, String(data.get('ref-' + i) ?? ''));
  });
  for (const file of data.getAll('references')) {
    if (file instanceof File && file.name) files.set(file.name, await textFile(file));
  }
  const lines = (name: string) => String(data.get(name) ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const materials = { references: Array.from(files, ([name,text]) => ({ name,text })),
    keywords: lines('keywords'), talk_tracks: lines('talk_tracks') };
  if (!files.size || files.size > 8 || !materials.keywords.length || !materials.talk_tracks.length) throw new Error('请填写关键词、话术，并保留 1 至 8 份参考文件');
  if (new Blob([JSON.stringify(materials)]).size > 32768) throw new Error('项目资料总计不能超过 32 KiB');
  return materials;
}
export function renderProjectForm(type: CatalogType, catalog: TaskCatalog, project?: Project, devices: Device[] = []) {
  const xhs = type.id === 'xiaohongshu_leads';
  const back = project ? projectLink(project.id) : templateLink(type.id);
  const accounts = catalog.accounts.filter(a => a.site_id === type.site_id);
  const title = project ? '编辑项目' : '创建项目';
  return `<section class="page secondary-page task-create">${breadcrumbs([tasksHome, templateCrumb(type), ...(project ? [projectCrumb(project)] : [])], title)}
    <header class="page-head"><div><h1>${title}</h1><p class="sub">${esc(type.name)}</p></div></header>
    <form class="panel" id="project-form"><div class="panel-body task-form-fields">
      <section class="form-section"><h2>项目信息</h2><div class="form-grid">
      <div class="field"><label for="project-name">项目名称</label><input id="project-name" name="name" class="input" required maxlength="120" value="${esc(project?.name ?? '')}"></div>
      <div class="field form-wide"><label for="project-objective">业务目标</label><textarea id="project-objective" name="objective" class="input" required maxlength="1000">${esc(project?.objective ?? '')}</textarea></div>
      </div></section>${xhs ? projectMaterials(project) : ''}<section class="form-section"><h2>执行设置</h2><div class="form-grid">
      <div class="field"><label for="project-account">站点账号</label><select id="project-account" class="input" name="account_id">
        <option value="">稍后关联</option>${accounts.map(a => `<option value="${esc(a.id)}" ${project?.account_id === a.id ? 'selected' : ''}>${esc(a.label)}${xhs ? ' · ' + esc(devices.find(d => d.id === a.executor_id)?.name ?? '设备离线') + (devices.some(d => d.account_ids?.includes(a.id)) ? ' · 已绑定' : ' · 待绑定') : ''}</option>`).join('')}</select></div>
      ${xhs ? `<details class="field"><summary>登记账号</summary>
        <label for="account-label">账号别名</label><input id="account-label" class="input" maxlength="120">
        <label for="account-device">登录所在的 DSH</label><select id="account-device" class="input">
          <option value="">选择设备</option>${devices.filter(d => d.kinds.includes('dsh')).map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}</select>
        <button type="button" class="btn" data-register-account>登记并选用</button></details>
        <p class="sub form-wide" id="account-binding">登记后，在对应设备的 DSH → Beacon → 小红书账号中同步账号并绑定已登录的 Profile。插件默认仅预演。</p>` : ''}
      <label class="project-parallel"><input type="checkbox" name="allow_parallel" ${project?.allow_parallel !== false ? 'checked' : ''}>允许本项目的执行单并发</label>
      </div></section>
      <p class="notice" role="alert"></p></div><div class="panel-foot"><a class="btn" href="${back}">取消</a>
      <button class="btn primary" type="submit">${project ? '保存' : '创建项目'}</button></div></form></section>`;
}

function agentField(type: CatalogType, devices: Device[], previous = '') {
  const available = devices.filter(agent => canPlace(type, agent));
  const selected = available.find(agent => agent.id === previous)?.id ?? (available.length === 1 ? available[0]!.id : '');
  const options = available.map(agent => `<option value="${esc(agent.id)}" ${selected === agent.id ? 'selected' : ''}>
    ${esc(agent.name)} · ${agent.status === 'online' ? '在线' : '离线'}</option>`).join('');
  return `<label for="task-agent">执行 Agent</label><select required class="input" id="task-agent" name="target_executor_id">
    <option value="">${available.length ? '选择执行 Agent' : '等待已配置的 Agent 接入'}</option>${options}</select>`;
}

function renderForm(type: CatalogType, devices: Device[], project?: Project, resume = false, fromSchedule = false, daily = false) {
  const toSchedule = fromSchedule || (daily && !project);
  const back = toSchedule ? '#execution-board/plan' : project ? projectLink(project.id) : templateLink(type.id);
  const goal = type.goal ? `<div class="field"><label for="target-count">目标数量（${esc(type.completion_unit ?? '')}）</label>
    <input required class="input" type="number" id="target-count" name="target_count" min="1" step="1"
    value="${type.goal.default_count}" ${type.goal.fixed ? 'readonly' : ''}></div>
    <div class="field" id="task-due-field" ${daily ? 'hidden' : ''}><label for="due-at">目标截止时间（可选）</label>
    <input class="input" type="datetime-local" id="due-at" name="due_at" ${daily ? 'disabled' : ''}></div>` : '';
  const singleTime = fromSchedule ? '' : `<fieldset class="task-timing" id="task-once" ${daily ? 'hidden disabled' : ''}>
    <div class="field"><label for="planned-at">计划执行时间（可选）</label><input class="input" type="datetime-local" id="planned-at" name="planned_at"></div>
    <div class="field"><label for="start-jitter">启动最多延后（秒）</label><input class="input" inputmode="numeric" pattern="[0-9]{1,5}" id="start-jitter" name="start_jitter_seconds" value="0"></div>
    </fieldset>`;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dailyTime = resume ? '' : `<fieldset class="task-timing" id="task-daily" ${daily ? '' : 'hidden disabled'}>
    <div class="field"><label for="daily-time">每日基准时刻</label><input required class="input" type="time" id="daily-time" name="local_time"></div>
    <div class="field"><label for="daily-zone">时区</label><input required class="input" id="daily-zone" name="time_zone" value="${esc(timeZone)}"></div>
    <div class="field"><label for="daily-jitter">启动最多延后（秒）</label><input required class="input" inputmode="numeric" pattern="[0-9]{1,5}" id="daily-jitter" name="jitter_seconds" value="0"></div>
    </fieldset>`;
  const waitRows = (type.workflow ?? []).slice(1).map((step, index) => `<fieldset class="task-timing">
    <legend>${esc(step.label)}</legend>
    <div class="field"><label for="wait-min-${index}">开始前至少等待（秒）</label>
      <input class="input" inputmode="decimal" pattern="[0-9]{1,5}([.][0-9]{1,3})?" id="wait-min-${index}" name="wait_min_${index}" placeholder="0"></div>
    <div class="field"><label for="wait-jitter-${index}">最多额外等待（秒）</label>
      <input class="input" inputmode="decimal" pattern="[0-9]{1,5}([.][0-9]{1,3})?" id="wait-jitter-${index}" name="wait_jitter_${index}" placeholder="0"></div>
    </fieldset>`).join('');
  const title = resume ? '继续原 DSH 会话' : daily ? '创建每日计划' : '创建执行单';
  const path = toSchedule ? [scheduleCrumb] : [tasksHome, templateCrumb(type), ...(project ? [projectCrumb(project)] : [])];
  return `<section class="page secondary-page task-create">${breadcrumbs(path, title)}
    <header class="page-head"><div><h1 id="task-create-title">${title}</h1><div class="sub">${esc(project?.name ?? type.name)} · v${type.version}</div></div></header>
    <form class="panel" id="task-create" method="post"><div class="panel-body task-form-fields">
    <section class="form-section"><h2>执行信息</h2><div class="form-grid">
    <div class="field form-wide"><label for="task-name">执行单名称</label><input required class="input" id="task-name" name="task_name" maxlength="120" autocomplete="off"></div>
    ${project ? '<div class="field"><label for="role-name">角色名称</label><input class="input" id="role-name" name="role_name" required maxlength="120" placeholder="如 获客员工"></div>' : ''}
    <div class="field" id="task-agent-field">${agentField(type, devices)}</div></div></section>
    ${goal ? `<section class="form-section"><h2>业务目标</h2><div class="form-grid">${goal}</div></section>` : ''}
    <section class="form-section"><h2>执行时间</h2><div class="form-grid">
    ${resume ? '' : `<div class="field"><label for="task-recurrence">执行频率</label>
      <select class="input" id="task-recurrence" name="schedule_mode"><option value="once">单次</option>
      <option value="daily" ${daily ? 'selected' : ''}>每天</option></select></div>`}
    ${singleTime}${dailyTime}${waitRows ? `<details class="form-wide form-disclosure"><summary>步骤等待</summary>${waitRows}</details>` : ''}
    </div></section>
    <div class="notice" role="alert" id="task-create-error"></div></div>
    <div class="panel-foot"><a class="btn" href="${back}">取消</a><button type="submit" class="btn primary">${daily ? '创建每日计划' : '创建执行单'}</button></div></form></section>`;
}

function evidence(artifactId: string, label: string) {
  return `<button type="button" class="btn sm task-evidence" data-artifact="${esc(artifactId)}">${esc(label)}</button>`;
}

export function renderDetail(detail: TaskDetail, selectedClaim?: string, dispatching = false, actionError?: string) {
  const { task, definition, runs, events } = detail;
  const templateName = detail.template_name ?? definition.name ?? definition.id;
  const run = runs.find(row => row.claim_id === selectedClaim) ?? runs.at(-1);
  const latest = run === runs.at(-1);
  const owners = new Map(runs.flatMap(row => row.steps.flatMap(step => step.artifact_ids.map(id => [id, row.claim_id] as const))));
  const artifacts = detail.artifacts.filter(file => {
    const claim = file.claim_id ?? owners.get(file.id);
    return !claim || claim === run?.claim_id;
  });
  const steps = run?.workflow ?? task.orchestration?.steps ?? definition.workflow ?? [];
  const complete = run?.steps.filter(step => step.status === 'completed').length ?? 0;
  const active = run?.status === 'running';
  const receipt = !latest ? undefined : task.wait_reason ? waitReason(task.wait_reason) : task.error?.message;
  const runSelect = runs.length > 1 ? `<label class="task-filter">执行记录 <select class="input" id="task-attempt">
    <option value="" ${!selectedClaim ? 'selected' : ''}>最新领取</option>${runs.map((row, i) =>
      `<option value="${esc(row.claim_id)}" ${row.claim_id === selectedClaim ? 'selected' : ''}>第 ${i + 1} 次领取 · ${clock(row.started_at)}</option>`).join('')}</select></label>` : '';
  const flowView = renderActionFlow(taskActionNodes(steps, run?.steps ?? [], active),
    definition.executor_configured ? '等待执行器上报动作' : '此版本没有工作流动作', { showProgress: false });
  const activities: { at: string; label: string; summary?: string; evidence?: string[]; state: string }[] = [];
  if (run) {
    activities.push({ at: run.started_at, label: '已领取任务', state: 'running' });
    for (const step of run.steps) {
      const label = steps.find(row => row.id === step.step_id)?.label ?? step.step_id;
      activities.push({ at: step.started_at, label: label + '开始', summary: step.start_summary ?? undefined, state: 'running',
        evidence: step.finished_at ? undefined : step.artifact_ids });
      if (step.finished_at) activities.push({ at: step.finished_at, label: label + ' · ' + stepStatuses[step.status],
        summary: step.summary ? waitReason(step.summary) : undefined, evidence: step.artifact_ids, state: step.status });
    }
    if (run.finished_at) activities.push({ at: run.finished_at, label: run.status === 'pending' ? '已安排重试' : statuses[run.status], state: run.status });
  } else {
    activities.push({ at: task.created_at, label: '已创建任务', state: 'pending' });
    for (const event of events) activities.push({ at: event.created_at, label: statuses[event.to_status], state: event.to_status,
      summary: event.note ? waitReason(event.note) : undefined });
  }
  const timeline = activities.reverse().map(item => `<li data-state="${item.state}">${timestamp(item.at, true)}<i aria-hidden="true"></i><div>
    <strong>${esc(item.label)}</strong>${item.summary ? `<p>${esc(item.summary)}</p>` : ''}
    ${(item.evidence ?? []).map(key => evidence(key, '查看截图')).join('')}</div></li>`).join('');
  const allEvidence = artifacts.length ? `<details data-result-panel="evidence"><summary>相关证据（${artifacts.length}）</summary><div class="task-file-list">${artifacts.map(file =>
    evidence(file.id, (file.kind === 'screenshot' ? '截图' : file.kind === 'log' ? '日志' : '文件') + ' · ' + clock(file.created_at))).join('')}</div></details>` : '';
  const finalResult = latest ? task.result : null;
  const result = finalResult as { completed_count?: number; completed_unit?: string } | null;
  const unit = definition.completion_unit;
  const goal = definition.goal ? (task.params as { goal?: ExecutionGoal }).goal : undefined;
  const quantity = unit ? `
    ${goal ? `<div><dt>目标数量</dt><dd>${goal.target_count} ${esc(unit)}</dd></div>` : ''}
    ${run?.completed_count === undefined ? '' : `<div><dt>${active ? '本次实时完成量' : '本次上报完成量'}</dt><dd>${run.completed_count} ${esc(unit)}</dd></div>`}
    ${result?.completed_count === undefined ? '' : `<div><dt>最终完成量</dt><dd>${result.completed_count} ${esc(unit)}</dd></div>`}` : '';
  const agent = esc(run?.executor_name ?? task.target_executor_name ?? '—');
  const project = task.project_id ? projectLink(task.project_id) : undefined;
  const historyActions = project && task.status !== 'running' ? `
    <a class="btn sm" href="${project}/new">开启新会话</a>
    ${run?.session_id && run.finished_at ? `<a class="btn sm" href="${project}/new/${encodeURIComponent(task.id)}/${encodeURIComponent(run.claim_id)}">继续原会话</a>` : ''}` : '';
  const dispatch = latest && mayDispatch(task) ? `<button type="button" class="btn primary" data-dispatch="${esc(task.id)}" ${dispatching ? 'disabled' : ''}>发起执行</button>` : '';
  const path = [tasksHome, { label: templateName, href: templateLink(task.task_type_id) }, ...(project ? [{ label: '项目', href: project }] : [])];
  const results = `<details data-result-panel="identifiers"><summary>任务编号与时间</summary>
    <p class="mono">${esc(task.id)}</p>${run ? `<p>领取编号 ${esc(run.claim_id)}</p>` : ''}
    ${run?.session_id ? `<p>DSH 会话 ${esc(run.session_id)}</p>` : ''}
    <p>创建 ${timestamp(task.created_at)} · 最早领取 ${timestamp(task.scheduled_at)}</p></details>
    ${definition.executor_configured ? '' : `<details data-result-panel="input"><summary>输入参数</summary>${json(task.params)}</details>`}
    ${finalResult === null ? '' : `<details data-result-panel="output"><summary>结构化结果</summary>${json(finalResult)}</details>`}${allEvidence}`;
  return `<section class="page secondary-page task-detail">${breadcrumbs(path, '执行单')}
    <header class="page-head wfd-head"><div>
    <h1>${esc(task.task_name ?? templateName)} ${latest ? badge(task) : `<span class="task-badge" data-state="${run!.status}">历史 · ${run!.status === 'pending' ? '已安排重试' : statuses[run!.status]}</span>`}</h1>
      <div class="wfd-meta"><span>${esc(templateName)} · v${task.task_type_version}</span>
      ${task.role_name ? `<span>${esc(task.role_name)}</span>` : ''}${task.target_executor_name ? '' : `<span>${modes[task.dispatch_mode]}</span>`}</div></div>
    ${historyActions || dispatch ? `<div class="right">${historyActions}${dispatch}</div>` : ''}</header>
    <dl class="panel execution-facts"><div><dt>执行 Agent</dt><dd>${agent}</dd></div>
    ${run && task.target_executor_name && (task.target_executor_id !== run.executor_id || task.target_executor_name !== run.executor_name)
      ? `<div><dt>目标设备</dt><dd>${esc(task.target_executor_name)}</dd></div>` : ''}
    <div><dt>计划执行</dt><dd>${task.planned_at ? timestamp(task.planned_at) : '—'}</dd></div>${quantity}
    ${goal?.due_at ? `<div><dt>目标截止</dt><dd>${timestamp(goal.due_at)}</dd></div>` : ''}</dl>
    ${actionError ? `<p class="notice" role="alert">${esc(actionError)}</p>` : ''}
    ${receipt ? `<p class="task-callout" data-state="${task.status}" role="status">${esc(receipt)}</p>` : ''}
    <div class="secondary-columns"><div class="wfd-left">
    <section class="panel wfd-flow-panel"><div class="secondary-toolbar"><h2>动作流</h2>${runSelect}</div>${flowView}</section>
    <section class="panel task-details"><div class="secondary-toolbar"><h2>结果与证据</h2></div>
      ${results.trim() ? `<div class="task-result-panels">${results}</div>` : '<div class="empty">暂无执行结果或证据。</div>'}</section></div>
    <aside class="panel wfd-right" aria-labelledby="execution-activity-title"><header class="secondary-toolbar"><h2 id="execution-activity-title">执行动态</h2></header>
    <div class="agent-card"><div class="agent-top"><strong>${agent}</strong>
      <span>${run ? (run.status === 'pending' ? '已安排重试' : statuses[run.status]) : mayDispatch(task) ? '等待发起' : '等待执行器领取'}</span></div>
      ${steps.length ? `<div class="agent-progress readout"><span>步骤进度</span><strong>${complete} / ${steps.length}</strong></div>
      <progress max="${steps.length}" value="${complete}" aria-label="已完成步骤"></progress>` : ''}
      ${run ? `<div class="agent-time">${timestamp(run.started_at)} · 尝试 ${run.attempt}/${task.max_attempts}</div>` : ''}
      </div>
    <ol class="agent-log" aria-label="执行记录">${timeline}</ol></aside></div></section>`;
}

type View = { key: string; client: string; kind: 'overview' | 'waiting' | 'projects' | 'templates' | 'choose-template' | 'board' | 'schedule' | 'list' | 'new' | 'detail' | 'project-form'; id: string;
  selectedWaiting?: string; updated?: Date; position?: { top: number; queueTop: number; href: string }; revision: number;
  projectRoute: boolean; fromSchedule?: boolean; dailyDefault?: boolean; template?: CatalogType; project?: Project; projects?: Project[];
  resume?: { task_id: string; claim_id: string }; resumeExecutor?: string;
  before: string[]; next: string | null; status?: TaskStatus; selectedClaim?: string; reading: boolean; snapshot?: string;
  detail?: TaskDetail; catalog?: TaskCatalog; devices?: Device[]; input?: { serialized: string; key: string }; creating?: boolean;
  list?: TaskPage; board?: ExecutionBoard; plans?: DailyPlan[]; tickSchedule?: () => void; dispatching: Set<string>; actionError?: string };

export function taskViews(main: HTMLElement, expired: () => void, getDevices: () => Device[] | undefined,
  onReadError: (failed: boolean) => void) {
  let view: View | undefined;
  let preview: HTMLDialogElement | undefined;
  const errorText = (error: unknown) => error instanceof Error ? error.message : '暂时无法访问任务中心。';

  function draw(state: View, html: string) {
    if (state !== view || state.snapshot === html) return;
    state.snapshot = html;
    const position = state.position;
    const scrollTop = position?.top ?? main.scrollTop;
    const warning = main.querySelector('.refresh-error');
    const queueTop = position?.queueTop ?? main.querySelector('.queue-list')?.scrollTop ?? 0;
    const canvasLeft = main.querySelector('.flow-canvas')?.scrollLeft ?? 0;
    const editor = main.querySelector<HTMLDetailsElement>('#template-editor[open]');
    const focus = document.activeElement;
    const focusedLink = focus instanceof HTMLAnchorElement && main.contains(focus) ? focus.hash : position?.href;
    const focusedButton = focus instanceof HTMLButtonElement && main.contains(focus) ? focus.dataset.waiting : undefined;
    const focusedPanel = focus?.matches('summary') ? focus.parentElement?.dataset.resultPanel : undefined;
    const resultPanels = new Map([...main.querySelectorAll<HTMLDetailsElement>('[data-result-panel]')]
      .map(panel => [panel.dataset.resultPanel, panel.open]));
    main.innerHTML = html;
    if (warning) main.prepend(warning);
    const editorSlot = main.querySelector('#template-editor');
    if (editor && editorSlot) {
      editorSlot.replaceWith(editor);
      if (focus instanceof HTMLElement && editor.contains(focus)) focus.focus({ preventScroll: true });
    }
    for (const panel of main.querySelectorAll<HTMLDetailsElement>('[data-result-panel]')) {
      panel.open = resultPanels.get(panel.dataset.resultPanel) ?? panel.open;
    }
    refreshActionClocks(main);
    const canvas = main.querySelector('.flow-canvas');
    if (canvas) canvas.scrollLeft = canvasLeft;
    const queue = main.querySelector('.queue-list');
    if (queue) queue.scrollTop = queueTop;
    if (focusedLink) [...main.querySelectorAll('a')].find(a => a.hash === focusedLink)?.focus({ preventScroll: true });
    if (focusedButton) [...main.querySelectorAll('button')].find(b => b.dataset.waiting === focusedButton)?.focus({ preventScroll: true });
    if (focusedPanel) [...main.querySelectorAll('summary')].find(el => el.parentElement?.dataset.resultPanel === focusedPanel)?.focus({ preventScroll: true });
    main.scrollTop = scrollTop;
  }

  function updateAgentOptions(state: View) {
    if (!state.template || !state.devices) return;
    const previous = main.querySelector<HTMLSelectElement>('#task-agent')?.value;
    const field = main.querySelector('#task-agent-field')!;
    field.innerHTML = agentField(state.template, state.devices, previous);
    const select = field.querySelector('select')!;
    main.querySelector<HTMLButtonElement>('#task-create button[type="submit"]')!.disabled = Boolean(state.creating || select.options.length < 2);
  }

  function drawDispatchable(state: View) {
    const day = state.updated ?? new Date();
    if (state.kind === 'waiting' && state.list) {
      const project = state.projects?.find(row => row.id === state.detail?.task.project_id);
      draw(state, renderWaiting(state.list, !!state.before.length, state.selectedWaiting ?? '', state.detail, day, project?.name, getDevices()));
    } else if (state.detail) draw(state, renderDetail(state.detail, state.selectedClaim, state.dispatching.has(state.id), state.actionError));
    else if (state.kind === 'overview' && state.board) draw(state, renderOverview(getDevices(), day, state.board, state.list?.tasks));
    else if (state.kind === 'board' && state.board) draw(state, renderExecutionBoard(state.board, state.dispatching, state.actionError, day, state.list?.tasks, getDevices()));
    else if (state.list) draw(state, renderList(state.list, state));
  }

  async function loadWaiting(state: View, revision: number) {
    const page = await loadTaskList(state.client, { status: 'waiting_human', before: state.before.at(-1) });
    if (view !== state || revision !== state.revision) return;
    const selected = state.selectedWaiting ? page.tasks.find(item => item.id === state.selectedWaiting) : page.tasks[0];
    const current = state.detail?.task;
    const detail = !selected ? undefined : current?.id === selected.id && current.updated_at === selected.updated_at
      ? state.detail : await loadTaskDetail(state.client, selected.id);
    if (view !== state || revision !== state.revision) return;
    if (detail?.task.project_id && !state.projects) {
      try { state.projects = await loadProjects(state.client); }
      catch (error) {
        if (error instanceof ApiFailure && [401, 403].includes(error.status)) throw error;
        // 项目名称暂不可用时仍展示这次领取的步骤和证据。
      }
    }
    if (view !== state || revision !== state.revision) return;
    if (current?.id !== selected?.id) preview?.close();
    state.list = page;
    state.selectedWaiting ??= selected?.id;
    state.detail = detail;
    state.next = page.next_before;
    state.updated = new Date();
    drawDispatchable(state);
  }

  function candidates(state: View, rows: Device[]) {
    if (!state.project) return rows;
    const account = state.catalog?.accounts.find(row => row.id === state.project?.account_id && row.status === 'active');
    return rows.filter(row => row.protocol_version === 1 && row.id === account?.executor_id
      && row.account_ids?.includes(account.id) && (!state.resumeExecutor || state.resumeExecutor === row.id));
  }

  async function refresh() {
    const state = view;
    if (!state || state.reading) return;
    state.reading = true;
    const revision = state.revision;
    try {
      if (state.kind === 'detail') {
        state.detail = await loadTaskDetail(state.client, state.id);
        drawDispatchable(state);
      } else if (state.kind === 'waiting') {
        await loadWaiting(state, revision);
      } else if (state.kind === 'projects') {
        const [projects, catalog] = await Promise.all([loadProjects(state.client), loadTaskCatalog(state.client)]);
        draw(state, renderProjects(projects, catalog));
      } else if (state.kind === 'templates') {
        draw(state, renderTemplates(await loadTaskCatalog(state.client)));
      } else if (state.kind === 'choose-template') {
        draw(state, chooseDailyTemplate(await loadTaskCatalog(state.client)));
      } else if (state.kind === 'board' || state.kind === 'overview') {
        const day = new Date();
        const [board, queue] = await Promise.all([
          loadExecutionBoard(state.client, day), loadTaskList(state.client, { status: 'waiting_human', limit: 2 }),
        ]);
        state.board = board;
        state.list = queue;
        state.updated = day;
        drawDispatchable(state);
      } else if (state.kind === 'schedule') {
        if (state.tickSchedule) { state.tickSchedule(); return; }
        const day = new Date();
        const [board, devices, plans, catalog] = await Promise.all([
          loadExecutionBoard(state.client, day, true), loadExecutors({ clientId: state.client }),
          loadDailyPlans(state.client), loadTaskCatalog(state.client),
        ]);
        if (state !== view) return;
        state.board = board;
        state.devices = devices;
        state.plans = plans;
        draw(state, renderSchedule(board, devices, day, plans, catalog));
        state.tickSchedule = mountSchedule(main, state.client, day, board, devices, catalog, expired);
        if (state.dailyDefault) showPlan('daily');
      } else if (state.kind === 'project-form') {
        if (state.catalog) return;
        const [catalog, project] = await Promise.all([loadTaskCatalog(state.client), state.projectRoute ? loadProject(state.client, state.id) : undefined]);
        const type = catalog.task_types.find(row => row.id === (project?.task_type_id ?? state.id));
        if (!type) throw new ApiFailure(404);
        const devices = type.id === 'xiaohongshu_leads' ? await loadExecutors({ clientId: state.client }) : [];
        state.catalog = catalog; state.project = project; state.template = type;
        draw(state, renderProjectForm(type, catalog, project, devices));
      } else if (state.kind === 'new') {
        const [catalog, rows, project, source] = await Promise.all([state.catalog ?? loadTaskCatalog(state.client), loadExecutors({ clientId: state.client }),
          state.project ?? (state.projectRoute ? loadProject(state.client, state.id) : undefined),
          !state.catalog && state.resume ? loadTaskDetail(state.client, state.resume.task_id) : undefined]);
        if (state !== view) return;
        if (!state.catalog) {
          state.template = catalog.task_types.find(row => row.id === (project?.task_type_id ?? state.id) && row.executor_configured && !row.draft);
          if (!state.template) throw new ApiFailure(404);
          state.project = project;
          if (state.resume) {
            const run = source?.runs.find(r => r.claim_id === state.resume?.claim_id && r.finished_at && r.session_id);
            if (!run || source?.task.project_id !== project?.id) throw new ApiFailure(404);
            state.resumeExecutor = run.executor_id;
          }
          state.catalog = catalog;
          const devices = candidates(state, rows);
          state.devices = devices;
          draw(state, renderForm(state.template, devices, project, Boolean(state.resume), state.fromSchedule, state.dailyDefault));
          updateAgentOptions(state);
        } else {
          const devices = candidates(state, rows);
          const agents = (values?: Device[]) => JSON.stringify(values?.map(({ id, name, status, kinds, supported_task_types }) =>
            [id, name, status, kinds, supported_task_types]));
          if (agents(devices) !== agents(state.devices)) { state.devices = devices; updateAgentOptions(state); }
        }
      } else {
        const [catalog, page, project, projects] = await Promise.all([
          state.catalog ?? loadTaskCatalog(state.client),
          loadTaskList(state.client, { status: state.status,
            before: state.before.at(-1), template: state.projectRoute ? undefined : state.id,
            project: state.projectRoute ? state.id : undefined }),
          state.projectRoute ? loadProject(state.client, state.id) : undefined,
          state.projectRoute ? undefined : loadProjects(state.client, state.id),
        ]);
        if (state !== view || state.revision !== revision) return;
        state.template = catalog.task_types.find(type => type.id === (project?.task_type_id ?? state.id));
        if (!state.template) throw new ApiFailure(404);
        state.catalog = catalog;
        state.project = project;
        state.projects = projects;
        state.next = page.next_before;
        state.list = page;
        draw(state, renderList(page, state));
      }
      if (state === view && revision === state.revision) {
        onReadError(false);
        if (state.kind !== 'overview' && state.kind !== 'board') state.updated = new Date();
        state.position = undefined;
        main.querySelector('.refresh-error')?.remove();
      }
    } catch (error) {
      if (state !== view || state.revision !== revision) return;
      if (error instanceof ApiFailure && error.status === 401) { expired(); return; }
      onReadError(!(error instanceof ApiFailure) || error.status >= 500 || error.status === 429);
      const formError = main.querySelector('#task-create-error');
      if (state.kind === 'new' && formError) { if (!formError.textContent) formError.textContent = errorText(error); return; }
      if (state.updated && (!(error instanceof ApiFailure) || error.status === 429 || error.status >= 500)) {
        if (!main.querySelector('.refresh-error')) main.insertAdjacentHTML('afterbegin',
          `<p class="refresh-error" role="alert">刷新失败，显示 ${clock(state.updated.toISOString())} 的数据。<button class="btn sm" data-task-retry>重新读取</button></p>`);
        return;
      }
      preview?.close();
      state.updated = undefined;
      state.board = undefined;
      state.list = undefined;
      state.detail = undefined;
      main.querySelector('.refresh-error')?.remove();
      draw(state, `<section class="page"><a href="#overview">‹ 返回今日</a><p role="alert">${esc(errorText(error))}</p>
        <button type="button" class="btn" data-task-retry>重新读取</button></section>`);
    } finally {
      state.reading = false;
      if (view === state && revision !== state.revision) void refresh();
    }
  }

  function leave() {
    if (view?.kind === 'schedule') main.querySelector<HTMLDialogElement>('.schedule-dialog')?.close();
    view = undefined;
    preview?.close();
    onReadError(false);
  }

  function open(route: string, client: string) {
    const key = client + '/' + route;
    if (view?.key === key) {
      if (view.kind === 'overview' || view.kind === 'board' || view.kind === 'waiting') drawDispatchable(view);
      return;
    }
    leave();
    const [page, panel, template, action, resumeClaim] = route.split('/');
    const projectRoute = page === 'projects';
    const kind = route === 'overview' ? 'overview' : page === 'waiting' ? 'waiting' : route === 'projects' ? 'projects'
      : route.startsWith('execution-board/plan') || route === 'tasks/new' ? 'schedule' : route === 'execution-board' ? 'board'
      : route === 'tasks/new/daily' ? 'choose-template'
      : projectRoute ? (template === 'new' ? 'new' : template === 'edit' ? 'project-form' : 'list')
      : panel === 'template' ? (action === 'new' ? 'new' : action === 'project' ? 'project-form' : 'list')
        : panel?.startsWith('task_') ? 'detail' : 'templates';
    const id = projectRoute || kind === 'detail' ? panel ?? '' : template ?? '';
    const resume = projectRoute && template === 'new' && action && resumeClaim ? { task_id: action, claim_id: resumeClaim } : undefined;
    view = { key, client, id, kind, selectedWaiting: kind === 'waiting' ? panel : undefined, revision: 0,
      projectRoute, resume, dailyDefault: route === 'execution-board/plan/daily' || route === 'tasks/new/daily' || (action === 'new' && resumeClaim === 'daily'),
      fromSchedule: page === 'tasks' && action === 'new' && resumeClaim === 'plan', before: [], next: null,
      reading: false, dispatching: new Set<string>() };
    main.replaceChildren();
    draw(view, '<section class="page loading-page"><p role="status">正在读取任务中心…</p></section>');
    const saved = history.state;
    if (saved?.key === key) {
      view.position = saved.position;
      view.before = saved.before;
      view.status = saved.status;
      view.selectedWaiting = saved.selectedWaiting;
      view.selectedClaim = saved.selectedClaim;
    }
    void refresh();
  }

  main.addEventListener('click', event => {
    const link = (event.target as Element).closest('a');
    if (!view || !link?.hash || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { key, status, before, selectedClaim, selectedWaiting } = view;
    history.replaceState({ key, status, before, selectedClaim, selectedWaiting, position: {
      top: main.scrollTop, queueTop: main.querySelector('.queue-list')?.scrollTop ?? 0, href: link.hash,
    } }, '');
  });

  function showPlan(mode: string) {
    main.querySelector<HTMLElement>('#execution-schedule')!.hidden = mode === 'daily';
    main.querySelector<HTMLElement>('#daily-plans')!.hidden = mode !== 'daily';
    for (const button of main.querySelectorAll<HTMLButtonElement>('[data-plan-mode]')) {
      button.setAttribute('aria-pressed', String(mode === button.dataset.planMode));
    }
  }

  main.addEventListener('change', event => {
    const target = event.target as HTMLSelectElement;
    if (!view) return;
    if (target.id === 'track-file') {
      const file = (event.target as HTMLInputElement).files?.[0];
      const area = main.querySelector<HTMLTextAreaElement>('#talk-tracks')!;
      const notice = main.querySelector('[role="alert"]')!;
      if (file) void textFile(file).then(text => { area.value = text; notice.textContent = ''; })
        .catch(() => { notice.textContent = '话术文件读取失败，请检查 UTF-8 编码与大小。'; });
      return;
    }
    if (target.id === 'task-recurrence') {
      const daily = target.value === 'daily';
      for (const [selector, hide] of [['#task-once', daily], ['#task-daily', !daily]] as const) {
        const fields = main.querySelector<HTMLFieldSetElement>(selector);
        if (fields) { fields.hidden = hide; fields.disabled = hide; }
      }
      const due = main.querySelector<HTMLElement>('#task-due-field');
      if (due) { due.hidden = daily; due.querySelector('input')!.disabled = daily; }
      const title = daily ? '创建每日计划' : '创建执行单';
      main.querySelector('#task-create-title')!.textContent = title;
      main.querySelector('.breadcrumbs [aria-current="page"]')!.textContent = title;
      target.form!.querySelector('button[type="submit"]')!.textContent = title;
    } else if (target.id === 'task-attempt' && view.detail) {
      view.selectedClaim = target.value || undefined;
      drawDispatchable(view);
      main.querySelector<HTMLElement>('#task-attempt')?.focus();
    } else if (target.id === 'task-status-filter') {
      view.status = target.value as TaskStatus || undefined;
      view.before = [];
      view.revision++;
      void refresh();
    }
  });

  main.addEventListener('submit', async event => {
    const form = event.target as HTMLFormElement, state = view;
    if (form.id === 'template-rename' && state?.template) {
      event.preventDefault();
      if (state.creating) return;
      const notice = form.querySelector('[role="alert"]')!;
      const name = String(new FormData(form).get('name') ?? '').trim();
      if (!name) { notice.textContent = '请填写任务中文名。'; return; }
      const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      notice.textContent = '';
      state.creating = true; submit.disabled = true;
      try {
        await renameTemplate(state.client, state.template.id, name);
        if (view === state) {
          form.closest('details')!.open = false;
          state.catalog = undefined; state.template = undefined; void refresh();
        }
      } catch (error) {
        if (state !== view) return;
        if (error instanceof ApiFailure && error.status === 401) expired();
        else notice.textContent = errorText(error);
      } finally { state.creating = false; submit.disabled = false; }
      return;
    }
    if (form.id === 'project-form' && state?.kind === 'project-form' && state.template) {
      event.preventDefault();
      const notice = form.querySelector('[role="alert"]')!;
      if (state.creating) return;
      const data = new FormData(form);
      const fields = { name: String(data.get('name') ?? '').trim(), objective: String(data.get('objective') ?? '').trim(),
        account_id: String(data.get('account_id') ?? '') || null, allow_parallel: data.has('allow_parallel') };
      if (!fields.name || !fields.objective) { notice.textContent = '请填写项目名称与目标。'; return; }
      state.creating = true;
      if (state.template.id === 'xiaohongshu_leads') {
        try { Object.assign(fields, { materials: await readMaterials(data, state.project) }); }
        catch (error) { notice.textContent = (error as Error).message; state.creating = false; return; }
      }
      const serialized = JSON.stringify(fields);
      if (state.input?.serialized !== serialized) state.input = { key: crypto.randomUUID(), serialized };
      const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      button.disabled = true;
      try {
        const project = await saveProject(state.client, state.project ? fields : { ...fields, task_type_id: state.template.id,
          idempotency_key: state.input.key }, state.project?.id);
        if (view === state) location.hash = projectLink(project.id);
      } catch (error) {
        if (view === state && error instanceof ApiFailure && error.status === 401) expired();
        else notice.textContent = errorText(error);
      } finally { state.creating = false; button.disabled = false; }
      return;
    }
    if (form.id !== 'task-create' || state?.kind !== 'new') return;
    event.preventDefault();
    const e = form.querySelector('#task-create-error')!;
    const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    if (submit.disabled) return;
    e.textContent = '';
    const fields = new FormData(form);
    const daily = fields.get('schedule_mode') === 'daily';
    const input: Omit<AssignedTaskInput, 'idempotency_key'> = { task_type_id: state.template?.id ?? state.id, task_name: String(fields.get('task_name') ?? '').trim(),
      target_executor_id: String(fields.get('target_executor_id') ?? '') } satisfies Omit<AssignedTaskInput, 'idempotency_key'>;
    if (!input.task_name) { e.textContent = '请填写任务名称。'; return; }
    if (state.project) {
      input.project_id = state.project.id;
      input.role_name = String(fields.get('role_name') ?? '').trim();
      if (!input.role_name) { e.textContent = '请填写角色名称。'; return; }
      if (state.resume) input.resume_from = state.resume;
    }
    if (state.template?.goal) {
      const target_count = Number(fields.get('target_count'));
      const due = fields.get('due_at');
      if (!Number.isSafeInteger(target_count) || target_count < 1) { e.textContent = '请输入有效的目标数量。'; return; }
      const date = due ? new Date(String(due)) : undefined;
      if (date && !Number.isFinite(date.valueOf())) { e.textContent = '请输入有效的截止时间。'; return; }
      input.goal = { target_count, ...(date ? { due_at: date.toISOString() } : {}) };
    }
    const planned = fields.get('planned_at');
    if (planned) {
      const date = new Date(String(planned));
      if (!Number.isFinite(date.valueOf()) || date.getTime() <= Date.now()) { e.textContent = '计划时间须晚于当前时间。'; return; }
      input.planned_at = date.toISOString();
    }
    const waits = (state.template?.workflow ?? []).slice(1).map((step, index) => ({
      step_id: step.id, min_ms: Math.round(Number(fields.get('wait_min_' + index)) * 1000),
      jitter_ms: Math.round(Number(fields.get('wait_jitter_' + index)) * 1000),
    })).filter(wait => wait.min_ms || wait.jitter_ms);
    if (waits.length) input.step_waits = waits;
    const jitter = Number(fields.get('start_jitter_seconds'));
    if (jitter) input.start_jitter_seconds = jitter;
    const timing = daily ? { local_time: String(fields.get('local_time')), time_zone: String(fields.get('time_zone')).trim(),
      jitter_seconds: Number(fields.get('jitter_seconds')) } : undefined;
    const serialized = JSON.stringify({ ...input, ...timing });
    if (state.input?.serialized !== serialized) state.input = { key: crypto.randomUUID(), serialized };
    state.creating = true; submit.disabled = true;
    try {
      if (timing) {
        await saveDailyPlan(state.client, { ...input, ...timing, idempotency_key: state.input.key });
        if (view === state) location.hash = 'execution-board/plan/daily';
        return;
      }
      const made = await createTask(state.client, { ...input, idempotency_key: state.input.key });
      if (view === state) {
        location.hash = state.fromSchedule ? 'execution-board/plan' : input.planned_at ? taskLink(made.task_id)
          : state.project ? projectLink(state.project.id) : templateLink(state.id);
      }
    } catch (error) {
      if (view !== state) return;
      if (error instanceof ApiFailure && error.status === 401) expired();
      else e.textContent = errorText(error);
    } finally { state.creating = false; submit.disabled = false; }
  });

  main.addEventListener('click', event => {
    const button = (event.target as Element).closest('button'), state = view;
    if (!button || !state) return;
    if (button.hasAttribute('data-register-account') && state.catalog) {
      const label = main.querySelector<HTMLInputElement>('#account-label')!.value.trim();
      const device = main.querySelector<HTMLSelectElement>('#account-device')!;
      const select = main.querySelector<HTMLSelectElement>('#project-account')!;
      const notice = main.querySelector('[role="alert"]')!;
      if (!label || !device.value) { notice.textContent = '请填写账号别名并选择设备。'; return; }
      button.disabled = true;
      void registerXhsAccount(state.client, label, device.value).then(account => {
        if (![...select.options].some(o => o.value === account.id)) {
          select.add(new Option(account.label + ' · ' + device.selectedOptions[0]!.text + ' · 待绑定', account.id));
        }
        select.value = account.id;
        notice.textContent = '';
        if (state !== view) return;
        main.querySelector('#account-binding')!.textContent = '已选用 ' + account.label + '，请在对应 DSH 的 Beacon 面板同步账号并绑定 Profile。';
      }).catch(error => { notice.textContent = errorText(error); }).finally(() => { button.disabled = false; });
    }
    if (button.dataset.planMode) {
      showPlan(button.dataset.planMode);
      const route = 'execution-board/plan' + (button.dataset.planMode === 'daily' ? '/daily' : '');
      history.replaceState(null, '', '#' + route);
      state.key = state.client + '/' + route;
    }
    if (button.dataset.waiting && state.selectedWaiting !== button.dataset.waiting) {
      state.selectedWaiting = button.dataset.waiting;
      const route = 'waiting/' + encodeURIComponent(state.selectedWaiting);
      history.replaceState({ key: state.client + '/' + route, before: state.before, selectedWaiting: state.selectedWaiting }, '', '#' + route);
      state.key = state.client + '/' + route;
      main.scrollTop = 0;
      state.revision++;
      state.detail = undefined;
      drawDispatchable(state);
      void refresh();
    }
    if (button.hasAttribute('data-task-retry')) void refresh();
    if (button.dataset.taskPage) {
      if (button.dataset.taskPage === 'next' && state.next) state.before.push(state.next);
      else if (button.dataset.taskPage === 'prev') state.before.pop();
      else return;
      state.next = null;
      state.selectedWaiting = undefined;
      if (state.kind === 'waiting') {
        state.key = state.client + '/waiting';
        history.replaceState({ key: state.key, before: state.before }, '', '#waiting');
      }
      state.revision++;
      const queue = main.querySelector('.queue-list');
      if (queue) queue.scrollTop = 0;
      void refresh();
    }
    if (button.dataset.dispatch) void startTask(state, button.dataset.dispatch);
    if (button.dataset.dailyPlan && state.plans) void toggleDailyPlan(state, button);
    if (button.dataset.artifact && state.detail) void showArtifact(state, button.dataset.artifact);
    if (button.hasAttribute('data-template-reset') && state.template) void restoreTemplateName(state, state.template.id);
  });

  async function toggleDailyPlan(state: View, button: HTMLButtonElement) {
    const notice = main.querySelector('#daily-plans-error')!;
    notice.textContent = '';
    button.disabled = true;
    try {
      const plan = await setDailyPlanEnabled(state.client, button.dataset.dailyPlan!, button.dataset.enable === 'true');
      state.plans = state.plans!.map(row => row.id === plan.id ? plan : row);
      if (view === state) main.querySelector('#daily-plans')!.innerHTML = renderDailyPlans(state.plans, state.devices ?? []);
    } catch (error) {
      if (view !== state) return;
      if (error instanceof ApiFailure && error.status === 401) expired();
      else notice.textContent = errorText(error);
    } finally { button.disabled = false; }
  }

  async function restoreTemplateName(state: View, id: string) {
    try {
      await renameTemplate(state.client, id, null);
      if (state === view) {
        main.querySelector('#template-editor')?.removeAttribute('open');
        state.catalog = undefined; state.template = undefined; void refresh();
      }
    } catch (error) {
      if (state !== view) return;
      if (error instanceof ApiFailure && error.status === 401) { expired(); return; }
      state.actionError = errorText(error);
      void refresh();
    }
  }

  async function startTask(state: View, id: string) {
    if (state.dispatching.has(id)) return;
    state.dispatching.add(id); state.actionError = '';
    drawDispatchable(state);
    try {
      const response = await dispatchTask(state.client, id);
      const task = state.detail?.task.id === id ? state.detail.task
        : state.list?.tasks.find(row => row.id === id) ?? state.board?.planned.find(row => row.id === id);
      if (task) Object.assign(task, { status: response.status, dispatch_mode: response.dispatch_mode });
    } catch (error) {
      if (state !== view) return;
      if (error instanceof ApiFailure && error.status === 401) { expired(); return; }
      state.actionError = errorText(error);
    } finally {
      state.dispatching.delete(id);
      drawDispatchable(state);
    }
    if (state === view) void refresh();
  }

  async function showArtifact(state: View, id: string) {
    if (preview) return;
    const modal = document.createElement('dialog');
    modal.className = 'task-artifact-modal';
    modal.innerHTML = '<header><h2>任务证据</h2><button class="btn sm" type="button">关闭</button></header><div role="status">正在读取证据…</div>';
    modal.querySelector('button')!.addEventListener('click', () => modal.close());
    modal.addEventListener('close', () => { if (preview === modal) preview = undefined; modal.remove(); }, { once: true });
    document.body.append(modal);
    preview = modal; modal.showModal();
    const body = modal.querySelector('div')!;
    try {
      const file = await loadArtifact(state.client, state.detail!.task.id, id);
      if (preview !== modal || state !== view) return;
      if (file.type === 'image/png') {
        const reader = new FileReader();
        reader.onload = () => {
          const img = document.createElement('img');
          img.src = String(reader.result);
          img.alt = '本次任务的页面截图';
          body.replaceChildren(img);
        };
        reader.onerror = () => { body.textContent = '无法显示截图。'; };
        reader.readAsDataURL(file);
      } else {
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.className = 'btn'; link.href = url; link.download = id;
        link.textContent = '下载证据';
        body.replaceChildren(link);
        modal.addEventListener('close', () => URL.revokeObjectURL(url), { once: true });
      }
    } catch (error) {
      if (preview !== modal || state !== view) return;
      if (error instanceof ApiFailure && error.status === 401) expired();
      else body.textContent = errorText(error);
    }
  }
  return { open, leave, refresh };
}

export function renderAccountDirectory(accounts: TaskCatalog['accounts'], devices: Device[], projects: Project[]) {
  const rows = accounts.map(account => {
    const device = devices.find(d => d.id === account.executor_id);
    const status = account.status === 'login_expired' ? '登录失效' : account.status === 'disabled' ? '已停用'
      : device?.account_ids?.includes(account.id) ? '已绑定' : '待绑定';
    const links = projects.filter(p => p.account_id === account.id)
      .map(p => `<a href="${projectLink(p.id)}">${esc(p.name)}</a>`).join(' · ');
    return `<tr><td data-label="账号">${esc(account.label)}</td>
      <td data-label="站点">${account.site_id === 'xiaohongshu' ? '小红书' : esc(account.site_id)}</td>
      <td data-label="执行器">${device ? esc(device.name) + (device.status === 'offline' ? ' · 离线' : '') : '未连接'}</td>
      <td data-label="状态" data-account="${account.status}">${status}${account.site_id === 'xiaohongshu' && account.status === 'login_expired'
        ? ` <button type="button" class="btn sm" data-restore-account="${esc(account.id)}">已重新登录，恢复</button>` : ''}</td><td data-label="关联项目">${links || '—'}</td></tr>`;
  }).join('');
  return `<section class="page secondary-page"><header class="page-head"><div><h1>账号</h1>
    <p class="sub">账号在中台登记，登录与 Profile 绑定在对应的 DSH 上完成。</p></div>
    <a class="btn primary" href="#tasks/template/xiaohongshu_leads/project">登记小红书账号并建项目</a></header>
    <div class="panel task-table">${rows ? `<table class="tbl stack-table"><thead><tr><th>账号</th><th>站点</th><th>执行器</th><th>绑定状态</th><th>关联项目</th></tr></thead>
    <tbody>${rows}</tbody></table>` : '<div class="empty">尚未登记站点账号</div>'}</div></section>`;
}
