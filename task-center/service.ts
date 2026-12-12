import { createHash, randomInt } from 'node:crypto';
import { parseJd, type JdInput, type JdQuery } from './jd.ts';
import { dailyOccurrence, dailyTimeZone, publicDailyPlan } from './daily-plan.ts';
import { compareVersions } from '../worker-dsh/native/plugin-release.ts';
import type { Config, WorkerIdentity } from './config.ts';
import { type ExecutionBoardRow, type Repository, Store } from './storage/store.ts';
import { allowedTransition, assertHeld, expiration } from './state.ts';
import { type Actor, type ArtifactKind, type Claim, type ClaimMode, type Completion, type CreateTask, type Definition,
  type EventRow, type ExecutionError, type Executor, type NativeAvailability, type NativeRegistration, type ProjectCreate, type ProjectFields,
  type ProjectRow, type Status, type StepUpdate, type TaskRow, type ExecutionGoal, type ResumeSource, type DailyPlanCreate, type DailyPlanRow,
  type ScriptRef, type ScriptPlatform, type PutScript, type ScriptPackageView, type BindScript, type TaskTypeScriptRow, type ScriptPackageRow,
  ApiError, canRunOrchestration, conflict, forbidden, id, invalid, missing, nativeTaskType, publicTask, scriptApi, scriptPlatforms,
  taskOrchestration, taskStepWaits, timing } from './model.ts';
import { applyStep, closeRun, currentRun, runsOf } from './workflow.ts';

async function allowsNewClaim(repo: Repository, clientId: string, registration?: NativeRegistration) {
  const release = await repo.pluginRelease(clientId);
  if (!release) return true;
  const version = registration?.plugin_version;
  if (!version) return false;
  const minimum = JSON.parse(release.payload).minimum;
  try {
    const [base, prerelease] = version.split('+')[0]!.split('-', 2);
    const difference = compareVersions(base!, minimum);
    return difference > 0 || (difference === 0 && !prerelease);
  } catch { return false; }
}

function failurePatch(task: TaskRow, error: ExecutionError, now: Date): { status: Status; fields: Partial<TaskRow> } {
  const retry = error.retryable && task.attempt < task.max_attempts;
  return { status: retry ? 'pending' : 'failed', fields: { error: JSON.stringify(error),
    scheduled_at: retry ? new Date(now.getTime() + timing.retryMs).toISOString() : task.scheduled_at,
    finished_at: retry ? null : now.toISOString() } };
}

function canonicalUtc(value: string, message: string) {
  const parsed = new Date(value);
  const expected = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== expected) throw invalid(message);
  return expected;
}

async function transition(repo: Repository, task: TaskRow, to: Status, actor: Actor, actorId: string,
  at: string, fields: Partial<TaskRow>, note: string | null = null, eventId = id('evt'), requestId?: string) {
  if (!allowedTransition(task.status, to, actor)) throw conflict('不允许此状态流转');
  const leaving = task.status === 'running';
  const event: EventRow = { id: eventId, task_id: task.id, client_id: task.client_id, from_status: task.status,
    to_status: to, claim_id: leaving ? task.claim_id : null, actor_type: actor, actor_id: actorId, note, created_at: at, updated_at: at,
    ...(requestId ? { request_id: requestId } : {}) };
  const release = leaving ? { executor_id: null, claim_id: null, lease_expires_at: null } : {};
  const workflow = leaving ? closeRun(task, to, at, note) : {};
  await repo.updateTask(task, { ...release, ...workflow, ...fields, status: to, updated_at: at });
  await repo.appendEvent(event);
}

/* 中台下发给执行器的运营数据：只允许这几类，避免变成任意文件仓库 */
export const contentNames = ['chat.jobs', 'chat.reply-templates', 'screening.job-companies'] as const;
export type ContentName = typeof contentNames[number];
export const contentLimit = 512 * 1024;

export function isContentName(value: unknown): value is ContentName {
  return typeof value === 'string' && (contentNames as readonly string[]).includes(value);
}

function projectView({ materials, ...project }: ProjectRow) {
  return materials ? { ...project, materials: JSON.parse(materials) } : project;
}
const scriptName = /^[a-z][a-z0-9-]{0,63}$/;
const scriptEntry = /^[A-Za-z0-9._-]+\.js$/;
const scriptLimit = 1024 * 1024;

function scriptView(row: ScriptPackageRow): ScriptPackageView {
  return { id: row.id, name: row.name, version: row.version, platform: row.platform, entry: row.entry,
    sha256: row.sha256, api_version: row.api_version, created_at: row.created_at };
}
function bindingView(row: TaskTypeScriptRow) {
  return { task_type_id: row.task_type_id, task_type_version: row.task_type_version, script_name: row.script_name,
    api_version: row.api_version, updated_at: row.updated_at };
}

export class TaskService {
  private store: Store;
  private config: Config;
  private clock: () => Date;
  constructor(store: Store, config: Config, clock: () => Date) {
    this.store = store; this.config = config; this.clock = clock;
  }
  uploadJd(client: string, input: JdInput) {
    const snapshot = parseJd(input);
    const format = input.text === undefined ? 'docx' : 'text';
    const bytes = input.text === undefined ? Buffer.from(input.docx_base64!, 'base64') : Buffer.from(input.text);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return this.store.write(async repo => {
      await repo.activeClient(client);
      return repo.saveJd(client, input.jd_id, snapshot, { format, sha256, content: bytes.toString('base64') }, this.clock().toISOString());
    });
  }

