/* 诚猎通岗位上架 · 本机任务模块
 *
 * Beacon 的中台只定义「发布一个岗位」这件业务：目标单位、输入、结果和阶段名。
 * 这台机器负责的是：读本机批次配置，挑出下一个未确认的岗位，把单岗参数交给
 * runner/publish-job.js，并把脚本写进事件文件的真实阶段转成 beacon_step。
 *
 * 安全边界：
 *  - 未在本机显式设置 submit: true 时不驱动浏览器，直接转人工；
 *  - 批次、队列和事件文件都必须是本机绝对路径或工作区内的相对路径；
 *  - 只有平台明确回执（事件文件的 posted）且脚本报告 ok 才计 1 个岗位；
 *  - 风控、超时、结果不明确一律 waiting_human，由人在原 Profile 核对。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Completion } from '../../task-center/model.ts';
import { authFailure, executorFailure, lostLease } from './errors.ts';
import type { BeaconModule, ModuleRunContext, ReadyContext } from './registry.ts';

const workflow = [
  { id: 'prepare_batch', label: '核对批次与岗位', description: '读取本机批次配置，确认下一个未提交的岗位' },
  { id: 'publish_job', label: '填写并提交岗位', description: '打开猎聘通发布页，按队列字段填写并提交' },
  { id: 'confirm_receipt', label: '等待平台回执', description: '核对平台返回的提交成功回执' },
  { id: 'return_evidence', label: '留存回执证据', description: '保存本次提交的回执截图并记录完成量' },
] as const;
const stepIds = workflow.map(step => step.id).join(',');

/** The confirmed events: the job is submitted and the batch may advance. */
const confirmed = new Set(['posted', 'next', 'finished']);
const maxTimeoutMs = 30 * 60_000;
const pngLimit = 8 * 1024 * 1024;

export interface PostingConfig {
  /** Absolute workspace root that holds `runner/` and `data/`. */
  workspace: string;
  /** Absolute single-job queue file the script reads by index. */
  queueFile: string;
  /** Absolute batch file: journal, run key, total and position → index map. */
  batchFile: string;
  /** Absolute Ego CLI used to run the script, so no PATH lookup decides it. */
  command: string;
  /** Real submission requires an explicit local opt-in. */
  submit: boolean;
  timeoutMs: number;
  pollMs: number;
}

export interface PostingBatch {
  journal: string;
  runKey: string;
  total: number;
  /** Beacon position → zero-based queue index. */
  positions: Record<number, number>;
  completedBefore: number;
}

export interface PostingEvent {
  seq: number;
  runKey: string;
  position: number;
  event: string;
}

export interface QueueJob { id: string; title: string }

