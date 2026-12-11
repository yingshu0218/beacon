import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Claim, ClaimMode, Completion, NativeAvailability, StepUpdate, StepWait } from '../../task-center/model.ts';
import { executorFailure, authFailure, lostLease } from './errors.ts';
import { log } from './log.ts';
import type { BeaconModule, ModuleRegistry } from './registry.ts';

export type Observation = { status: 'ready'; page_url: string; management_entry: string }
  | { status: 'waiting_human'; reason: 'LOGIN_EXPIRED' | 'CAPTCHA' }
  | { status: 'changed' };

export interface BrowserPage {
  navigate(url: string, signal: AbortSignal): Promise<void>;
  observe(signal: AbortSignal): Promise<Observation>;
  capture(signal: AbortSignal): Promise<Buffer>;
  close(): Promise<void>;
}
export interface Browser {
  profiles(signal: AbortSignal): Promise<string[]>;
  open(profile: string, claim: string, signal: AbortSignal): Promise<BrowserPage>;
}
export interface NativeCenter {
  script?(task: Claim, signal: AbortSignal): Promise<{ source: string; sha256: string }>;
  queueReady(signal: AbortSignal): Promise<boolean>;
  claim(mode: ClaimMode, key: string, signal: AbortSignal, availability?: NativeAvailability): Promise<Claim | null>;
  heartbeat(task: Claim, signal: AbortSignal): Promise<{ lease_expires_at: string; cancel_requested: boolean }>;
  step(task: Claim, step: StepUpdate, signal: AbortSignal): Promise<void>;
  progress(task: Claim, count: number, signal: AbortSignal): Promise<void>;
  artifact(task: Claim, step: string, bytes: Buffer, signal: AbortSignal): Promise<string>;
  complete(task: Claim, result: Completion, signal: AbortSignal): Promise<void>;
}
export type SessionDriver = (task: Claim, module: BeaconModule,
  execute: (signal: AbortSignal, args?: unknown) => Promise<Completion>, signal: AbortSignal) => Promise<Completion>;
type TakeResult = { status: 'started'; task_id: string } | { status: 'busy' | 'empty' | 'browser_offline' | 'unavailable' };
type ClaimResult = { task: Claim; profiles: string[] } | { status: 'empty' | 'browser_offline' | 'busy' };
export interface LocalAccount { profile: string; entry?: string }

/** What the local panel reports for one claim this device received from Beacon. */
export interface RunRecord {
  claim_id: string;
  task_id: string;
  task_type_id: string;
  task_type_version: number;
  profile: string | null;
  received_at: string;
  finished_at: string | null;
  step: string | null;
  completed_count: number | null;
  state: 'running' | 'succeeded' | 'failed' | 'waiting_human';
  reason: string | null;
}

const historySize = 20;

/** The script the center attached to the last claim of a task; read-only on this side. */
export interface TaskScript {
  version: number;
  instructions: string | null;
  workflow: { id: string; label: string }[];
  received_at: string;
}

/**
 * Resolves the local Profile reserved for one claim.
 *
 * The mapping belongs to a Beacon account, so it applies whenever the claim
 * carries one and the locked definition reads its browser configuration from
 * this machine. A locked v1 definition keeps its historical `params` path: it
 * reserves no slot, so it stays mutually exclusive with every other claim.
 */
export function localAccount(task: Claim, accounts?: Readonly<Record<string, LocalAccount>>) {
  return task.definition.executor_configured === true && task.account ? accounts?.[task.account.id] : undefined;
}

interface RunnerOptions {
  heartbeatMs?: number;
  defaultProfile?: string;
  liepinEntryUrl?: string;
  accountProfiles?: Readonly<Record<string, LocalAccount>>;
  maxConcurrency?: number | null;
  /** Local `id@version` allowlist; versions outside it never execute. */
  taskTypes?: readonly string[];
  /** Local task → Ego Profile binding. This is the part Beacon cannot supply. */
  taskProfile?: (taskId: string) => string | undefined;
  onIdle?: (taskRan: boolean) => void;
}

export class BeaconRunner {
  private readonly lifetime = new AbortController();
  private readonly center: NativeCenter;
  private readonly browser: Browser;
  private readonly driver: SessionDriver;
  private readonly modules: ModuleRegistry;
  private readonly options: RunnerOptions;
  private readonly active = new Map<string, { work: Promise<void>; profile?: string; record: RunRecord }>();
  private readonly recent: RunRecord[] = [];
  private readonly scripts = new Map<string, TaskScript>();
  private claiming?: Promise<ClaimResult>;
  private request?: { mode: ClaimMode; key: string; availability?: NativeAvailability };

  constructor(center: NativeCenter, browser: Browser, driver: SessionDriver, modules: ModuleRegistry, options: RunnerOptions = {}) {
    this.center = center; this.browser = browser; this.driver = driver; this.modules = modules; this.options = options;
  }

