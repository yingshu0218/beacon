import { createXiaohongshuModule } from './xiaohongshu.ts';
import { connectionProbe } from './maintenance.ts';
import { updateCheck, reloadHost, type HotReload } from './update-check.ts';
import { scriptApiVersion } from './script-delivery.ts';
import { deviceEnrollment } from './enrollment.ts';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Completion, NativePresence, Maintenance } from '../../task-center/model.ts';
import type { ObservedActionRun, PostingProgress } from '../../task-center/native-observation.d.ts';
import { assertRunnableCommand, EgoBrowser, resolveEgoCommand } from './ego.ts';
import { defaultLiepinEntry, liepinEntry } from './liepin.ts';
import { createScreeningModule, defaultScreeningWorkspace } from './screening.js';
import { createChatModule, defaultChatWorkspace } from './chat.js';
import { createTaskInventoryModule } from './task-inventory.ts';
import { createPostingModule, readPostingConfig } from './posting.ts';
import { BeaconMcpClient, pluginVersion } from './mcp-client.ts';
import { ModuleRegistry, parseTaskTypeRef, sessionInstruction } from './registry.ts';
import { createProfileProbe } from './profile-probe.ts';
import { createEgoProbe, probeEgoEnvironment } from './environment.ts';
import { openCredentialStore, validToken } from './credential-store.ts';
import { ledgerFile, migrateLedger, readLedgerSummary } from './ledger.ts';
import { readContentIndex, syncContent, type ContentCenter } from './content-sync.ts';
import { openTaskBindings, validProfile } from './task-bindings.ts';
import { readPostingDecision, readPostingQueue, readPostingScripts } from './posting-scripts.ts';
import { defaultSessionDirectory, readSessionSettings, sessionDirectory, sessionPlan, type SessionSettings } from './session-plan.ts';
import { BeaconRunner, type LocalAccount, type SessionDriver } from './runner.ts';
import { observeSession, type ObservedSession, type SessionProjections, type SessionWatch } from './observation.ts';
import { readActionRuns, validActionTrace } from './observed-actions.ts';
import { applyPostingUpdate, postingFromTrace, postingProgressTool } from './posting-progress.ts';
import { PostingJournal, validPostingJournal } from './posting-journal.ts';
import { log } from './log.ts';

export const name = 'beacon-native';
export const inject = ['agents', 'agentLoop', 'agentDefaultModel', 'sessionController', 'tools', 'credentials', 'skills'];

interface ToolHost {
  register(tool: {
    name: string; description: string; parameters: Record<string, unknown>; timeoutMs?: number;
    output: { schema: { type: 'string' }; render: (args: unknown, value: string) => { type: 'text'; text: string }[] };
    execute: (args: unknown, context: { signal: AbortSignal; agent?: DshAgent }) => Promise<string>;
  }, options?: { when: (context: { agent: DshAgent }) => boolean }): () => void;
  restrict(filter: { allow: string[] }): () => void;
}
interface DshAgent {
  session: ObservedSession;
  status: 'idle' | 'running';
  cancel(cause: { kind: 'hook'; reason: string }): void;
  whenIdle(): Promise<void>;
}
interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
type SetupAgent = { setup(ctx: { tools: ToolHost }): void; signal: AbortSignal; agentOptions: ModelSelection };
type AgentHandle = { agent: DshAgent; dispose(): Promise<void> };
interface CommandHost {
  register(definition: { name: string; description: string; input?: { hint?: string }; recordInput?: boolean;
    handler: (request: { rawInput?: string }) => Promise<{ kind: 'success' | 'error'; text: string }> }): () => void;
}
// The runtime supplies these Cordis services. The package does not load a second copy of DSH.
interface DshHost {
  tools: ToolHost;
  skills: { register(skill: { name: string; description: string; content: string; source: 'bundled' }): () => void };
  credentials: { resolve(ref: string): Promise<{ source: string; value: string } | undefined> };
  agentDefaultModel: { currentSelection(): ModelSelection };
  agents: {
    create(options: SetupAgent & { sessionId: string; meta: { cwd: string } }): Promise<AgentHandle>;
    resume(options: SetupAgent & { resumeSessionId: string }): Promise<AgentHandle>;
    get(sessionId: string): DshAgent | undefined;
    list(): DshAgent[];
  };
  sessionController: { prompt(request: { sessionId: string; requestId: string; mode: 'queue';
    content: readonly { type: 'text'; text: string }[] }, signal: AbortSignal): Promise<{ accepted: true }> };
  get(key: 'sessionTitle'): { rename(session: unknown, title: string): unknown } | undefined;
  get(key: 'sessionProjections'): SessionProjections | undefined;
  get(key: 'sessions'): { get(sessionId: string): ObservedSession | undefined } | undefined;
  get(key: 'jobs'): { list(sessionId: string): { owner?: string; status: string }[] } | undefined;
  get(key: 'hmr'): HotReload | undefined;
  get(key: 'commands'): CommandHost | undefined;
  effect(run: () => (() => Promise<void>), label: string): void;
}

