import type { Claim, Completion } from '../../task-center/model.ts';
import type { Browser, LocalAccount, NativeCenter } from './runner.ts';

/** What this machine can offer right now, independent of any one task type. */
export interface ReadyContext {
  defaultProfile?: string;
  accounts: readonly string[];
  xhsAccounts?: readonly string[];
  taskProfile?: (id: string) => string | undefined;
  entryUrl?: string;
}

/** The single Agent tool a task session exposes, plus the prompt that drives it. */
export interface ModuleSession {
  toolName: string;
  toolDescription: string;
  instruction: (taskId: string) => string;
  /** How long the session tool may wait for the real work; defaults to 180 seconds. */
  timeoutMs?: number;
  /** 工具的参数表；缺省为空对象（一次性调用的任务用不到） */
  parameters?: unknown;
  /** 可重复调用的任务（如聊天跟进）：模型每调一次做一个 op，靠 finalOp 收尾 */
  repeatable?: boolean;
  /** repeatable 任务里代表「这一单结束」的 op 名 */
  finalOp?: string;
}

export interface ModuleRunContext {
  task: Claim;
  browser: Browser;
  center: NativeCenter;
  signal: AbortSignal;
  /** Ego Profiles the browser reported for this claim. */
  profiles: readonly string[];
  /** 可重复调用任务这一次的工具入参（op 等）；一次性任务为空 */
  args?: unknown;
  /** The Profile this claim runs in: account binding, local task binding, then default. */
  profile?: string;
  /** Locally mapped Profile for the claim's Beacon account, when one exists. */
  local?: LocalAccount;
  defaultProfile?: string;
  entryUrl?: string;
}

/**
 * One task implementation, keyed by the Beacon `(id, version)` pairs it serves.
 *
 * The registry owns routing and capability reporting; a module owns only its own
 * action flow. Adding a task type means writing one module and registering it at
 * the composition root — no routing, heartbeat, evidence or reporting code changes.
 */
/** 面板里给操作者看的说明：任务会走哪几步、每步按什么规则判断 */
export interface ModulePanel {
  workflow?: { id: string; label: string; description: string }[];
  logic?: { title: string; detail: string }[];
}

export interface BeaconModule {
  readonly id: string;
  readonly versions: readonly number[];
  readonly session: ModuleSession;
  /** 只读展示，不参与执行 */
  readonly panel?: ModulePanel;
  /** Whether this machine can run that exact version now. */
  ready(version: number, context: ReadyContext): boolean;
  run(context: ModuleRunContext): Promise<Completion>;
}

export interface SupportedTaskType { id: string; version: number; ready: boolean }

/** One registered task, grouped across the versions it declares. */
export interface CatalogTask {
  id: string;
  versions: number[];
  /** Highest declared version: what a new execution locks unless an allowlist narrows it. */
  currentVersion: number;
  ready: boolean;
  readyVersions: number[];
}

const key = (id: string, version: number) => id + '@' + version;
const idPattern = /^[a-zA-Z0-9_-]+$/;

/** An `id@version` reference used by local configuration. */
export function parseTaskTypeRef(ref: string): { id: string; version: number } | undefined {
  const at = ref.lastIndexOf('@');
  if (at <= 0 || at === ref.length - 1) return undefined;
  const id = ref.slice(0, at), version = Number(ref.slice(at + 1));
  if (!idPattern.test(id) || !Number.isSafeInteger(version) || version < 1) return undefined;
  return { id, version };
}

/**
 * The `(id, version)` router. One implementation per pair; the pair is the only
 * key, so a locked claim always resolves to the implementation that declared it.
 */
export class ModuleRegistry {
  private readonly modules = new Map<string, BeaconModule>();

  register(module: BeaconModule): this {
    if (!module || !idPattern.test(module.id)) throw new Error('Beacon 任务模块 ID 无效');
    if (!module.versions.length) throw new Error('Beacon 任务模块未声明版本：' + module.id);
    if (new Set(module.versions).size !== module.versions.length) throw new Error('Beacon 任务模块版本重复：' + module.id);
    for (const version of module.versions) {
      if (!Number.isSafeInteger(version) || version < 1) throw new Error('Beacon 任务模块版本无效：' + module.id);
      const slot = key(module.id, version);
      if (this.modules.has(slot)) throw new Error('同一任务版本只能有一个实现：' + slot);
      this.modules.set(slot, module);
    }
    return this;
  }

  /** The first implementation registered for a task id, for local display. */
  module(id: string): BeaconModule | undefined {
    for (const module of this.modules.values()) if (module.id === id) return module;
    return undefined;
  }

  /**
   * The implementation locked by a claim, or undefined when none was declared
   * or the local allowlist excludes it. The allowlist is authoritative for
   * execution too: a version this device does not declare must not run, even
   * when the center still dispatches it through the legacy claim path.
   */
  route(task: Claim, only?: readonly string[]): BeaconModule | undefined {
    const slot = key(task.task_type_id, task.task_type_version);
    if (only && !only.includes(slot)) return undefined;
    return this.modules.get(slot);
  }

  /**
   * The capability list reported with `beacon_register`, in declaration order.
   * `only` is the local `id@version` allowlist from configuration.
   */
  supported(context: ReadyContext, only?: readonly string[]): SupportedTaskType[] {
    const wanted = only && new Set(only);
    const rows: SupportedTaskType[] = [];
    for (const [slot, module] of this.modules) {
      if (wanted && !wanted.has(slot)) continue;
      const version = Number(slot.slice(slot.lastIndexOf('@') + 1));
      const profile = context.taskProfile?.(module.id);
      const effective = profile ? { ...context, defaultProfile: profile } : context;
      rows.push({ id: module.id, version, ready: module.ready(version, effective) });
    }
    return rows;
  }

  /** Canonical `id@version` keys, for validating local configuration. */
  slots(): string[] { return Array.from(this.modules.keys()); }

  /** Registered tasks grouped by id, each with the version it currently offers. */
  catalog(context: ReadyContext, only?: readonly string[]): CatalogTask[] {
    const rows = new Map<string, CatalogTask>();
    for (const type of this.supported(context, only)) {
      const row = rows.get(type.id) ?? { id: type.id, versions: [], currentVersion: 0, ready: false, readyVersions: [] };
      row.versions.push(type.version);
      if (type.version > row.currentVersion) row.currentVersion = type.version;
      if (type.ready) { row.ready = true; row.readyVersions.push(type.version); }
      rows.set(type.id, row);
    }
    return Array.from(rows.values()).map(row => ({ ...row,
      versions: [...row.versions].sort((a, b) => a - b),
      readyVersions: [...row.readyVersions].sort((a, b) => a - b) }));
  }
}
/**
 * The instruction a task session receives. Beacon's locked definition owns the
 * business wording; the module only supplies the mechanism prompt when a
 * definition carries no instruction of its own.
 */
export function sessionInstruction(task: Claim, module: BeaconModule) {
  const business = task.definition.instructions?.trim();
  const call = module.session.repeatable
    ? `在每一步使用 ${module.session.toolName}，完成后调用 ${module.session.finalOp ?? "finish"} 收尾。`
    : `立即调用 ${module.session.toolName} 一次，按工具返回的真实结果用中文简短汇报。`;
  return business ? `${business}\n\n当前任务编号 ${task.id}。${call}` : module.session.instruction(task.id);
}