interface LastRun {
  ok?: boolean;
  code?: string;
  durationMs?: number;
  result?: {
    ok?: boolean;
    code?: string;
    error?: string;
    toast?: string;
    cfg?: { id?: string; title?: string };
    screenshots?: { post?: string; fail?: string; pre?: string };
  };
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function messageOf(error: unknown) {
  return String((error as Error)?.message ?? error);
}

function pathIn(workspace: string, value: string) {
  return isAbsolute(value) ? value : resolve(workspace, value);
}

/**
 * Validates the local `posting` configuration. A wrong path should fail plugin
 * load, not the first claim: the operator then sees the mistake immediately.
 */
export function readPostingConfig(value: unknown, egoCommand: string): PostingConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Beacon 上架任务配置必须是对象');
  const row = value as Record<string, unknown>;
  if (typeof row.workspace !== 'string' || !isAbsolute(row.workspace) || !row.workspace.trim())
    throw new Error('Beacon 上架任务的工作区必须是绝对路径');
  const workspace = row.workspace;
  const queueFile = typeof row.queueFile === 'string' && row.queueFile.trim()
    ? pathIn(workspace, row.queueFile.trim()) : join(workspace, 'data', 'tasks', 'publish-queue.json');
  const batchFile = typeof row.batchFile === 'string' && row.batchFile.trim()
    ? pathIn(workspace, row.batchFile.trim()) : join(workspace, '.dsh', 'beacon-posting', 'b2.json');
  if (!queueFile.endsWith('.json')) throw new Error('Beacon 上架任务的队列文件必须是 .json');
  if (!batchFile.endsWith('.json')) throw new Error('Beacon 上架任务的批次文件必须是 .json');
  const command = row.command === undefined ? egoCommand : row.command;
  if (typeof command !== 'string' || !isAbsolute(command)) throw new Error('Beacon 上架任务的 Ego 命令必须是绝对路径');
  const submit = row.submit ?? false;
  if (typeof submit !== 'boolean') throw new Error('Beacon 上架任务的 submit 必须是布尔值');
  const timeoutMs = row.timeoutMs ?? 900_000;
  if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 60_000 || (timeoutMs as number) > maxTimeoutMs)
    throw new Error('Beacon 上架任务的超时必须在 60 秒到 30 分钟之间');
  const pollMs = row.pollMs ?? 1_000;
  if (!Number.isSafeInteger(pollMs) || (pollMs as number) < 1 || (pollMs as number) > 10_000)
    throw new Error('Beacon 上架任务的轮询间隔必须是 1 到 10000 毫秒');
  return { workspace, queueFile, batchFile, command, submit, timeoutMs: timeoutMs as number, pollMs: pollMs as number };
}

/** Reads the local batch descriptor. It stays on this machine; Beacon never sees it. */
export async function readPostingBatch(file: string): Promise<PostingBatch> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error('无法读取 Beacon 上架批次配置：' + messageOf(error));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Beacon 上架批次配置必须是对象');
  const row = parsed as Record<string, unknown>;
  if (typeof row.journal !== 'string' || !isAbsolute(row.journal) || !row.journal.endsWith('.jsonl'))
    throw new Error('Beacon 上架批次的 journal 必须是绝对路径的 .jsonl');
  if (typeof row.runKey !== 'string' || !uuid.test(row.runKey)) throw new Error('Beacon 上架批次的 runKey 必须是 UUID');
  const total = row.total;
  if (!Number.isSafeInteger(total) || (total as number) < 1) throw new Error('Beacon 上架批次的总数无效');
  const completedBefore = row.completedBefore ?? 0;
  if (!Number.isSafeInteger(completedBefore) || (completedBefore as number) < 0 || (completedBefore as number) > (total as number))
    throw new Error('Beacon 上架批次的已完成数无效');
  const positions: Record<number, number> = {};
  if (row.positions === undefined) {
    for (let position = 1; position <= (total as number); position++) positions[position] = position - 1;
  } else {
    if (!row.positions || typeof row.positions !== 'object' || Array.isArray(row.positions))
      throw new Error('Beacon 上架批次的岗位表必须是对象');
    for (const [key, value] of Object.entries(row.positions as Record<string, unknown>)) {
      const position = Number(key);
      if (!Number.isSafeInteger(position) || position < 1 || !Number.isSafeInteger(value) || (value as number) < 0)
        throw new Error('Beacon 上架批次的岗位表无效');
      positions[position] = value as number;
    }
    if (!Object.keys(positions).length) throw new Error('Beacon 上架批次的岗位表为空');
  }
  return { journal: row.journal, runKey: row.runKey, total: total as number, positions, completedBefore: completedBefore as number };
}

/**
 * Reads the append-only script journal. A missing file is a fresh batch; a
 * malformed trailing line is the script mid-write and is skipped, not fatal.
 */
export async function readPostingEvents(file: string): Promise<PostingEvent[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows: PostingEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (!Number.isSafeInteger(row.seq) || !Number.isSafeInteger(row.position) || typeof row.event !== 'string') continue;
      rows.push({ seq: row.seq as number, runKey: typeof row.run_key === 'string' ? row.run_key : '',
        position: row.position as number, event: row.event });
    } catch { /* The last line may still be arriving. */ }
  }
  return rows;
}

