import type { NativeObservation } from '../task-center/native-observation.d.ts';

export interface Device {
  id: string;
  name: string;
  kinds: string[];
  status: 'online' | 'offline';
  last_heartbeat_at: string;
  plugin_version?: string;
  plugin_id?: string;
  max_concurrency?: number | null;
  protocol_version?: number;
  step_waits?: true;
  account_ids?: string[];
  presence?: { maintenance?: MaintenanceReport; browser: 'ready' | 'offline' | 'unconfigured'; ordinary_running: number; reported_at: string;
    observed_session?: NativeObservation;
  };
  active_executions?: { id: string; project_id: string | null; project_name: string | null; task_name: string; template_name: string; role_name: string | null;
    step: string | null; completed_count?: number; completion_unit?: string }[];
  supported_task_types?: { id: string; version: number; ready: boolean; workflow_actions?: string[] }[];
}
export interface ExecutorOverview { directory?: { accounts: TaskCatalog['accounts']; projects: Project[] }; management?: DeviceManagement; executors: Device[]; connectorVersion: string | null }
export interface WebSession {
  user: { id: string; username: string; role: 'admin' };
  workspaces: { id: string; name: string }[];
}
type Access = string | { clientId: string };

export type TaskStatus = 'pending' | 'running' | 'waiting_human' | 'succeeded' | 'failed' | 'canceled';
export type DispatchMode = 'immediate' | 'enqueue';
export interface TaskListItem {
  id: string; task_type_name: string; task_type_id: string; task_type_version: number; status: TaskStatus;
  dispatch_mode: DispatchMode; attempt: number; created_at: string; updated_at: string;
  task_name: string | null; target_executor_id: string | null; target_executor_name: string | null;
  executor_name?: string | null;
  project_id?: string | null; role_name?: string | null;
}
export interface TaskPage { tasks: TaskListItem[]; next_before: string | null; summary?: { completed_tasks: number };
  active_executors?: { id: string; name: string; running_tasks: number }[];
}
export interface BoardItem {
  id: string; task_name: string; status: TaskStatus; dispatch_mode: DispatchMode;
  target_executor_id: string | null;
  project_name: string | null; role_name: string | null; executor_name: string | null; current_step: string | null;
  planned_at: string | null; scheduled_at: string; started_at: string | null; finished_at: string | null;
  wait_reason: string | null; completed_count?: number; completion_unit?: string; target_count?: number;
}
export interface ExecutionBoard { running: BoardItem[]; planned: BoardItem[]; drafts?: BoardItem[] }
export interface ScheduledTask { task_id: string; planned_at: string; expected_planned_at?: string | null }
export interface ExecutionGoal { target_count: number; due_at?: string }
type GoalDefinition = { default_count: number; fixed?: true };
export interface CatalogType {
  id: string; version: number; name: string; executor_kind: string; instructions: string; site_id: string;
  executor_configured?: true; completion_unit?: string; goal?: GoalDefinition; draft?: true; workflow?: StepDefinition[];
}
export interface TaskCatalog {
  task_types: CatalogType[];
  accounts: { id: string; label: string; site_id: string; executor_id: string; status: 'active' | 'login_expired' | 'disabled' }[];
}
export interface ProjectMaterials {
  keywords: string[];
  talk_tracks: string[];
  references: { name: string; text: string }[];
}
export interface ProjectFields { materials?: ProjectMaterials; name: string; objective: string; allow_parallel: boolean; account_id: string | null }
export interface Project extends ProjectFields { id: string; task_type_id: string }
export interface AssignedTaskInput { task_type_id: string; task_name: string; target_executor_id: string; idempotency_key: string; goal?: ExecutionGoal;
  project_id?: string; role_name?: string; resume_from?: { task_id: string; claim_id: string };
  planned_at?: string; start_jitter_seconds?: number; orchestration?: Orchestration; step_waits?: StepWait[];
}
export interface StepWait { step_id: string; min_ms: number; jitter_ms: number }
export type DailyPlanInput = Omit<AssignedTaskInput, 'planned_at' | 'start_jitter_seconds' | 'resume_from' | 'goal'>
  & { goal?: Pick<ExecutionGoal, 'target_count'>; local_time: string; time_zone: string; jitter_seconds: number };
