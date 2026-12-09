import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Completion, NativePresence } from '../../task-center/model.ts';
import type { ObservedActionRun, PostingProgress } from '../../task-center/native-observation.d.ts';
import { EgoBrowser } from './ego.ts';
import { defaultLiepinEntry, liepinEntry, liepinModule } from './liepin.ts';
import { createPostingModule, readPostingConfig } from './posting.ts';
import { BeaconMcpClient, pluginVersion } from './mcp-client.ts';
import { ModuleRegistry, parseTaskTypeRef, sessionInstruction } from './registry.ts';
import { createProfileProbe } from './profile-probe.ts';
import { openTaskProfiles, validProfile } from './task-profiles.ts';
import { defaultSessionDirectory, readSessionSettings, sessionDirectory, sessionPlan, type SessionSettings } from './session-plan.ts';
import { BeaconRunner, type LocalAccount, type SessionDriver } from './runner.ts';
import { observeSession, type ObservedSession, type SessionProjections, type SessionWatch } from './observation.ts';
import { readActionRuns, validActionTrace } from './observed-actions.ts';
import { applyPostingUpdate, postingFromTrace, postingProgressTool } from './posting-progress.ts';
import { PostingJournal, validPostingJournal } from './posting-journal.ts';
import { log } from './log.ts';

export const name = 'beacon-native';
export const inject = ['agents', 'agentLoop', 'agentDefaultModel', 'sessionController', 'tools', 'credentials'];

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
  get(key: 'commands'): CommandHost | undefined;
  effect(run: () => (() => Promise<void>), label: string): void;
}

interface Config {
  endpoint: string;
  credentialRef?: string;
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
  observeSession?: SessionWatch;
  /** 诚猎通岗位上架的本机批次与脚本配置；缺省时该任务只登记、不可执行。 */
  posting?: unknown;
  /** Local allowlist of `id@version` pairs; omitted means every registered version. */
  taskTypes?: string[];
  /** Where task → Ego Profile bindings live; defaults to `<home>/.dsh/beacon/task-profiles.json`. */
  taskProfilesFile?: string;
}

const textOutput = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] };

