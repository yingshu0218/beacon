import { createHash } from 'node:crypto';
import { loadClaimScript } from './script-delivery.ts';
import type { Claim, ProjectMaterials } from '../../task-center/model.ts';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Completion } from '../../task-center/model.ts';
import { egoLaunchEnv } from './ego.ts';
import type { BeaconModule, ModuleRunContext, ReadyContext } from './registry.ts';

const pluginDirectory = dirname(fileURLToPath(import.meta.url));
const phases = ['check', 'search', 'open_note', 'read_comments', 'reply_comment', 'finish'];
const digest = (id: string) => createHash('sha256').update(id).digest('hex');
interface Session {
  script: string;
  phase: number;
  completed: number;
  prepared: number;
  checked: boolean;
  searched: boolean;
  opened: boolean;
  read: boolean;
  skipped: boolean;
}

export const XHS_OPS = [
  'check', 'open', 'reload', 'recover', 'search', 'list_notes', 'open_note',
  'read_note', 'read_comments', 'expand_replies', 'reply_comment', 'cancel_reply',
  'scroll', 'screenshot', 'finish',
] as const;

const opSet = new Set<string>(XHS_OPS);

export interface XiaohongshuConfig {
  /** 运行时产物目录（截图等）；默认 ~/.dsh/beacon/xhs */
  workspace?: string;
  /** 插件状态目录；默认 ~/.dsh/beacon */
  stateDirectory?: string;
  /** 单次 op 的进程超时；默认 120 秒 */
  timeoutMs?: number;
  /** 只有 true 才真正点发送；默认 false，只做 dry-run */
  armed?: boolean;
}

export function defaultXiaohongshuWorkspace() {
  return join(homedir(), '.dsh', 'beacon', 'xhs');
}

/** 把包内脚本的占位符换成这台机器的真实路径；工作区只放产物，代码随插件走。 */
export function renderXhsScript(template: string, target: {
  workspace: string;
  stateDirectory: string;
  op: unknown;
  scriptsDirectory?: string;
}) {
  const scripts = target.scriptsDirectory ?? join(pluginDirectory, 'vendor');
  return template
    .replaceAll('"__BEACON_WORKSPACE__"', () => JSON.stringify(target.workspace))
    .replaceAll('"__BEACON_STATE__"', () => JSON.stringify(target.stateDirectory))
    .replaceAll('__BEACON_SCRIPTS_URL__', () => pathToFileURL(scripts).href)
    .replaceAll('__BEACON_OP__', () => JSON.stringify(target.op ?? null));
}

function messageOf(error: unknown) {
  return String((error as Error)?.message ?? error);
}

function lastJson(text: string) {
  const rows = String(text).split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (!rows[i]!.startsWith('{')) continue;
    try {
      return JSON.parse(rows[i]!) as Record<string, unknown>;
    } catch { /* 继续往前找 */ }
  }
  return null;
}

interface FlowRun {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  failedToStart: boolean;
  stdout: string;
  stderr: string;
}