/**
 * The first mapped position without a confirmed event in this batch.
 *
 * Positions at or below `completedBefore` were confirmed before this batch's
 * journal existed, so they are history: mapping them again would re-publish an
 * already posted job.
 */
export function nextPostingPosition(batch: PostingBatch, events: readonly PostingEvent[]): number | undefined {
  const done = new Set(events.filter(event => event.runKey === batch.runKey && confirmed.has(event.event))
    .map(event => event.position));
  return Object.keys(batch.positions).map(Number).sort((a, b) => a - b)
    .find(position => position > batch.completedBefore && !done.has(position));
}

/** The queue row the script will publish, used for logs and the final result. */
export async function readQueueJob(file: string, index: number): Promise<QueueJob> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error('无法读取发布队列：' + messageOf(error));
  }
  const jobs = (parsed as { jobs?: unknown })?.jobs;
  if (!Array.isArray(jobs) || !jobs[index] || typeof jobs[index] !== 'object')
    throw new Error('发布队列里没有第 ' + (index + 1) + ' 个岗位');
  const row = jobs[index] as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim() || typeof row.title !== 'string' || !row.title.trim())
    throw new Error('发布队列的岗位缺少 id 或标题');
  return { id: row.id, title: row.title };
}

const launchEnv = () => Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'XDG_RUNTIME_DIR']
  .map(name => [name, process.env[name]]));

async function statOrUndefined(file: string) {
  try {
    return await stat(file);
  } catch {
    return undefined;
  }
}

export interface PostingModuleOptions { config?: PostingConfig }

/**
 * One module for `liepin_job_post`. Without local configuration it still
 * registers, so the panel and Beacon show the task as not ready on this device.
 */
export function createPostingModule({ config }: PostingModuleOptions = {}): BeaconModule {
  return {
    id: 'liepin_job_post',
    versions: [1],
    session: {
      toolName: 'beacon_post_liepin_job',
      toolDescription: '执行本会话已经领取的诚猎通岗位上架。调用一次。',
      instruction: taskId => `执行已领取的 Beacon 任务 ${taskId}。立即调用 beacon_post_liepin_job 一次，`
        + '按工具返回的真实结果用中文简短汇报。',
      // One job takes 38–169 seconds on the platform plus navigation and evidence upload.
      timeoutMs: 900_000,
    },
    ready(version: number, context: ReadyContext) {
      // 未放行真实提交的设备不上报就绪：中台派不到本机，也就不会有人误点发布。
      return version === 1 && Boolean(config?.submit) && Boolean(context.defaultProfile || context.accounts.length);
    },
    run(context: ModuleRunContext) {
      if (!config) return Promise.resolve<Completion>({ outcome: 'waiting_human', wait_reason: 'POSTING_UNCONFIGURED' });
      return runPosting(context, config);
    },
  };
}

/** The wall-clock workflow the definition locks for version 1, for the local panel. */
export const postingWorkflow = workflow.map(({ id, label, description }) => ({ id, label, description }));
export const postingWorkflowIds = stepIds;

interface ChildRun {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  failedToStart: boolean;
  stdout: string;
  stderr: string;
}

async function readLastRun(file: string, before: Awaited<ReturnType<typeof statOrUndefined>>): Promise<LastRun | undefined> {
  const after = await statOrUndefined(file);
  if (!after || !after.isFile()) return undefined;
  // An unchanged file belongs to an earlier run; never attribute it to this claim.
  if (before && before.mtimeMs === after.mtimeMs && before.size === after.size) return undefined;
  try {
    return JSON.parse(await readFile(file, 'utf8')) as LastRun;
  } catch {
    return undefined;
  }
}

function tail(text: string, max = 200) {
  const line = text.split(/\r?\n/).filter(Boolean).at(-1) ?? '';
  return line.slice(0, max);
}