function dshSession(ctx: DshHost, sessionSettings: SessionSettings, center: BeaconMcpClient, managed: Set<string>): SessionDriver {
  return async (task, module, execute, signal) => {
    const plan = sessionPlan(task, sessionSettings);
    // 中台首轮只接受原会话，本机不能偷偷换一个：拒绝续接就转人工。
    if (plan.kind === 'reject') return { outcome: 'waiting_human', wait_reason: plan.reason };
    const directory = sessionDirectory(sessionSettings, task.task_type_id);
    await mkdir(directory, { recursive: true });
    signal.throwIfAborted();
    const resume = plan.kind === 'resume' ? plan.sessionId : undefined;
    const sessionId = resume ?? 'session-' + randomUUID();
    const unavailable = { outcome: 'waiting_human', wait_reason: 'SESSION_UNAVAILABLE' } as const;
    if (resume && (managed.has(resume) || ctx.agents.get(resume))) return unavailable;
    let result: Promise<Completion> | undefined;
    const settings: SetupAgent = { signal, agentOptions: ctx.agentDefaultModel.currentSelection(),
      setup(agentCtx) {
        agentCtx.tools.restrict({ allow: [] });
        agentCtx.tools.register({ name: module.session.toolName, description: module.session.toolDescription,
          parameters: {}, output: textOutput, timeoutMs: module.session.timeoutMs ?? 180_000,
          async execute(_args, tool) {
            signal.throwIfAborted();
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
      if (!result) throw new Error('DSH 没有调用 Beacon 核对工具');
      return await result;
    } finally {
      signal.removeEventListener('abort', abort);
      try { await handle.dispose(); }
      finally { managed.delete(sessionId); }
    }
  };
}

export function apply(ctx: DshHost, config: Config) {
  if (!config?.endpoint) return;
  const endpoint = URL.parse(config.endpoint);
  const credentialRef = config?.credentialRef ?? 'BEACON_DSH_TOKEN';
  const command = config?.egoCommand ?? join(homedir(), '.local', 'bin', 'ego-browser');
  const sessionSettings = readSessionSettings({ sessionDirectory: config?.sessionDirectory,
    sessionDirectories: config?.sessionDirectories, sessionPolicy: config?.sessionPolicy }, defaultSessionDirectory());
  const local = endpoint?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== 'https:' && !local) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || !/^[A-Z_][A-Z_0-9]*$/.test(credentialRef) || !isAbsolute(command)) {
    throw new Error('Beacon 插件的 MCP 地址、凭据变量或本机路径无效');
  }
  const browser = new EgoBrowser(command);
  // One probe shared by the panel and the binding check; Ego CLI spawns are not free.
  const probeProfiles = createProfileProbe(signal => browser.profiles(signal));
  const defaultProfile = typeof config.egoProfileId === 'string' ? config.egoProfileId.trim() || undefined : undefined;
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
  if (!isAbsolute(taskProfilesFile) || !taskProfilesFile.endsWith('.json')) throw new Error('Beacon 任务 Profile 绑定文件路径无效');
  const taskProfiles = openTaskProfiles(taskProfilesFile);
  const watch = config.observeSession;
  if (watch && (!/^(?:session-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(watch.sessionId)
    || typeof watch.title !== 'string' || !watch.title.trim() || watch.title.length > 120
    || (watch.postingProgress !== undefined && watch.postingProgress !== true)
    || (watch.postingJournal && !validPostingJournal(watch.postingJournal))
    || (watch.actionTrace && !validActionTrace(watch.actionTrace)))) throw new Error('Beacon 观察会话配置无效');
  const posting = readPostingConfig(config.posting, command);
  let wake = () => {};
  // Composition root: every task module registers here. Adding a task type is one entry.
  const modules = new ModuleRegistry().register(liepinModule).register(createPostingModule({ config: posting }));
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
  const readyContext = { defaultProfile, accounts: accountIds, entryUrl: liepinEntryUrl };
  const supported = modules.supported(readyContext, only);
  const center = new BeaconMcpClient(endpoint, async () => {
    const value = await ctx.credentials.resolve(credentialRef);
    return value?.source === 'env' ? value.value : process.env[credentialRef];
  }, () => wake(), { plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: maxConcurrency, account_ids: accountIds,
    supported_task_types: supported });
  const managed = new Set<string>();
  const worker = new BeaconRunner(center, browser, dshSession(ctx, sessionSettings, center, managed), modules, { defaultProfile, liepinEntryUrl, accountProfiles, maxConcurrency, ...(only ? { taskTypes: only } : {}),
    taskProfile: taskId => taskProfiles.profile(taskId),
    onIdle(taskRan) { if (taskRan) wake(); } });
  // Read by the local panel; the queue loop refreshes the browser state.
  const view: { browser: NativePresence['browser'] } = { browser: 'offline' };
  // The panel is a read-only status board: what this device registered, and the
  // tasks the center handed it. Nothing here claims or steers execution.
  const panelState = () => ({
    plugin: { id: 'beacon.dsh', version: pluginVersion, endpoint: endpoint.hostname },
    browser: view.browser,
    accounts: accountIds,
    maxConcurrency,
    ready: supported.some(type => type.ready),
    supported,
    tasks: modules.catalog(readyContext, only).map(row => {
      const module = modules.module(row.id);
      // The panel shows one version per task: the current one. History stays in the registry.
      return { id: row.id, currentVersion: row.currentVersion, ready: row.ready,
        tool: module ? { name: module.session.toolName, description: module.session.toolDescription } : null,
        defaultInstruction: module ? module.session.instruction('<任务编号>') : null,
        // Read-only: the script comes from the center and is shown as received.
        script: worker.script(row.id),
        // Editable: the only part Beacon cannot know about this machine.
        profile: taskProfiles.profile(row.id) ?? null,
        effectiveProfile: taskProfiles.profile(row.id) ?? defaultProfile ?? null,
        // 只读：任务对话开在哪个工作区，以及本机的续接策略。
        sessionDirectory: sessionDirectory(sessionSettings, row.id),
        sessionPolicy: sessionSettings.policy };
    }),
    defaultProfile: defaultProfile ?? null,
    sessionDirectory: sessionSettings.defaultDirectory,
    sessionPolicy: sessionSettings.policy,
    profilesFile: taskProfilesFile,
    active: worker.claims(),
    history: worker.history(),
  });
  ctx.tools.register({ name: 'beacon_claim_next', parameters: {}, output: textOutput, timeoutMs: 60_000,
    description: '用户明确说「领取 Beacon 下一单」时调用一次。返回任务编号，或提示设备忙、浏览器离线或无单。任务在专用会话执行。',
    async execute() {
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
          if (request.op === 'get_state') return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          if (request.op === 'list_profiles') {
            try {
              const probe = await probeProfiles(Boolean((request as { force?: boolean }).force));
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
            await taskProfiles.set(id, profile.trim());
            return { kind: 'success' as const, text: JSON.stringify(panelState()) };
          }
          if (request.op === 'reset_task_profile') {
            const { id } = request as { id?: string };
            if (!id || !known.includes(id)) throw new Error('未注册的任务：' + String(id));
            await taskProfiles.reset(id);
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
    const lifetime = new AbortController();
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
          while (!lifetime.signal.aborted && (await worker.take('automatic')).status === 'started') continue;
        } while (again && !lifetime.signal.aborted);
      } finally { draining = false; }
    }
    async function publishPresence() {
      if (reporting || lifetime.signal.aborted) return;
      reporting = true;
      try {
        if (Date.now() - probedAt >= 10_000) {
          const profiles = await browser.profiles(lifetime.signal).catch((): string[] => []);
          const configured = [defaultProfile, ...Object.values(accountProfiles).map(row => row.profile)].filter(Boolean);
          browserState = !profiles.length ? 'offline' : configured.some(profile => profiles.includes(profile!)) ? 'ready' : 'unconfigured';
          view.browser = browserState;
          probedAt = Date.now();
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
      const snapshot = JSON.stringify(presence);
      if (snapshot === lastPresence && Date.now() - publishedAt < 9_000) return;
      await center.presence(presence, lifetime.signal);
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
    const timer = setInterval(wake, 10_000);
    const statusTimer = setInterval(() => { void publishPresence(); }, watch?.actionTrace || watch?.postingProgress || journal ? 2_000 : 10_000);
    timer.unref();
    statusTimer.unref();
    wake();
    void publishPresence();
    return async () => {
      lifetime.abort();
      unregisterPosting?.();
      clearInterval(timer);
      clearInterval(statusTimer);
      wake = () => {};
      await worker.stop();
      await center.close();
    };
  }, 'Beacon queue subscription');
}
