import { maintenanceText, restoreXhsAccount, loadTaskCatalog, loadProjects, pluginStatus, approveDevice, publishRelease, loadDeviceManagement, type DeviceManagement, ApiFailure, endSession, loadExecutorOverview, readSession, type Device, type ExecutorOverview, type WebSession } from './api.ts';
import { renderAccountDirectory, taskViews } from './tasks.ts';
import { pluginInstallInstruction } from './plugin-install.ts';
import { browserStatus } from './overview.ts';
import { breadcrumbs, connectionLabel, escapeText, icon, workspaceRoute } from './secondary.ts';
import { legacyPostingNodes, locateFlowStep, observationActionNodes, postingNodes, refreshActionClocks, renderActionDetails, renderActionFlow, tracedActionNodes } from './action-flow.ts';

const titles: Record<string, string> = { overview: '今日', waiting: '待人工', projects: '项目', tasks: '任务模板', 'execution-board': '今日计划', clients: '客户',
  employees: 'AI 员工', executors: '执行器', accounts: '账号', defs: '定义', client: '客户视图', screen: '大屏' };
const main = document.querySelector<HTMLElement>('#main')!;
const connection = document.querySelector<HTMLElement>('#connection')!;
const logout = document.querySelector<HTMLButtonElement>('#logout')!;
const app = document.querySelector<HTMLElement>('#app')!;
const secure = window.isSecureContext;
const workspaceSelect = document.querySelector<HTMLSelectElement>('#workspace')!;
const workspaceName = document.querySelector<HTMLElement>('#workspace-name')!;
const brand = document.querySelector('.brand-mark')!.innerHTML;
const authChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('beacon-workbench-login') : undefined;
let session: WebSession | undefined;
let clientId = '';
let checking = true;
let loginName = '';
let executorOverview: ExecutorOverview | undefined;
let error = '';
let generation = 0;
let reading: number | undefined;
let filter: 'all' | Device['status'] = 'all';
let expandedEmployees = new Set<string>();
let lastObservationView: string | undefined;
let taskReadFailed = false;
const tasks = taskViews(main, () => { clearSession(); error = '登录已过期，请重新登录。'; render(); },
  () => executorOverview?.executors, failed => {
    if (taskReadFailed === failed) return;
    taskReadFailed = failed;
    renderConnection();
  });
let deviceUpdate: Date | undefined;

function renderConnection() {
  const label = connectionLabel(Boolean(session), Boolean(executorOverview), Boolean(error), taskReadFailed);
  connection.dataset.ok = String(label === '已连接');
  document.querySelector('#connection-text')!.textContent = label;
}