  async take(mode: ClaimMode): Promise<TakeResult> {
    if (this.lifetime.signal.aborted) return { status: 'unavailable' };
    const capacity = this.options.maxConcurrency === undefined ? 1 : this.options.maxConcurrency;
    if (this.claiming || (capacity !== null && this.active.size >= capacity)
      || Array.from(this.active.values()).some(run => !run.profile)) return { status: 'busy' };
    const pending = this.claiming = this.claim(mode);
    try {
      const claimed = await pending;
      if (!('task' in claimed)) return claimed;
      const { task, profiles } = claimed;
      const local = localAccount(task, this.options.accountProfiles);
      const profile = this.boundProfile(task, local);
      this.remember(task);
      const record: RunRecord = { claim_id: task.claim_id, task_id: task.id, task_type_id: task.task_type_id,
        task_type_version: task.task_type_version, profile: profile ?? null, received_at: new Date().toISOString(),
        finished_at: null, step: null, completed_count: null, state: 'running', reason: null };
      const work = this.run(task, profiles, local, record).catch(error => {
        log('run_failed', { task: task.id, status: Number((error as { status?: number } | undefined)?.status ?? 0) });
      }).finally(() => {
        this.active.delete(task.claim_id);
        if (!this.lifetime.signal.aborted) this.options.onIdle?.(true);
      });
      this.active.set(task.claim_id, { work, profile, record });
      return { status: 'started', task_id: task.id };
    } catch (error) {
      log('claim_failed', { status: Number((error as { status?: number } | undefined)?.status ?? 0) });
      return { status: 'unavailable' };
    }
    finally { this.claiming = undefined; }
  }

  get activeCount() { return this.active.size; }

  /** The script last received for a task, or null before its first claim. */
  script(taskId: string): TaskScript | null {
    return this.scripts.get(taskId) ?? null;
  }

  /** Which Profile a claim runs in: account binding, local task binding, then default. */
  private boundProfile(task: Claim, local?: LocalAccount) {
    return local?.profile ?? this.options.taskProfile?.(task.task_type_id) ?? this.options.defaultProfile;
  }

  /** Keeps the received script so the local panel can show it without asking the center again. */
  private remember(task: Claim) {
    const definition = task.definition as { instructions?: string; workflow?: { id: string; label: string }[] };
    this.scripts.set(task.task_type_id, {
      version: task.task_type_version,
      instructions: typeof definition.instructions === 'string' && definition.instructions.trim() ? definition.instructions.trim() : null,
      workflow: (definition.workflow ?? []).map(step => ({ id: step.id, label: step.label })),
      received_at: new Date().toISOString(),
    });
  }

  /** Claims this device is running right now, for the local panel. */
  claims(): RunRecord[] {
    return Array.from(this.active.values(), run => ({ ...run.record }));
  }

  /** The most recently finished claims, newest last. */
  history(): RunRecord[] {
    return this.recent.map(record => ({ ...record }));
  }

  /**
   * The client a module talks through. It forwards verbatim and records the two
   * facts the local panel shows: the current step and the confirmed count.
   */
  private observe(record: RunRecord, waits: readonly StepWait[]): NativeCenter {
    const center = this.center;
    const waitsByStep = new Map(waits.map(wait => [wait.step_id, wait]));
    const startAfter = new Map<string, number>();
    const completed = new Set<string>();
    let completedAt: number | undefined;
    return {
      queueReady: signal => center.queueReady(signal),
      claim: (mode, key, signal, availability) => center.claim(mode, key, signal, availability),
      heartbeat: (task, signal) => center.heartbeat(task, signal),
      script: center.script?.bind(center),
      async step(task, update, signal) {
        const stepId = update.step_id;
        const wait = waitsByStep.get(stepId);
        if (update.status === 'running' && wait) {
          const due = startAfter.get(stepId) ?? (completedAt ?? performance.now()) + wait.min_ms + randomInt(wait.jitter_ms + 1);
          startAfter.set(stepId, due);
          let remaining = due - performance.now();
          while (remaining > 0) {
            await delay(Math.ceil(remaining), undefined, { signal });
            remaining = due - performance.now();
          }
          signal.throwIfAborted();
        }
        const at = performance.now();
        await center.step(task, update, signal);
        record.step = stepId;
        if (waits.length && update.status === 'completed' && !completed.has(stepId)) {
          completed.add(stepId);
          completedAt = at;
        }
      },
      async progress(task, count, signal) {
        record.completed_count = count;
        await center.progress(task, count, signal);
      },
      artifact: (task, step, bytes, signal) => center.artifact(task, step, bytes, signal),
      complete: (task, result, signal) => center.complete(task, result, signal),
    };
  }

