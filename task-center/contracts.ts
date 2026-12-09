import { goalSchema } from './model.ts';

const name = { type: 'string', minLength: 1, maxLength: 120 };
const text = { type: 'string', minLength: 1, maxLength: 200 };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
export const projectFields = {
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
export const scheduleItem = object({ task_id: taskId, planned_at: utcTimestamp });
export const actionId = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' };
export const executionPlanningFields = {
  planned_at: utcTimestamp,
  orchestration: object({ schema_version: { const: 1 }, steps: {
    type: 'array', minItems: 1, maxItems: 30,
    items: object({ id: actionId, action: actionId, label: name, description: { type: 'string', minLength: 1, maxLength: 400 } }),
  } }),
};