interface Config {
  endpoint: string;
  credentialRef?: string;
  autoEnroll?: boolean;
  updateProfile?: string;
  updatePolicy?: 'manual' | 'auto';
  egoCommand?: string;
  egoProfileId?: string;
  liepinEntryUrl?: string;
  sessionDirectory?: string;
  /** 任务类型 → 会话工作区；缺省用 sessionDirectory。 */
  sessionDirectories?: Record<string, string>;
  /** follow：跟随中台续接；fresh：本机拒绝续接，交人工改用新会话。 */
  sessionPolicy?: 'follow' | 'fresh';
  maxConcurrency?: number | null;
  accountProfiles?: Record<string, { egoProfileId: string; liepinEntryUrl?: string }>;
  xiaohongshu?: { armed?: boolean };
  observeSession?: SessionWatch;
  /** 诚猎通岗位上架的本机批次与脚本配置；缺省时该任务只登记、不可执行。 */
  posting?: unknown;
  /** 每日人才筛选：工作区与超时；缺省沿用 posting 的工作区。 */
  screening?: { workspace?: string; timeoutMs?: number };
  /** 聊天跟进：工作区与超时；缺省沿用 screening 的工作区。 */
  chat?: { workspace?: string; timeoutMs?: number };
  /** 按任务类型单独指定任务会话使用的模型，形如 "provider/model"。 */
  taskModels?: Record<string, string>;
  /** Local allowlist of `id@version` pairs; omitted means every registered version. */
  taskTypes?: string[];
  /** Where task → Ego Profile bindings live; defaults to `<home>/.dsh/beacon/task-profiles.json`. */
  taskProfilesFile?: string;
  /** 面板里填的中台令牌存哪；默认 `<home>/.dsh/beacon/credential.json`。 */
  credentialFile?: string;
  /** 插件状态目录（台账、中台下发的数据）；默认 `<home>/.dsh/beacon`。 */
  stateDirectory?: string;
  /** 中台运营数据缓存目录；默认 `<stateDirectory>/content`。 */
  contentDirectory?: string;
}

const textOutput = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] };

/** "provider/model" → { provider, model }；格式不对返回 undefined 而不是抛错 */
function parseModelRef(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const at = value.indexOf('/');
  if (at <= 0 || at === value.length - 1) return undefined;
  return { provider: value.slice(0, at), model: value.slice(at + 1) };
}

function dshSession(ctx: DshHost, sessionSettings: SessionSettings,
  resolveDirectory: (taskType: string) => string, center: BeaconMcpClient, managed: Set<string>,
  taskModels?: Record<string, { provider: string; model: string }>): SessionDriver {
  return async (task, module, execute, signal) => {
    const plan = sessionPlan(task, sessionSettings);
    // 中台首轮只接受原会话，本机不能偷偷换一个：拒绝续接就转人工。
    if (plan.kind === 'reject') return { outcome: 'waiting_human', wait_reason: plan.reason };
    const directory = resolveDirectory(task.task_type_id);
    await mkdir(directory, { recursive: true });
    signal.throwIfAborted();
    const resume = plan.kind === 'resume' ? plan.sessionId : undefined;
    const sessionId = resume ?? 'session-' + randomUUID();
    const unavailable = { outcome: 'waiting_human', wait_reason: 'SESSION_UNAVAILABLE' } as const;
    if (resume && (managed.has(resume) || ctx.agents.get(resume))) return unavailable;
    let result: Promise<Completion> | undefined;
    let toolCalls = 0;
    const waitBudget = task.step_waits?.reduce((total, wait) => total + wait.min_ms + wait.jitter_ms, 0) ?? 0;
    /* 任务会话默认用 Profile 的模型；配置了 taskModels 时按任务类型单独指定，
     * 免得某个任务的模型不可用把整套核对待住。 */
    const override = taskModels?.[task.task_type_id] ?? taskModels?.default;
    const agentOptions = override
      ? { ...ctx.agentDefaultModel.currentSelection(), provider: override.provider, model: override.model }
      : ctx.agentDefaultModel.currentSelection();
    const settings: SetupAgent = { signal, agentOptions,
      setup(agentCtx) {
        agentCtx.tools.restrict({ allow: [] });
        agentCtx.tools.register({ name: module.session.toolName, description: module.session.toolDescription,
          parameters: (module.session.parameters ?? {}) as Record<string, unknown>, output: textOutput,
          timeoutMs: Math.min(2 ** 31 - 1, (module.session.timeoutMs ?? 180_000) + waitBudget),
          async execute(args, tool) {
            toolCalls += 1;
            signal.throwIfAborted();
            /* 可重复调用的任务：每次调用做一个动作，把结果立刻交回模型；
             * 只有 finalOp 那一次的结果才作为整单完成结果。 */
            if (module.session.repeatable) {
              if (result) return JSON.stringify(await result);
              const outcome = await execute(tool.signal, args);
              if (outcome.outcome !== 'succeeded') result = Promise.resolve(outcome);
              if (module.session.finalOp && (args as { op?: string } | undefined)?.op === module.session.finalOp) {
                result = Promise.resolve(outcome);
              }
              const payload = (outcome as { result?: unknown }).result ?? outcome;
              return JSON.stringify(payload);
            }
            result ??= execute(tool.signal);
            return JSON.stringify(await result);
          },
        });
      },
    };
    managed.add(sessionId);
    let handle: AgentHandle;
    try {
      handle = resume ? await ctx.agents.resume({ ...settings, resumeSessionId: resume })
        : await ctx.agents.create({ ...settings, sessionId, meta: { cwd: directory } });
    } catch (error) {
      managed.delete(sessionId);
      if (resume && !signal.aborted) return unavailable;
      throw error;
    }
    const abort = () => { try { handle.agent.cancel({ kind: 'hook', reason: 'Beacon 任务执行权已结束' }); } catch { /* The handle still disposes below. */ } };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      await center.session(task, sessionId, signal);
      // 续接的会话也改成当前任务：否则标题还挂着上一单的编号。
      ctx.get('sessionTitle')?.rename(handle.agent.session, 'Beacon · ' + task.id);
      // 面板里编辑过的指令优先，未配置时使用模块自带的默认文案。
      const text = sessionInstruction(task, module);
      await ctx.sessionController.prompt({ sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }] }, signal);
      await handle.agent.whenIdle();
      signal.throwIfAborted();
      if (!result) {
        /* 一次工具都没调起来，多半是模型额度/凭据问题，重试只会再烧一遍配额；
         * 调过工具但没 finish，说明做到一半断了，如实带上进度让中台决定。 */
        const failure = toolCalls === 0
          ? { code: 'MODEL_UNAVAILABLE', message: '任务模型的调用没有成功（额度或凭据），本次未执行任何页面动作', retryable: false }
          : { code: 'INCOMPLETE', message: `任务未调用 ${module.session.finalOp ?? 'finish'} 收尾，已执行 ${toolCalls} 个动作`, retryable: true };
        throw Object.assign(new Error(failure.message), { beaconError: failure });
      }
      return await result;
    } finally {
      signal.removeEventListener('abort', abort);
      try { await handle.dispose(); }
      finally { managed.delete(sessionId); }
    }
  };
}