function route() {
  const page = location.hash.slice(1);
  if (page === 'execution-board/plan' || page === 'execution-board/plan/daily') return 'execution-board';
  if (/^waiting\/task_[0-9A-HJKMNP-TV-Z]{26}$/.test(page)) return 'waiting';
  if (/^employees\/exe_[0-9A-HJKMNP-TV-Z]{26}(?:\/(?:[0-9a-f]{24}|job-[1-9][0-9]{0,15}))?$/.test(page)) return 'employees';
  if (/^tasks\/(?:new(?:\/daily)?|task_[0-9A-HJKMNP-TV-Z]{26}|template\/[a-zA-Z0-9_-]+(?:\/(?:new(?:\/(?:plan|daily))?|project))?)$/.test(page)) return 'tasks';
  if (/^projects\/prj_[0-9A-HJKMNP-TV-Z]{26}(?:\/(?:edit|new(?:\/task_[0-9A-HJKMNP-TV-Z]{26}\/evt_[0-9A-HJKMNP-TV-Z]{26})?))?$/.test(page)) return 'projects';
  return Object.hasOwn(titles, page) ? page : 'overview';
}
function time(iso: string) {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}
function empty(title: string, hint: string) {
  return '<div class="empty"><div class="t">' + escapeText(title) + '</div><div class="h">' + escapeText(hint) + '</div></div>';
}
function heading(title: string, hint: string) {
  return '<div class="ov-hello"><div><h1>' + escapeText(title) + '</h1><div class="sub">' + escapeText(hint) + '</div></div></div>';
}
function authPage() {
  const wordmark = '<div class="login-wordmark"><span class="brand-mark">' + brand + '</span><span>Beacon 任务中心</span></div>';
  if (!secure || checking) return '<section class="login-wrap"><div class="login-card">' + wordmark
    + '<p role="status">' + (secure ? '正在读取登录状态…' : '请使用 HTTPS 地址访问工作台。') + '</p></div></section>';
  return '<section class="login-wrap"><form class="login-card" id="login" method="post">' + wordmark + '<h1 class="login-title">管理员登录</h1>'
    + '<div class="field"><label for="username">账号</label><input id="username" name="username" class="input" autocomplete="username" '
    + 'autocapitalize="none" spellcheck="false" maxlength="128" value="' + escapeText(loginName) + '" required></div>'
    + '<div class="field"><label for="password">密码</label><input id="password" name="password" class="input" type="password" autocomplete="current-password" maxlength="1024" required></div>'
    + '<div class="notice" role="alert">' + escapeText(error) + '</div><button class="btn primary" type="submit">登录</button></form></section>';
}
const observedRunStates = { running: '执行中', completed: '已完成', failed: '失败', stopped: '已中断' } as const;
function deviceCard(device: Device) {
  const online = device.status === 'online';
  const runs = device.active_executions ?? [];
  const observed = device.presence?.observed_session;
  const liveRun = observed?.status === 'running' ? observed.action_runs?.findLast(run => run.status === 'running') : undefined;
  const active = observed?.posting ? postingNodes(observed.posting, observed.status === 'running').find(node => node.current)?.label
    : liveRun ? legacyPostingNodes(liveRun, true).find(node => node.current)?.label
    : observed?.historical_steps ? undefined : observed?.steps.find(step => step.status === 'in_progress')?.summary;
  const observation = observed ? '<section class="employee-observation" aria-label="DSH 观察">'
    + '<h3><a href="#employees/' + encodeURIComponent(device.id) + '">' + escapeText(observed.title) + '</a></h3>'
    + '<span>' + (observed.status === 'running' ? 'DSH 观察 · 执行中' : 'DSH 观察 · 当前空闲') + '</span>'
    + (active && observed.status === 'running' ? '<p>当前节点 · ' + escapeText(active) + '</p>' : '')
    + '<p><a href="#employees/' + encodeURIComponent(device.id) + '">查看动作流</a></p></section>' : '';
  const browser = browserStatus(device);
  const running = runs.map(run => `<li><a href="#tasks/${encodeURIComponent(run.id)}">
      <strong>${escapeText(run.role_name ?? run.task_name)}${run.role_name ? ' · ' + escapeText(run.template_name) : ''}</strong></a>
      ${run.project_name ? `<span>${escapeText(run.project_name)}</span>` : ''}
      <span>${escapeText(run.step ?? '等待插件上报步骤')}${run.completed_count !== undefined && run.completion_unit
        ? ' · ' + run.completed_count + ' ' + escapeText(run.completion_unit) : ''}</span></li>`).join('');
  return '<details class="ec employee-card" data-employee="' + escapeText(device.id) + '" ' + (expandedEmployees.has(device.id) ? 'open' : '')
    + ' data-s="' + (online ? 'idle' : 'offline') + '"><summary><div class="ec-top">'
    + '<span class="ec-av">' + escapeText(device.name.charAt(0).toUpperCase()) + '</span><span class="ec-id">'
    + '<span class="ec-nm">' + escapeText(device.name) + '</span><span class="ec-role">' + escapeText(device.kinds.join(' · ').toUpperCase())
    + '</span></span>'
    + '<span class="ec-st" data-s="' + device.status + '"><i></i>' + (online ? '在线' : '离线') + '</span></div>'
    + `<p class="employee-summary">${device.active_executions ? runs.length + ' 单执行中' : '执行状态未知'}${observed ? ' · 1 条 DSH 观察' : ''}
      ${device.presence?.browser !== 'ready' ? ' · ' + browser : ''}</p>
      ${runs.length ? `<div class="employee-preview">${runs.map(run => `<div>
        <strong>${escapeText(run.role_name || run.task_name)}</strong>${run.project_name ? ' · ' + escapeText(run.project_name) : ''}
        <span>${escapeText(run.step ?? '等待插件上报步骤')}${run.completed_count !== undefined && run.completion_unit
          ? ' · ' + run.completed_count + ' ' + escapeText(run.completion_unit) : ''}</span></div>`).join('')}</div>` : ''}</summary>`
    + '<div class="ec-meta"><span>' + browser + '</span><span>普通会话运行中 ' + (device.presence?.ordinary_running ?? '—') + '</span></div>'
    + (running ? '<ul class="employee-runs">' + running + '</ul>' : '<p class="employee-summary">当前没有正在执行的 Beacon 单。</p>')
    + observation
    + '<div class="ec-meta"><span>最近确认</span><time datetime="' + escapeText(device.last_heartbeat_at) + '">' + escapeText(time(device.last_heartbeat_at)) + '</time></div></details>';
}
function executorTable(rows: Device[], connectorVersion: string | null, management?: DeviceManagement) {
  const pending = management?.devices.map(device =>
    '<tr><td>' + escapeText(device.name) + '</td><td>' + escapeText(device.platform) + '</td><td>'
    + escapeText(time(device.created_at)) + '</td><td><button class="btn" data-approve-device="'
    + escapeText(device.id) + '">批准接入</button></td></tr>').join('');
  const controls = management ? '<div class="section-title"><h2>正式版本 · '
    + escapeText(management.target ?? '尚未发布')
    + (management.minimum ? ' · 最低版本 ' + escapeText(management.minimum) : '') + '</h2><label class="btn">上传签名清单'
    + '<input type="file" accept=".json" data-release hidden></label></div>'
    + (pending ? '<div class="panel executor-panel"><table class="tbl"><thead><tr><th>待审批设备</th>'
      + '<th>系统</th><th>申请时间</th><th>操作</th></tr></thead><tbody>' + pending + '</tbody></table></div>' : '') : '';
  const capabilities = (row: Device) => row.supported_task_types?.map(s =>
    escapeText(s.id + ' v' + s.version) + (s.ready ? ' · 就绪' : ' · 待配置')).join('<br>') || '—';
  const body = rows.map(row => {
    const types = row.supported_task_types;
    const plugin = pluginStatus(row.plugin_version, management);
    return `<details data-device="${escapeText(row.id)}" class="machine"><summary>
      <strong>${escapeText(row.name)}</strong>
      <span class="ec-st" data-s="${row.status}"><i></i>${row.status === 'online' ? '在线' : '离线'}</span>
      <span data-browser="${row.presence?.browser || ''}">${browserStatus(row)}</span>
      <span>${escapeText(row.plugin_version ?? '未上报')}${plugin ? `<small>${escapeText(plugin)}</small>` : ''}</span>
      <span>${types ? `${types.filter(item => item.ready).length} / ${types.length} 就绪` : '未知'}</span>
      <time datetime="${escapeText(row.last_heartbeat_at)}">${escapeText(time(row.last_heartbeat_at))}</time>${icon('chevron-down')}</summary>
      <dl><div><dt>执行器 ID · ${escapeText(row.kinds.join(' · '))}</dt><dd class="mono">${escapeText(row.id)}</dd></div>
        <div><dt>任务能力</dt><dd>${capabilities(row)}</dd></div>
        <div><dt>并发上限</dt><dd>${row.protocol_version ? row.max_concurrency ?? '不设限' : '1'}</dd></div>
        <div><dt>维护反馈</dt><dd>${row.presence?.maintenance ? escapeText(maintenanceText(row.presence.maintenance)) : '未上报'}</dd></div></dl></details>`;
  }).join('');
  return `<section class="page machines"><header class="page-head"><h1>执行器</h1></header>
    ${body ? `<div class="machine-head"><span>机器名</span><span>连接</span><span>浏览器</span><span>插件版本</span><span>任务能力</span><span>最近确认</span></div>${body}`
      : empty('尚无已接入设备', '在本机 DSH 中启用 Beacon MCP 服务后，设备会显示在这里。')}
    <details class="management" data-device="management"><summary>安装与管理${pending ? ' · ' + management!.devices.length + ' 台待审批' : ''} ${icon('chevron-down')}</summary>
      <div class="section-title"><h2>中台连接器 · ${connectorVersion ? 'v' + escapeText(connectorVersion) : '暂不可用'}</h2>
      <button class="btn" type="button" data-copy-plugin-install>复制 DSH 安装指令</button></div>${controls}</details></section>`;
}
function roster(rows: Device[]) {
  const online = rows.filter(row => row.status === 'online').length;
  const counts = { all: rows.length, online, offline: rows.length - online };
  const labels = { all: '全部', online: '在线', offline: '离线' };
  const filters = '<div class="emp-bar"><div class="emp-seg" aria-label="筛选设备">'
    + (Object.keys(labels) as Array<keyof typeof labels>).map(key => '<button data-filter="' + key + '" data-on="' + (key === filter)
      + '" aria-pressed="' + (key === filter) + '">' + labels[key] + '<span class="c">' + counts[key] + '</span></button>').join('') + '</div></div>';
  const shown = filter === 'all' ? rows : rows.filter(row => row.status === filter);
  const content = shown.length ? shown.map(deviceCard).join('') : '<div class="panel roster-empty">' + (rows.length
    ? empty('这个状态下没有设备', '可以切换筛选条件查看其他设备。')
    : empty('等待第一台执行器接入', '在本机 DSH 启用 Beacon MCP 连接后，这里会自动出现设备名称和在线状态。')) + '</div>';
  return filters + '<div class="emp-grid">' + content + '</div>';
}
function fleet(page: string, rows: Device[]) {
  return `<section class="page emp-page" data-display="${page}"><header class="page-head"><h1>${titles[page]}</h1></header>${roster(rows)}</section>`;
}
function observedDetail(device: Device | undefined, requested?: string) {
  const observation = device?.presence?.observed_session;
  const label = observation?.title ?? 'DSH 动作流';
  const runs = observation?.action_runs ?? [];
  const selected = runs.find(run => run.run_id === requested);
  const history = observation?.posting_history ?? [];
  const historicalJob = history.find(job => `job-${job.job?.position}` === requested);
  const live = observation?.status === 'running' ? runs.findLast(run => run.status === 'running') : undefined;
  const posting = selected ? undefined : historicalJob ?? observation?.posting;
  const run = selected ?? (posting ? undefined : live ?? runs.at(-1));
  const nodes = posting ? postingNodes(posting, !historicalJob && observation?.status === 'running')
    : run ? legacyPostingNodes(run, run === live) : observation ? observationActionNodes(observation.steps,
    observation.status === 'running' && !observation.historical_steps) : [];
  const runLabel = run ? observedRunStates[run.status] : '';
  const status = historicalJob ? '岗位已上架' : selected ? observedRunStates[selected.status]
    : observation?.status === 'running' ? '执行中' : observation ? '当前空闲' : '等待同步';
  const statusTone = { 执行中: 'running', 已完成: 'succeeded', 岗位已上架: 'succeeded', 失败: 'failed', 已中断: 'canceled', 当前空闲: 'pending', 等待同步: 'pending' }[status];
  const runPicker = runs.length || history.length ? `<select class="input" data-observation-run aria-label="上架记录">
    <option value="" ${!selected && !historicalJob ? 'selected' : ''}>跟随最新运行</option>
    ${history.map(row => `<option value="job-${row.job?.position}" ${historicalJob === row ? 'selected' : ''}>第 ${row.job?.position} 个岗位 · 已上架</option>`).reverse().join('')}
    ${runs.map((row, i) => `<option value="${escapeText(row.run_id)}" ${selected === row ? 'selected' : ''}>
      第 ${i + 1} 次 · ${observedRunStates[row.status]}</option>`).reverse().join('')}</select>` : '';
  const source = run && !selected ? `第 ${runs.indexOf(run) + 1} 次 · ${runLabel}` : observation?.historical_steps ? '最近记录的步骤' : '';
  return `<section class="page secondary-page observation-detail" data-observation="${escapeText(device?.id ?? '')}" data-observation-record="${escapeText(run?.run_id ?? (historicalJob ? `job-${historicalJob.job?.position}` : ''))}">
    ${breadcrumbs([{label: 'AI 员工', href: '#employees'}], device?.name ?? 'DSH 观察')}
    <header class="page-head"><div><h1>${escapeText(label)} <span class="task-badge" data-state="${statusTone}"><i></i>${status}</span></h1>
      <p class="sub">DSH 观察${device ? ' · ' + escapeText(device.name) : ''}</p></div></header>
    <section class="panel observation-panel"><div class="secondary-toolbar"><div><h2>运行记录</h2>
    ${source ? `<p class="sub">${source}</p>` : ''}</div>${runPicker}</div>
    ${renderActionFlow(nodes, '等待 DSH 上报步骤', posting || run ? { posting: posting ?? {} } : undefined)}</section>
    ${run ? renderActionDetails(tracedActionNodes(run, run === live)) : ''}</section>`;
}

