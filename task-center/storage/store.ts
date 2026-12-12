import type { JdQuery, JdSnapshot } from '../jd.ts';
import knex, { type Knex } from 'knex';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config, WorkerIdentity } from '../config.ts';
import { readDefinitions, Validators } from '../definitions.ts';
import { canRunOrchestration, conflict, forbidden, id, missing, nativeTaskType, taskOrchestration, type Account, type ArtifactKind, type ArtifactRow, type ClaimMode,
  type Definition, type EventRow, type Executor, type NativeAvailability, type NativeRegistration, type ProjectRow, type Site,
  type Status, type TaskRow, type DailyPlanRow, type ScriptPackageRow, type ScriptPackageView, type ScriptRef, type ScriptPlatform, type TaskTypeScriptRow } from '../model.ts';
import { initializeSchema } from './schema.ts';

type Driver = { pragma: (setting: string) => unknown };
type Catalog = Awaited<ReturnType<typeof readDefinitions>>;
type TypeRow = { id: string; version: number; definition: string };
export type ExecutionBoardRow = TaskRow & { project_name: string | null; actual_name: string | null; target_name: string | null };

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
        const devices = await trx('device_enrollments').where({ client_id: c.id, status: 'approved' });
        for (const device of devices) config.bindDevice(c.id, device.name, device.token_hash);
        if (c.mcpBindings.length) {
          await trx('executors').where({ status: 'online' })
            .whereIn(['name', 'token_hash'], c.mcpBindings.map(binding => [binding.name, binding.hash]))
            .update({ status: 'offline', updated_at: fields.updated_at });
        }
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
  async saveJd(client_id: string, requested: string | undefined, snapshot: JdSnapshot,
    document: { format: 'docx' | 'text'; sha256: string; content: string }, now: string) {
    const current = requested ? await this.db('job_descriptions').where({ client_id, id: requested }).first('version') : null;
    if (requested && !current) throw missing('职位档案');
    const documentId = id('doc');
    const stamps = { created_at: now, updated_at: now };
    const inserted = await this.db('job_documents').insert({ client_id, id: documentId, ...document, ...stamps })
      .onConflict(['client_id', 'format', 'sha256']).ignore().returning('id');
    if (!inserted.length) {
      const original = await this.db('job_documents').where({ client_id, format: document.format, sha256: document.sha256 }).first('id');
      const prior = await this.db('job_description_versions').where({ client_id, document_id: original.id }).first('jd_id', 'version');
      if (requested && requested !== prior.jd_id) throw conflict('该原件已属于其他职位档案');
      return this.getJd(client_id, prior);
    }
    const jd_id = requested ?? id('jd');
    const version = Number(current?.version ?? 0) + 1;
    const fields = { version, title: snapshot.title, company: snapshot.company, city: snapshot.city, updated_at: now };
    if (current) {
      const changed = await this.db('job_descriptions').where({ client_id, id: jd_id, version: current.version }).update(fields);
      if (!changed) throw conflict('职位已更新，请重新核对');
    } else {
      await this.db('job_descriptions').insert({ client_id, id: jd_id, ...fields, created_at: now });
    }
    await this.db('job_description_versions').insert({ client_id, jd_id, version, id: id('jdv'),
      document_id: documentId, snapshot: JSON.stringify(snapshot), ...stamps });
    return this.getJd(client_id, { jd_id, version });
  }

  async getJd(client_id: string, query: JdQuery) {
    const versions = this.db('job_description_versions').where({ client_id, jd_id: query.jd_id });
    if (query.version !== undefined) versions.where({ version: query.version });
    const row = await versions.orderBy('version', 'desc').first();
    if (!row) throw missing('职位档案');
    const document = await this.db('job_documents').where({ client_id, id: row.document_id })
      .first('format', 'sha256', ...(query.include_source ? ['content'] : []));
    const snapshot: JdSnapshot = JSON.parse(row.snapshot);
    const source = query.include_source && (document.format === 'text'
      ? { text: Buffer.from(document.content, 'base64').toString('utf8') } : { docx_base64: document.content as string });
    return { ...snapshot, jd_id: query.jd_id, version: Number(row.version), created_at: row.created_at as string,
      format: document.format as string, sha256: document.sha256 as string, ...(source ? { source } : {}) };
  }

  async listJds(client_id: string, limit: number, before?: string) {
    const query = this.db('job_descriptions').where({ client_id });
    if (before) query.where('id', '<', before);
    const rows = await query.select('id as jd_id', 'version', 'title', 'company', 'city', 'updated_at')
      .orderBy('id', 'desc').limit(limit + 1);
    const jds = rows.slice(0, limit);
    return { jds, next_before: rows.length > limit ? jds[limit - 1].jd_id as string : null };
  }

  /* 运营数据下发：同一 client 下按 name 一条，版本单调递增 */
  async putContent(client_id: string, name: string, version: number, sha256: string, payload: string, now: string) {
    const current = await this.db('executor_contents').where({ client_id, name }).first('version');
    if (current && Number(current.version) >= version) {
      const error = new Error('版本必须大于当前版本 ' + current.version);
      (error as { code?: string }).code = 'CONFLICT';
      throw error;
    }
    const stamps = { updated_at: now };
    if (current) {
      await this.db('executor_contents').where({ client_id, name }).update({ version, sha256, payload, ...stamps });
    } else {
      await this.db('executor_contents').insert({ id: id('cnt'), client_id, name, version, sha256, payload, created_at: now, ...stamps });
    }
    return { name, version, sha256, updated_at: now };
  }

  listContents(client_id: string) {
    return this.db('executor_contents').where({ client_id })
      .select('name', 'version', 'sha256', 'updated_at').orderBy('name', 'asc');
  }

  async getContent(client_id: string, name: string) {
    const row = await this.db('executor_contents').where({ client_id, name }).first();
    if (!row) return undefined;
    return { name: row.name as string, version: Number(row.version), sha256: row.sha256 as string,
      payload: row.payload as string, updated_at: row.updated_at as string };
  }

  approvedDevice(clientId: string, hash: string) {
    return this.db('device_enrollments').where({ client_id: clientId, token_hash: hash, status: 'approved' })
      .first('id', 'status');
  }

  private pendingCutoff(now: string) {
    return new Date(Date.parse(now) - 24 * 3600_000).toISOString();
  }

  async enrollDevice(clientId: string, hash: string, name: string, platform: string, now: string) {
    await this.activeClient(clientId);
    const pending = { client_id: clientId, status: 'pending' };
    await this.db('device_enrollments').where(pending).where('created_at', '<=', this.pendingCutoff(now)).delete();
    const identity = { client_id: clientId, token_hash: hash };
    const existing = await this.db('device_enrollments').where(identity).first('id', 'status');
    if (existing) return existing;
    const count = await this.db('device_enrollments').where(pending).count({ count: '*' }).first();
    if (Number(count?.count) >= 100) throw conflict('待审设备已达上限');
    const deviceId = id('dev');
    const row = { id: deviceId, status: 'pending' };
    await this.db('device_enrollments').insert({ ...identity, ...row, name: name + '-' + deviceId.slice(-8),
      platform, created_at: now, updated_at: now });
    return row;
  }

  pendingDevices(clientId: string, now: string) {
    return this.db('device_enrollments').where({ client_id: clientId, status: 'pending' })
      .where('created_at', '>', this.pendingCutoff(now)).select('id', 'name', 'platform', 'created_at').orderBy('created_at', 'desc');
  }

  async approveDevice(clientId: string, deviceId: string, now: string) {
    const where = { client_id: clientId, id: deviceId };
    await this.activeClient(clientId);
    const device = await this.db('device_enrollments').where(where)
      .andWhere(query => query.where('status', 'approved').orWhere('created_at', '>', this.pendingCutoff(now)))
      .first('name', 'token_hash');
    if (!device) throw missing('设备申请');
    await this.db('device_enrollments').where({ ...where, status: 'pending' }).update({ status: 'approved', updated_at: now });
    return device;
  }

  async pluginRelease(clientId: string) {
    const row = await this.db('plugin_releases').where({ client_id: clientId }).first('envelope');
    return row ? JSON.parse(row.envelope) as { payload: string; signature: string } : null;
  }

  async publishPluginRelease(clientId: string, release: { payload: string; signature: string }, now: string) {
    const fields = { envelope: JSON.stringify(release), updated_at: now };
    await this.db('plugin_releases').insert({ client_id: clientId, ...fields, created_at: now })
      .onConflict('client_id').merge(fields);
  }

  constructor(db: Knex) { this.db = db; }

  clientIds(activeOnly = false): Promise<string[]> {
    const query = this.db('clients');
    if (activeOnly) query.where({ status: 'active' });
    return query.pluck('id');
  }
  async activeClient(clientId: string) {
    const client = await this.db('clients').where({ id: clientId, status: 'active' }).first<{ id: string; name: string }>('id', 'name');
    if (!client) throw forbidden();
    return client;
  }
  async definition(type: string, version?: number): Promise<Definition> {
    const q = this.db<TypeRow>('task_types').where({ id: type });
    if (version !== undefined) q.where({ version });
    const row = await q.orderBy('version', 'desc').first();
    if (!row) throw missing('任务类型');
    return JSON.parse(row.definition);
  }
  async latestDefinitions(): Promise<Definition[]> {
    const rows = await this.db<TypeRow>('task_types').orderBy('id').orderBy('version', 'desc');
    return rows.filter((row, i) => row.id !== rows[i - 1]?.id).map(row => JSON.parse(row.definition));
  }
  getSite(site: string) { return this.db<Site>('sites').where({ id: site }).first(); }
  /** This workspace's Chinese template names; a missing row means "use the definition". */
  async templateNames(client: string) {
    const rows = await this.db('task_type_names').where({ client_id: client })
      .select<{ task_type_id: string; display_name: string }[]>('task_type_id', 'display_name');
    return new Map(rows.map(row => [row.task_type_id, row.display_name]));
  }
  saveTemplateName(client: string, type: string, name: string, at: string) {
    return this.db('task_type_names').insert({ client_id: client, task_type_id: type, display_name: name, created_at: at, updated_at: at })
      .onConflict(['client_id', 'task_type_id']).merge({ display_name: name, updated_at: at });
  }
  clearTemplateName(client: string, type: string) {
    return this.db('task_type_names').where({ client_id: client, task_type_id: type }).delete();
  }
  scriptPackage(client: string, name: string, version: number, platform: ScriptPlatform) {
    return this.db<ScriptPackageRow>('script_packages')
      .where({ client_id: client, name, version, platform }).first();
  }
  /** Exact platform first, then the platform-neutral `any` artifact. */
  async scriptPackageFor(client: string, name: string, version: number, platform: ScriptPlatform, apiVersion: number) {
    for (const candidate of platform === 'any' ? ['any'] as const : [platform, 'any'] as const) {
      const row = await this.db<ScriptPackageRow>('script_packages')
        .where({ client_id: client, name, version, platform: candidate, api_version: apiVersion }).first();
      if (row) return row;
    }
    return undefined;
  }
  async latestScriptVersion(client: string, name: string) {
    return (await this.db<ScriptPackageRow>('script_packages').where({ client_id: client, name })
      .orderBy('version', 'desc').first('version'))?.version;
  }
  async runningScriptVersions(client: string, now: Date) {
    const rows = await this.db<TaskRow>('tasks').where({ client_id: client, status: 'running' })
      .where('lease_expires_at', '>', now.toISOString()).whereNotNull('script').pluck('script');
    const versions = new Map<string, number>();
    for (const raw of rows) {
      const { name, version } = JSON.parse(raw!) as ScriptRef;
      versions.set(name, Math.max(version, versions.get(name) ?? version));
    }
    return versions;
  }
  listScriptPackages(client: string, name?: string) {
    const query = this.db<ScriptPackageRow>('script_packages').where({ client_id: client });
    if (name) query.where({ name });
    return query.select<ScriptPackageView[]>('id', 'name', 'version', 'platform', 'entry', 'sha256', 'api_version', 'created_at')
      .orderBy('name').orderBy('version', 'desc').orderBy('platform');
  }
  insertScriptPackage(row: ScriptPackageRow) {
    return this.db<ScriptPackageRow>('script_packages').insert(row);
  }
  taskTypeScript(client: string, taskTypeId: string, version: number) {
    return this.db<TaskTypeScriptRow>('task_type_scripts')
      .where({ client_id: client, task_type_id: taskTypeId, task_type_version: version }).first();
  }
  saveTaskTypeScript(row: TaskTypeScriptRow) {
    return this.db<TaskTypeScriptRow>('task_type_scripts').insert(row)
      .onConflict(['client_id', 'task_type_id', 'task_type_version'])
      .merge({ script_name: row.script_name, api_version: row.api_version, pinned_version: row.pinned_version, updated_at: row.updated_at });
  }
  deleteTaskTypeScript(client: string, taskTypeId: string, version: number) {
    return this.db('task_type_scripts').where({ client_id: client, task_type_id: taskTypeId, task_type_version: version }).delete();
  }
  insertAccount(row: Account, at: string) {
    return this.db('accounts').insert({ ...row, created_at: at, updated_at: at });
  }
  account(client: string, accountId: string) { return this.db<Account>('accounts').where({ client_id: client, id: accountId }).first(); }
  accounts(client: string) { return this.db<Account>('accounts').where({ client_id: client }).orderBy('label').orderBy('id'); }
  async project(client: string, projectId: string) {
    const row = await this.db<ProjectRow>('projects').where({ client_id: client, id: projectId }).first();
    if (!row) throw missing('项目');
    return { ...row, allow_parallel: Boolean(row.allow_parallel) };
  }
  projectKey(client: string, key: string) {
    return this.db('project_requests').where({ client_id: client, idempotency_key: key }).first<{ project_id: string }>('project_id');
  }
  saveProjectKey(client: string, key: string, project: string, at: string) {
    return this.db('project_requests').insert({ client_id: client, idempotency_key: key, project_id: project, created_at: at, updated_at: at });
  }
  projectSource(client: string, type: string, source: string) {
    return this.db<ProjectRow>('projects').where({ client_id: client, task_type_id: type, source_key: source }).first();
  }
  async projects(client: string, template?: string) {
    const query = this.db<ProjectRow>('projects').where({ client_id: client });
    if (template) query.where({ task_type_id: template });
    return (await query.orderBy('updated_at', 'desc').orderBy('id')).map(({ materials, ...row }) =>
      ({ ...row, allow_parallel: Boolean(row.allow_parallel) }));
  }
  insertProject(row: ProjectRow) { return this.db<ProjectRow>('projects').insert(row); }
  updateProject(client: string, id: string, fields: Partial<ProjectRow>) {
    return this.db<ProjectRow>('projects').where({ client_id: client, id }).update(fields);
  }
  restoreAccount(client: string, id: string, at: string) {
    return this.db('accounts').where({ client_id: client, id, site_id: 'xiaohongshu', status: 'login_expired' })
      .update({ status: 'active', updated_at: at });
  }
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
  async mcpExecutors(bindings: { name: string; hash: string }[]) {
    const rows = await this.db('executors').whereIn(['name', 'token_hash'], bindings.map(b => [b.name, b.hash]))
      .select<(Pick<Executor, 'id' | 'name' | 'kinds' | 'native_registration'> & { last_heartbeat_at: string })[]>(
        'id', 'name', 'kinds', 'last_heartbeat_at', 'native_registration')
      .orderBy('name');
    return rows.map(({ native_registration, ...row }) => ({ ...row, kinds: JSON.parse(row.kinds) as string[],
      ...(native_registration ? JSON.parse(native_registration) as NativeRegistration : {}) }));
  }
  saveNativeRegistration(executor: Executor, registration: NativeRegistration, at: string) {
    const native_registration = JSON.stringify(registration);
    if (executor.native_registration === native_registration) return;
    return this.db<Executor & { updated_at: string }>('executors').where({ id: executor.id, token_hash: executor.token_hash })
      .update({ native_registration, updated_at: at });
  }
  updateMcpPresence(who: WorkerIdentity, online: boolean, at: string) {
    return this.db('executors').where({ name: who.name, token_hash: who.hash }).update({
      status: online ? 'online' : 'offline', updated_at: at, ...(online ? { last_heartbeat_at: at } : {}),
    });
  }
  async task(client: string, taskId: string) {
    const row = await this.db<TaskRow>('tasks').where({ client_id: client, id: taskId }).first();
    if (!row) throw missing('任务');
    return row;
  }
  byKey(client: string, key: string) { return this.db<TaskRow>('tasks').where({ client_id: client, idempotency_key: key }).first(); }
  async tasks(client: string, limit: number, before?: string, status?: Status, template?: string, project?: string) {
    const query = this.db<TaskRow>('tasks').where({ client_id: client })
      .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit);
    if (status) query.where({ status });
    if (template) query.where({ task_type_id: template });
    if (project) query.where({ project_id: project });
    if (before) {
      const cursor = await this.task(client, before);
      query.andWhere(q => q.where('created_at', '<', cursor.created_at)
        .orWhere(r => r.where('created_at', cursor.created_at).where('id', '<', cursor.id)));
    }
    return query;
  }
  async completedTasks(client: string, template?: string, project?: string) {
    const query = this.db('tasks').where({ client_id: client, status: 'succeeded' });
    if (template) query.where({ task_type_id: template });
    if (project) query.where({ project_id: project });
    const row = await query.count('* as total').first();
    return Number(row!.total);
  }
  async activeTemplateExecutors(client: string, template?: string, project?: string) {
    const query = this.db('tasks').join('executors', 'tasks.executor_id', 'executors.id')
      .where({ 'tasks.client_id': client, 'tasks.status': 'running' });
    if (template) query.where('tasks.task_type_id', template);
    if (project) query.where('tasks.project_id', project);
    const rows = await query
      .select('executors.id', 'executors.name').count('* as running_tasks')
      .groupBy('executors.id', 'executors.name').orderBy('executors.name').orderBy('executors.id');
    return rows.map(({ id, name, running_tasks }) => ({ id, name, running_tasks: Number(running_tasks) }));
  }
  activeExecutions(client: string, now: string, executors: string[]) {
    return this.db<TaskRow>('tasks').where({ client_id: client, status: 'running' }).whereIn('executor_id', executors)
      .where('lease_expires_at', '>', now).orderBy('started_at').orderBy('id');
  }
  private executionRows(client: string) {
    return this.db('tasks').where('tasks.client_id', client)
      .leftJoin('projects as p', function () {
        this.on('tasks.project_id', '=', 'p.id').andOn('tasks.client_id', '=', 'p.client_id');
      }).leftJoin('executors as actual', 'tasks.executor_id', 'actual.id')
      .leftJoin('executors as target', 'tasks.target_executor_id', 'target.id')
      .select<ExecutionBoardRow[]>(
        'tasks.*', 'p.name as project_name', 'actual.name as actual_name', 'target.name as target_name');
  }
  executionBoard(client: string, now: string, from: string, until: string, includeDrafts: boolean) {
    const query = this.executionRows(client);
    return Promise.all([
      query.clone().where('tasks.status', 'running').where('tasks.lease_expires_at', '>', now).orderBy('tasks.started_at').orderBy('tasks.id'),
      query.clone().where('tasks.planned_at', '>=', from).where('tasks.planned_at', '<', until).orderBy('tasks.planned_at').orderBy('tasks.id'),
      includeDrafts ? query.clone().where({ 'tasks.status': 'pending', 'tasks.dispatch_mode': 'enqueue' })
        .whereNotNull('tasks.target_executor_id').orderBy('tasks.created_at', 'desc').orderBy('tasks.id', 'desc') : [],
    ]);
  }
  async assignedExecutionRows(client: string, executor: string, limit: number, before?: string, taskId?: string) {
    const query = this.executionRows(client).where('tasks.target_executor_id', executor)
      .orderBy('tasks.created_at', 'desc').orderBy('tasks.id', 'desc').limit(limit);
    if (taskId) return query.where('tasks.id', taskId);
    if (before) {
      const cursor = await this.task(client, before);
      if (cursor.target_executor_id !== executor) throw missing('任务');
      query.andWhere(q => q.where('tasks.created_at', '<', cursor.created_at)
        .orWhere(r => r.where('tasks.created_at', cursor.created_at).where('tasks.id', '<', cursor.id)));
    }
    return query;
  }
  insertTask(row: TaskRow) { return this.db<TaskRow>('tasks').insert(row); }
  dailyPlans(client_id: string, enabled?: boolean) {
    const query = this.db<DailyPlanRow>('daily_plans').where({ client_id });
    if (enabled !== undefined) query.where({ enabled });
    return query.orderBy('id');
  }
  dailyPlanByKey(client_id: string, idempotency_key: string) {
    return this.db<DailyPlanRow>('daily_plans').where({ client_id, idempotency_key }).first();
  }
  async dailyPlan(client_id: string, id: string) {
    const row = await this.db<DailyPlanRow>('daily_plans').where({ client_id, id }).first();
    if (!row) throw missing('每日计划');
    return row;
  }
  insertDailyPlan(row: DailyPlanRow) { return this.db<DailyPlanRow>('daily_plans').insert(row); }
  updateDailyPlan(client_id: string, id: string, enabled: boolean, updated_at: string) {
    return this.db<DailyPlanRow>('daily_plans').where({ client_id, id }).update({ enabled, updated_at });
  }
  async updateTask(task: TaskRow, patch: Partial<TaskRow>) {
    const query = this.db<TaskRow>('tasks').where({ client_id: task.client_id, id: task.id, status: task.status, claim_id: task.claim_id });
    // Saving and dispatching a scheduled task both leave it pending. Guard those writes independently of status.
    if ('planned_at' in patch) query.where({ dispatch_mode: task.dispatch_mode, planned_at: task.planned_at });
    const count = await query.update(patch);
    if (count !== 1) throw conflict('任务状态已变化');
  }
  appendEvent(event: EventRow) { return this.db<EventRow>('task_events').insert(event); }
  receipt(client: string, task: string, claim: string) {
    return this.db<EventRow>('task_events').where({ client_id: client, task_id: task, claim_id: claim }).first();
  }
  claimRequest(client: string, executor: string, request: string) {
    return this.db<EventRow>('task_events').where({ client_id: client, actor_id: executor, request_id: request, to_status: 'running' }).first();
  }
  events(client: string, task: string) {
    return this.db<EventRow>('task_events').where({ client_id: client, task_id: task }).orderBy('created_at').orderBy('id');
  }
  artifacts(client: string, task: string) {
    return this.db<ArtifactRow>('artifacts').where({ client_id: client, task_id: task }).orderBy('created_at').orderBy('id');
  }
  artifact(client: string, task: string, key: string) {
    return this.db<ArtifactRow>('artifacts').where({ client_id: client, task_id: task, id: key }).first();
  }
  uploadedArtifact(client: string, task: string, claim: string, upload: string) {
    return this.db<ArtifactRow>('artifacts').where({ client_id: client, task_id: task, claim_id: claim, upload_key: upload }).first();
  }
  addArtifact(client: string, task: string, key: string, kind: ArtifactKind, path: string, now: string,
    native?: { claim_id: string; upload_key: string }) {
    return this.db<ArtifactRow>('artifacts').insert({ client_id: client, task_id: task, id: key, kind, path,
      created_at: now, updated_at: now, ...native });
  }
  due(client: string, now: string, cutoff: string) {
    return this.db<TaskRow>('tasks').where({ client_id: client, status: 'running' }).andWhere(q =>
      q.where('lease_expires_at', '<=', now).orWhere('started_at', '<=', cutoff)).pluck('id');
  }
  async nextTask(client: string, executor: Executor, now: Date, mode?: ClaimMode, registration?: NativeRegistration,
    availability?: NativeAvailability, prepare?: (row: TaskRow) => Promise<TaskRow | undefined>) {
    const concurrent = mode && registration?.protocol_version === 1;
    const active = await this.db<TaskRow>('tasks').where({ client_id: client, executor_id: executor.id, status: 'running' })
      .select('project_id');
    const capacity = concurrent ? registration.max_concurrency : 1;
    if (capacity != null && active.length >= capacity) return undefined;
    if (concurrent && active.some(row => row.project_id === null)) return undefined;
    const eligibleAccounts = this.db('accounts').select('id').where({ client_id: client, executor_id: executor.id, status: 'active' });
    const query = this.db<TaskRow>('tasks').where({ client_id: client, status: 'pending' }).where('scheduled_at', '<=', now.toISOString())
      .whereIn('executor_kind', JSON.parse(executor.kinds) as string[]).andWhere(q => q.whereNull('account_id').orWhereIn('account_id', eligibleAccounts))
      .orderBy('priority', 'desc').orderBy('scheduled_at').orderBy('id');
    const ready = (registration?.supported_task_types ?? []).filter(type => type.ready).map(type => [type.id, type.version]);
    if (mode) {
      query.andWhere(q => q.where(legacy => legacy.whereNull('target_executor_id').where({ task_type_id: nativeTaskType }))
        .orWhere(target => target.where('target_executor_id', executor.id).whereIn(['task_type_id', 'task_type_version'], ready)));
    } else {
      query.whereNull('target_executor_id').whereNot('task_type_id', nativeTaskType);
    }
    if (mode === 'automatic') query.where({ dispatch_mode: 'immediate' });
    if (mode === 'manual') {
      query.andWhere(q => q.where({ dispatch_mode: 'immediate' })
        .orWhere(draft => draft.whereNull('planned_at').whereNull('orchestration')));
    }
    if (concurrent) {
      const accounts = (availability?.available_account_ids ?? registration.account_ids ?? [])
        .filter(account => registration.account_ids?.includes(account));
      const unbound = !active.length && (availability?.allow_unbound ?? true);
      query.andWhere(q => {
        q.whereNotNull('project_id').whereIn('account_id', accounts);
        if (unbound) q.orWhereNull('project_id');
      });
    } else {
      query.whereNull('project_id');
    }
    const limited = new Set<string>();
    for (let offset = 0; ; offset += 64) {
      const rows = await query.clone().limit(64).offset(offset);
      for (const row of rows) {
        if (row.step_waits && registration?.step_waits !== true) continue;
        const plan = taskOrchestration(row.orchestration);
        if (plan && !canRunOrchestration(row.task_type_id, row.task_type_version, plan, registration)) continue;
        if (row.project_id && active.some(task => task.project_id === row.project_id)
            && !(await this.project(client, row.project_id)).allow_parallel) continue;
        if (row.account_id && limited.has(row.account_id)) continue;
        if (row.account_id && !await this.withinLimits(client, row.account_id, now)) {
          limited.add(row.account_id);
          continue;
        }
        const candidate = prepare ? await prepare(row) : row;
        if (candidate) return candidate;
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