export interface DailyPlan {
  id: string; enabled: boolean; local_time: string; time_zone: string; jitter_seconds: number;
  assignment: Omit<DailyPlanInput, 'idempotency_key' | 'local_time' | 'time_zone' | 'jitter_seconds'>;
}
interface LegacyTaskInput {
  task_type_id: string; params: unknown; account_id: string | null; dispatch_mode: DispatchMode; idempotency_key: string;
}
export type TaskInput = AssignedTaskInput | LegacyTaskInput;
export interface StepDefinition { id: string; label: string; description: string }
export interface Orchestration { schema_version: 1; steps: (StepDefinition & { action: string })[] }
export interface TaskStep {
  step_id: string; status: 'running' | 'completed' | 'waiting_human' | 'failed' | 'canceled';
  started_at: string; finished_at: string | null; start_summary: string | null; summary: string | null; artifact_ids: string[];
}
export interface TaskRun {
  claim_id: string; attempt: number; executor_name: string; status: TaskStatus;
  started_at: string; finished_at: string | null; steps: TaskStep[];
  completed_count?: number; workflow?: StepDefinition[]; session_id?: string; executor_id: string;
}
export interface TaskArtifact { id: string; claim_id?: string | null; kind: 'screenshot' | 'log' | 'file'; created_at: string }
export interface TaskDetail {
  task: Omit<TaskListItem, 'task_type_name'> & { params: unknown; result: unknown; account_id: string | null;
    wait_reason: string | null; error: { code: string; message: string } | null; scheduled_at: string; max_attempts: number;
    planned_at: string | null; orchestration: Orchestration | null; step_waits?: StepWait[] };
  definition: { id: string; name?: string; version: number; workflow?: StepDefinition[]; executor_configured?: true;
    completion_unit?: string; goal?: GoalDefinition };
  /** 工作台里这一模板当前的中文显示名；`definition.name` 仍是定义自带的名称。 */
  template_name?: string;
  runs: TaskRun[];
  events: { id: string; to_status: TaskStatus; created_at: string; note: string | null }[];
  artifacts: TaskArtifact[];
}

export class ApiFailure extends Error {
  status: number;
  constructor(status: number, message?: string) {
    super(message ?? ({ 401: '请登录工作台。', 403: '当前账号没有访问权限。', 404: '找不到当前工作台中的记录。',
      429: '登录尝试过于频繁，请稍后再试。' } as Record<number, string>)[status]
      ?? '暂时无法读取任务中心，请重试。');
    this.status = status;
  }
}

async function request(path: string, init: RequestInit, send = fetch) {
  const res = await send('/api/v1/' + path, { credentials: 'same-origin', cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(8000), ...init });
  if (!res.ok) {
    const body = [409, 422].includes(res.status) ? await res.json().catch(() => undefined) : undefined;
    throw new ApiFailure(res.status, typeof body?.error?.message === 'string' ? body.error.message : undefined);
  }
  return res;
}

function readResponse(path: string, access: Access, send: typeof fetch) {
  const init: RequestInit = typeof access === 'string'
    ? { credentials: 'omit', headers: { authorization: 'Bearer ' + access } }
    : { headers: { 'x-beacon-workspace': access.clientId } };
  return request(path, init, send);
}

export async function readApi(path: string, access: Access, send = fetch): Promise<unknown> {
  return (await readResponse(path, access, send)).json();
}

export async function readSession(login?: { username: string; password: string }): Promise<WebSession> {
  const init: RequestInit = login ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(login) } : {};
  const data = await (await request('session', init)).json() as WebSession;
  if (typeof data?.user?.username !== 'string' || data.user.role !== 'admin' || !Array.isArray(data.workspaces)
      || !data.workspaces.length || !data.workspaces.every(w => w && typeof w.id === 'string' && typeof w.name === 'string')) {
    throw new Error('工作台会话响应格式有误。');
  }
  return data;
}

export async function endSession() {
  await request('session', { method: 'DELETE' });
}

function isDevice(value: unknown): value is Device {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Partial<Device>;
  return typeof row.id === 'string' && typeof row.name === 'string' && Array.isArray(row.kinds)
    && row.kinds.every(k => typeof k === 'string') && (row.status === 'online' || row.status === 'offline')
    && (row.plugin_version === undefined || typeof row.plugin_version === 'string')
    && typeof row.last_heartbeat_at === 'string' && Number.isFinite(Date.parse(row.last_heartbeat_at));
}

export async function loadExecutorOverview(access: Access, send = fetch): Promise<ExecutorOverview> {
  const response = await readResponse('executors', access, send);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('executors' in data) || !Array.isArray(data.executors)
    || !data.executors.every(isDevice)) throw new Error('执行器列表响应格式有误，请重试。');
  return { executors: data.executors, connectorVersion: response.headers.get('x-beacon-connector-version') };
}