export function createXiaohongshuModule({ config, command, allowed }: {
  allowed?: (accountId: string) => boolean;
  config?: XiaohongshuConfig;
  command?: string;
} = {}): BeaconModule {
  const stateDirectory = config?.stateDirectory ?? join(homedir(), '.dsh', 'beacon');
  const workspace = config?.workspace ?? defaultXiaohongshuWorkspace();
  const sessions = new WeakMap<Claim, Session>();
  const timeoutMs = Math.max(30_000, Math.min(Number(config?.timeoutMs) || 120_000, 900_000));
  const armed = config?.armed === true;
  const inflight = new Set<string>();

  function runFlow(payload: Record<string, unknown>, signal: AbortSignal, template: string, workspace: string, stateDirectory: string): Promise<FlowRun> {
    return new Promise((resolve) => {

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(command!, ['nodejs'], { cwd: workspace, env: egoLaunchEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ code: null, timedOut: false, aborted: false, failedToStart: true, stdout: '', stderr: messageOf(error) });
        return;
      }

      let settled = false;
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const finish = (run: Omit<FlowRun, 'stdout' | 'stderr'>) => {
        if (settled) return;
        settled = true;
        resolve({ ...run, stdout, stderr });
      };
      const cap = (current: string, chunk: Buffer) => (current + chunk.toString('utf8')).slice(-32_768);
      child.stdout.on('data', (chunk: Buffer) => { stdout = cap(stdout, chunk); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = cap(stderr, chunk); });
      child.stdin.on('error', () => { /* close reports the process failure */ });
      child.on('error', (error) => {
        stderr = cap(stderr, Buffer.from(messageOf(error)));
        finish({ code: null, timedOut: false, aborted: false, failedToStart: true });
      });
      child.on('close', (code) => finish({ code, timedOut, aborted: signal.aborted, failedToStart: false }));

      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
        // 不等 close：ego 可能拉起子进程，stdout 不关会一直挂到子进程退出
        finish({ code: null, timedOut: true, aborted: false, failedToStart: false });
        const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 5_000);
        kill.unref();
      }, timeoutMs);
      timer.unref();
      signal.addEventListener('abort', () => {
        try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
        finish({ code: null, timedOut: false, aborted: true, failedToStart: false });
      }, { once: true });

      child.stdin.end(renderXhsScript(template, { workspace, stateDirectory, op: payload }));
    });
  }

  async function execute({ task, signal, args, local, profiles, center }: ModuleRunContext): Promise<Completion> {
    if (!command) {
      return { outcome: 'failed', error: { code: 'BROWSER_UNAVAILABLE', message: '本机未配置 Ego 浏览器', retryable: false } };
    }
    signal.throwIfAborted();
    const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const op = String(input.op ?? '');
    if (!opSet.has(op)) {
      return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '未知的小红书动作：' + op, retryable: false } };
    }

    const accountId = task.account?.id;
    if (!accountId || (allowed && !allowed(accountId)) || !local || !profiles.includes(local.profile)) {
      return { outcome: 'waiting_human', wait_reason: 'BROWSER_UNAVAILABLE' };
    }
    const { materials, objective, goal } = task.params as { materials: ProjectMaterials; objective: string; goal: { target_count: number } };
    if (!task.project_id || !materials?.references.length || !materials.keywords.length || !materials.talk_tracks.length) {
      return { outcome: 'waiting_human', wait_reason: 'PROJECT_MATERIALS_REQUIRED' };
    }
    const reject = (code: string): Completion => ({ outcome: 'succeeded', result: { ok: false, code } });
    let session = sessions.get(task);
    if (!session) {
      if (op !== 'check') return reject('checkRequired');
      const script = await loadClaimScript(center, task, signal);
      if (!script) return { outcome: 'waiting_human', wait_reason: 'SCRIPT_UNAVAILABLE' };
      session = { script, phase: -1, completed: 0, prepared: 0, checked: false, searched: false, opened: false, read: false, skipped: false };
      sessions.set(task, session);
    }
    if (op !== 'check' && !session.checked) return reject('checkRequired');
    if (op === 'search' && !materials.keywords.includes(String(input.keyword))) return reject('keywordOutsideProject');
    if (op === 'open_note' && !session.searched) return reject('searchRequired');
    if (op === 'read_comments' && !session.opened) return reject('openNoteRequired');
    if (op === 'reply_comment') {
      if (!session.read) return reject('readCommentsRequired');
      if (typeof input.text !== 'string' || !materials.talk_tracks.includes(input.text)) return reject('replyOutsideProject');
      if (session.completed + session.prepared >= goal.target_count) return reject('targetReached');
    }
    const accountKey = digest(accountId);
    const claimKey = digest(task.claim_id);
    const runDirectory = join(workspace, accountKey, claimKey);
    await mkdir(runDirectory, { recursive: true });
    const payload: Record<string, unknown> = {
      op, accountId, profileId: local.profile, spaceName: 'Beacon XHS ' + claimKey,
      ledgerFile: join(stateDirectory, 'ledger', 'xiaohongshu', accountKey + '.json'),
      stopFile: join(stateDirectory, 'xhs', 'STOP'),
    };
    for (const key of ['url','keyword','tab','max','href','comment_id','nickname','text','attempts','by','steps','fullPage']) {
      if (input[key] !== undefined) payload[key] = input[key];
    }
    if (op === 'reply_comment') payload.armed = armed;
    if (op === 'screenshot') payload.path = join(runDirectory, 'shot-' + Date.now() + '.png');
    if (op === 'finish') payload.op = 'end';

    const target = phases.indexOf(op);
    while (session.phase < target) {
      if (session.phase >= 0) {
        const skipped = session.phase === 4 && !session.completed && !session.prepared;
        await center.step(task, { step_id: phases[session.phase]!, status: 'completed',
          summary: session.skipped ? '无适用目标，跳过' : skipped ? '没有确认的回复' : '阶段结束' }, signal);
      }
      session.phase++;
      session.skipped = session.phase < target;
      await center.step(task, { step_id: phases[session.phase]!, status: 'running',
        summary: session.phase < target ? '无适用目标，跳过' : '执行中' }, signal);
    }
    const run = await runFlow(payload, signal, session.script, runDirectory, join(stateDirectory, 'runs', accountKey, claimKey));
    signal.throwIfAborted();
    const parsed = lastJson(run.stdout);
    if (!parsed || run.timedOut || run.code !== 0) {
      if (op === 'reply_comment' && armed) return { outcome: 'waiting_human', wait_reason: 'SUBMIT_NOT_CONFIRMED' };
      return { outcome: 'failed', error: { code: run.timedOut ? 'TIMEOUT' : 'EXECUTOR_ERROR',
        message: '小红书动作未正常返回', retryable: false } };
    }
    if (op === 'finish') {
      if (!parsed.ok) return { outcome: 'waiting_human', wait_reason: 'SPACE_UNAVAILABLE' };
      await center.step(task, { step_id: 'finish', status: 'completed',
        summary: armed ? '确认发布 ' + session.completed + ' 条' : '仅预演，未发布' }, signal);
      return { outcome: 'succeeded', result: { completed_count: session.completed, completed_unit: '条评论', dry_run: !armed } };
    }
    const code = String(parsed.code ?? '');
    if (code === 'loginRequired') return { outcome: 'waiting_human', wait_reason: 'LOGIN_EXPIRED' };
    if (code === 'submitUnconfirmed') return { outcome: 'waiting_human', wait_reason: 'SUBMIT_NOT_CONFIRMED' };
    if (code === 'stopped') return { outcome: 'waiting_human', wait_reason: 'STOPPED' };
    if (code === 'budgetExceeded') return { outcome: 'waiting_human', wait_reason: 'BUDGET_EXCEEDED' };
    if (code === 'opsLimit') return { outcome: 'waiting_human', wait_reason: 'OPS_LIMIT' };
    if (code === 'writesLimit') return { outcome: 'waiting_human', wait_reason: 'WRITES_LIMIT' };
    if (code === 'consecutiveFailures') return { outcome: 'waiting_human', wait_reason: 'CONSECUTIVE_FAILURES' };
    if (code === 'blocked' || code === 'spaceUnavailable') return { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' };

    const ok = parsed.ok === true && !parsed.skipped;
    if (op === 'check') {
      session.checked = ok;
      if (!ok) return { outcome: 'waiting_human', wait_reason: 'SITE_CHANGED' };
      return { outcome: 'succeeded', result: { ...parsed, materials, objective, goal, dry_run: !armed } };
    }
    if (op === 'search' || op === 'open') { session.searched = op === 'search' && ok; session.opened = false; session.read = false; }
    if (op === 'open_note') { session.opened = ok; session.read = false; }
    if (op === 'read_comments') session.read = ok;
    if (op === 'reply_comment' && ok) {
      if (armed && parsed.posted === true) {
        session.completed++;
        await center.progress(task, session.completed, signal);
      } else if (!armed && code === 'dryRun') session.prepared++;
    }
    return { outcome: 'succeeded', result: parsed };
  }

  return {
    id: 'xiaohongshu_leads',
    versions: [2],
    session: {
      toolName: 'beacon_xhs',
      toolDescription: '执行小红书评论获客的一个动作：check/open/search/list_notes/open_note/read_note/read_comments/expand_replies/reply_comment/cancel_reply/scroll/screenshot/recover/finish。每次只做一个 op。',
      repeatable: true,
      finalOp: 'finish',
      timeoutMs: 3 * 60_000,
      parameters: {
        type: 'object',
        required: ['op'],
        additionalProperties: false,
        properties: {
          op: { type: 'string', enum: [...XHS_OPS] },
          url: { type: 'string' },
          keyword: { type: 'string' },
          tab: { type: 'string', enum: ['all', 'image', 'video', 'user'] },
          max: { type: 'integer', minimum: 1, maximum: 100 },
          href: { type: 'string' },
          comment_id: { type: 'string' },
          nickname: { type: 'string' },
          text: { type: 'string' },
          attempts: { type: 'integer', minimum: 1, maximum: 2 },
          by: { type: 'integer', minimum: 100, maximum: 3000 },
          steps: { type: 'integer', minimum: 1, maximum: 10 },
          fullPage: { type: 'boolean' },
          selfName: { type: 'string' },
          summary: { type: 'object' },
        },
      },
      instruction: (id) => '执行 ' + id + '，先用 beacon_xhs check 核对账号与项目材料。仅使用本项目的关键词和话术，最后调用 finish。',
    },
    ready(_version: number, _context: ReadyContext) {
      return Boolean(command && workspace && (_context.xhsAccounts?.length ?? _context.accounts?.length ?? 1));
    },
    async run(context) {
      const id = context.task.id;
      if (inflight.has(id)) {
        return { outcome: 'succeeded', result: { ok: false, code: 'busy', message: '上一个动作还没结束，稍后重试同一个 op' } };
      }
      inflight.add(id);
      try {
        return await execute(context);
      } catch (error) {
        return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '小红书动作中断，请核对任务状态', retryable: false } };
      } finally {
        inflight.delete(id);
      }
    },
  };
}