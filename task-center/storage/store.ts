import knex, { type Knex } from 'knex';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config, WorkerIdentity } from '../config.ts';
import { readDefinitions, Validators } from '../definitions.ts';
import { conflict, forbidden, id, missing, type Account, type ArtifactKind, type Definition, type EventRow, type Executor, type Site, type TaskRow } from '../model.ts';
import { initializeSchema } from './schema.ts';

type Driver = { pragma: (setting: string) => unknown };
type Catalog = Awaited<ReturnType<typeof readDefinitions>>;
type TypeRow = { id: string; version: number; definition: string };

export class Store {
  readonly db: Knex;
  readonly validators = new Validators();
  constructor(dir: string) {
    this.db = knex({ client: 'better-sqlite3', connection: { filename: join(dir, 'beacon.sqlite') },
      useNullAsDefault: true, pool: { min: 0, max: 1, afterCreate(connection: Driver, done: (err: Error | null, connection?: Driver) => void) {
        try {
          connection.pragma('busy_timeout = 5000');
          connection.pragma('journal_mode = WAL');
          connection.pragma('foreign_keys = ON');
          done(null, connection);
        } catch (e) { done(e as Error); }
      } } });
  }
  async transaction<T>(work: (db: Knex.Transaction) => Promise<T>): Promise<T> {
    const until = Date.now() + 5000;
    for (;;) {
      try { return await this.db.transaction(work); }
      catch (error) {
        // A competing WAL writer can invalidate a read snapshot. Re-select inside a fresh transaction.
        const code = (error as { code?: string }).code;
        if (!code?.startsWith('SQLITE_BUSY') || Date.now() >= until) throw error;
        await delay(10);
      }
    }
  }
  write<T>(work: (repo: Repository) => Promise<T>) {
    return this.transaction(trx => work(new Repository(trx)));
  }
  async read<T>(work: (repo: Repository) => Promise<T>) {
    return this.db.transaction(trx => work(new Repository(trx)));
  }
}

export async function openStore(config: Config, now: Date) {
  const catalog = await readDefinitions(config.definitionsDir);
  await mkdir(config.dataDir, { recursive: true });
  const store = new Store(config.dataDir);
  try {
    await store.transaction(async trx => {
      await initializeSchema(trx);
      await loadCatalog(trx, catalog, store.validators, now.toISOString());
      for (const c of config.clients) {
        const fields = { name: c.name, domains: JSON.stringify(c.domains), updated_at: now.toISOString() };
        await trx('clients').insert({ id: c.id, ...fields, status: 'active', created_at: fields.updated_at })
          .onConflict('id').merge(fields);
      }
    });
    return store;
  } catch (e) { await store.db.destroy(); throw e; }
}

async function loadCatalog(db: Knex.Transaction, catalog: Catalog, validators: Validators, now: string) {
  for (const site of catalog.sites) {
    await db('sites').insert({ ...site, created_at: now, updated_at: now }).onConflict('id').merge({ ...site, updated_at: now });
  }
  for (const definition of catalog.types) {
    if (!await db('sites').where({ id: definition.site_id }).first('id')) throw new Error('任务定义引用了缺失的站点');
    const key = { id: definition.id, version: definition.version };
    const previous = await db<TypeRow>('task_types').where(key).first();
    if (previous && !isDeepStrictEqual(JSON.parse(previous.definition), definition)) throw new Error('任务定义已变化，请增加版本');
    validators.get(definition);
    if (!previous) await db('task_types').insert({ ...key, domain: definition.domain, definition: JSON.stringify(definition), created_at: now, updated_at: now });
  }
}

export class Repository {
  private db: Knex;
  constructor(db: Knex) { this.db = db; }