export async function loadExecutors(access: Access, send = fetch): Promise<Device[]> {
  return (await loadExecutorOverview(access, send)).executors;
}

export async function loadTaskList(clientId: string, filter: { status?: TaskStatus; before?: string; template?: string; project?: string; limit?: number }, send = fetch): Promise<TaskPage> {
  const query = new URLSearchParams();
  if (filter.limit) query.set('limit', String(filter.limit));
  if (filter.status) query.set('status', filter.status);
  if (filter.before) query.set('before', filter.before);
  if (filter.template) query.set('task_type_id', filter.template);
  if (filter.project) query.set('project_id', filter.project);
  const data = await readApi('tasks' + (query.size ? '?' + query : ''), { clientId }, send) as TaskPage;
  if (!Array.isArray(data?.tasks)) throw new Error('任务列表响应格式有误。');
  return data;
}
export async function loadExecutionBoard(clientId: string, day: Date, includeDrafts = false, send = fetch): Promise<ExecutionBoard> {
  const y = day.getFullYear(), m = day.getMonth(), d = day.getDate();
  const query = new URLSearchParams({ from: new Date(y, m, d).toISOString(), until: new Date(y, m, d + 1).toISOString() });
  if (includeDrafts) query.set('include_drafts', 'true');
  const data = await readApi('execution-board?' + query, { clientId }, send) as ExecutionBoard;
  if (!Array.isArray(data?.running) || !Array.isArray(data.planned)) throw new Error('执行看板响应格式有误。');
  return data;
}
export async function saveScheduleTime(clientId: string, taskId: string, planned_at: string | null,
  expected_planned_at: string | null, send = fetch): Promise<{ task_id: string; planned_at: string | null }> {
  const res = await request('tasks/' + encodeURIComponent(taskId) + '/schedule', { method: 'PATCH',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' },
    body: JSON.stringify({ planned_at, expected_planned_at }) }, send);
  const saved = await res.json();
  if (saved?.task_id !== taskId || saved.planned_at !== planned_at) throw new Error('未确认保存结果，请刷新核对。');
  return saved;
}
export async function dispatchSchedule(clientId: string, tasks: ScheduledTask[], send = fetch): Promise<void> {
  await request('execution-board/dispatch', { method: 'POST',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify({ tasks }) }, send);
}
export async function loadDailyPlans(clientId: string, send = fetch): Promise<DailyPlan[]> {
  return (await readApi('daily-plans', { clientId }, send) as { plans: DailyPlan[] }).plans;
}
export async function saveDailyPlan(clientId: string, input: DailyPlanInput, send = fetch): Promise<DailyPlan> {
  const res = await request('daily-plans', { method: 'POST',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify(input) }, send);
  return (await res.json()).plan;
}
export async function setDailyPlanEnabled(clientId: string, id: string, enabled: boolean, send = fetch): Promise<DailyPlan> {
  const res = await request('daily-plans/' + encodeURIComponent(id), { method: 'PATCH',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) }, send);
  return (await res.json()).plan;
}
export async function loadProjects(clientId: string, template?: string): Promise<Project[]> {
  const query = template ? '?task_type_id=' + encodeURIComponent(template) : '';
  return (await readApi('projects' + query, { clientId }) as { projects: Project[] }).projects;
}
export async function loadProject(clientId: string, project: string): Promise<Project> {
  return (await readApi('projects/' + encodeURIComponent(project), { clientId }) as { project: Project }).project;
}
export async function restoreXhsAccount(clientId: string, id: string) {
  await request('accounts/' + encodeURIComponent(id), { method: 'PATCH',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
}
export async function registerXhsAccount(clientId: string, label: string, executor_id: string): Promise<TaskCatalog['accounts'][number]> {
  return (await (await request('accounts', { method: 'POST',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' },
    body: JSON.stringify({ site_id: 'xiaohongshu', label, executor_id }) })).json()).account;
}
export async function saveProject(clientId: string, input: ProjectFields & { task_type_id?: string; idempotency_key?: string }, projectId?: string): Promise<Project> {
  const path = projectId ? 'projects/' + encodeURIComponent(projectId) : 'projects';
  return (await (await request(path, { method: projectId ? 'PATCH' : 'POST',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify(input) })).json()).project;
}
export async function loadTaskCatalog(clientId: string, send = fetch): Promise<TaskCatalog> {
  return await readApi('task-catalog', { clientId }, send) as TaskCatalog;
}
export async function renameTemplate(clientId: string, id: string, name: string | null, send = fetch): Promise<{ id: string; name: string }> {
  return (await request('task-types/' + encodeURIComponent(id), { method: 'PATCH',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: JSON.stringify({ name }) }, send)).json();
}
export async function loadTaskDetail(clientId: string, taskId: string, send = fetch): Promise<TaskDetail> {
  return await readApi('tasks/' + encodeURIComponent(taskId), { clientId }, send) as TaskDetail;
}
export async function createTask(clientId: string, input: TaskInput, send = fetch): Promise<{ task_id: string }> {
  return (await request('tasks', { method: 'POST', headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, ...input }) }, send)).json();
}
export async function dispatchTask(clientId: string, taskId: string, send = fetch): Promise<{ task_id: string; status: TaskStatus; dispatch_mode: DispatchMode }> {
  return (await request('tasks/' + encodeURIComponent(taskId) + '/dispatch', { method: 'POST',
    headers: { 'x-beacon-workspace': clientId, 'content-type': 'application/json' }, body: '{}' }, send)).json();
}
export async function loadArtifact(clientId: string, task: string, artifact: string, send = fetch): Promise<Blob> {
  const route = 'tasks/' + encodeURIComponent(task) + '/artifacts/' + encodeURIComponent(artifact);
  return (await request(route, { headers: { 'x-beacon-workspace': clientId }, signal: AbortSignal.timeout(20_000) }, send)).blob();
}