  private async claim(mode: ClaimMode): Promise<ClaimResult> {
    const signal = this.lifetime.signal;
    if (!this.request && mode === 'automatic' && !await this.center.queueReady(signal)) return { status: 'empty' } as const;
    const profiles = await this.browser.profiles(signal).catch((): string[] => []);
    signal.throwIfAborted();
    if (!profiles.length) return { status: 'browser_offline' } as const;
    const configured = this.options.accountProfiles;
    const busy = new Set(Array.from(this.active.values()).map(run => run.profile));
    const availability = configured ? {
      available_account_ids: Object.entries(configured).filter(([, account]) => profiles.includes(account.profile) && !busy.has(account.profile))
        .map(([id]) => id), allow_unbound: this.active.size === 0,
    } : undefined;
    if (!this.request && availability && !availability.allow_unbound && !availability.available_account_ids.length) return { status: 'busy' };
    const request = this.request ??= { mode, key: randomUUID(), availability };
    try {
      const task = await this.center.claim(request.mode, request.key, signal, request.availability);
      this.request = undefined;
      return task ? { task, profiles } : { status: 'empty' } as const;
    } catch (error) {
      if (lostLease(error) || authFailure(error)) this.request = undefined;
      throw error;
    }
  }

  private async run(task: Claim, profiles: string[], local: LocalAccount | undefined, record: RunRecord) {
    const lease = new AbortController(), heartbeats = new AbortController();
    const signal = AbortSignal.any([this.lifetime.signal, lease.signal]);
    const heartbeatSignal = AbortSignal.any([signal, heartbeats.signal]);
    const interval = this.options.heartbeatMs ?? 30_000;
    let expiry: NodeJS.Timeout | undefined;
    function expiresAt(at: string) {
      clearTimeout(expiry);
      const remaining = Date.parse(at) - Date.now();
      if (!(remaining > 0)) { lease.abort(); return; }
      expiry = setTimeout(() => lease.abort(), remaining);
    }
    const pulse = async () => {
      const answer = await this.center.heartbeat(task, heartbeatSignal);
      if (answer.cancel_requested) lease.abort();
      else if (!heartbeatSignal.aborted) expiresAt(answer.lease_expires_at);
    };
    const renew = async () => {
      let failures = 0;
      while (!heartbeatSignal.aborted) {
        try {
          await delay(interval, undefined, { signal: heartbeatSignal });
          await pulse();
          failures = 0;
        } catch (error) {
          if (heartbeatSignal.aborted) return;
          if (lostLease(error) || authFailure(error) || ++failures >= 3) lease.abort();
        }
      }
    };
    expiresAt(task.lease_expires_at);
    let renewing: Promise<void> | undefined;
    try {
      let outcome: Completion;
      try {
        signal.throwIfAborted();
        await pulse();
        signal.throwIfAborted();
        renewing = renew();
        const bound = this.boundProfile(task, local);
        const unavailable = Boolean(bound && !profiles.includes(bound))
          || (task.definition.executor_configured === true && Boolean(task.account) && !local);
        const module = this.modules.route(task, this.options.taskTypes);
        if (!module) {
          // Locked claim with no registered implementation: report it without touching the browser.
          log('unrouted', { task: task.id, type: task.task_type_id, version: task.task_type_version });
          outcome = { outcome: 'failed', error: { code: 'EXECUTOR_ERROR',
            message: `本机未注册任务版本 ${task.task_type_id}@${task.task_type_version}`, retryable: false } };
        } else if (unavailable) {
          outcome = { outcome: 'waiting_human', wait_reason: 'BROWSER_UNAVAILABLE' };
        } else {
          const entryUrl = local?.entry ?? this.options.liepinEntryUrl;
          const observed = this.observe(record, task.step_waits ?? []);
          outcome = await this.driver(task, module, (toolSignal, args) => module.run({
            task, browser: this.browser, center: observed, signal: AbortSignal.any([signal, toolSignal]), args,
            profiles, profile: bound, local, defaultProfile: this.options.defaultProfile, entryUrl,
          }), signal);
        }
      } catch (error) {
        if (lostLease(error)) lease.abort();
        if (authFailure(error)) { log('auth', { task: task.id }); lease.abort(); }
        if (signal.aborted) return;
        log('run_error', { task: task.id, status: Number((error as { status?: number } | undefined)?.status ?? 0) });
        /* 模块自己判定过的失败原因优先（例如模型额度不可用、动作没做完），
         * 没有就退回到通用文案。 */
        const detail = (error as { beaconError?: { code: string; message: string; retryable: boolean } })?.beaconError;
        outcome = detail ? { outcome: 'failed', error: { ...detail } } : executorFailure('DSH 未完成本单任务');
      }
      if (outcome.outcome !== 'succeeded') {
        const reason = outcome.outcome === 'waiting_human' ? outcome.wait_reason : outcome.error.code;
        log('outcome', { task: task.id, outcome: outcome.outcome, reason });
      }
      record.state = outcome.outcome;
      record.reason = outcome.outcome === 'waiting_human' ? outcome.wait_reason
        : outcome.outcome === 'failed' ? outcome.error.code : null;
      record.finished_at = new Date().toISOString();
      this.recent.push(record);
      if (this.recent.length > historySize) this.recent.shift();
      if (!signal.aborted) await this.center.complete(task, outcome, signal);
    } finally {
      heartbeats.abort();
      clearTimeout(expiry);
      await renewing;
    }
  }

  async idle() {
    while (this.claiming || this.active.size) {
      await Promise.allSettled([this.claiming, ...Array.from(this.active.values(), entry => entry.work)]);
    }
  }
  async stop() { this.lifetime.abort(); await this.idle(); }
}
