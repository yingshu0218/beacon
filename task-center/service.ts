import type { Config, WorkerIdentity } from './config.ts';
import { type Repository, Store } from './storage/store.ts';
import { allowedTransition, assertHeld, expiration } from './state.ts';
import { type Actor, type ArtifactKind, type Claim, type Completion, type CreateTask, type EventRow, type ExecutionError,
  type Status, type TaskRow, conflict, forbidden, id, invalid, missing, publicTask, timing } from './model.ts';

function failurePatch(task: TaskRow, error: ExecutionError, now: Date): { status: Status; fields: Partial<TaskRow> } {
  const retry = error.retryable && task.attempt < task.max_attempts;
  return { status: retry ? 'pending' : 'failed', fields: { error: JSON.stringify(error),
    scheduled_at: retry ? new Date(now.getTime() + timing.retryMs).toISOString() : task.scheduled_at,
    finished_at: retry ? null : now.toISOString() } };
}

async function transition(repo: Repository, task: TaskRow, to: Status, actor: Actor, actorId: string,
  at: string, fields: Partial<TaskRow>, note: string | null = null, eventId = id('evt')) {
  if (!allowedTransition(task.status, to, actor)) throw conflict('不允许此状态流转');
  const leaving = task.status === 'running';
  const event: EventRow = { id: eventId, task_id: task.id, client_id: task.client_id, from_status: task.status,
    to_status: to, claim_id: leaving ? task.claim_id : null, actor_type: actor, actor_id: actorId, note, created_at: at, updated_at: at };
  const release = leaving ? { executor_id: null, claim_id: null, lease_expires_at: null } : {};
  await repo.updateTask(task, { ...release, ...fields, status: to, updated_at: at });
  await repo.appendEvent(event);
}

export class TaskService {
  private store: Store;
  private config: Config;
  private clock: () => Date;
  constructor(store: Store, config: Config, clock: () => Date) {
    this.store = store; this.config = config; this.clock = clock;
  }
  async create(client: string, input: CreateTask) {
    if (client !== input.client_id) throw forbidden();
    return this.store.write(async repo => {
      await repo.activeClient(client);
      const old = await repo.byKey(client, input.idempotency_key);
      if (old) return { created: false, task_id: old.id, status: old.status };
      const type = await repo.definition(input.task_type_id);
      if (!this.store.validators.get(type).input(input.params)) throw invalid('params 不符合任务输入结构');
      if (input.account_id) {
        const account = await repo.account(client, input.account_id);
        if (!account) throw missing('账号');
        if (account.site_id !== type.site_id) throw invalid('账号与任务站点不匹配');
      }
      const now = this.clock().toISOString();
      const task: TaskRow = { id: id('task'), client_id: client, task_type_id: type.id, task_type_version: type.version, status: 'pending',
        params: JSON.stringify(input.params), priority: 0, executor_kind: type.executor_kind, account_id: input.account_id ?? null,
        idempotency_key: input.idempotency_key, source: JSON.stringify({ entry: 'api' }), attempt: 0, max_attempts: timing.maxAttempts,
        scheduled_at: now, executor_id: null, claim_id: null, lease_expires_at: null, started_at: null, finished_at: null,
        result: null, error: null, wait_reason: null, flow_run_id: null, flow_step: null, created_at: now, updated_at: now };
      await repo.insertTask(task);
      return { created: true, task_id: task.id, status: task.status };
    });
  }
  detail(client: string, taskId: string) {
    return this.store.read(async repo => {
      await repo.activeClient(client);
      const task = await repo.task(client, taskId);
      return { task: publicTask(task), events: await repo.events(client, taskId), artifacts: await repo.artifacts(client, taskId) };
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
  claim(who: WorkerIdentity, executorId: string): Promise<{ task: Claim | null }> {
    return this.store.write(async repo => {
      await repo.activeClient(who.clientId);
      const executor = await repo.executor(who, executorId);
      const now = this.clock();
      const task = await repo.nextTask(who.clientId, executor, now);
      if (!task) return { task: null };
      const type = await repo.definition(task.task_type_id, task.task_type_version);
      const site = await repo.getSite(type.site_id);
      if (!site) throw missing('站点');
      const account = task.account_id ? await repo.account(who.clientId, task.account_id) : null;
      const claimId = id('evt'), attempt = task.attempt + 1;
      const lease = new Date(now.getTime() + timing.leaseMs).toISOString();
      await transition(repo, task, 'running', 'worker', executorId, now.toISOString(), {
        executor_id: executorId, claim_id: claimId, attempt, lease_expires_at: lease, started_at: now.toISOString(),
        finished_at: null, wait_reason: null, error: null, result: null }, null, claimId);
      return { task: { id: task.id, client_id: task.client_id, task_type_id: type.id, task_type_version: type.version,
        attempt, claim_id: claimId, params: JSON.parse(task.params), definition: type,
        site: { id: site.id, notes: site.notes }, account: account ? { id: account.id, label: account.label } : null,
        lease_expires_at: lease } };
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
        if (request.result !== undefined && this.store.validators.get(type).output(request.result)) {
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
