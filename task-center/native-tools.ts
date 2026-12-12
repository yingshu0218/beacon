import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import type { WorkerIdentity } from './config.ts';
import { ApiError, id, invalid, updateStates, stepStatuses, observedActionIds, observedActionStates, type ClaimMode, type Completion, type NativeAvailability, type NativePresence,
  type NativeRegistration, type StepUpdate } from './model.ts';
import type { TaskService } from './service.ts';
import type { PostingProgress } from './native-observation.d.ts';
import { calculatePostingTiming } from './posting-timing.ts';
import { actionId, taskId } from './contracts.ts';

const pngLimit = 8 * 1024 * 1024;
const encodedLimit = Math.ceil(pngLimit / 3) * 4;
export const nativeMcpBodyLimit = encodedLimit + 8192;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const string = { type: 'string', minLength: 1, maxLength: 200 };
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$' };
const owner = { task_id: string, claim_id: string };
const accounts = { type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^acc_[0-7][0-9A-HJKMNP-TV-Z]{25}$' } };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
const descriptions = {
  beacon_sync_status: '核对本机已登记的模板与当前脚本兼容性，不返回脚本正文。',
  beacon_account_list: '列出分配给本机的小红书账号。',
  beacon_register: '登记本机 Beacon 插件版本及支持的任务能力。',
  beacon_presence: '上报浏览器和普通 DSH 会话的状态汇总。',
  beacon_claim: '为本机原子领取下一条 Beacon 任务。',
  beacon_list_assigned_tasks: '读取中台指派给本机的执行单和确认状态。',
  beacon_dispatch_task: '发起一张已指派给本机的具体执行单，保留已有计划时间。',
  beacon_session: '为本次领取登记独立的 DSH 会话。',
  beacon_heartbeat: '为本次领取续租并检查执行权。',
  beacon_step: '记录已领取任务的真实工作流进展。',
  beacon_progress: '上报本次领取累计完成的业务数量。',
  beacon_artifact: '为当前执行步骤上传 PNG 截图。',
  beacon_complete: '按本次领取回写结构化结果或人工处理原因。',
  beacon_content_list: '列出中台已下发本机的运营数据名称、版本与摘要。',
  beacon_content_get: '读取一项运营数据的最新内容。',
  beacon_script_get: '读取本次领取锁定的执行脚本源码。',
};
type Tool = keyof typeof descriptions;
type Owner = { task_id: string; claim_id: string };
const executionError = object({ code: string, message: { type: 'string', maxLength: 800 }, retryable: { type: 'boolean' } });
const observedActionStatus = { enum: observedActionStates };
const observedAction = object({ status: observedActionStatus, duration_ms: { type: 'integer', minimum: 0, maximum: 86_400_000 } }, ['status']);
const observedRun = object({ run_id: { type: 'string', pattern: '^[0-9a-f]{24}$' }, status: observedActionStatus,
  steps: { ...object(Object.fromEntries(observedActionIds.map(id => [id, observedAction])), []), minProperties: 1 } });
const positiveInt = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const isoTimestamp = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' };
const posting = object({ phase: { enum: ['prepare', 'browser', 'posted'] },
  state: { enum: ['running', 'waiting_human', 'failed', 'stopped', 'completed'] },
  job: object({ position: positiveInt, completed: { ...positiveInt, minimum: 0 }, total: positiveInt }, ['position', 'completed']),
  decision: { enum: ['done', 'next'] },
  timeline: { type: 'array', minItems: 1, maxItems: 64, items: object({ node: { enum: ['prepare', 'browser', 'posted', 'risk', 'next', 'done'] },
    started_at: isoTimestamp, finished_at: isoTimestamp, after: { const: 'posted' } }, ['node', 'started_at']) },
}, ['phase', 'state']);

function validPosting({ phase, state, job, decision }: PostingProgress) {
  const posted = phase === 'posted' && state === 'completed';
  if (state === 'completed' && !posted) return false;
  if (!job) return (phase === 'browser' || posted) && decision === undefined;
  return job.completed === job.position - (posted ? 0 : 1) && (job.total === undefined || job.position <= job.total)
    && (decision === undefined || (posted && (job.total === undefined || (decision === 'done') === (job.position === job.total))));
}
const schemas = {
  beacon_sync_status: object({}),
  beacon_account_list: object({}),
  beacon_register: { ...object({ plugin_version: { type: 'string', pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$', maxLength: 80 },
    supported_task_types: { type: 'array', maxItems: 100, items: object({ id: { type: 'string', pattern: '^[a-zA-Z0-9_-]+$', maxLength: 200 },
      version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, ready: { type: 'boolean' },
      workflow_actions: { type: 'array', uniqueItems: true, minItems: 1, maxItems: 50, items: actionId },
    }, ['id', 'version', 'ready']) },
    plugin_id: { const: 'beacon.dsh' }, protocol_version: { const: 1 },
    max_concurrency: { anyOf: [{ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' }] }, account_ids: accounts,
    step_waits: { const: true },
    platform: { enum: ['any', 'darwin', 'win32', 'linux'] },
    arch: { type: 'string', minLength: 1, maxLength: 40 },
    script_api: { type: 'integer', minimum: 1, maximum: 100 },
  }, ['plugin_version', 'supported_task_types']),
    dependencies: { plugin_id: ['protocol_version'], protocol_version: ['plugin_id', 'max_concurrency', 'account_ids'],
      max_concurrency: ['protocol_version'], account_ids: ['protocol_version'], step_waits: ['protocol_version'] } },
  beacon_presence: object({ browser: { enum: ['ready', 'offline', 'unconfigured'] },
    ordinary_running: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    maintenance: object({
      update: { enum: updateStates }, paused: { type: 'boolean' },
      target: { type: 'string', pattern: '^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}$' },
      sync: { enum: ['unknown', 'syncing', 'ok', 'partial', 'failed'] },
      latency_ms: { type: 'integer', minimum: 0, maximum: 600000 },
    }, ['update', 'paused', 'sync']),
    observed_session: object({ title: { type: 'string', minLength: 1, maxLength: 120 }, status: { enum: ['running', 'idle'] }, historical_steps: { const: true },
      steps: { type: 'array', maxItems: 20, items: object({ summary: { type: 'string', minLength: 1, maxLength: 140 },
        status: { enum: ['pending', 'in_progress', 'completed'] } }) },
      action_runs: { type: 'array', minItems: 1, maxItems: 12, items: observedRun }, posting,
      posting_history: { type: 'array', maxItems: 12, items: posting } }, ['title', 'status', 'steps']),
  }, ['browser', 'ordinary_running']),
  beacon_claim: object({ mode: { enum: ['automatic', 'manual'] }, request_id: uuid,
    available_account_ids: accounts, allow_unbound: { type: 'boolean' } }, ['mode', 'request_id']),
  beacon_list_assigned_tasks: object({ task_id: taskId, before: taskId, limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
  beacon_dispatch_task: object({ task_id: taskId }),
  beacon_session: object({ ...owner, session_id: { type: 'string', pattern: '^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$' } }),
  beacon_heartbeat: object(owner),
  beacon_step: object({ ...owner, step_id: string, status: { enum: stepStatuses }, summary: { type: 'string', maxLength: 800 },
    workflow: { type: 'array', minItems: 1, maxItems: 30, items: object({ id: string, label: string,
      description: { type: 'string', maxLength: 400 } }) } },
    [...Object.keys(owner), 'step_id', 'status']),
  beacon_progress: object({ ...owner, completed_count: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
  beacon_artifact: object({ ...owner, step_id: string, upload_key: uuid,
    png_base64: { type: 'string', minLength: 12, maxLength: encodedLimit } }),
  beacon_content_list: object({}),
  beacon_content_get: object({ name: { enum: ['chat.jobs', 'chat.reply-templates', 'screening.job-companies'] } }),
  beacon_script_get: object(owner),
  beacon_complete: { ...object({ ...owner, outcome: { enum: ['succeeded', 'failed', 'waiting_human'] },
    result: {}, error: { anyOf: [executionError, { type: 'null' }] }, wait_reason: { anyOf: [string, { type: 'null' }] } },
    [...Object.keys(owner), 'outcome']),
  allOf: [
    { if: { properties: { outcome: { const: 'failed' } } }, then: { required: ['error'], properties: { error: executionError } } },
    { if: { properties: { outcome: { const: 'waiting_human' } } }, then: { required: ['wait_reason'], properties: { wait_reason: string } } },
  ] },
} satisfies Record<Tool, object>;
const ajv = new Ajv({ strictRequired: false });
const validators = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, ajv.compile(schema)]));

export const nativeTools = (Object.keys(descriptions) as Tool[]).map(name =>
  ({ name, description: descriptions[name], inputSchema: schemas[name] }));

export function isNativeTool(name: string): name is Tool { return Object.hasOwn(schemas, name); }

export function toolValue(value: Record<string, unknown>, isError?: true) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value, ...(isError ? { isError } : {}) };
}

export async function callNativeTool(service: TaskService, artifactDir: string, who: WorkerIdentity, executor: string,
  name: Tool, args: Record<string, unknown>, session: { nativeRegistration?: NativeRegistration; reportPresence(value: NativePresence): void },
  notifyQueue: () => void) {
  try {
    if (!validators[name]!(args)) throw invalid('Beacon 工具参数不合法');
    if (name === 'beacon_register') {
      const registration = args as unknown as NativeRegistration;
      const reply = await service.registerNative(who, executor, registration);
      session.nativeRegistration = registration;
      return toolValue(reply);
    }
    if (name === 'beacon_sync_status') {
      if (!session.nativeRegistration) throw invalid('请先登记本机能力');
      return toolValue(await service.syncStatus(who, executor, session.nativeRegistration));
    }
    if (name === 'beacon_account_list') return toolValue(await service.assignedAccounts(who, executor));
    if (name === 'beacon_content_list') {
      return toolValue(await service.listContents(who.clientId));
    }
    if (name === 'beacon_content_get') {
      return toolValue(await service.getContent(who.clientId, args.name as never));
    }
    if (name === 'beacon_script_get') {
      const { task_id, claim_id } = args as Owner;
      return toolValue(await service.scriptForClaim(who, executor, task_id, claim_id));
    }
    if (name === 'beacon_presence') {
      if (session.nativeRegistration?.protocol_version !== 1) throw invalid('请先登记并发执行协议');
      const presence = args as unknown as NativePresence;
      const observation = presence.observed_session;
      if (observation?.posting) {
        const posting = validPosting(observation.posting) && calculatePostingTiming(observation.posting);
        if (!posting) throw invalid('上架阶段、岗位进度或时间区间不合法');
        observation.posting = posting;
      }
      if (observation?.posting_history) {
        const history = observation.posting_history.map(run => run.decision && run.job && validPosting(run) && calculatePostingTiming(run));
        if (history.some(run => !run)) throw invalid('上架历史进度不合法');
        observation.posting_history = history as PostingProgress[];
      }
      session.reportPresence(presence);
      return toolValue({ accepted: true });
    }
    if (name === 'beacon_claim') {
      const { mode, request_id, available_account_ids, allow_unbound } = args as {
        mode: ClaimMode; request_id: string; available_account_ids?: string[]; allow_unbound?: boolean;
      };
      const availability = available_account_ids && allow_unbound !== undefined ? { available_account_ids, allow_unbound } satisfies NativeAvailability : undefined;
      if (session.nativeRegistration?.protocol_version === 1 && !availability) throw invalid('请报告本地可用账号资源');
      return toolValue(await service.claim(who, executor, { mode, request_id, registration: session.nativeRegistration, availability }));
    }
    const { task_id, claim_id } = args as Owner;
    switch (name) {
      case 'beacon_list_assigned_tasks':
        return toolValue(await service.assignedExecutions(who, executor, (args.limit as number | undefined) ?? 50,
          args.before as string | undefined, args.task_id as string | undefined));
      case 'beacon_dispatch_task': {
        const { target: _target, changed, ...receipt } = await service.dispatch(who.clientId, task_id, { who, executor });
        if (changed) notifyQueue();
        return toolValue(receipt);
      }
      case 'beacon_session':
        return toolValue(await service.session(who, executor, task_id, claim_id, args.session_id as string));
      case 'beacon_heartbeat': return toolValue(await service.heartbeat(who, executor, task_id, claim_id));
      case 'beacon_step': return toolValue(await service.step(who, executor, task_id, claim_id, args as unknown as StepUpdate));
      case 'beacon_progress': return toolValue(await service.progress(who, executor, task_id, claim_id, args.completed_count as number));
      case 'beacon_complete': return toolValue(await service.complete(who, executor, task_id, claim_id, args as unknown as Completion));
      case 'beacon_artifact': {
        const { png_base64, step_id, upload_key } = args as { png_base64: string; step_id: string; upload_key: string };
        const png = Buffer.from(png_base64, 'base64');
        if (png.length > pngLimit || !png.subarray(0, pngSignature.length).equals(pngSignature) || png.toString('base64') !== png_base64) {
          throw invalid('证据必须是 8 MiB 以内的 PNG 截图');
        }
        const key = id('art'), file = key + '.png';
        const path = join(artifactDir, file);
        let kept = false;
        try {
          await writeFile(path, png, { flag: 'wx', mode: 0o600 });
          const result = await service.addStepArtifact(who, executor, task_id, claim_id, step_id, upload_key, key, file);
          kept = result.artifact_id === key;
          return toolValue(result);
        } finally {
          if (!kept) await rm(path, { force: true });
        }
      }
    }
  } catch (error) {
    const value = error instanceof ApiError ? { status: error.statusCode, code: error.code, message: error.message }
      : { status: 500, code: 'INTERNAL_ERROR', message: '任务中心处理请求失败' };
    return toolValue({ error: value }, true);
  }
}