export interface DeviceManagement {
  devices: { id: string; name: string; platform: string; created_at: string }[];
  target?: string;
  minimum?: string;
}

const updateLabels = {
  disabled: '未配置验签', checking: '检查中', unpublished: '暂无发布', current: '运行最新版', newer: '本机版本较新',
  available: '可更新', drain: '等待任务完成', install: '准备安装', installing: '安装中', reloading: '正在重新加载',
  restart_required: '已安装，待重启', failed: '更新失败',
};
const syncLabels = { unknown: '', syncing: '同步中', ok: '已同步', partial: '部分未同步', failed: '同步失败' };
interface MaintenanceReport {
  update: keyof typeof updateLabels; sync: keyof typeof syncLabels; paused: boolean; target?: string; latency_ms?: number;
}
export function maintenanceText(report?: MaintenanceReport) {
  if (!report) return '';
  return [report.target && report.update !== 'current' ? '目标 v' + report.target : '', updateLabels[report.update],
    report.paused ? '暂停领取' : '', syncLabels[report.sync], report.latency_ms === undefined ? '' : report.latency_ms + ' ms']
    .filter(Boolean).join(' · ');
}

export function pluginStatus(version?: string, policy?: DeviceManagement) {
  if (!policy?.target || !policy.minimum) return '';
  if (!version) return '未登记版本';
  const match = /^(\d+)\.(\d+)\.(\d+)(-[^+]+)?(?:\+.*)?$/.exec(version);
  if (!match) return '版本未知';
  function compare(target: string) {
    const parts = target.split('.').map(Number);
    return Number(match![1]) - parts[0]! || Number(match![2]) - parts[1]!
      || Number(match![3]) - parts[2]! || (match![4] ? -1 : 0);
  }
  if (compare(policy.minimum) < 0) return '暂停新领单';
  const difference = compare(policy.target);
  return difference < 0 ? '可升级' : difference > 0 ? '高于正式版' : '已同步';
}

export async function loadDeviceManagement(clientId: string): Promise<DeviceManagement> {
  const [pending, current] = await Promise.all([
    readApi('device-enrollments', { clientId }) as Promise<Pick<DeviceManagement, 'devices'>>,
    readApi('plugin-release', { clientId }) as Promise<{ release: { payload: string } | null }>,
  ]);
  const manifest = current.release ? JSON.parse(current.release.payload) : undefined;
  return { devices: pending.devices, target: manifest?.version, minimum: manifest?.minimum };
}

export function approveDevice(clientId: string, id: string, send = fetch) {
  return request('device-enrollments/' + encodeURIComponent(id) + '/approve',
    { method: 'POST', headers: { 'x-beacon-workspace': clientId } }, send);
}

export function publishRelease(clientId: string, envelope: { payload: string; signature: string }, send = fetch) {
  return request('plugin-release', { method: 'PUT', headers: { 'x-beacon-workspace': clientId,
    'content-type': 'application/json' }, body: JSON.stringify(envelope) }, send);
}
