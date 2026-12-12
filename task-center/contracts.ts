import { goalSchema, timing } from './model.ts';

const name = { type: 'string', minLength: 1, maxLength: 120 };
const text = { type: 'string', minLength: 1, maxLength: 200 };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
const list = (items: object, maxItems: number) => ({ type: 'array', minItems: 1, maxItems, items });
export const projectFields = {
  materials: { anyOf: [{ type: 'null' }, object({
    keywords: list(name, 50),
    references: list(object({ name, text: { type: 'string', minLength: 1, maxLength: 32768 } }), 8),
    talk_tracks: list({ type: 'string', minLength: 1, maxLength: 500 }, 100),
  })] },
  name, objective: { type: 'string', minLength: 1, maxLength: 1000 },
  account_id: { anyOf: [text, { type: 'null' }] }, allow_parallel: { type: 'boolean' },
};
export const projectInput = {
  ...projectFields, task_type_id: text, idempotency_key: text, source_key: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};
export const projectRequired = ['name', 'objective', 'task_type_id', 'idempotency_key'];
export const assignmentFields = {
  task_name: name, target_executor_id: text, goal: goalSchema, project_id: text, role_name: name,
  resume_from: object({ task_id: text, claim_id: text }),
};
export const utcTimestamp = goalSchema.properties.due_at;
export const taskId = { type: 'string', pattern: '^task_[0-7][0-9A-HJKMNP-TV-Z]{25}$' };
const nullableTime = { anyOf: [utcTimestamp, { type: 'null' }] };
export const scheduleEdit = object({ planned_at: nullableTime, expected_planned_at: nullableTime });
export const scheduleItem = object({ task_id: taskId, planned_at: utcTimestamp, expected_planned_at: nullableTime }, ['task_id', 'planned_at']);
export const actionId = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' };
const waitMs = { type: 'integer', minimum: 0, maximum: timing.maxRunMs };
const jitterSeconds = { type: 'integer', minimum: 0, maximum: 86_399 };
export const executionPlanningFields = {
  planned_at: utcTimestamp,
  start_jitter_seconds: jitterSeconds,
  step_waits: { type: 'array', minItems: 1, maxItems: 99,
    items: object({ step_id: { ...text, maxLength: 200 }, min_ms: waitMs, jitter_ms: waitMs }) },
  orchestration: object({ schema_version: { const: 1 }, steps: {
    type: 'array', minItems: 1, maxItems: 30,
    items: object({ id: actionId, action: actionId, label: name, description: { type: 'string', minLength: 1, maxLength: 400 } }),
  } }),
};
export const dailyPlanInput = object({
  task_type_id: text, task_name: name, target_executor_id: text, project_id: text, role_name: name,
  goal: object({ target_count: goalSchema.properties.target_count }), idempotency_key: text,
  orchestration: executionPlanningFields.orchestration, step_waits: executionPlanningFields.step_waits,
  local_time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
  time_zone: { ...text, maxLength: 100 }, jitter_seconds: jitterSeconds,
}, ['task_type_id', 'task_name', 'target_executor_id', 'idempotency_key', 'local_time', 'time_zone', 'jitter_seconds']);
