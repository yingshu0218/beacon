import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { ApiError } from './model.ts';

interface AccountConfig { id: string; label: string; site_id: string; worker_name: string; ego_profile_id?: string }
interface ClientConfig {
  id: string; name: string; domains: string[];
  accounts: AccountConfig[];
  mcpBindings: { name: string; hash: string }[];
}
interface ClientInput extends Omit<ClientConfig, 'mcpBindings'> {
  admin_token: string; workers: { name: string; token: string; mcp_kind?: 'dsh' }[];
}
export type Principal = { role: 'admin'; clientId: string } | { role: 'worker'; clientId: string; name: string; hash: string; mcpKind?: 'dsh' };
export type WorkerIdentity = Extract<Principal, { role: 'worker' }>;
export interface WebUser {
  id: string; username: string; role: 'admin'; password_hash: string; client_ids: string[];
}
export interface Config {
  dataDir: string; definitionsDir: string; clients: ClientConfig[]; webUsers: WebUser[];
  enrollmentClientId?: string;
  bindDevice(clientId: string, name: string, hash: string): void;
  releasePublicKey?: string;
  authenticate: (authorization: string | undefined) => Principal;
}
const str = { type: 'string', minLength: 1 };
const instanceId = (prefix: string) => ({ type: 'string', pattern: '^' + prefix + '_[0-7][0-9A-HJKMNP-TV-Z]{25}$' });
const validateUsers = new Ajv().compile<WebUser[]>({ type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['id', 'username', 'role', 'password_hash', 'client_ids'],
  properties: { id: instanceId('usr'), username: { type: 'string', minLength: 1, maxLength: 128 }, role: { const: 'admin' },
    password_hash: { type: 'string', pattern: '^scrypt-v1\\$[0-9a-f]{32}\\$[0-9a-f]{64}$' },
    client_ids: { type: 'array', minItems: 1, uniqueItems: true, items: instanceId('cli') } },
} });
const validate = new Ajv().compile<ClientInput[]>({ type: 'array', minItems: 1, items: {
  type: 'object', additionalProperties: false, required: ['id', 'name', 'domains', 'admin_token', 'workers'],
  properties: { id: instanceId('cli'), name: str, domains: { type: 'array', items: str }, admin_token: str,
    workers: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'token'], properties: { name: str, token: str, mcp_kind: { const: 'dsh' } } } },
    accounts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'label', 'site_id', 'worker_name'],
      properties: { id: instanceId('acc'), label: str, site_id: str, worker_name: str,
        ego_profile_id: { type: 'string', minLength: 1, maxLength: 200 } } } } }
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
    const mcpBindings: ClientConfig['mcpBindings'] = [];
    for (const worker of c.workers) {
      if (workerNames.has(worker.name)) throw new Error('执行器名必须唯一');
      workerNames.add(worker.name);
      const hash = digest(worker.token);
      bind(hash, { role: 'worker', clientId: c.id, name: worker.name, hash, mcpKind: worker.mcp_kind });
      if (worker.mcp_kind) mcpBindings.push({ name: worker.name, hash });
    }
    const accounts = c.accounts ?? [];
    for (const account of accounts) {
      if (!c.workers.some(w => w.name === account.worker_name)) throw new Error('账号须绑定本客户的执行器');
    }
    return { id: c.id, name: c.name, domains: c.domains, accounts, mcpBindings };
  });
  let webUsers: unknown;
  try { webUsers = JSON.parse(env.BEACON_WEB_USERS ?? '[]'); } catch { throw new Error('BEACON_WEB_USERS 必须是 JSON 数组'); }
  if (!validateUsers(webUsers)) throw new Error('工作台用户配置无效');
  const names = new Set<string>(), userIds = new Set<string>();
  for (const user of webUsers) {
    const name = user.username.trim().toLowerCase();
    if (!name || user.username !== user.username.trim() || names.has(name) || userIds.has(user.id)
        || user.client_ids.some(client => !clientIds.has(client))) throw new Error('工作台用户身份重复或客户授权无效');
    names.add(name); userIds.add(user.id);
  }
  const enrollmentClientId = env.BEACON_ENROLLMENT_CLIENT_ID || undefined;
  if (enrollmentClientId && !clientIds.has(enrollmentClientId)) throw new Error('设备审批工作台无效');
  return { clients, webUsers, enrollmentClientId,
    bindDevice(clientId, name, hash) {
      const client = clients.find(c => c.id === clientId);
      if (!client) throw new Error('设备审批工作台无效');
      const existing = principals.get(hash);
      if (existing?.role === 'worker' && existing.clientId === clientId && existing.name === name && existing.mcpKind === 'dsh') return;
      if (workerNames.has(name) || existing) throw new Error('设备身份重复');
      bind(hash, { role: 'worker', clientId, name, hash, mcpKind: 'dsh' });
      workerNames.add(name);
      client.mcpBindings.push({ name, hash });
    }, dataDir: resolve(env.BEACON_DATA_DIR ?? '.beacon'),
    definitionsDir: resolve(env.BEACON_DEFINITIONS_DIR ?? fileURLToPath(new URL('../definitions', import.meta.url))),
    releasePublicKey: env.BEACON_RELEASE_PUBLIC_KEY,
    authenticate(header) {
      const match = /^Bearer (\S+)$/i.exec(header ?? '');
      const identity = match && principals.get(digest(match[1]!));
      if (!identity) throw new ApiError(401, 'UNAUTHORIZED', '令牌无效');
      return identity;
    } };
}