export async function runPosting({ task, center, signal }: ModuleRunContext, config: PostingConfig): Promise<Completion> {
  if (!config.submit) return { outcome: 'waiting_human', wait_reason: 'POSTING_NOT_ARMED' };
  const taskId = task.id;

  let current: string | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let position = 0;
  let job: QueueJob | undefined;

  const begin = async (step_id: string, summary: string) => {
    signal.throwIfAborted();
    await center.step(task, { step_id, status: 'running', summary }, signal);
    current = step_id;
    signal.throwIfAborted();
  };
  const end = async (status: 'completed' | 'failed' | 'waiting_human', summary: string) => {
    if (!current) return;
    signal.throwIfAborted();
    await center.step(task, { step_id: current, status, summary }, signal);
    current = undefined;
  };
  const fail = async (error: Completion & { outcome: 'failed' }) => {
    await end('failed', error.error.message).catch(() => { });
    return error;
  };

  try {
    await begin('prepare_batch', '正在核对本机批次与下一个岗位');
    const batch = await readPostingBatch(config.batchFile);
    const events = await readPostingEvents(batch.journal);
    const next = nextPostingPosition(batch, events);
    if (next === undefined) {
      await end('failed', '批次内没有可继续的岗位');
      return { outcome: 'waiting_human', wait_reason: 'BATCH_COMPLETE' };
    }
    position = next;
    const index = batch.positions[position]!;
    job = await readQueueJob(config.queueFile, index);
    const spec = {
      dryRun: false,
      queueFile: config.queueFile,
      index,
      beacon: { journal: batch.journal, runKey: batch.runKey, position, total: batch.total },
    };
    await mkdir(join(config.workspace, 'data', 'tasks'), { recursive: true });
    await writeFile(join(config.workspace, 'data', 'tasks', 'publish.json'), JSON.stringify(spec, null, 2) + '\n', 'utf8');
    const script = await readFile(join(config.workspace, 'runner', 'publish-job.js'), 'utf8');
    const lastRunFile = join(config.workspace, 'data', 'runs', 'publish-last.json');
    const before = await statOrUndefined(lastRunFile);
    const seen = new Set(events.map(event => event.seq));
    await end('completed', '已核对第 ' + position + ' 个岗位：' + job.title);

    await begin('publish_job', '正在填写并提交岗位');
    let finish!: (run: ChildRun) => void;
    const done = new Promise<ChildRun>(resolveRun => { finish = resolveRun; });
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const settle = (run: Omit<ChildRun, 'stdout' | 'stderr'>) => {
      if (settled) return;
      settled = true;
      finish({ ...run, stdout, stderr });
    };
    const cap = (current: string, chunk: Buffer) => (current + chunk.toString('utf8')).slice(-4096);
    const kill = () => {
      try { child?.kill('SIGTERM'); } catch { /* Already gone. */ }
      const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* Already gone. */ } }, 5_000);
      timer.unref();
    };
    const abort = () => { kill(); };
    child = spawn(config.command, ['nodejs'], { cwd: config.workspace, env: launchEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => { stdout = cap(stdout, chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = cap(stderr, chunk); });
    child.on('error', error => { stderr = cap(stderr, Buffer.from(messageOf(error))); settle({ code: null, timedOut: false, aborted: signal.aborted, failedToStart: true }); });
    child.on('close', code => settle({ code, timedOut, aborted: signal.aborted, failedToStart: false }));
    const timer = setTimeout(() => { timedOut = true; kill(); }, config.timeoutMs);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try { child.stdin.end(script); } catch { /* The child already exited. */ }

    let outcome: Completion | undefined;
    let scanning = true;
    const wake = new AbortController();
    const watcher = (async () => {
      while (scanning) {
        await delay(config.pollMs, undefined, { signal: wake.signal }).catch(() => { });
        if (!scanning) break;
        const rows = await readPostingEvents(batch.journal).catch(() => []);
        for (const row of rows) {
          if (seen.has(row.seq) || row.position !== position) continue;
          seen.add(row.seq);
          if (outcome) continue;
          if (row.event === 'confirming' && current === 'publish_job') {
            await end('completed', '已点击发布，开始等待平台回执').catch(() => { });
            await begin('confirm_receipt', '正在等待平台回执').catch(() => { });
          } else if (row.event === 'posted') {
            if (current === 'publish_job') await end('completed', '已提交岗位').catch(() => { });
            if (current === 'confirm_receipt') await end('completed', '平台已确认职位提交').catch(() => { });
          } else if (row.event === 'risk_control') {
            outcome = { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' };
            await end('waiting_human', '页面出现安全验证或账号行为异常').catch(() => { });
            scanning = false;
            kill();
          } else if (row.event === 'failed' || row.event === 'waiting_human') {
            await end('failed', '本次执行没有产生提交回执').catch(() => { });
          }
        }
      }
    })();

    const run = await done;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    scanning = false;
    wake.abort();
    await watcher;
    signal.throwIfAborted();
    if (outcome) return outcome;

    const last = await readLastRun(lastRunFile, before);
    if (!last) {
      const reason = run.failedToStart ? '无法启动 Ego 浏览器' : run.timedOut ? '发布脚本超过本机时限'
        : '发布脚本没有写出执行结果（退出码 ' + String(run.code) + '）';
      const detail = tail(stdout) || tail(stderr);
      const code = /config-missing/.test(detail) ? 'CONFIG_MISSING' : 'EXECUTOR_ERROR';
      return fail({ outcome: 'failed', error: { code, message: reason, retryable: !run.timedOut } });
    }

    if (last.ok === true) {
      if (current === 'publish_job') await end('completed', '脚本报告岗位已提交');
      if (current === 'confirm_receipt') await end('completed', '平台已确认职位提交');
      await center.progress(task, 1, signal);
      await begin('return_evidence', '正在留存提交回执');
      const artifact = await uploadEvidence(center, task, signal, last.result?.screenshots?.post ?? last.result?.screenshots?.pre);
      await end('completed', artifact ? '提交回执截图已上传' : '平台回执已记录，未取得截图');
      return { outcome: 'succeeded', result: {
        posted: true,
        position,
        job_id: last.result?.cfg?.id ?? job!.id,
        ...(artifact ? { screenshot_artifact_id: artifact } : {}),
        completed_count: 1,
        completed_unit: '个岗位',
      } };
    }

    if (last.code === 'BLOCKED') {
      await end('waiting_human', '页面出现安全验证或账号行为异常');
      return { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' };
    }
    if (last.code === 'REFUSED') {
      return fail({ outcome: 'failed', error: { code: 'REFUSED', message: '岗位信息未通过脱敏核对', retryable: false } });
    }
    if (last.code === 'DRY') {
      return fail({ outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '本次只做了试运行，没有提交岗位', retryable: false } });
    }
    // A toast means the click may have reached the platform: verify before retrying.
    if (last.result?.toast) {
      await end('waiting_human', '提交结果不明确，需人工只读核对');
      return { outcome: 'waiting_human', wait_reason: 'SUBMIT_UNCERTAIN' };
    }
    return fail({ outcome: 'failed', error: { code: 'EXECUTOR_ERROR',
      message: '岗位发布未成功（' + String(last.code ?? 'FAILED') + '）', retryable: true } });
  } catch (error) {
    if (signal.aborted || lostLease(error) || authFailure(error)) throw error;
    try { child?.kill('SIGKILL'); } catch { /* Already gone. */ }
    if (current) await end('failed', '本次上架遇到本机执行异常').catch(() => { });
    return executorFailure('本次诚猎通岗位上架遇到本机执行异常（任务 ' + taskId + '）');
  }
}

async function uploadEvidence(center: ModuleRunContext['center'], task: ModuleRunContext['task'],
  signal: AbortSignal, file: string | undefined) {
  if (!file) return undefined;
  try {
    const bytes = await readFile(file);
    if (!bytes.length || bytes.length > pngLimit) return undefined;
    return await center.artifact(task, 'return_evidence', bytes, signal);
  } catch {
    return undefined;
  }
}