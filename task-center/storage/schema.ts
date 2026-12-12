import type { Knex } from 'knex';

function stamps(t: Knex.CreateTableBuilder) {
  t.text('created_at').notNullable();
  t.text('updated_at').notNullable();
}
function key(t: Knex.CreateTableBuilder) { t.text('id').primary().notNullable(); }
function client(t: Knex.CreateTableBuilder) { t.text('client_id').notNullable().references('clients.id'); }
function dispatch(t: Knex.TableBuilder) {
  t.text('dispatch_mode').notNullable().defaultTo('enqueue');
  t.text('workflow_runs').notNullable().defaultTo('[]');
  t.index(['client_id', 'executor_id', 'status']);
  t.index(['client_id', 'created_at', 'id']);
}
function claimRequests(t: Knex.TableBuilder) {
  t.text('request_id').nullable();
  t.unique(['client_id', 'actor_id', 'request_id']);
}
function uploadRequests(t: Knex.TableBuilder) {
  t.text('claim_id').nullable();
  t.text('upload_key').nullable();
  t.unique(['client_id', 'task_id', 'claim_id', 'upload_key']);
}
function assignment(t: Knex.TableBuilder) {
  t.text('task_name').nullable();
  // The create transaction validates this client-scoped binding. Add the column without rebuilding existing task rows.
  t.text('target_executor_id').nullable();
  t.index(['client_id', 'target_executor_id', 'status']);
}
function nativeRegistration(t: Knex.TableBuilder) { t.text('native_registration').nullable(); }
function executionProject(t: Knex.TableBuilder) {
  for (const column of ['project_id', 'role_name', 'resume_session_id']) t.text(column).nullable();
  t.index(['client_id', 'project_id', 'status']);
}
function executionPlanning(t: Knex.TableBuilder) {
  t.text('planned_at').nullable();
  t.text('orchestration').nullable();
  t.index(['client_id', 'planned_at', 'id']);
}

