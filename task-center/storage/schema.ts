import type { Knex } from 'knex';

function stamps(t: Knex.CreateTableBuilder) {
  t.text('created_at').notNullable();
  t.text('updated_at').notNullable();
}
function key(t: Knex.CreateTableBuilder) { t.text('id').primary().notNullable(); }
function client(t: Knex.CreateTableBuilder) { t.text('client_id').notNullable().references('clients.id'); }

const tables: [string, (t: Knex.CreateTableBuilder) => void][] = [
  ['clients', t => {
    key(t); t.text('name').notNullable(); t.text('domains').notNullable(); t.text('status').notNullable();
  }],
  ['sites', t => {
    key(t); t.integer('max_concurrency_per_account').notNullable().defaultTo(1);
    t.integer('max_tasks_per_hour').notNullable(); t.integer('min_interval_seconds').notNullable(); t.text('notes').notNullable();
  }],
  ['task_types', t => {
    t.text('id').notNullable(); t.integer('version').notNullable(); t.primary(['id', 'version']);
    t.text('domain').notNullable(); t.text('definition').notNullable();
  }],
  ['executors', t => {
    key(t); t.text('name').unique().notNullable(); t.text('kinds').notNullable(); t.text('status').notNullable();
    t.text('last_heartbeat_at').notNullable(); t.text('token_hash').notNullable();
  }],
  ['accounts', t => {
    key(t); client(t); t.text('site_id').notNullable().references('sites.id'); t.text('label').notNullable();
    t.text('executor_id').notNullable().references('executors.id'); t.text('status').notNullable();
  }],
  ['tasks', t => {
    key(t); client(t); t.text('task_type_id').notNullable(); t.integer('task_type_version').notNullable();
    t.foreign(['task_type_id', 'task_type_version']).references(['id', 'version']).inTable('task_types');
    t.text('status').notNullable(); t.text('params').notNullable(); t.integer('priority').notNullable().defaultTo(0);
    t.text('executor_kind').notNullable(); t.text('account_id').nullable().references('accounts.id');
    t.text('idempotency_key').notNullable(); t.unique(['client_id', 'idempotency_key']);
    t.text('source').notNullable(); t.integer('attempt').notNullable(); t.integer('max_attempts').notNullable();
    t.text('scheduled_at').notNullable(); t.text('executor_id').nullable().references('executors.id');
    for (const name of ['claim_id', 'lease_expires_at', 'started_at', 'finished_at', 'result', 'error', 'wait_reason', 'flow_run_id', 'flow_step']) {
      t.text(name).nullable();
    }
    t.index(['client_id', 'status', 'executor_kind', 'priority', 'scheduled_at']);
    t.index(['client_id', 'account_id', 'status']);
  }],
  ['task_events', t => {
    key(t); client(t); t.text('task_id').notNullable().references('tasks.id');
    t.text('from_status').notNullable(); t.text('to_status').notNullable();
    t.text('actor_type').notNullable(); t.text('actor_id').notNullable(); t.text('note').nullable();
    t.text('claim_id').nullable(); t.unique(['client_id', 'task_id', 'claim_id']);
    t.index(['client_id', 'task_id', 'created_at']);
  }],
  ['artifacts', t => {
    key(t); client(t); t.text('task_id').notNullable().references('tasks.id'); t.text('kind').notNullable();
    t.text('path').notNullable(); t.index(['client_id', 'task_id']);
  }],
];

export async function initializeSchema(db: Knex.Transaction) {
  for (const [name, define] of tables) {
    if (!await db.schema.hasTable(name)) await db.schema.createTable(name, t => { define(t); stamps(t); });
  }
}