function content(page: string, { executors: rows, connectorVersion, management, directory }: ExecutorOverview) {
  if (page === 'accounts') return directory ? renderAccountDirectory(directory.accounts, rows, directory.projects)
    : '<section class="page">正在读取账号…</section>';
  if (page === 'executors') return executorTable(rows, connectorVersion, management);
  if (page === 'employees') {
    const [, observed, run] = location.hash.split('/');
    if (observed) return observedDetail(rows.find(row => row.id === observed), run);
  }
  if (['employees', 'client', 'screen'].includes(page)) return fleet(page, rows);
  const notes: Record<string, string> = { clients: '已获授权的工作台显示在页首，接入的设备可在 AI 员工页查看。',
    defs: '当前版本从服务端定义文件加载任务类型和站点档案。' };
  return '<section class="page">' + heading(titles[page]!, '当前客户工作台') + '<div class="panel">'
    + empty(titles[page]!, notes[page]!) + '</div></section>';
}

function render() {
  const page = route();
  for (const card of main.querySelectorAll<HTMLDetailsElement>('details[data-employee]')) {
    if (card.open) expandedEmployees.add(card.dataset.employee!);
    else expandedEmployees.delete(card.dataset.employee!);
  }
  const planning = location.hash.startsWith('#execution-board/plan') || location.hash === '#tasks/new';
  const current = planning ? 'execution-board/plan' : page === 'execution-board' ? 'overview' : page;
  document.title = (session ? planning ? '日程编排' : titles[page] : '管理员登录') + ' · Beacon 任务中心';
  app.dataset.login = String(!session);
  for (const link of document.querySelectorAll<HTMLAnchorElement>('.nav-sec a, .pv a')) {
    const key = link.hash.slice(1);
    const active = link.closest('.pv') && key === 'overview' ? !['client', 'screen'].includes(page) : key === current;
    link.dataset.on = String(active);
    if (active) link.setAttribute('aria-current', link.closest('.pv') ? 'true' : 'page'); else link.removeAttribute('aria-current');
  }
  logout.hidden = !session;
  renderConnection();
  const warning = document.querySelector<HTMLElement>('#device-error')!;
  warning.hidden = !session || !error;
  warning.textContent = error && executorOverview && deviceUpdate
    ? `设备刷新失败，显示 ${deviceUpdate.toLocaleTimeString('zh-CN')} 的状态。${error}` : error;
  if (session && ['tasks', 'waiting', 'execution-board', 'projects', 'overview'].includes(page)) {
    tasks.open(page === 'overview' ? page : location.hash.slice(1), clientId);
    return;
  }
  tasks.leave();
  if (!session) { main.innerHTML = authPage(); return; }
  if (!executorOverview) {
    main.innerHTML = '<section class="page">' + heading(titles[page]!, '当前客户工作台') + '<div class="panel">'
      + (error ? empty('暂时无法确认设备状态', error) + '<button class="btn retry" id="retry">重新连接</button>'
        : empty('正在读取设备状态', '正在连接任务中心。')) + '</div></section>';
    return;
  }
  const previous = main.querySelector<HTMLElement>('[data-observation]');
  const canvasLeft = previous?.querySelector('.flow-canvas')?.scrollLeft ?? 0;
  const detailsOpen = previous?.querySelector<HTMLDetailsElement>('[data-action-details]')?.open ?? false;
  const top = main.scrollTop;
  const next = content(page, executorOverview);
  if (previous && next === lastObservationView) return;
  const expanded = new Set([...main.querySelectorAll<HTMLElement>('[data-device][open]')].map(device => device.dataset.device));
  const focus = document.activeElement;
  const deviceId = focus?.closest<HTMLElement>('[data-device]')?.dataset.device;
  const employeeId = focus?.closest<HTMLElement>('[data-employee]')?.dataset.employee;
  main.innerHTML = next;
  for (const device of main.querySelectorAll<HTMLDetailsElement>('[data-device], [data-employee]')) {
    if (expanded.has(device.dataset.device)) device.open = true;
    if ((deviceId && deviceId === device.dataset.device || employeeId && employeeId === device.dataset.employee) && focus?.matches('summary')) {
      device.querySelector('summary')?.focus({ preventScroll: true });
    }
  }
  main.scrollTop = top;
  refreshActionClocks(main);
  const shown = main.querySelector<HTMLElement>('[data-observation]');
  lastObservationView = shown ? next : undefined;
  if (previous && shown && previous.dataset.observation === shown.dataset.observation && previous.dataset.observationRecord === shown.dataset.observationRecord) {
    const canvas = shown.querySelector('.flow-canvas');
    const details = shown.querySelector<HTMLDetailsElement>('[data-action-details]');
    if (canvas) canvas.scrollLeft = canvasLeft;
    if (details) details.open = detailsOpen;
    main.scrollTop = top;
  }
}