  getJd(client: string, query: JdQuery) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      return repo.getJd(client, query);
    });
  }

  listJds(client: string, query: { limit?: number; before?: string }) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      return repo.listJds(client, query.limit ?? 20, query.before);
    });
  }

  /* 工作台写入运营数据：插件按 sha256 判断是否需要重新拉取 */
  putContent(client: string, input: { name: ContentName; version: number; payload: string }) {
    if (!isContentName(input.name)) throw invalid('不支持的运营数据名称');
    if (!Number.isSafeInteger(input.version) || input.version < 1) throw invalid('版本号无效');
    const bytes = Buffer.from(input.payload, 'utf8');
    if (bytes.length > contentLimit) throw invalid('运营数据超过 512KB');
    try { JSON.parse(input.payload); } catch { throw invalid('运营数据必须是合法 JSON'); }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const now = this.clock().toISOString();
    return this.store.write(async repo => {
      await repo.activeClient(client);
      try {
        return await repo.putContent(client, input.name, input.version, sha256, input.payload, now);
      } catch (error) {
        if ((error as { code?: string }).code === 'CONFLICT') throw conflict(String((error as Error).message));
        throw error;
      }
    });
  }

  listContents(client: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      return { contents: await repo.listContents(client) };
    });
  }

  getContent(client: string, name: ContentName) {
    if (!isContentName(name)) throw invalid('不支持的运营数据名称');
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const row = await repo.getContent(client, name);
      if (!row) throw missing('运营数据未下发：' + name);
      return { ...row, payload: JSON.parse(row.payload) as unknown };
    });
  }

  /* 执行脚本是代码，不是运营数据：单独版本化、按平台存、同一版本不可改。 */
  putScript(client: string, input: PutScript) {
    const name = input.name?.trim();
    if (!scriptName.test(name)) throw invalid('脚本名称无效');
    if (!Number.isSafeInteger(input.version) || input.version < 1) throw invalid('脚本版本无效');
    if (!scriptPlatforms.includes(input.platform)) throw invalid('脚本平台无效');
    if (!scriptEntry.test(input.entry)) throw invalid('脚本入口必须是 .js 文件名');
    if (!Number.isSafeInteger(input.api_version) || input.api_version < 1 || input.api_version > 100) throw invalid('脚本接口版本无效');
    if (typeof input.source !== 'string' || !input.source.length || Buffer.byteLength(input.source, 'utf8') > scriptLimit) {
      throw invalid('脚本内容必须非空且不超过 1 MiB');
    }
    const sha256 = createHash('sha256').update(input.source, 'utf8').digest('hex');
    const now = this.clock().toISOString();
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const existing = await repo.scriptPackage(client, name, input.version, input.platform);
      const latest = await repo.latestScriptVersion(client, name);
      if (latest !== undefined && input.version < latest) throw conflict('历史脚本仅保留在中台备份');
      if (existing) {
        if (existing.sha256 !== sha256 || existing.entry !== input.entry || existing.api_version !== input.api_version) {
          throw conflict('脚本版本已存在，请增加版本');
        }
        return scriptView(existing);
      }
      const row: ScriptPackageRow = { id: id('scr'), client_id: client, name, version: input.version, platform: input.platform,
        entry: input.entry, source: input.source, sha256, api_version: input.api_version, created_at: now, updated_at: now };
      await repo.insertScriptPackage(row);
      return scriptView(row);
    });
  }

  listScripts(client: string, name?: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const running = await repo.runningScriptVersions(client, this.clock());
      const current = new Map<string, number>();
      return (await repo.listScriptPackages(client, name?.trim() || undefined)).filter(row => {
        const version = current.get(row.name) ?? running.get(row.name) ?? row.version;
        current.set(row.name, version);
        return row.version === version;
      });
    });
  }

  bindScript(client: string, taskTypeId: string, input: BindScript) {
    if (!Number.isSafeInteger(input.task_type_version) || input.task_type_version < 1) throw invalid('模板版本无效');
    const script_name = input.script_name?.trim();
    if (!scriptName.test(script_name)) throw invalid('脚本名称无效');
    if (!Number.isSafeInteger(input.api_version) || input.api_version < 1 || input.api_version > 100) throw invalid('脚本接口版本无效');
    if (input.pinned_version != null) throw invalid('脚本绑定仅可使用当前版本');
    const now = this.clock().toISOString();
    return this.store.write(async repo => {
      await repo.activeClient(client);
      await repo.definition(taskTypeId, input.task_type_version);
      const existing = await repo.taskTypeScript(client, taskTypeId, input.task_type_version);
      const row: TaskTypeScriptRow = { client_id: client, task_type_id: taskTypeId,
        task_type_version: input.task_type_version, script_name, api_version: input.api_version,
        pinned_version: null, created_at: existing?.created_at ?? now, updated_at: now };
      await repo.saveTaskTypeScript(row);
      return bindingView(row);
    });
  }

  getBinding(client: string, taskTypeId: string, version: number) {
    if (!Number.isSafeInteger(version) || version < 1) throw invalid('模板版本无效');
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const row = await repo.taskTypeScript(client, taskTypeId, version);
      return { binding: row ? bindingView(row) : null };
    });
  }

  unbindScript(client: string, taskTypeId: string, version: number) {
    if (!Number.isSafeInteger(version) || version < 1) throw invalid('模板版本无效');
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const removed = await repo.deleteTaskTypeScript(client, taskTypeId, version);
      return { removed: removed > 0 };
    });
  }

  /** The executor pulls the exact artifact locked on its own claim. */
  scriptForClaim(who: WorkerIdentity, executorId: string, taskId: string, claimId: string) {
    return this.store.read(async repo => {
      const task = await repo.task(who.clientId, taskId);
      assertHeld(task, executorId, claimId, this.clock());
      if (!task.script) throw missing('脚本');
      const ref = JSON.parse(task.script) as ScriptRef;
      const pkg = await repo.scriptPackage(who.clientId, ref.name, ref.version, ref.platform);
      if (!pkg || pkg.api_version !== ref.api_version) throw missing('执行脚本');
      return { ...ref, sha256: pkg.sha256, source: pkg.source };
    });
  }

  async create(client: string, input: CreateTask, entry: 'api' | 'mcp' = 'api') {
    if (client !== input.client_id) throw forbidden();
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const old = await repo.byKey(client, input.idempotency_key);
      if (old) return { created: false, task_id: old.id, status: old.status };
      const task = await this.buildTask(repo, client, input, this.clock().toISOString(), { entry });
      await repo.insertTask(task);
      return { created: true, task_id: task.id, status: task.status };
    });
  }

  private async buildTask(repo: Repository, client: string, input: CreateTask, now: string,
    source: { entry: string; daily_plan_id?: string; local_date?: string }): Promise<TaskRow> {
    const type = await repo.definition(input.task_type_id);
    if (type.draft) throw invalid('占位任务尚未启用');
    const assigned = 'target_executor_id' in input ? input : undefined;
    const legacy = 'params' in input ? input : undefined;
    if (Boolean(type.executor_configured) !== Boolean(assigned)) throw invalid(assigned ? '该任务类型尚不支持指定 Agent 建单' : '此版本必须指定任务名称和执行 Agent');
    const taskName = assigned?.task_name.trim();
    const project = assigned?.project_id ? await repo.project(client, assigned.project_id) : undefined;
    const role = assigned?.role_name?.trim();
    const plan = assigned?.orchestration;
    const waits = assigned?.step_waits;
    if (project && (project.task_type_id !== type.id || !role)) throw invalid('项目模板或执行角色不正确');
    if (!project && (assigned?.role_name || assigned?.resume_from)) throw invalid('请先指定项目');
    let sessionId: string | null = null;
    if (assigned) {
      if (!taskName) throw invalid('请填写任务名称');
      const target = (await this.boundExecutors(repo, client)).find(row => row.id === assigned.target_executor_id);
      if (!target) throw missing('执行 Agent');
      if (!this.supports(target, type)) {
        throw invalid('执行 Agent 尚未配置好该任务版本');
      }
      await this.resolveScript(repo, client, type, target);
      if (plan && (!canRunOrchestration(type.id, type.version, plan, target)
        || new Set(plan.steps.map(step => step.id)).size !== plan.steps.length
        || plan.steps.some(step => !step.label.trim() || !step.description.trim()))) {
        throw invalid('编排步骤重复、内容为空或指定执行器不支持所选动作');
      }
      if (waits?.length) {
        const targets = new Set((plan?.steps ?? type.workflow ?? []).slice(1).map(step => step.id));
        if (target.step_waits !== true || target.protocol_version !== 1) throw invalid('指定执行器不支持步骤等待');
        if (new Set(waits.map(wait => wait.step_id)).size !== waits.length
          || waits.some(wait => !targets.has(wait.step_id) || wait.min_ms + wait.jitter_ms > timing.maxRunMs)) {
          throw invalid('步骤等待必须适用于不同的非首步，且最长不超过 6 小时');
        }
      }
      if (project) {
        if (!project.account_id) throw invalid('项目尚未关联站点账号');
        const account = await repo.account(client, project.account_id);
        if (!account || account.site_id !== type.site_id || account.executor_id !== target.id || account.status !== 'active'
          || target.protocol_version !== 1 || !target.account_ids?.includes(account.id)) {
          throw invalid('执行器尚未就绪或无法使用项目账号');
        }
        if (assigned.resume_from) sessionId = await this.resumeSession(repo, project, target.id, assigned.resume_from);
      }
    }
    if (legacy?.account_id) {
      const account = await repo.account(client, legacy.account_id);
      if (!account) throw missing('账号');
      if (account.site_id !== type.site_id) throw invalid('账号与任务站点不匹配');
    }
    const baseParams = legacy ? this.createParams(client, type, legacy) : this.goalParams(type, assigned?.goal);
    let params = baseParams;
    if (type.id === 'xiaohongshu_leads') {
      if (!project?.materials) throw invalid('请先选择已配置关键词、参考文件和话术库的项目');
      params = { ...baseParams as object, objective: project.objective, materials: JSON.parse(project.materials) };
    }
    if (!this.store.validators.get(type).input(params)) throw invalid('params 不符合任务输入结构');
    const base = assigned?.planned_at ? canonicalUtc(assigned.planned_at, '计划时间不合法') : null;
    const jitter = assigned?.start_jitter_seconds;
    if (jitter !== undefined && !base) throw invalid('设置启动浮动时须指定计划时间');
    if (base && base <= now && !source.daily_plan_id) throw invalid('计划时间须晚于当前时间');
    const planned_at = base && jitter ? new Date(Date.parse(base) + randomInt(jitter + 1) * 1000).toISOString() : base;
    return { id: id('task'), client_id: client, task_type_id: type.id, task_type_version: type.version, status: 'pending',
      task_name: taskName ?? null, target_executor_id: assigned?.target_executor_id ?? null,
      project_id: project?.id ?? null, role_name: role ?? null, resume_session_id: sessionId,
      params: JSON.stringify(params), priority: 0, executor_kind: type.executor_kind, account_id: project?.account_id ?? legacy?.account_id ?? null,
      dispatch_mode: source.daily_plan_id ? 'immediate' : legacy?.dispatch_mode ?? 'enqueue', workflow_runs: '[]',
      idempotency_key: input.idempotency_key, source: JSON.stringify(source), attempt: 0, max_attempts: timing.maxAttempts,
      planned_at, orchestration: plan ? JSON.stringify(plan) : null, scheduled_at: planned_at ?? now,
      step_waits: waits?.length ? JSON.stringify(waits) : null, script: null,
      executor_id: null, claim_id: null, lease_expires_at: null, started_at: null, finished_at: null,
      result: null, error: null, wait_reason: null, flow_run_id: null, flow_step: null, created_at: now, updated_at: now };
  }

  dailyPlans(client: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      return { plans: (await repo.dailyPlans(client)).map(publicDailyPlan) };
    });
  }

  saveDailyPlan(client: string, input: DailyPlanCreate) {
    const { idempotency_key, local_time, time_zone, jitter_seconds, ...assignment } = input;
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const existing = await repo.dailyPlanByKey(client, idempotency_key);
      if (existing) return { created: false, plan: publicDailyPlan(existing) };
      const zone = dailyTimeZone(time_zone, local_time, jitter_seconds);
      const at = this.clock().toISOString();
      await this.buildTask(repo, client, { ...assignment, client_id: client, idempotency_key }, at, { entry: 'daily_plan' });
      const row: DailyPlanRow = { id: id('dpl'), client_id: client, idempotency_key, enabled: true,
        local_time, time_zone: zone, jitter_seconds, assignment: JSON.stringify(assignment), created_at: at, updated_at: at };
      await repo.insertDailyPlan(row);
      return { created: true, plan: publicDailyPlan(row) };
    });
  }

  enableDailyPlan(client: string, planId: string, enabled: boolean) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const plan = await repo.dailyPlan(client, planId);
      if (Boolean(plan.enabled) === enabled) return { plan: publicDailyPlan(plan) };
      const updated_at = this.clock().toISOString();
      await repo.updateDailyPlan(client, planId, enabled, updated_at);
      return { plan: publicDailyPlan({ ...plan, enabled, updated_at }) };
    });
  }

  async scheduleDaily() {
    const ready: { client: string; target: string }[] = [];
    for (const client of await this.store.read(repo => repo.clientIds(true))) {
      const plans = await this.store.read(repo => repo.dailyPlans(client, true));
      for (const { id: planId } of plans) {
        const queued = await this.store.write(async repo => {
          await repo.activeClient(client);
          const plan = await repo.dailyPlan(client, planId);
          if (!plan.enabled) return;
          const now = this.clock();
          const occurrence = dailyOccurrence(plan, now);
          if (!occurrence) return;
          const idempotency_key = createHash('sha256').update(`daily-plan:${plan.id}:${occurrence.localDate}`).digest('hex');
          if (await repo.byKey(client, idempotency_key)) return;
          const { assignment } = publicDailyPlan(plan);
          const input = { ...assignment, client_id: client, idempotency_key, planned_at: occurrence.plannedAt() };
          let task: TaskRow;
          try {
            task = await this.buildTask(repo, client, input, now.toISOString(),
              { entry: 'daily_plan', daily_plan_id: plan.id, local_date: occurrence.localDate });
          } catch (error) {
            // A disabled account or a capability change can temporarily block this plan.
            if (error instanceof ApiError && error.statusCode < 500) return;
            throw error;
          }
          await repo.insertTask(task);
          return { client, target: assignment.target_executor_id };
        });
        if (queued) ready.push(queued);
      }
    }
    return ready;
  }
  private async resumeSession(repo: Repository, project: ProjectRow, target: string, from: ResumeSource) {
    const source = await repo.task(project.client_id, from.task_id);
    const run = runsOf(source).find(row => row.claim_id === from.claim_id);
    if (source.project_id !== project.id || source.account_id !== project.account_id || !run?.finished_at
      || run.executor_id !== target || !run.session_id) throw invalid('只能续接同一项目、账号及设备的历史会话');
    return run.session_id;
  }
  restoreAccount(client: string, id: string) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const account = await repo.account(client, id);
      if (!account || account.site_id !== 'xiaohongshu') throw missing('账号');
      if (account.status === 'disabled') throw conflict('账号已停用');
      if (account.status === 'login_expired') await repo.restoreAccount(client, id, this.clock().toISOString());
      return { account: { ...account, status: 'active' } };
    });
  }
  registerAccount(client: string, input: { site_id: 'xiaohongshu'; label: string; executor_id: string }) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const label = input.label.trim();
      if (!label) throw invalid('请填写账号别名');
      const target = (await this.boundExecutors(repo, client)).find(row => row.id === input.executor_id && row.kinds.includes('dsh'));
      if (!target) throw missing('执行器');
      const prior = (await repo.accounts(client)).find(a =>
        a.site_id === input.site_id && a.executor_id === target.id && a.label === label);
      if (prior) return { created: false, account: prior };
      const account = { ...input, label, id: id('acc'), client_id: client, status: 'active' as const };
      await repo.insertAccount(account, this.clock().toISOString());
      return { created: true, account };
    });
  }
  private async projectFields(repo: Repository, client: string, type: Definition, input: Partial<ProjectFields>) {
    const fields: Partial<ProjectRow> = {};
    if (input.materials !== undefined) {
      if (type.id !== 'xiaohongshu_leads') throw invalid('只有小红书评论项目可配置资料');
      fields.materials = null;
      if (input.materials) {
        const { keywords, references, talk_tracks } = input.materials;
        const clean = (s: string) => s.trim();
        if ([...keywords, ...talk_tracks].some(s => !clean(s)) || references.some(f =>
          !clean(f.text) || /[\\/\x00-\x1f]/.test(f.name) || !/\.(txt|md|csv|json)$/i.test(f.name) || f.text.includes('\0'))) {
          throw invalid('资料不能为空，参考文件仅支持纯文本、Markdown、CSV 或 JSON');
        }
        fields.materials = JSON.stringify({ keywords: keywords.map(clean), references, talk_tracks: talk_tracks.map(clean) });
        if (Buffer.byteLength(fields.materials) > 32768) throw invalid('项目资料总计不能超过 32 KiB');
      }
    }
    for (const key of ['name', 'objective'] as const) {
      if (input[key] === undefined) continue;
      const value = input[key].trim();
      if (!value) throw invalid('项目名称与目标不能为空');
      fields[key] = value;
    }
    if (input.account_id !== undefined) {
      if (input.account_id) {
        const account = await repo.account(client, input.account_id);
        if (!account) throw missing('账号');
        if (account.site_id !== type.site_id) throw invalid('账号与任务站点不匹配');
      }
      fields.account_id = input.account_id;
    }
    if (input.allow_parallel !== undefined) fields.allow_parallel = input.allow_parallel;
    return fields;
  }
  projects(client: string, template?: string) {
    return this.store.read(async repo => {
      const workspace = await repo.activeClient(client);
      return { workspace, projects: await repo.projects(client, template) };
    });
  }
  project(client: string, id: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      return { project: projectView(await repo.project(client, id)) };
    });
  }
  saveProject(client: string, input: ProjectCreate) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const replay = await repo.projectKey(client, input.idempotency_key);
      if (replay) return { created: false, project: projectView(await repo.project(client, replay.project_id)) };
      const definition = await repo.definition(input.task_type_id);
      const existing = input.source_key ? await repo.projectSource(client, definition.id, input.source_key) : undefined;
      const fields = await this.projectFields(repo, client, definition, input);
      const updated_at = this.clock().toISOString();
      if (existing) {
        await repo.updateProject(client, existing.id, { ...fields, updated_at });
        await repo.saveProjectKey(client, input.idempotency_key, existing.id, updated_at);
        return { created: false, project: projectView(await repo.project(client, existing.id)) };
      }
      const project: ProjectRow = { id: id('prj'), client_id: client, task_type_id: definition.id, name: fields.name!,
        materials: fields.materials ?? null, objective: fields.objective!, account_id: fields.account_id ?? null, allow_parallel: fields.allow_parallel ?? true,
        source_key: input.source_key ?? null, updated_at, created_at: updated_at };
      await repo.insertProject(project);
      await repo.saveProjectKey(client, input.idempotency_key, project.id, updated_at);
      return { created: true, project: projectView(project) };
    });
  }
  editProject(client: string, projectId: string, input: Partial<ProjectFields>) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const previous = await repo.project(client, projectId);
      const type = await repo.definition(previous.task_type_id);
      const fields = await this.projectFields(repo, client, type, input);
      await repo.updateProject(client, projectId, { ...fields, updated_at: this.clock().toISOString() });
      return { project: projectView(await repo.project(client, projectId)) };
    });
  }
  private goalParams(type: Definition, goal?: ExecutionGoal) {
    if (!type.goal) {
      if (goal) throw invalid('该模板没有可设定的业务目标');
      return {};
    }
    const target_count = goal?.target_count ?? type.goal.default_count;
    if (type.goal.fixed && target_count !== type.goal.default_count) throw invalid('该模板的目标数量固定');
    const due_at = goal?.due_at ? canonicalUtc(goal.due_at, '目标截止时间不合法') : undefined;
    return { goal: { target_count, ...(due_at ? { due_at } : {}) } };
  }
  private createParams(client: string, type: Definition, input: Extract<CreateTask, { params: unknown }>) {
    if (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)) return input.params;
    const params = { ...type.default_params, ...input.params } as Record<string, unknown>;
    if (type.id === nativeTaskType && input.account_id) {
      const profile = this.config.clients.find(c => c.id === client)?.accounts.find(a => a.id === input.account_id)?.ego_profile_id;
      if (profile) {
        if (params.ego_profile_id !== undefined && params.ego_profile_id !== profile) throw invalid('Ego Profile 与所选账号不匹配');
        params.ego_profile_id = profile;
      }
    }
    return params;
  }
  catalog(client: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const overrides = await repo.templateNames(client);
      const task_types = (await repo.latestDefinitions()).map(({ id, version, name, site_id, default_params, instructions,
        workflow, executor_configured, executor_kind, completion_unit, goal, draft }) => ({ id, version, name: overrides.get(id) ?? name ?? id, site_id, default_params,
          instructions, workflow, executor_configured, executor_kind, completion_unit, goal, draft }));
      const configured = this.config.clients.find(c => c.id === client)?.accounts ?? [];
      const accounts = (await repo.accounts(client)).filter(a => a.site_id === 'xiaohongshu' || configured.some(row => row.id === a.id))
        .map(({ id, label, site_id, status, executor_id }) => ({ id, label, site_id, status, executor_id }));
      return { task_types, accounts };
    });
  }
  /**
   * Renames one template for this workspace only. `name: null` restores the
   * definition's own Chinese name. The id and version are never touched, so the
   * call name and every registered executor stay valid.
   */
  renameTemplate(client: string, typeId: string, name: string | null) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const definition = await repo.definition(typeId);
      const trimmed = name === null ? null : name.trim();
      if (trimmed !== null && (!trimmed || trimmed.length > 120)) throw invalid('任务中文名须为 1 到 120 个字符');
      const at = this.clock().toISOString();
      if (trimmed === null) await repo.clearTemplateName(client, typeId);
      else await repo.saveTemplateName(client, typeId, trimmed, at);
      return { id: typeId, version: definition.version, name: trimmed ?? definition.name ?? definition.id };
    });
  }
  list(client: string, limit: number, before?: string, status?: Status, template?: string, project?: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      if (template) await repo.definition(template);
      if (project) await repo.project(client, project);
      const rows = await repo.tasks(client, limit + 1, before, status, template, project);
      const targets = new Map((await this.boundExecutors(repo, client)).map(row => [row.id, row.name]));
      const overrides = await repo.templateNames(client);
      const names = new Map<string, string>();
      const tasks = [];
      for (const row of rows.slice(0, limit)) {
        const key = JSON.stringify([row.task_type_id, row.task_type_version]);
        if (!names.has(key)) {
          const definition = await repo.definition(row.task_type_id, row.task_type_version);
          names.set(key, overrides.get(row.task_type_id) ?? definition.name ?? definition.id);
        }
        const { id, task_type_id, task_type_version, task_name, target_executor_id, status, dispatch_mode, attempt, created_at, updated_at, project_id, role_name } = row;
        tasks.push({ id, task_type_id, task_type_version, task_name, target_executor_id, status, dispatch_mode, attempt, created_at, updated_at, project_id, role_name,
          target_executor_name: target_executor_id ? targets.get(target_executor_id) ?? null : null,
          executor_name: runsOf(row).at(-1)?.executor_name ?? (row.executor_id ? targets.get(row.executor_id) ?? null : null),
          task_type_name: names.get(key)! });
      }
      return { tasks, next_before: rows.length > limit ? tasks.at(-1)!.id : null,
        summary: { completed_tasks: await repo.completedTasks(client, template, project) },
        ...(template || project ? { active_executors: await repo.activeTemplateExecutors(client, template, project) } : {}) };
    });
  }
  detail(client: string, taskId: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const task = await repo.task(client, taskId);
      const definition = await repo.definition(task.task_type_id, task.task_type_version);
      const target = task.target_executor_id ? (await this.boundExecutors(repo, client)).find(row => row.id === task.target_executor_id) : undefined;
      const events = (await repo.events(client, taskId)).map(({ request_id: _request, ...event }) => event);
      const artifacts = (await repo.artifacts(client, taskId)).map(({ upload_key: _upload, ...artifact }) => artifact);
      const template_name = (await repo.templateNames(client)).get(task.task_type_id) ?? definition.name ?? definition.id;
      return { task: { ...publicTask(task), target_executor_name: target?.name ?? null }, definition, template_name,
        runs: runsOf(task), events, artifacts };
    });
  }
  private async executionRows(repo: Repository, items: ExecutionBoardRow[], definitions = new Map<string, Definition>(),
    names = new Map<string, string>()) {
    const output = [];
    for (const task of items) {
      const { id, status, dispatch_mode, task_type_id, task_type_version, project_name, role_name, planned_at, scheduled_at,
        started_at, finished_at, target_executor_id, updated_at } = task;
      const key = task_type_id + '/' + task_type_version;
      const type = definitions.get(key) ?? await repo.definition(task_type_id, task_type_version);
      definitions.set(key, type);
      const run = runsOf(task).at(-1);
      const current = status === 'running' ? run?.steps.find(step => step.status === 'running') : undefined;
      const finalCount = status === 'succeeded' && task.result && type.completion_unit
        ? (JSON.parse(task.result) as { completed_count?: number } | null)?.completed_count : undefined;
      const goal = type.goal ? (JSON.parse(task.params) as { goal?: ExecutionGoal }).goal : undefined;
      const displayName = names.get(task_type_id) ?? type.name ?? type.id;
      output.push({ id, status, dispatch_mode, task_type_id, task_type_version, task_name: task.task_name ?? displayName,
        project_name, role_name, planned_at, scheduled_at, started_at, finished_at, target_executor_id, updated_at, wait_reason: task.wait_reason,
        executor_name: task.actual_name ?? run?.executor_name ?? task.target_name,
        current_step: current ? (run?.workflow ?? type.workflow)?.find(step => step.id === current.step_id)?.label ?? current.step_id : null,
        completed_count: finalCount ?? run?.completed_count, completion_unit: type.completion_unit, target_count: goal?.target_count });
    }
    return output;
  }

  executionBoard(client: string, from: string, until: string, includeDrafts = false) {
    const start = canonicalUtc(from, '看板起始时间不合法');
    const end = canonicalUtc(until, '看板结束时间不合法');
    const width = Date.parse(end) - Date.parse(start);
    if (width <= 0 || width > 26 * 60 * 60 * 1000) throw invalid('请选择一天的看板时间区间');
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const [running, planned, drafts] = await repo.executionBoard(client, this.clock().toISOString(), start, end, includeDrafts);
      const definitions = new Map<string, Definition>();
      const names = await repo.templateNames(client);
      return { running: await this.executionRows(repo, running, definitions, names), planned: await this.executionRows(repo, planned, definitions, names),
        ...(includeDrafts ? { drafts: await this.executionRows(repo, drafts, definitions, names) } : {}) };
    });
  }

  assignedExecutions(who: WorkerIdentity, executor: string, limit: number, before?: string, taskId?: string) {
    return this.store.read(async repo => {
      await repo.activeClient(who.clientId);
      await repo.executor(who, executor);
      const rows = await repo.assignedExecutionRows(who.clientId, executor, limit + 1, before, taskId);
      const tasks = await this.executionRows(repo, rows.slice(0, limit));
      return { tasks, next_before: rows.length > limit ? tasks.at(-1)!.id : null };
    });
  }

  private async dispatchStoredTask(repo: Repository, task: TaskRow, at: string, requestedTime?: string) {
    if ((await repo.definition(task.task_type_id, task.task_type_version)).draft) throw invalid('占位任务尚未启用');
    if (!task.target_executor_id) throw conflict('此任务未指定执行 Agent');
    const changed = task.dispatch_mode !== 'immediate';
    const planned_at = requestedTime ?? task.planned_at ?? at;
    if (!changed && requestedTime && requestedTime !== task.planned_at) throw conflict('执行单已下发，计划时间已锁定');
    if (changed) {
      if (task.status !== 'pending') throw conflict('只有待发起的任务可以发起执行');
      if (requestedTime && requestedTime <= at) throw invalid('计划时间须晚于当前时间');
      await repo.updateTask(task, { dispatch_mode: 'immediate', planned_at, updated_at: at,
        ...(requestedTime ? { scheduled_at: requestedTime } : {}) });
    }
    return { target: task.target_executor_id, changed, task_id: task.id, status: task.status, dispatch_mode: 'immediate' as const };
  }

  dispatch(client: string, taskId: string, device?: { who: WorkerIdentity; executor: string }) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const task = await repo.task(client, taskId);
      if (device) {
        if (device.who.clientId !== client) throw forbidden();
        await repo.executor(device.who, device.executor);
        if (task.target_executor_id !== device.executor) throw missing('任务');
      }
      return this.dispatchStoredTask(repo, task, this.clock().toISOString());
    });
  }

  saveScheduleTime(client: string, taskId: string, next: string | null, expected: string | null) {
    const planned_at = next === null ? null : canonicalUtc(next, '计划时间不合法');
    const previous = expected === null ? null : canonicalUtc(expected, '原计划时间不合法');
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const task = await repo.task(client, taskId);
      if (!task.target_executor_id || task.status !== 'pending' || task.dispatch_mode !== 'enqueue' || task.attempt !== 0) {
        throw conflict('只有尚未执行的待发起指派单可以调整时间。');
      }
      if (task.planned_at !== planned_at) {
        if (task.planned_at !== previous) throw conflict('计划时间已变更，请刷新后核对。');
        const now = this.clock().toISOString();
        if (planned_at && planned_at <= now) throw invalid('计划时间须晚于当前时间。');
        await repo.updateTask(task, { planned_at, scheduled_at: planned_at ?? now, updated_at: now });
      }
      return { task_id: task.id, planned_at };
    });
  }
  dispatchSchedule(client: string, tasks: { task_id: string; planned_at: string; expected_planned_at?: string | null }[]) {
    if (new Set(tasks.map(task => task.task_id)).size !== tasks.length) throw invalid('同一执行单只能安排一次');
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const at = this.clock().toISOString();
      const receipts = [];
      for (const input of tasks) {
        const task = await repo.task(client, input.task_id);
        if (task.dispatch_mode === 'enqueue' && input.expected_planned_at !== undefined) {
          const expected = input.expected_planned_at === null ? null : canonicalUtc(input.expected_planned_at, '原计划时间不合法');
          if (task.planned_at !== expected) throw conflict('计划时间已变更，请刷新后核对。');
        }
        receipts.push(await this.dispatchStoredTask(repo, task, at, canonicalUtc(input.planned_at, '计划时间不合法')));
      }
      return receipts;
    });
  }
  downloadArtifact(client: string, taskId: string, artifactId: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const artifact = await repo.artifact(client, taskId, artifactId);
      if (!artifact) throw missing('证据');
      return artifact;
    });
  }
  register(who: WorkerIdentity, name: string, kinds: string[]) {
    if (name !== who.name) throw forbidden();
    return this.store.write(async repo => {
      await repo.activeClient(who.clientId);
      const key = await repo.register(who, kinds, this.config, this.clock().toISOString());
      return { executor_id: key, poll_interval: timing.pollSeconds, heartbeat_interval: timing.heartbeatSeconds };
    });
  }
  listMcpExecutors(clientId: string) {
    return this.store.read(async repo => {
      await repo.activeClient(clientId);
      const rows = await this.boundExecutors(repo, clientId);
      for (const row of rows) {
        for (const type of row.supported_task_types ?? []) {
          if (type.ready) type.ready = await this.scriptAvailable(repo, clientId, type, row);
        }
      }
      return rows;
    });
  }
  executorRuns(client: string, executorIds: string[]) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const rows = await repo.activeExecutions(client, this.clock().toISOString(), executorIds);
      const output = new Map<string, { id: string; project_id: string | null; project_name: string | null; task_name: string; template_name: string;
        role_name: string | null; step: string | null; completed_count?: number; completion_unit?: string }[]>();
      const projects = new Map<string, string>();
      const definitions = new Map<string, Definition>();
      const names = await repo.templateNames(client);
      for (const row of rows) {
        const key = row.task_type_id + '/' + row.task_type_version;
        if (!definitions.has(key)) definitions.set(key, await repo.definition(row.task_type_id, row.task_type_version));
        if (row.project_id && !projects.has(row.project_id)) projects.set(row.project_id, (await repo.project(client, row.project_id)).name);
        const type = definitions.get(key)!;
        const run = currentRun(runsOf(row), row.claim_id);
        const stepId = run?.steps.find(step => step.status === 'running')?.step_id;
        const items = output.get(row.executor_id!) ?? [];
        const displayName = names.get(row.task_type_id) ?? type.name ?? type.id;
        items.push({ id: row.id, project_id: row.project_id, project_name: row.project_id ? projects.get(row.project_id)! : null,
          task_name: row.task_name ?? displayName, template_name: displayName, role_name: row.role_name,
          step: (run?.workflow ?? type.workflow)?.find(step => step.id === stepId)?.label ?? null,
          completed_count: run?.completed_count, completion_unit: type.completion_unit });
        output.set(row.executor_id!, items);
      }
      return output;
    });
  }
  private async resolveScript(repo: Repository, client: string, type: Pick<Definition, 'id' | 'version'>,
    target: Pick<NativeRegistration, 'script_api' | 'platform'>, running?: Map<string, number>): Promise<ScriptRef | undefined> {
    const binding = await repo.taskTypeScript(client, type.id, type.version);
    if (!binding && type.id === 'xiaohongshu_leads') throw invalid('小红书模板尚未绑定脚本');
    if (!binding) return undefined;
    if (target.script_api !== scriptApi) throw invalid('执行器不支持中台脚本');
    if (binding.api_version !== target.script_api) throw invalid('执行器与绑定的脚本接口版本不兼容');
    const latest = await repo.latestScriptVersion(client, binding.script_name);
    if (latest === undefined) throw invalid('执行器没有可用的执行脚本');
    const active = (running ?? await repo.runningScriptVersions(client, this.clock())).get(binding.script_name);
    if (running && active !== undefined && active < latest) throw conflict('等待旧脚本的任务结束');
    const platform = target.platform ?? 'any';
    const pkg = await repo.scriptPackageFor(client, binding.script_name, active ?? latest, platform, binding.api_version);
    if (!pkg) throw invalid('执行器没有可用的执行脚本');
    return { name: pkg.name, version: pkg.version, platform: pkg.platform, entry: pkg.entry,
      sha256: pkg.sha256, api_version: pkg.api_version };
  }

  private async prepareClaim(repo: Repository, client: string, now: Date, registration?: NativeRegistration) {
    const running = await repo.runningScriptVersions(client, now);
    return async (task: TaskRow) => {
      try {
        const script = await this.resolveScript(repo, client, { id: task.task_type_id, version: task.task_type_version },
          registration ?? {}, running);
        return { ...task, script: script ? JSON.stringify(script) : null };
      } catch (error) {
        if (error instanceof ApiError && (error.statusCode === 422 || error.statusCode === 409)) return undefined;
        throw error;
      }
    };
  }

  private async scriptAvailable(repo: Repository, client: string, type: Pick<Definition, 'id' | 'version'>,
    target: Awaited<ReturnType<Repository['mcpExecutors']>>[number]) {
    try { await this.resolveScript(repo, client, type, target); return true; } catch { return false; }
  }

  private async boundExecutors(repo: Repository, clientId: string) {
    const client = this.config.clients.find(c => c.id === clientId);
    return client?.mcpBindings.length ? repo.mcpExecutors(client.mcpBindings) : [];
  }
  private supports(row: Awaited<ReturnType<Repository['mcpExecutors']>>[number], type: Definition) {
    return row.kinds.includes(type.executor_kind)
      && row.supported_task_types?.some(s => s.id === type.id && s.version === type.version && s.ready);
  }
  readyAgents(client: string, template: string, projectId?: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const type = await repo.definition(template);
      if (!type.executor_configured || type.draft) return [];
      const project = projectId ? await repo.project(client, projectId) : undefined;
      if (project && project.task_type_id !== template) throw invalid('项目与任务模板不匹配');
      const account = project?.account_id ? await repo.account(client, project.account_id) : undefined;
      const rows = (await this.boundExecutors(repo, client)).filter(row => this.supports(row, type) && (!project
        || (account?.status === 'active' && account.executor_id === row.id && row.account_ids?.includes(account.id))));
      const ready: { id: string; name: string }[] = [];
      for (const row of rows) {
        if (await this.scriptAvailable(repo, client, type, row)) ready.push({ id: row.id, name: row.name });
      }
      return ready;
    });
  }
  syncStatus(who: WorkerIdentity, executorId: string, registration: NativeRegistration) {
    return this.store.read(async repo => {
      await repo.activeClient(who.clientId);
      await repo.executor(who, executorId);
      const definitions = await repo.latestDefinitions();
      const supported = registration.supported_task_types;
      const templates = [];
      for (const id of new Set(supported.map(type => type.id))) {
        const definition = definitions.find(row => row.id === id && !row.draft);
        const compatible = !!definition && supported.some(type => type.id === id && type.version === definition.version);
        let script = 'unavailable';
        if (definition) {
          try {
            const ref = await this.resolveScript(repo, who.clientId, definition, registration);
            script = ref ? 'available' : 'bundled';
          } catch (error) {
            if (!(error instanceof ApiError)) throw error;
          }
        }
        templates.push({ id, version: definition?.version ?? null, compatible, script });
      }
      return { templates };
    });
  }
  assignedAccounts(who: WorkerIdentity, executorId: string) {
    return this.store.read(async repo => {
      await repo.activeClient(who.clientId);
      await repo.executor(who, executorId);
      return { accounts: (await repo.accounts(who.clientId))
        .filter(row => row.executor_id === executorId && row.site_id === 'xiaohongshu')
        .map(({ id, label, status }) => ({ id, label, status })) };
    });
  }
  registerNative(who: WorkerIdentity, executorId: string, registration: NativeRegistration) {
    const keys = new Set(registration.supported_task_types.map(({ id, version }) => JSON.stringify([id, version])));
    if (keys.size !== registration.supported_task_types.length) throw invalid('插件重复登记了任务类型版本');
    if (registration.protocol_version !== 1 && registration.supported_task_types.some(type => type.workflow_actions)) {
      throw invalid('请先声明支持编排的并发协议');
    }
    return this.store.write(async repo => {
      await repo.activeClient(who.clientId);
      const executor = await repo.executor(who, executorId);
      if (registration.protocol_version === 1) {
        const accounts = (await repo.accounts(who.clientId)).filter(row => row.executor_id === executorId);
        if (registration.account_ids?.some(id => !accounts.some(account => account.id === id))) throw invalid('账号并未登记在本执行器');
      }
      await repo.saveNativeRegistration(executor, registration, this.clock().toISOString());
      return { executor_id: executorId };
    });
  }
  updateMcpPresence(who: WorkerIdentity, online: boolean, at: string) {
    return this.store.write(async repo => {
      await repo.activeClient(who.clientId);
      return repo.updateMcpPresence(who, online, at);
    });
  }
  queueReady(who: WorkerIdentity, executorId: string, registration?: NativeRegistration) {
    return this.store.read(async repo => {
      await repo.activeClient(who.clientId);
      const executor = await repo.executor(who, executorId);
      if (!await allowsNewClaim(repo, who.clientId, registration)) return false;
      const now = this.clock();
      return Boolean(await repo.nextTask(who.clientId, executor, now, 'automatic', registration, undefined,
        await this.prepareClaim(repo, who.clientId, now, registration)));
    });
  }
  private async claimValue(repo: Repository, task: TaskRow, type: Definition): Promise<Claim> {
    const site = await repo.getSite(type.site_id);
    if (!site) throw missing('站点');
    const account = task.account_id ? await repo.account(task.client_id, task.account_id) : null;
    const orchestration = taskOrchestration(task.orchestration);
    return { id: task.id, client_id: task.client_id, task_type_id: type.id, task_type_version: type.version,
      attempt: task.attempt, claim_id: task.claim_id!, params: JSON.parse(task.params), definition: type,
      site: { id: site.id, notes: site.notes }, account: account ? { id: account.id, label: account.label } : null,
      lease_expires_at: task.lease_expires_at!, ...(task.script ? { script: JSON.parse(task.script) as ScriptRef } : {}),
      ...(task.task_name ? { task_name: task.task_name } : {}),
      ...(task.project_id ? { project_id: task.project_id } : {}),
      ...(orchestration ? { orchestration } : {}),
      ...(task.step_waits ? { step_waits: taskStepWaits(task.step_waits) } : {}),
      ...(task.attempt === 1 && task.resume_session_id ? { resume_session_id: task.resume_session_id } : {}) };
  }
  private runForClaim(task: TaskRow, type: Definition, executor: Executor, claimId: string, attempt: number, at: string) {
    if (!type.workflow && !type.executor_configured) return task.workflow_runs;
    const runs = runsOf(task);
    const plan = taskOrchestration(task.orchestration);
    runs.push({ claim_id: claimId, attempt, executor_id: executor.id, executor_name: executor.name, status: 'running',
      started_at: at, finished_at: null, steps: [], ...(type.completion_unit ? { completed_count: 0 } : {}),
      ...(plan ? { workflow: plan.steps.map(({ id, label, description }) => ({ id, label, description })) } : {}) });
    return JSON.stringify(runs);
  }
  claim(who: WorkerIdentity, executorId: string, native?: { mode: ClaimMode; request_id: string;
    registration?: NativeRegistration; availability?: NativeAvailability }): Promise<{ task: Claim | null }> {
    return this.store.write(async repo => {
      await repo.activeClient(who.clientId);
      const executor = await repo.executor(who, executorId);
      const now = this.clock();
      if (native) {
        const replay = await repo.claimRequest(who.clientId, executorId, native.request_id);
        if (replay) {
          const prior = await repo.task(who.clientId, replay.task_id);
          assertHeld(prior, executorId, replay.id, now);
          if (prior.script && native.registration?.script_api !== scriptApi) throw conflict('当前执行器不支持中台脚本');
          const plan = taskOrchestration(prior.orchestration);
          if (prior.step_waits && native.registration?.step_waits !== true) throw conflict('当前会话不支持该领取的步骤等待');
          if (plan && !canRunOrchestration(prior.task_type_id, prior.task_type_version, plan, native.registration)) {
            throw conflict('当前会话不支持该领取的编排');
          }
          return { task: await this.claimValue(repo, prior, await repo.definition(prior.task_type_id, prior.task_type_version)) };
        }
        if (!await allowsNewClaim(repo, who.clientId, native.registration)) return { task: null };
      }
      const task = await repo.nextTask(who.clientId, executor, now, native?.mode, native?.registration, native?.availability,
        await this.prepareClaim(repo, who.clientId, now, native?.registration));
      if (!task) return { task: null };
      const type = await repo.definition(task.task_type_id, task.task_type_version);
      const claimId = id('evt'), attempt = task.attempt + 1;
      const lease = new Date(now.getTime() + timing.leaseMs).toISOString();
      const at = now.toISOString();
      const workflow_runs = this.runForClaim(task, type, executor, claimId, attempt, at);
      const patch = { executor_id: executorId, claim_id: claimId, attempt, lease_expires_at: lease, started_at: at,
        finished_at: null, wait_reason: null, error: null, result: null, workflow_runs, script: task.script ?? null };
      await transition(repo, task, 'running', 'worker', executorId, at, patch, null, claimId, native?.request_id);
      return { task: await this.claimValue(repo, { ...task, ...patch }, type) };
    });
  }
  session(who: WorkerIdentity, executor: string, taskId: string, claim: string, sessionId: string) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock();
      assertHeld(task, executor, claim, now);
      const runs = runsOf(task);
      const run = currentRun(runs, claim);
      if (!run) throw conflict('此任务没有可登记的执行会话');
      if (run.session_id === sessionId) return { session_id: sessionId };
      if (run.session_id || (task.attempt === 1 && task.resume_session_id && task.resume_session_id !== sessionId)) {
        throw conflict('会话与本次领取不匹配');
      }
      const active = await repo.activeExecutions(who.clientId, now.toISOString(), [executor]);
      if (active.some(row => row.id !== taskId && currentRun(runsOf(row), row.claim_id)?.session_id === sessionId)) {
        throw conflict('该会话正在执行另一条任务');
      }
      run.session_id = sessionId;
      await repo.updateTask(task, { workflow_runs: JSON.stringify(runs), updated_at: now.toISOString() });
      return { session_id: sessionId };
    });
  }
  private async ownedTask(repo: Repository, who: WorkerIdentity, executor: string, taskId: string) {
    await repo.activeClient(who.clientId);
    await repo.executor(who, executor);
    return repo.task(who.clientId, taskId);
  }
  heartbeat(who: WorkerIdentity, executor: string, taskId: string, claim: string) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock();
      assertHeld(task, executor, claim, now);
      const lease = new Date(Math.min(now.getTime() + timing.leaseMs, Date.parse(task.started_at!) + timing.maxRunMs)).toISOString();
      await repo.updateTask(task, { lease_expires_at: lease, updated_at: now.toISOString() });
      await repo.touchExecutor(executor, now.toISOString());
      return { lease_expires_at: lease, cancel_requested: false };
    });
  }
  addArtifact(who: WorkerIdentity, executor: string, taskId: string, claim: string, kind: ArtifactKind, key: string, path: string) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock();
      assertHeld(task, executor, claim, now);
      await repo.addArtifact(who.clientId, taskId, key, kind, path, now.toISOString());
      return { artifact_id: key };
    });
  }
  step(who: WorkerIdentity, executor: string, taskId: string, claim: string, update: StepUpdate) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock(), at = now.toISOString();
      assertHeld(task, executor, claim, now);
      const runs = runsOf(task);
      const run = currentRun(runs, claim);
      const type = await repo.definition(task.task_type_id, task.task_type_version);
      if (!run) throw conflict('此任务没有步骤可记录');
      if (update.workflow) {
        if (task.orchestration || type.workflow || !type.executor_configured || update.status !== 'running' || update.workflow[0]?.id !== update.step_id) {
          throw invalid('步骤清单只能与首次步骤一同声明');
        }
        const workflow = update.workflow.map(({ id, label, description }) => ({ id, label, description }));
        if (new Set(workflow.map(step => step.id)).size !== workflow.length) throw invalid('工作流步骤 ID 重复');
        if (run.workflow && JSON.stringify(run.workflow) !== JSON.stringify(workflow)) throw conflict('本次执行的步骤清单已锁定');
        run.workflow = workflow;
      }
      const workflow = run.workflow ?? type.workflow;
      if (!workflow) throw conflict('执行器需先声明本次工作流');
      const { step, changed } = applyStep(workflow, run, update, at);
      if (changed) await repo.updateTask(task, { workflow_runs: JSON.stringify(runs), updated_at: at });
      return { step };
    });
  }
  progress(who: WorkerIdentity, executor: string, taskId: string, claim: string, completedCount: number) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock();
      assertHeld(task, executor, claim, now);
      const runs = runsOf(task);
      const run = currentRun(runs, claim);
      if (run?.completed_count === undefined) throw conflict('本次执行不支持业务计量');
      if (completedCount > run.completed_count) {
        run.completed_count = completedCount;
        await repo.updateTask(task, { workflow_runs: JSON.stringify(runs), updated_at: now.toISOString() });
      }
      return { completed_count: run.completed_count };
    });
  }
  addStepArtifact(who: WorkerIdentity, executor: string, taskId: string, claim: string,
    stepId: string, uploadKey: string, key: string, path: string) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const now = this.clock(), at = now.toISOString();
      assertHeld(task, executor, claim, now);
      const runs = runsOf(task);
      const step = currentRun(runs, claim)?.steps.find(progress => progress.step_id === stepId);
      const existing = await repo.uploadedArtifact(who.clientId, taskId, claim, uploadKey);
      if (existing) {
        if (!step?.artifact_ids.includes(existing.id)) throw conflict('此上传键已用于其他步骤');
        return { artifact_id: existing.id };
      }
      if (step?.status !== 'running') throw conflict('只能为执行中的步骤添加证据');
      await repo.addArtifact(who.clientId, taskId, key, 'screenshot', path, at, { claim_id: claim, upload_key: uploadKey });
      step.artifact_ids.push(key);
      await repo.updateTask(task, { workflow_runs: JSON.stringify(runs), updated_at: at });
      return { artifact_id: key };
    });
  }
  private workflowComplete(task: TaskRow, type: Definition, result: unknown) {
    if (!type.workflow && !type.executor_configured) return true;
    const run = currentRun(runsOf(task), task.claim_id);
    const workflow = run?.workflow ?? type.workflow;
    const steps = run?.steps;
    if (!workflow || !steps || steps.length !== workflow.length || steps.some(step => step.status !== 'completed')) return false;
    if (type.completion_unit) {
      const count = result as { completed_count?: number; completed_unit?: string } | null;
      if (count?.completed_unit !== type.completion_unit || !Number.isSafeInteger(count.completed_count)
          || count.completed_count! < (run?.completed_count ?? 0)) return false;
    }
    if (type.id !== nativeTaskType) return true;
    const screenshot = (result as { screenshot_artifact_id: string }).screenshot_artifact_id;
    return steps.some(step => (task.orchestration || !type.workflow || step.step_id === 'return_evidence') && step.artifact_ids.includes(screenshot));
  }
  complete(who: WorkerIdentity, executor: string, taskId: string, claim: string, request: Completion) {
    return this.store.write(async repo => {
      const task = await this.ownedTask(repo, who, executor, taskId);
      const receipt = await repo.receipt(who.clientId, taskId, claim);
      if (receipt) {
        if (receipt.actor_type !== 'worker' || receipt.actor_id !== executor) throw conflict('此领取已结束');
        return { status: receipt.to_status };
      }
      const now = this.clock(), at = now.toISOString();
      assertHeld(task, executor, claim, now);
      if (request.outcome === 'waiting_human') {
        if (request.wait_reason === 'LOGIN_EXPIRED' && task.account_id) await repo.expireAccount(task.client_id, task.account_id, at);
        await transition(repo, task, 'waiting_human', 'worker', executor, at, { wait_reason: request.wait_reason }, request.wait_reason);
        return { status: 'waiting_human' };
      }
      let error: ExecutionError;
      if (request.outcome === 'succeeded') {
        const type = await repo.definition(task.task_type_id, task.task_type_version);
        if (request.result !== undefined && this.store.validators.get(type).output(request.result)
            && this.workflowComplete(task, type, request.result)) {
          await transition(repo, task, 'succeeded', 'worker', executor, at, { result: JSON.stringify(request.result), finished_at: at });
          return { status: 'succeeded' };
        }
        error = { code: 'OUTPUT_INVALID', message: '结果不符合任务输出结构', retryable: true };
      } else {
        error = request.error;
      }
      const failed = failurePatch(task, error, now);
      await transition(repo, task, failed.status, 'worker', executor, at, failed.fields, error.code);
      return { status: failed.status };
    });
  }
  operator(client: string, taskId: string, target: 'pending' | 'canceled', actor: 'entry' | 'human', actorId: string) {
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const task = await repo.task(client, taskId);
      const at = this.clock().toISOString();
      const fields: Partial<TaskRow> = target === 'canceled' ? { finished_at: at } : {
        attempt: task.status === 'failed' ? 0 : task.attempt, scheduled_at: at, wait_reason: null,
        finished_at: null, error: null, result: null };
      await transition(repo, task, target, actor, actorId, at, fields);
    });
  }
  async sweep() {
    const clients = await this.store.read(repo => repo.clientIds());
    for (const client of clients) {
      const now = this.clock();
      const due = await this.store.read(repo => repo.due(client, now.toISOString(), new Date(now.getTime() - timing.maxRunMs).toISOString()));
      for (const taskId of due) {
        await this.store.write(async repo => {
          const task = await repo.task(client, taskId);
          const instant = this.clock();
          const reason = expiration(task, instant);
          if (!reason) return;
          const failed = failurePatch(task, { code: reason, message: reason === 'TIMEOUT' ? '任务执行超时' : '任务锁已到期', retryable: true }, instant);
          await transition(repo, task, failed.status, 'system', 'scheduler', instant.toISOString(), failed.fields, reason);
        });
      }
    }
  }
}