function registerTaskReportSkill(skills: DshHost['skills']) {
  const name = 'beacon-task-report';
  const file = new URL('./skills/' + name + '/SKILL.md', import.meta.url);
  const raw = readFileSync(file, 'utf8');
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(raw);
  const description = parts?.[1]?.match(/^description: (.+)$/m)?.[1]?.trim();
  const content = parts?.[2]?.trim();
  if (!description || !content) throw new Error('Beacon 任务上报 Skill 格式无效');
  skills.register({ name, description, content, source: 'bundled' });
}

export function apply(ctx: DshHost, config: Config) {
  if (!config?.endpoint) {
    log('config_endpoint_missing');
    return;
  }
  const endpoint = URL.parse(config.endpoint);
  const credentialRef = config?.credentialRef ?? 'BEACON_DSH_TOKEN';
  // 命令可以是绝对路径、~ 路径、PATH 里的命令名，或留空按平台自动探测
  const command = assertRunnableCommand(resolveEgoCommand(config?.egoCommand));
  const sessionSettings = readSessionSettings({ sessionDirectory: config?.sessionDirectory,
    sessionDirectories: config?.sessionDirectories, sessionPolicy: config?.sessionPolicy }, defaultSessionDirectory());
  const local = endpoint?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== 'https:' && !local) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || !/^[A-Z_][A-Z_0-9]*$/.test(credentialRef)) {
    throw new Error('Beacon 插件的 MCP 地址、凭据变量或本机路径无效');
  }
  const browser = new EgoBrowser(command);
  // One probe shared by the panel and the binding check; Ego CLI spawns are not free.
  const probeProfiles = createProfileProbe(signal => browser.profiles(signal));
  /* ego 环境探测：面板要能回答「这台机器装了没有、什么版本」，缓存 10 秒避免重复拉进程。 */
  const probeEgo = createEgoProbe(async () => probeEgoEnvironment({ command: config?.egoCommand }));
  const credentialFile = config.credentialFile ?? join(homedir(), '.dsh', 'beacon', 'credential.json');
  if (!isAbsolute(credentialFile) || !credentialFile.endsWith('.json')) throw new Error('Beacon 令牌文件路径无效');
  const credentialStore = openCredentialStore(credentialFile);
  let defaultProfile = typeof config.egoProfileId === 'string' ? config.egoProfileId.trim() || undefined : undefined;
  const liepinEntryUrl = config.liepinEntryUrl ?? defaultLiepinEntry;
  const maxConcurrency = config.maxConcurrency ?? null;
  if (maxConcurrency !== null && (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)) throw new Error('Beacon 并发上限无效');
  const accountProfiles: Record<string, LocalAccount> = {};
  for (const [id, value] of Object.entries(config.accountProfiles ?? {})) {
    const entry = liepinEntry(value?.liepinEntryUrl ?? liepinEntryUrl);
    const profile = typeof value?.egoProfileId === 'string' && value.egoProfileId.trim();
    if (!/^acc_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id) || !entry || !profile) throw new Error('Beacon 本机账号绑定无效');
    accountProfiles[id] = { profile, entry };
  }
  const accountIds = Object.keys(accountProfiles);
  const taskProfilesFile = config.taskProfilesFile ?? join(homedir(), '.dsh', 'beacon', 'task-profiles.json');
  if (!isAbsolute(taskProfilesFile) || !taskProfilesFile.endsWith('.json')) throw new Error('Beacon 任务绑定文件路径无效');
  const bindings = openTaskBindings(taskProfilesFile);
  /* 会话目录的取值顺序：面板里为这个任务设置过 > 配置文件 sessionDirectories > 默认目录。
   * 面板值存在本机绑定文件里，改完对下一次领取生效，不用重启插件。 */
  const resolveSessionDirectory = (type: string) =>
    bindings.sessionDirectory(type) ?? sessionDirectory(sessionSettings, type);
  const watch = config.observeSession;
  if (watch && (!/^(?:session-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(watch.sessionId)
    || typeof watch.title !== 'string' || !watch.title.trim() || watch.title.length > 120
    || (watch.postingProgress !== undefined && watch.postingProgress !== true)
    || (watch.postingJournal && !validPostingJournal(watch.postingJournal))
    || (watch.actionTrace && !validActionTrace(watch.actionTrace)))) throw new Error('Beacon 观察会话配置无效');
  const posting = readPostingConfig(config.posting, command);
  let wake = () => {};
  // Composition root: every task module registers here. Adding a task type is one entry.
  /* 插件状态目录：台账与中台下发的数据都放这里 */
  const stateDirectory = config.stateDirectory ?? join(homedir(), '.dsh', 'beacon');
  const ledgerDirectory = join(stateDirectory, 'ledger');
  const screening = {
    workspace: (typeof config.screening?.workspace === 'string' && config.screening.workspace.trim())
      || posting?.workspace || defaultScreeningWorkspace(),
    timeoutMs: config.screening?.timeoutMs, stateDirectory,
  };
  const chat = {
    workspace: (typeof config.chat?.workspace === 'string' && config.chat.workspace.trim())
      || screening.workspace || defaultChatWorkspace(),
    timeoutMs: config.chat?.timeoutMs, stateDirectory,
  };
  const taskModels: Record<string, { provider: string; model: string }> = {};
  for (const [taskType, ref] of Object.entries(config.taskModels ?? {})) {
    const parsed = parseModelRef(ref);
    if (!parsed) throw new Error('Beacon 任务模型配置无效：' + taskType);
    taskModels[taskType] = parsed;
  }
  // Composition root: every task module registers here. Adding a task type is one entry.
  /* 台账迁移：工作区旧文件只作来源，之后以插件目录为准。失败不影响启动。 */
  for (const [taskType, legacy] of [
    ['liepin_chat_followup', join(screening.workspace, 'data', 'chat', 'ledger.json')],
    ['liepin_screening', join(screening.workspace, 'data', 'screening', 'ledger.json')],
  ] as const) {
    void migrateLedger(ledgerDirectory, taskType, legacy).catch(error =>
      log('ledger_migrate_failed', { task: taskType, reason: String((error as Error)?.message ?? error) }));
  }

  const modules = new ModuleRegistry().register(createPostingModule({ config: posting }))
    .register(createScreeningModule({ config: screening, command }))
    .register(createChatModule({ config: chat, command }))
    .register(createXiaohongshuModule({ command,
      allowed: id => readyContext.xhsAccounts.includes(id), config: { stateDirectory, armed: config.xiaohongshu?.armed } }))
    .register(createTaskInventoryModule(join(stateDirectory, 'task-inventory')));
  const only = config.taskTypes;
  if (only !== undefined) {
    if (!Array.isArray(only) || !only.length) throw new Error('Beacon 任务类型白名单必须是非空数组');
    const known = new Set(modules.slots());
    for (const ref of only) {
      if (typeof ref !== 'string' || !parseTaskTypeRef(ref) || !known.has(ref)) {
        throw new Error('Beacon 任务类型白名单包含未注册的版本：' + String(ref));
      }
    }
  }
  const accountBindings = openTaskBindings(join(stateDirectory, 'account-profiles.json'));
  let assignedAccounts: Awaited<ReturnType<BeaconMcpClient['assignedAccounts']>>['accounts'] = [];
  let lastAccounts = 0;
  let updatingBindings = false;
  function reconcileAccounts() {
    for (const id of accountIds) if (!config.accountProfiles?.[id]) delete accountProfiles[id];
    for (const { id, status } of assignedAccounts) {
      const profile = accountBindings.profile(id);
      if (profile && status === 'active' && !config.accountProfiles?.[id]) accountProfiles[id] = { profile, entry: liepinEntryUrl };
    }
    accountIds.splice(0, accountIds.length, ...Object.keys(accountProfiles).sort());
  }
  const readyContext = {
    get defaultProfile() { return defaultProfile; },
    taskProfile: (id: string) => bindings.profile(id),
    get xhsAccounts() {
      return assignedAccounts.filter(row => row.status === 'active' && accountProfiles[row.id]
        && !assignedAccounts.some(other => other.id !== row.id && accountProfiles[other.id]?.profile === accountProfiles[row.id]?.profile))
        .map(row => row.id);
    },
    accounts: accountIds, entryUrl: liepinEntryUrl,
  };
  let supported = modules.supported(readyContext, only);
  let reportedIds = JSON.stringify(accountIds);
  const enroll = deviceEnrollment(endpoint);
  /* 令牌来源优先级：面板里填的 > 环境变量/凭据服务 > 自动注册。
   * 面板值存在本机文件里，改完立即生效，不用重启插件。 */
  const tokenSource = () => {
    if (credentialStore.saved(endpoint.href)) return 'panel' as const;
    return config.autoEnroll ? 'auto' as const : 'env' as const;
  };
  const resolveToken = async () => {
    const saved = credentialStore.read(endpoint.href);
    if (saved) return saved;
    const value = await ctx.credentials.resolve(credentialRef);
    const token = value?.source === 'env' ? value.value : process.env[credentialRef];
    if (token || !config.autoEnroll) return token;
    return enroll();
  };
  const platform = (['darwin', 'win32', 'linux'] as const).find(value => value === process.platform);
  const center = new BeaconMcpClient(endpoint, resolveToken, () => wake(), { plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: maxConcurrency, account_ids: accountIds, step_waits: true,
    ...(platform ? { platform } : {}), arch: process.arch, script_api: scriptApiVersion,
    supported_task_types: supported });
  async function refreshAccounts(signal: AbortSignal) {
    const { accounts } = await center.assignedAccounts(signal);
    assignedAccounts = accounts;
    lastAccounts = Date.now();
    reconcileAccounts();
  }
  const managed = new Set<string>();
  const worker = new BeaconRunner(center, browser, dshSession(ctx, sessionSettings, resolveSessionDirectory, center, managed, taskModels), modules, { get defaultProfile() { return defaultProfile; }, liepinEntryUrl, accountProfiles, maxConcurrency, ...(only ? { taskTypes: only } : {}),
    taskProfile: taskId => bindings.profile(taskId),
    onIdle(taskRan) { if (taskRan) wake(); } });
  /* 环境与 profile 的刷新：ego 探测成功后顺带探一次 profile，
   * 这样面板打开就能看到「装没装 + 有几个 profile」。失败不覆盖已有成功结果。 */
  const refreshLedgers = async () => {
    view.ledgers = await Promise.all(['liepin_chat_followup', 'liepin_screening'].map(
      taskType => readLedgerSummary(ledgerFile(ledgerDirectory, taskType))));
    view.content = await readContentIndex(contentDirectory);
  };
  const refreshEnvironment = async (force = false) => {
    try {
      await refreshLedgers();
      const ego = await probeEgo(force);
      view.ego = ego;
      if (!ego.found) { view.profiles = { count: 0, ids: [], at: Date.now(), cached: false, error: ego.error }; return ego; }
      try {
        const probe = await probeProfiles(force);
        view.profiles = { count: probe.profiles.length, ids: probe.profiles, at: probe.at, cached: probe.cached };
      } catch (error) {
        view.profiles = { count: 0, ids: [], at: Date.now(), cached: false,
          error: String((error as Error)?.message ?? error) };
      }
      return ego;
    } catch (error) {
      view.ego = { found: false, path: '', checkedAt: new Date().toISOString(), cached: false, tried: [],
        error: String((error as Error)?.message ?? error) };
      return view.ego;
    }
  };

  /* 运营数据同步：启动时拉一次，之后每次领取任务前刷新，
   * 让执行器跑的永远是最新下发版本。失败只记日志，不阻塞领取。 */
  const contentDirectory = config.contentDirectory ?? join(stateDirectory, 'content');
  const contentCenter: ContentCenter = center;
  const fetchContent = async () => {
    const result = await syncContent({ directory: contentDirectory, center: contentCenter,
      signal: AbortSignal.timeout(15_000) });
    if (result.fetched.length) log('content_synced', { fetched: result.fetched.join(',') });
    if (result.failed.length) log('content_sync_failed', { names: result.failed.map(row => row.name).join(',') });
    return result;
  };
  let fetching: ReturnType<typeof fetchContent> | undefined;
  const refreshContent = () => fetching ??= fetchContent().finally(() => { fetching = undefined; });


  const lifetime = new AbortController();
  const probe = connectionProbe(signal => center.status(signal));
  let publish = () => {};
  const updates = updateCheck(endpoint, resolveToken, worker, config.updateProfile, config.updatePolicy ?? 'auto', {
    reload: () => reloadHost(ctx.get('hmr')),
    changed: () => publish(),
  });
  const sync: { status: Maintenance['sync']; at?: string; templates?: Awaited<ReturnType<typeof center.syncStatus>>['templates'];
    fetched?: number; missing?: number } = { status: 'unknown' };
  let syncing: Promise<void> | undefined;
  async function synchronize() {
    sync.status = 'syncing';
    sync.templates = undefined;
    sync.fetched = sync.missing = undefined;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(25000)]);
      await refreshAccounts(signal);
      const next = modules.supported(readyContext, only);
      await center.refreshCapabilities(next, signal);
      supported = next;
      reportedIds = JSON.stringify(accountIds);
      const [catalog, content] = await Promise.all([center.syncStatus(signal), refreshContent()]);
      sync.templates = catalog.templates;
      sync.fetched = content.fetched.length;
      sync.missing = content.missing.length;
      sync.status = content.failed.length || catalog.templates.some(row => !row.compatible || row.script === 'unavailable')
        ? 'partial' : 'ok';
      await refreshLedgers();
    } catch { sync.status = 'failed'; }
    finally { sync.at = new Date().toISOString(); publish(); }
  }
  function syncNow() {
    return syncing ??= synchronize().finally(() => { syncing = undefined; });
  }
  function maintenance() {
    return { connection: probe.snapshot(), version: pluginVersion, update: { ...updates.state }, sync: { ...sync } };
  }
  async function maintain(action: 'check' | 'sync' | 'update') {
    await probe.check(AbortSignal.any([lifetime.signal, AbortSignal.timeout(13000)]));
    if (action !== 'check' && probe.snapshot().status === 'online') {
      await syncNow();
      if (action === 'update') {
        // A busy device drains in the background. Keep the command channel responsive.
        const done = updates.check(lifetime.signal, true);
        await Promise.race([done, new Promise<void>(resolve => setTimeout(resolve, 1200))]);
      }
    } else if (action !== 'check') {
      sync.status = 'failed';
      sync.at = new Date().toISOString();
      sync.fetched = sync.missing = undefined;
      sync.templates = undefined;
    }
    publish();
    return maintenance();
  }
  // Read by the local panel; the queue loop refreshes the browser state.
  const view: {
    browser: NativePresence['browser'];
    ego: Awaited<ReturnType<typeof probeEgo>> | { found: false; path: ''; checkedAt: string; cached: false; tried: string[]; error?: string };
    profiles: { count: number; ids: string[]; at: number | null; cached: boolean; error?: string } | null;
    ledgers: Awaited<ReturnType<typeof readLedgerSummary>>[];
    content: Awaited<ReturnType<typeof readContentIndex>>;
  } = {
    browser: 'offline',
    ego: { found: false, path: '', checkedAt: '', cached: false, tried: [], error: '尚未检测' },
    profiles: null,
    ledgers: [],
    content: [] as Awaited<ReturnType<typeof readContentIndex>>,
  };
  void refreshEnvironment();
  // Only the local panel gets local paths and binding details.
  const panelState = () => ({
    plugin: { id: 'beacon.dsh', version: pluginVersion, endpoint: endpoint.hostname },
    ...maintenance(),
    browser: view.browser,
    /* 本机环境：ego 装没装、什么版本；profile 探测结果与数量。
     * 首次打开面板时可能还没探测过，返回 cached:false，前端会触发一次 rescan。 */
    ego: view.ego,
    profiles: view.profiles,
    token: { source: tokenSource(), saved: credentialStore.saved(endpoint.href) },
    ledgers: view.ledgers,
    content: view.content,
    accounts: accountIds,
    xhsAccounts: assignedAccounts.map(row => ({ ...row, profile: accountProfiles[row.id]?.profile ?? '',
      fixed: Boolean(config.accountProfiles?.[row.id]) })),
    xhsArmed: config.xiaohongshu?.armed === true,
    maxConcurrency,
    ready: supported.some(type => type.ready),
    supported,
    tasks: modules.catalog(readyContext, only).map(row => {
      const module = modules.module(row.id);
      // The panel shows one version per task: the current one. History stays in the registry.
      return { id: row.id, currentVersion: row.currentVersion, ready: row.readyVersions.includes(row.currentVersion),
        tool: module ? { name: module.session.toolName, description: module.session.toolDescription } : null,
        defaultInstruction: module ? module.session.instruction('<任务编号>') : null,
        // Read-only: the script comes from the center and is shown as received.
        script: worker.script(row.id),
        // Editable: the only part Beacon cannot know about this machine.
        profile: bindings.profile(row.id) ?? null,
        effectiveProfile: bindings.profile(row.id) ?? defaultProfile ?? null,
        // 任务对话开在哪个工作区：面板可改，来源标注 local / config / default。
        sessionDirectory: resolveSessionDirectory(row.id),
        sessionDirectorySource: bindings.sessionDirectory(row.id) ? "local"
          : sessionSettings.directories[row.id] ? "config" : "default",
        sessionPolicy: sessionSettings.policy,
        // 只读：这个任务会走哪几步、表单里按什么规则判断
        flow: module?.panel?.workflow ?? null,
        logic: module?.panel?.logic ?? null,
        lastDecision: row.id === 'liepin_job_post' ? readPostingDecision(
          join(posting?.workspace ?? homedir(), 'data', 'runs', 'publish-last.json')) : null };
    }),
    // 上架用的脚本在哪、是哪一版：面板直接列出来，避免「跑的不是这一份」
    postingScripts: readPostingScripts(join(dirname(fileURLToPath(import.meta.url)), 'vendor')),
    /* 上架输入：中台能随任务下发岗位时用参数，否则读本地队列。
     * 中台上传 JD 的能力还没就绪，现在实际走的是本地这条。 */
    postingInput: {
      preferred: 'center',
      fallback: 'local',
      queue: readPostingQueue(posting?.queueFile ?? join(homedir(), '.dsh', 'beacon', 'posting', 'queue.json')),
    },
    defaultProfile: defaultProfile ?? null,
    sessionDirectory: sessionSettings.defaultDirectory,
    sessionDirectories: { ...sessionSettings.directories },
    sessionPolicy: sessionSettings.policy,
    profilesFile: taskProfilesFile,
    active: worker.claims(),
    history: worker.history(),
  });
  registerTaskReportSkill(ctx.skills);
  ctx.tools.register({ name: 'beacon_maintenance', output: textOutput, timeoutMs: 90000,
    description: '检查 Beacon 中台连接和插件运行状态。check 只测试连接，sync 立即同步账号、运营资料及模板脚本状态，update 检测并同步后立即更新插件。仅在用户明确要求更新时使用 update，等待任务结束后安装，按返回状态说明是否需要重启。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'],
      properties: { action: { type: 'string', enum: ['check', 'sync', 'update'] } } },
    async execute(args) {
      const action = (args as { action?: string } | undefined)?.action;
      if (action !== 'check' && action !== 'sync' && action !== 'update') return '请选择 check、sync 或 update。';
      return JSON.stringify(await maintain(action));
    },
  });
  ctx.tools.register({ name: 'beacon_claim_next', parameters: {}, output: textOutput, timeoutMs: 60_000,
    description: '用户明确说「领取 Beacon 下一单」时调用一次。返回任务编号，或提示设备忙、浏览器离线或无单。任务在专用会话执行。',
    async execute() {
      if (updates.state.paused) return '插件正在升级或等待重启，暂停领取。';
      if (updatingBindings) return '正在同步账号，请稍后再领。';
      const result = await worker.take('manual');
      if (result.status === 'started') return '已领取 Beacon 任务 ' + result.task_id + '。任务已交给专用会话。';
      return { busy: '本机正在处理 Beacon 任务，请稍后再领。', empty: '当前没有可领取的 Beacon 任务。',
        browser_offline: 'Ego Browser 或其 Profile 当前不可用，任务仍在队列。',
        unavailable: '暂时无法连接 Beacon，请稍后重试。' }[result.status];
    },
  });
  // The local panel reaches the Host through a slash command: a custom Host service is not exposed to the Client.
  const localCommands = ctx.get('commands');
  if (localCommands) {
    ctx.effect(() => {
    const dispose = localCommands.register({
      name: 'beacon',
      description: 'Beacon 执行器本机状态与任务进度（JSON 请求，供本机面板使用）。',
      input: { hint: '{"op":"get_state"}' },
      recordInput: false,
      async handler({ rawInput }) {
        try {
          const request = JSON.parse((rawInput ?? '').trim() || '{}') as { op?: string };
          if (request.op === 'check' || request.op === 'sync' || request.op === 'update') {
            await maintain(request.op);
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'get_state') return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          if (request.op === 'refresh_accounts') {
            await refreshAccounts(AbortSignal.timeout(12000));
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'set_account_profile') {
            if (updatingBindings || worker.activeCount) throw new Error('请等当前执行或绑定完成');
            updatingBindings = true;
            try {
              const { id, profile } = request as { id?: string; profile?: string };
              await refreshAccounts(AbortSignal.timeout(12000));
              if (!id || !assignedAccounts.some(a => a.id === id && a.status === 'active') || config.accountProfiles?.[id]) {
                throw new Error('此账号不能在本机面板绑定');
              }
              if (profile === '') await accountBindings.resetProfile(id);
              else {
                if (!validProfile(profile) || !(await probeProfiles(true)).profiles.includes(profile)) throw new Error('请选择可用的本机 Profile');
                if (assignedAccounts.some(a => a.id !== id && accountProfiles[a.id]?.profile === profile)) {
                  throw new Error('此 Profile 已绑定其他小红书账号');
                }
                await accountBindings.setProfile(id, profile);
              }
              reconcileAccounts();
              const next = modules.supported(readyContext, only);
              await center.refreshCapabilities(next, AbortSignal.timeout(12000));
              reportedIds = JSON.stringify(accountIds);
              supported = next;
              wake();
              return { kind: 'success' as const, text: JSON.stringify(panelState()) };
            } finally { updatingBindings = false; }
          }
          if (request.op === 'rescan_environment') {
            await refreshEnvironment(true);
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'set_token') {
            const { token } = request as { token?: string };
            if (!validToken(token)) throw new Error('连接令牌必须是非空的可打印字符，且不含空白');
            await credentialStore.save(endpoint.href, token);
            wake();
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'clear_token') {
            await credentialStore.clear();
            wake();
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'list_profiles') {
            try {
              const probe = await probeProfiles(Boolean((request as { force?: boolean }).force));
              view.profiles = { count: probe.profiles.length, ids: probe.profiles, at: probe.at, cached: probe.cached };
              return { kind: 'success' as const, text: JSON.stringify({ ok: true, ...probe }) };
            } catch (error) {
              return { kind: 'success' as const, text: JSON.stringify({ ok: false, profiles: [], at: Date.now(),
                reason: String((error as Error)?.message ?? error) }) };
            }
          }
          const known = modules.catalog(readyContext, only).map(row => row.id);
          if (request.op === 'set_task_profile') {
            const { id, profile } = request as { id?: string; profile?: string };
            if (!id || !known.includes(id)) throw new Error('未注册的任务：' + String(id));
            if (typeof profile !== 'string' || !validProfile(profile)) {
              throw new Error('Profile 必须是 1 到 120 个字符的单行名称');
            }
            // 本机存在这个 Profile 才允许绑定，避免把任务指到不存在的登录态。
            const available = await probeProfiles().then(result => result.profiles).catch((): string[] => []);
            if (available.length && !available.includes(profile.trim())) {
              throw new Error('本机没有这个 Ego Profile：' + profile.trim());
            }
            await bindings.setProfile(id, profile.trim());
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'reset_task_profile') {
            const { id } = request as { id?: string };
            if (!id || !known.includes(id)) throw new Error('未注册的任务：' + String(id));
            await bindings.resetProfile(id);
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'set_session_directory') {
            const { id, directory } = request as { id?: string; directory?: string };
            if (!id || !known.includes(id)) throw new Error('未注册的任务：' + String(id));
            await bindings.setSessionDirectory(id, String(directory ?? "").trim());
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'reset_session_directory') {
            const { id } = request as { id?: string };
            if (!id || !known.includes(id)) throw new Error('未注册的任务：' + String(id));
            await bindings.resetSessionDirectory(id);
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          return { kind: 'error' as const, text: '未知操作：' + String(request.op) };
        } catch (error) {
          return { kind: 'error' as const, text: String((error as Error)?.message ?? error) };
        }
      },
    });
    return async () => dispose();
  }, 'Beacon local panel command');
  }
  ctx.effect(() => {
    let draining = false, again = false, reporting = false;
    let browserState: NativePresence['browser'] = 'offline';
    let probedAt = 0, publishedAt = 0;
    let presenceFailedAt = 0;
    let lastPresence = '';
    let postingReport: ReturnType<typeof applyPostingUpdate> | undefined;
    const journal = watch?.postingJournal && new PostingJournal(watch.postingJournal);
    let archived: ObservedActionRun[] | undefined;
    let unregisterPosting: (() => void) | undefined;
    async function drain() {
      draining = true;
      try {
        do {
          again = false;
          while (!updatingBindings && !updates.state.paused && !lifetime.signal.aborted && (await worker.take('automatic')).status === 'started') continue;
        } while (again && !lifetime.signal.aborted);
      } finally { draining = false; }
    }
    async function publishPresence() {
      if (reporting || lifetime.signal.aborted) return;
      reporting = true;
      try {
        if (!updatingBindings && Date.now() - lastAccounts >= 60_000) {
          lastAccounts = Date.now();
          await refreshAccounts(lifetime.signal).catch(() => undefined);
        }
        if (Date.now() - probedAt >= 10_000) {
          const profiles = await browser.profiles(lifetime.signal).catch((): string[] => []);
          if (!defaultProfile && !accountIds.length && profiles.length === 1) defaultProfile = profiles[0];
          const configured = [defaultProfile, ...Object.values(accountProfiles).map(row => row.profile),
            ...modules.catalog(readyContext, only).map(row => bindings.profile(row.id))].filter(Boolean);
          browserState = !profiles.length ? 'offline' : configured.some(profile => profiles.includes(profile!)) ? 'ready' : 'unconfigured';
          view.browser = browserState;
          probedAt = Date.now();
        }
        const next = modules.supported(readyContext, only);
        const nextIds = JSON.stringify(accountIds);
        if (!updatingBindings && (nextIds !== reportedIds || JSON.stringify(next) !== JSON.stringify(supported))) {
          await center.refreshCapabilities(next, lifetime.signal);
          supported = next;
          reportedIds = nextIds;
          wake();
        }
        const ordinary_running = ctx.agents.list().filter(agent => agent.status === 'running' && !managed.has(agent.session.id)).length;
        let observed_session;
        if (watch && !managed.has(watch.sessionId)) {
          const agent = ctx.agents.get(watch.sessionId);
          const session = agent?.session ?? ctx.get('sessions')?.get(watch.sessionId);
          const background = ctx.get('jobs')?.list(watch.sessionId)
            .some(job => job.owner === watch.sessionId && (job.status === 'running' || job.status === 'stopping'));
          observed_session = observeSession(watch, session ? { session, status: agent?.status ?? 'idle' } : undefined,
            ctx.get('sessionProjections'), background);
          if (observed_session && (watch.actionTrace || watch.postingProgress || journal)) {
            let posting: PostingProgress | undefined = postingReport && { ...postingReport.progress, timeline: postingReport.timeline };
            const trace = watch.actionTrace;
            if (trace) {
              if (trace.until && Date.parse(trace.until) < Date.now()) {
                archived ??= await readActionRuns(trace, false);
                if (!archived.length) archived = undefined;
              } else if (!posting) {
                const runs = await readActionRuns(trace, observed_session.status === 'running');
                const latest = runs.findLast(run => run.status === 'running') ?? runs.at(-1);
                if (latest) posting = postingFromTrace(latest);
              }
            }
            observed_session = { title: observed_session.title, status: observed_session.status, steps: [],
              ...(archived ? { action_runs: archived } : {}), ...(posting ? { posting } : {}) };
            if (journal) {
              const observed = observed_session;
              const fromJournal = (current: PostingProgress, history: PostingProgress[], active: boolean) => ({
                ...observed, posting: current, posting_history: history, status: active ? 'running' as const : observed.status,
              });
              await journal.flush(async (current, history, active) => {
                await sendPresence({ browser: browserState, ordinary_running, observed_session: fromJournal(current, history, active) });
              });
              if (journal.current) observed_session = fromJournal(journal.current, journal.history, journal.active);
            }
          }
        }
        await sendPresence({ browser: browserState, ordinary_running, ...(observed_session ? { observed_session } : {}) });
      } catch {
        if (Date.now() - presenceFailedAt > 60_000) { presenceFailedAt = Date.now(); log('presence_failed'); }
      }
      finally { reporting = false; }
    }
    async function sendPresence(presence: NativePresence) {
      const { status: update, paused, target } = updates.state;
      const latency_ms = probe.snapshot().latency_ms;
      presence.maintenance = { update, paused, sync: sync.status, ...(target ? { target } : {}),
        ...(latency_ms !== undefined ? { latency_ms } : {}) };
      const snapshot = JSON.stringify(presence);
      if (snapshot === lastPresence && Date.now() - publishedAt < 9_000) return;
      try {
        await center.presence(presence, lifetime.signal);
        probe.heartbeat();
      } catch (error) { probe.failed(error); throw error; }
      lastPresence = snapshot;
      publishedAt = Date.now();
    }
    if (watch?.postingProgress && !journal) {
      const { definition, options } = postingProgressTool(watch.sessionId, input => {
        postingReport = applyPostingUpdate(postingReport, input);
        void publishPresence();
      });
      unregisterPosting = ctx.tools.register(definition, options);
    }
    wake = () => { if (draining) again = true; else void drain(); };
    publish = () => { if (!lifetime.signal.aborted) void publishPresence(); };
    const updateTimer = setInterval(() => void updates.check(lifetime.signal), 300_000);
    updateTimer.unref();
    const timer = setInterval(wake, 10_000);
    const statusTimer = setInterval(() => { void publishPresence(); }, watch?.actionTrace || watch?.postingProgress || journal ? 2_000 : 10_000);
    timer.unref();
    statusTimer.unref();
    void probe.check(lifetime.signal).then(() => {
      if (!lifetime.signal.aborted && probe.snapshot().status === 'online' && !updates.state.paused) void syncNow();
    });
    void updates.check(lifetime.signal).then(() => wake());
    void publishPresence();
    return async () => {
      lifetime.abort();
      unregisterPosting?.();
      clearInterval(timer);
      clearInterval(statusTimer);
      clearInterval(updateTimer);
      wake = () => {};
      await worker.stop();
      await center.close();
    };
  }, 'Beacon queue subscription');
}