main.addEventListener('click', event => {
  if ((event.target as Element).closest('[data-flow-locate]')) locateFlowStep(main);
});
main.addEventListener('change', event => {
  if (!(event.target instanceof HTMLSelectElement) || !event.target.matches('[data-observation-run]')) return;
  const device = event.target.closest<HTMLElement>('[data-observation]')?.dataset.observation;
  if (device) location.hash = `employees/${device}${event.target.value ? '/' + event.target.value : ''}`;
});

main.addEventListener('click', async event => {
  const copy = (event.target as Element).closest<HTMLButtonElement>('[data-copy-plugin-install]');
  if (copy && session) {
    const instruction = pluginInstallInstruction(location.origin);
    try {
      await navigator.clipboard.writeText(instruction);
      copy.textContent = '已复制，发送给 DSH';
    } catch {
      window.prompt('复制这条指令并发送给 DSH', instruction);
    }
    return;
  }
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-approve-device]');
  if (!button || !session) return;
  const id = button.dataset.approveDevice!;
  const name = button.closest('tr')?.cells[0]?.textContent;
  if (!window.confirm('允许设备 ' + name + ' 接入当前工作台并领取任务？')) return;
  button.disabled = true;
  try { await approveDevice(clientId, id); await refresh(); }
  catch (error) { window.alert(error instanceof ApiFailure ? error.message : '批准失败，请重试'); }
  finally { button.disabled = false; }
});