  clientIds(): Promise<string[]> { return this.db('clients').pluck('id'); }
  async activeClient(clientId: string) {
    const client = await this.db('clients').where({ id: clientId, status: 'active' }).first('id');
    if (!client) throw forbidden();
  }
  async definition(type: string, version?: number): Promise<Definition> {
    const q = this.db<TypeRow>('task_types').where({ id: type });
    if (version !== undefined) q.where({ version });
    const row = await q.orderBy('version', 'desc').first();
    if (!row) throw missing('任务类型');
    return JSON.parse(row.definition);
  }
  getSite(site: string) { return this.db<Site>('sites').where({ id: site }).first(); }
  account(client: string, accountId: string) { return this.db<Account>('accounts').where({ client_id: client, id: accountId }).first(); }
  async expireAccount(client: string, account: string, now: string) {
    await this.db('accounts').where({ client_id: client, id: account }).update({ status: 'login_expired', updated_at: now });
  }
  async register(who: WorkerIdentity, kinds: string[], config: Config, now: string) {
    const fields = { kinds: JSON.stringify(kinds), token_hash: who.hash, status: 'online', last_heartbeat_at: now, updated_at: now };
    await this.db('executors').insert({ id: id('exe'), name: who.name, ...fields, created_at: now }).onConflict('name').merge(fields);
    const executor = await this.db<Executor>('executors').where({ name: who.name }).first();
    const client = config.clients.find(c => c.id === who.clientId)!;
    for (const a of client.accounts.filter(a => a.worker_name === who.name)) {
      const row = await this.account(client.id, a.id);
      const data = { label: a.label, site_id: a.site_id, executor_id: executor!.id, updated_at: now };
      if (row) await this.db('accounts').where({ client_id: client.id, id: a.id }).update(data);
      else await this.db('accounts').insert({ id: a.id, client_id: client.id, ...data, status: 'active', created_at: now });
    }
    return executor!.id;
  }
  async executor(who: WorkerIdentity, executorId: string) {
    const executor = await this.db<Executor>('executors').where({ id: executorId, name: who.name, token_hash: who.hash }).first();
    if (!executor) throw forbidden();
    return executor;
  }
  touchExecutor(executorId: string, now: string) {
    return this.db('executors').where({ id: executorId }).update({ last_heartbeat_at: now, updated_at: now });
  }
  async task(client: string, taskId: string) {
    const row = await this.db<TaskRow>('tasks').where({ client_id: client, id: taskId }).first();
    if (!row) throw missing('任务');
    return row;
  }
  byKey(client: string, key: string) { return this.db<TaskRow>('tasks').where({ client_id: client, idempotency_key: key }).first(); }
  insertTask(row: TaskRow) { return this.db<TaskRow>('tasks').insert(row); }
  async updateTask(task: TaskRow, patch: Partial<TaskRow>) {
    const count = await this.db<TaskRow>('tasks').where({ client_id: task.client_id, id: task.id, status: task.status, claim_id: task.claim_id }).update(patch);
    if (count !== 1) throw conflict('任务状态已变化');
  }
  appendEvent(event: EventRow) { return this.db<EventRow>('task_events').insert(event); }
  receipt(client: string, task: string, claim: string) {
    return this.db<EventRow>('task_events').where({ client_id: client, task_id: task, claim_id: claim }).first();
  }
  events(client: string, task: string) {
    return this.db<EventRow>('task_events').where({ client_id: client, task_id: task }).orderBy('created_at').orderBy('id');
  }
  artifacts(client: string, task: string) {
    return this.db('artifacts').where({ client_id: client, task_id: task }).orderBy('created_at').orderBy('id');
  }
  addArtifact(client: string, task: string, key: string, kind: ArtifactKind, path: string, now: string) {
    return this.db('artifacts').insert({ client_id: client, task_id: task, id: key, kind, path, created_at: now, updated_at: now });
  }
  due(client: string, now: string, cutoff: string) {
    return this.db<TaskRow>('tasks').where({ client_id: client, status: 'running' }).andWhere(q =>
      q.where('lease_expires_at', '<=', now).orWhere('started_at', '<=', cutoff)).pluck('id');
  }
  async nextTask(client: string, executor: Executor, now: Date) {
    const eligibleAccounts = this.db('accounts').select('id').where({ client_id: client, executor_id: executor.id, status: 'active' });
    const query = this.db<TaskRow>('tasks').where({ client_id: client, status: 'pending' }).where('scheduled_at', '<=', now.toISOString())
      .whereIn('executor_kind', JSON.parse(executor.kinds) as string[]).andWhere(q => q.whereNull('account_id').orWhereIn('account_id', eligibleAccounts))
      .orderBy('priority', 'desc').orderBy('scheduled_at').orderBy('id');
    const limited = new Set<string>();
    for (let offset = 0; ; offset += 64) {
      const rows = await query.clone().limit(64).offset(offset);
      for (const row of rows) {
        if (!row.account_id) return row;
        if (limited.has(row.account_id)) continue;
        if (await this.withinLimits(client, row.account_id, now)) return row;
        limited.add(row.account_id);
      }
      if (rows.length < 64) return undefined;
    }
  }
  private async withinLimits(client: string, account: string, now: Date) {
    const a = await this.account(client, account);
    const site = await this.getSite(a!.site_id);
    const running = await this.db('tasks').where({ client_id: client, account_id: account, status: 'running' }).count('* as n').first();
    if (Number(running!.n) >= site!.max_concurrency_per_account) return false;
    const starts = this.db('task_events as e').join('tasks as t', 'e.task_id', 't.id')
      .where({ 'e.client_id': client, 't.client_id': client, 't.account_id': account, 'e.to_status': 'running' });
    const count = await starts.clone().where('e.created_at', '>', new Date(now.getTime() - 3_600_000).toISOString()).count('* as n').first();
    if (Number(count!.n) >= site!.max_tasks_per_hour) return false;
    if (site!.min_interval_seconds === 0) return true;
    const recent = await starts.where('e.created_at', '>', new Date(now.getTime() - site!.min_interval_seconds * 1000).toISOString()).first('e.id');
    return !recent;
  }
}