const tables: [string, (t: Knex.CreateTableBuilder) => void][] = [
  ['clients', t => {
    key(t); t.text('name').notNullable(); t.text('domains').notNullable(); t.text('status').notNullable();
  }],
  ['job_descriptions', t => {
    key(t); client(t);
    t.integer('version').notNullable();
    for (const field of ['title', 'company', 'city']) t.text(field).notNullable();
    t.index(['client_id', 'id']);
  }],
  ['job_documents', t => {
    key(t); client(t);
    t.text('format').notNullable(); t.text('sha256').notNullable(); t.text('content').notNullable();
    t.unique(['client_id', 'format', 'sha256']);
  }],
  ['job_description_versions', t => {
    key(t); client(t);
    t.text('jd_id').notNullable().references('job_descriptions.id');
    t.text('document_id').notNullable().references('job_documents.id');
    t.integer('version').notNullable(); t.text('snapshot').notNullable();
    t.unique(['client_id', 'jd_id', 'version']);
    t.unique(['client_id', 'document_id']);
  }],
  ['device_enrollments', t => {
    key(t); client(t);
    t.text('name').notNullable();
    t.text('platform').notNullable();
    t.text('token_hash').notNullable().unique();
    t.text('status').notNullable();
    t.index(['client_id', 'status']);
  }],
  ['plugin_releases', t => {
    client(t); t.primary(['client_id']); t.text('envelope').notNullable();
  }],
  ['sites', t => {
    key(t); t.integer('max_concurrency_per_account').notNullable().defaultTo(1);
    t.integer('max_tasks_per_hour').notNullable(); t.integer('min_interval_seconds').notNullable(); t.text('notes').notNullable();
  }],
  ['task_types', t => {
    t.text('id').notNullable(); t.integer('version').notNullable(); t.primary(['id', 'version']);
    t.text('domain').notNullable(); t.text('definition').notNullable();
  }],
  /* 版本化执行脚本：同一 name+version 的不同平台实现各自一行，内容不可原地修改。 */
  ['script_packages', t => {
    key(t); client(t);
    t.text('name').notNullable(); t.integer('version').notNullable(); t.text('platform').notNullable();
    t.text('entry').notNullable(); t.text('source').notNullable(); t.text('sha256').notNullable();
    t.integer('api_version').notNullable();
    t.unique(['client_id', 'name', 'version', 'platform']);
    t.index(['client_id', 'name', 'api_version']);
  }],
  // pinned_version is retained for existing databases.
  ['task_type_scripts', t => {
    client(t);
    t.text('task_type_id').notNullable(); t.integer('task_type_version').notNullable();
    t.text('script_name').notNullable(); t.integer('api_version').notNullable(); t.integer('pinned_version').nullable();
    t.primary(['client_id', 'task_type_id', 'task_type_version']);
  }],
  // Per-workspace Chinese display name. The template id stays the unique call name
  // and the version stays locked, so renaming never changes what Beacon dispatches.
  ['task_type_names', t => {
    client(t); t.text('task_type_id').notNullable(); t.text('display_name').notNullable();
    t.primary(['client_id', 'task_type_id']);
  }],
  ['executors', t => {
    key(t); t.text('name').unique().notNullable(); t.text('kinds').notNullable(); t.text('status').notNullable();
    t.text('last_heartbeat_at').notNullable(); t.text('token_hash').notNullable();
    nativeRegistration(t);
  }],
  ['accounts', t => {
    key(t); client(t); t.text('site_id').notNullable().references('sites.id'); t.text('label').notNullable();
    t.text('executor_id').notNullable().references('executors.id'); t.text('status').notNullable();
  }],
  ['projects', t => {
    key(t); client(t); t.text('task_type_id').notNullable(); t.text('name').notNullable(); t.text('objective').notNullable();
    t.text('account_id').nullable().references('accounts.id'); t.boolean('allow_parallel').notNullable().defaultTo(true);
    t.text('source_key').nullable(); t.unique(['client_id', 'task_type_id', 'source_key']);
  }],
  ['project_requests', t => {
    client(t); t.text('idempotency_key').notNullable();
    t.text('project_id').notNullable().references('projects.id');
    t.primary(['client_id', 'idempotency_key']);
  }],
  ['daily_plans', t => {
    key(t); client(t); t.text('idempotency_key').notNullable(); t.boolean('enabled').notNullable();
    t.text('local_time').notNullable(); t.text('time_zone').notNullable(); t.integer('jitter_seconds').notNullable();
    t.text('assignment').notNullable(); t.unique(['client_id', 'idempotency_key']); t.index(['client_id', 'enabled']);
  }],
  ['tasks', t => {
    key(t); client(t); t.text('task_type_id').notNullable(); t.integer('task_type_version').notNullable();
    t.foreign(['task_type_id', 'task_type_version']).references(['id', 'version']).inTable('task_types');
    t.text('status').notNullable(); t.text('params').notNullable(); t.integer('priority').notNullable().defaultTo(0);
    t.text('executor_kind').notNullable(); t.text('account_id').nullable().references('accounts.id');
    t.text('idempotency_key').notNullable(); t.unique(['client_id', 'idempotency_key']);
    t.text('source').notNullable(); t.integer('attempt').notNullable(); t.integer('max_attempts').notNullable();
    t.text('scheduled_at').notNullable(); t.text('executor_id').nullable().references('executors.id');
    t.text('step_waits').nullable();
    for (const name of ['claim_id', 'lease_expires_at', 'started_at', 'finished_at', 'result', 'error', 'wait_reason', 'flow_run_id', 'flow_step']) {
      t.text(name).nullable();
    }
    t.index(['client_id', 'status', 'executor_kind', 'priority', 'scheduled_at']);
    t.index(['client_id', 'account_id', 'status']);
    dispatch(t);
    assignment(t);
    executionProject(t);
    executionPlanning(t);
  }],
  ['task_events', t => {
    key(t); client(t); t.text('task_id').notNullable().references('tasks.id');
    t.text('from_status').notNullable(); t.text('to_status').notNullable();
    t.text('actor_type').notNullable(); t.text('actor_id').notNullable(); t.text('note').nullable();
    t.text('claim_id').nullable(); t.unique(['client_id', 'task_id', 'claim_id']);
    t.index(['client_id', 'task_id', 'created_at']);
    claimRequests(t);
  }],
  /* 中台下发给执行器的运营数据（聊天话术、职位映射、上架队列…）。
   * 按 client + name 一条，version 单调递增，插件用 sha256 判断要不要重新拉。 */
  ['executor_contents', t => {
    key(t); client(t); t.text('name').notNullable(); t.integer('version').notNullable();
    t.text('sha256').notNullable(); t.text('payload').notNullable();
    t.unique(['client_id', 'name']);
  }],
  ['artifacts', t => {
    key(t); client(t); t.text('task_id').notNullable().references('tasks.id'); t.text('kind').notNullable();
    t.text('path').notNullable(); t.index(['client_id', 'task_id']);
    uploadRequests(t);
  }],
];

export async function initializeSchema(db: Knex.Transaction) {
  for (const [name, define] of tables) {
    if (!await db.schema.hasTable(name)) await db.schema.createTable(name, t => { define(t); stamps(t); });
  }
  if (!await db.schema.hasColumn('tasks', 'dispatch_mode')) await db.schema.alterTable('tasks', dispatch);
  if (!await db.schema.hasColumn('task_events', 'request_id')) await db.schema.alterTable('task_events', claimRequests);
  if (!await db.schema.hasColumn('artifacts', 'upload_key')) await db.schema.alterTable('artifacts', uploadRequests);
  if (!await db.schema.hasColumn('executors', 'native_registration')) await db.schema.alterTable('executors', nativeRegistration);
  if (!await db.schema.hasColumn('tasks', 'target_executor_id')) await db.schema.alterTable('tasks', assignment);
  if (!await db.schema.hasColumn('projects', 'materials')) await db.schema.alterTable('projects', t => t.text('materials').nullable());
  if (!await db.schema.hasColumn('tasks', 'project_id')) await db.schema.alterTable('tasks', executionProject);
  if (!await db.schema.hasColumn('tasks', 'planned_at')) await db.schema.alterTable('tasks', executionPlanning);
  if (!await db.schema.hasColumn('tasks', 'step_waits')) await db.schema.alterTable('tasks', t => t.text('step_waits').nullable());
  if (!await db.schema.hasColumn('tasks', 'script')) await db.schema.alterTable('tasks', t => t.text('script').nullable());
}