main.addEventListener('change', async event => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.matches('[data-release]') || !session) return;
  const file = input.files?.[0];
  if (!file) return;
  const version = generation;
  try {
    if (file.size > 16384) throw new Error();
    const envelope = JSON.parse(await file.text());
    const target = JSON.parse(envelope.payload).version;
    if (version !== generation || !window.confirm('将当前工作台的正式版本设为 ' + target + '？')) return;
    await publishRelease(clientId, envelope);
    await refresh();
  } catch (error) { window.alert(error instanceof ApiFailure ? error.message : '请检查签名清单格式和发布服务配置'); }
  finally { input.value = ''; }
});

async function refresh() {
  const version = generation;
  if (!session || reading === version) return;
  reading = version;
  try {
    const result = await loadExecutorOverview({ clientId });
    if (version === generation && route() === 'accounts') {
      const [catalog, projects] = await Promise.all([loadTaskCatalog(clientId), loadProjects(clientId)]);
      result.directory = { accounts: catalog.accounts, projects };
    }
    if (version === generation && route() === 'executors') result.management = await loadDeviceManagement(clientId);
    if (version !== generation) return;
    deviceUpdate = new Date();
    if (error || JSON.stringify(result) !== JSON.stringify(executorOverview)) {
      error = ''; executorOverview = result; render();
    }
  } catch (e) {
    if (version !== generation) return;
    if (e instanceof ApiFailure && e.status === 403) executorOverview = undefined;
    error = e instanceof ApiFailure ? e.message : '暂时无法连接任务中心，恢复后将自动刷新。';
    if (e instanceof ApiFailure && e.status === 401) { clearSession(); error = '登录已过期，请重新登录。'; }
    render();
  } finally { if (reading === version) reading = undefined; }
}
function clearSession() {
  generation++; session = undefined; executorOverview = undefined; clientId = ''; error = ''; checking = false;
  workspaceSelect.replaceChildren(); workspaceName.textContent = ''; logout.removeAttribute('title');
  expandedEmployees = new Set();
  setDrawer(false);
}
function acceptSession(value: WebSession) {
  generation++; session = value; checking = false; error = ''; executorOverview = undefined; loginName = '';
  const saved = sessionStorage.getItem('beacon.workspace');
  const selected = value.workspaces.find(w => w.id === saved) ?? value.workspaces[0]!;
  clientId = selected.id;
  workspaceSelect.replaceChildren(...value.workspaces.map(w => new Option(w.name, w.id)));
  workspaceSelect.value = clientId;
  workspaceSelect.hidden = value.workspaces.length < 2;
  workspaceName.hidden = !workspaceSelect.hidden;
  workspaceName.textContent = selected.name;
  logout.title = value.user.username + ' · 退出登录';
  render(); void refresh();
}
async function restoreSession() {
  clearSession(); checking = secure; render();
  if (!secure) return;
  const version = generation;
  try {
    const value = await readSession();
    if (version === generation) acceptSession(value);
  } catch (e) {
    if (version !== generation) return;
    checking = false;
    if (!(e instanceof ApiFailure && e.status === 401)) error = '暂时无法连接工作台，请稍后重试。';
    render();
  }
}
main.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  if (form.id === 'login' && secure) {
    const button = form.querySelector('button')!;
    if (button.disabled) return;
    const version = ++generation;
    loginName = form.querySelector<HTMLInputElement>('#username')!.value.trim();
    const field = form.querySelector<HTMLInputElement>('#password')!;
    button.disabled = true; button.textContent = '登录中…';
    try {
      const value = await readSession({ username: loginName, password: field.value });
      if (version === generation) { acceptSession(value); authChanges?.postMessage('changed'); }
    } catch (e) {
      if (version !== generation) return;
      error = e instanceof ApiFailure && e.status === 401 ? '账号或密码不正确。'
        : e instanceof ApiFailure ? e.message : '暂时无法连接工作台，请重试。';
      render(); main.querySelector<HTMLInputElement>('#password')?.focus();
    }
  }
});
main.addEventListener('click', event => {
  const button = (event.target as Element).closest('button');
  const selected = button?.dataset.filter;
  if (selected === 'all' || selected === 'online' || selected === 'offline') { filter = selected; render(); }
  if (button?.dataset.restoreAccount) {
    button.disabled = true;
    void restoreXhsAccount(clientId, button.dataset.restoreAccount).then(refresh)
      .catch(() => { button.disabled = false; window.alert('账号未恢复，请重新检查登录状态。'); });
  }
  if (button?.id === 'retry') void refresh();
});
workspaceSelect.addEventListener('change', () => {
  const selected = session?.workspaces.find(w => w.id === workspaceSelect.value);
  if (!selected) return;
  generation++; clientId = selected.id; executorOverview = undefined; error = ''; filter = 'all';
  tasks.leave();
  main.replaceChildren();
  expandedEmployees.clear();
  history.replaceState(null, '', '#' + workspaceRoute(location.hash.slice(1)));
  sessionStorage.setItem('beacon.workspace', clientId); render(); void refresh();
});
logout.addEventListener('click', async () => {
  logout.disabled = true;
  try {
    await endSession(); clearSession(); sessionStorage.removeItem('beacon.workspace'); render(); authChanges?.postMessage('changed');
  } catch { error = '退出未完成，请检查连接后再次点击退出。'; render(); }
  finally { logout.disabled = false; }
});
authChanges?.addEventListener('message', () => { void restoreSession(); });
const theme = document.documentElement;
const themeButton = document.querySelector<HTMLButtonElement>('#theme')!;
function showTheme(dark: boolean) {
  theme.dataset.theme = dark ? 'dark' : '';
  themeButton.setAttribute('aria-pressed', String(dark));
}
showTheme(localStorage.getItem('bc.theme') === 'dark');
themeButton.addEventListener('click', () => {
  showTheme(theme.dataset.theme !== 'dark'); localStorage.setItem('bc.theme', theme.dataset.theme!);
});
const collapse = document.querySelector<HTMLButtonElement>('#collapse')!;
function showNavigation(expanded: boolean) {
  app.dataset.nav = expanded ? 'expanded' : 'collapsed';
  collapse.setAttribute('aria-expanded', String(expanded));
  collapse.setAttribute('aria-label', expanded ? '收起菜单' : '展开菜单');
}
showNavigation(localStorage.getItem('bc.nav') !== 'collapsed');
collapse.addEventListener('click', () => {
  showNavigation(app.dataset.nav !== 'expanded'); localStorage.setItem('bc.nav', app.dataset.nav!);
});
for (const key of ['bc.app', 'bc.route', 'bc.client', 'bc.logged']) localStorage.removeItem(key);
const menu = document.querySelector<HTMLButtonElement>('#menu')!;
const sidebar = document.querySelector<HTMLElement>('#sidebar')!;
const dismiss = document.querySelector<HTMLButtonElement>('#drawer-dismiss')!;
const viewMenu = document.querySelector<HTMLDetailsElement>('#view-menu')!;
const narrow = matchMedia('(max-width: 840px)');
function setDrawer(show: boolean) {
  const open = show && narrow.matches;
  app.dataset.drawer = String(open);
  menu.setAttribute('aria-expanded', String(open));
  menu.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
  dismiss.hidden = !open;
  main.inert = open;
  if (open) (sidebar.querySelector<HTMLElement>('a[aria-current="page"]') ?? sidebar.querySelector('a'))?.focus();
  else if (sidebar.contains(document.activeElement) && narrow.matches) menu.focus();
}
menu.addEventListener('click', () => setDrawer(Boolean(dismiss.hidden)));
dismiss.addEventListener('click', () => setDrawer(false));
narrow.addEventListener('change', () => setDrawer(false));
sidebar.addEventListener('click', event => {
  if ((event.target as Element).closest('a')) { setDrawer(false); viewMenu.open = false; }
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (viewMenu.open) { viewMenu.open = false; viewMenu.querySelector('summary')?.focus(); }
  else if (!dismiss.hidden) { setDrawer(false); menu.focus(); }
});
window.addEventListener('hashchange', () => {
  filter = 'all'; setDrawer(false); render(); main.scrollTop = 0;
  if (['accounts', 'executors'].includes(route())) void refresh();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { void refresh(); void tasks.refresh(); } });
window.setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
window.setInterval(() => { if (!document.hidden) void tasks.refresh(); }, 2000);
window.setInterval(() => { if (!document.hidden) refreshActionClocks(main); }, 1000);
void restoreSession();
