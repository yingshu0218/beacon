import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import type { Definition, Site } from './model.ts';

const ajv = new Ajv();
const text = { type: 'string', minLength: 1 };
const schema = { anyOf: [{ type: 'object' }, { type: 'boolean' }] };
const siteShape = ajv.compile<Site>({ type: 'object', required: ['id', 'max_tasks_per_hour', 'min_interval_seconds', 'notes'],
  properties: { id: text, notes: { type: 'string' }, max_tasks_per_hour: { type: 'integer', minimum: 0 },
    min_interval_seconds: { type: 'integer', minimum: 0 }, max_concurrency_per_account: { type: 'integer', minimum: 1 } }, additionalProperties: false });
const definitionShape = ajv.compile<Definition>({ type: 'object', required: ['id', 'version', 'domain', 'site_id', 'executor_kind', 'instructions', 'input_schema', 'output_schema'],
  properties: { id: text, version: { type: 'integer', minimum: 1 }, domain: text, site_id: text, executor_kind: text,
    instructions: text, input_schema: schema, output_schema: schema, name: text, default_params: { type: 'object' }, draft: { const: true },
    executor_configured: { const: true }, completion_unit: text, goal: { type: 'object', required: ['default_count'],
      additionalProperties: false, properties: { default_count: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        fixed: { const: true } } },
    workflow: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
      required: ['id', 'label', 'description'], properties: { id: text, label: text, description: text } } } } });

async function readFiles<T>(dir: string, check: ValidateFunction<T>): Promise<T[]> {
  const values: T[] = [];
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.json')).sort()) {
    const value: unknown = JSON.parse(await readFile(join(dir, name), 'utf8'));
    if (!check(value)) throw new Error('定义文件格式错误 ' + name + ' ' + ajv.errorsText(check.errors));
    values.push(value);
  }
  return values;
}
export class Validators {
  private cache = new Map<string, { input: ValidateFunction; output: ValidateFunction }>();
  get(definition: Definition) {
    const key = JSON.stringify([definition.id, definition.version]);
    let pair = this.cache.get(key);
    if (!pair) {
      const compiler = new Ajv({ addUsedSchema: false });
      pair = { input: compiler.compile(definition.input_schema), output: compiler.compile(definition.output_schema) };
      this.cache.set(key, pair);
    }
    return pair;
  }
}
export async function readDefinitions(root: string) {
  const sites = await readFiles(join(root, 'sites'), siteShape);
  const types = await readFiles(join(root, 'task-types'), definitionShape);
  for (const type of types) {
    if (type.goal && (!type.executor_configured || !type.completion_unit)) throw new Error('业务目标必须有计量单位及执行器 ' + type.id);
    if (type.workflow && new Set(type.workflow.map(step => step.id)).size !== type.workflow.length) {
      throw new Error('工作流步骤 ID 重复 ' + type.id);
    }
  }
  return { sites: sites.map(s => ({ ...s, max_concurrency_per_account: s.max_concurrency_per_account ?? 1 })), types };
}
