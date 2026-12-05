import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { ApiError } from './model.ts';

interface AccountConfig { id: string; label: string; site_id: string; worker_name: string }
interface ClientConfig {
  id: string; name: string; domains: string[];
  accounts: AccountConfig[];
}
interface ClientInput extends ClientConfig { admin_token: string; workers: { name: string; token: string }[] }
export type Principal = { role: 'admin'; clientId: string } | { role: 'worker'; clientId: string; name: string; hash: string };
export type WorkerIdentity = Extract<Principal, { role: 'worker' }>;
export interface Config {
  dataDir: string; definitionsDir: string; clients: ClientConfig[];
  authenticate: (authorization: string | undefined) => Principal;
}
const str = { type: 'string', minLength: 1 };
const instanceId = (prefix: string) => ({ type: 'string', pattern: '^' + prefix + '_[0-7][0-9A-HJKMNP-TV-Z]{25}$' });
const validate = new Ajv().compile<ClientInput[]>({ type: 'array', minItems: 1, items: {
  type: 'object', additionalProperties: false, required: ['id', 'name', 'domains', 'admin_token', 'workers'],
  properties: { id: instanceId('cli'), name: str, domains: { type: 'array', items: str }, admin_token: str,
    workers: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'token'], properties: { name: str, token: str } } },
    accounts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'label', 'site_id', 'worker_name'],
      properties: { id: instanceId('acc'), label: str, site_id: str, worker_name: str } } } }
} });
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let bindings: unknown;
  try { bindings = JSON.parse(env.BEACON_CLIENTS ?? 'null'); } catch { throw new Error('BEACON_CLIENTS 必须是 JSON 数组'); }
  if (!validate(bindings)) throw new Error('BEACON_CLIENTS 缺少有效的客户或执行机配置');
  const principals = new Map<string, Principal>();
  const clientIds = new Set<string>(), workerNames = new Set<string>();
  function bind(key: string, principal: Principal) {
    if (principals.has(key)) throw new Error('令牌绑定重复');
    principals.set(key, principal);
  }
  const clients = bindings.map(c => {
    if (clientIds.has(c.id)) throw new Error('客户绑定重复');
    clientIds.add(c.id);
    bind(digest(c.admin_token), { role: 'admin', clientId: c.id });
    for (const worker of c.workers) {
      if (workerNames.has(worker.name)) throw new Error('执行器名必须唯一');
      workerNames.add(worker.name);
      const hash = digest(worker.token);
      bind(hash, { role: 'worker', clientId: c.id, name: worker.name, hash });
    }
    const accounts = c.accounts ?? [];
    for (const account of accounts) {
      if (!c.workers.some(w => w.name === account.worker_name)) throw new Error('账号须绑定本客户的执行器');
    }
    return { id: c.id, name: c.name, domains: c.domains, accounts };
  });
  return { clients, dataDir: resolve(env.BEACON_DATA_DIR ?? '.beacon'),
    definitionsDir: resolve(env.BEACON_DEFINITIONS_DIR ?? fileURLToPath(new URL('../definitions', import.meta.url))),
    authenticate(header) {
      const match = /^Bearer (\S+)$/i.exec(header ?? '');
      const identity = match && principals.get(digest(match[1]!));
      if (!identity) throw new ApiError(401, 'UNAUTHORIZED', '令牌无效');
      return identity;
    } };
}
