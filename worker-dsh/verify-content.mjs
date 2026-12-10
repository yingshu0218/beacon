/* 链路验证：中台下发运营数据 → 插件同步 → 本地缓存
 *
 *   node worker-dsh/verify-content.mjs
 *
 * 起一个临时中台（临时目录、临时客户），用真插件的 MCP 客户端走一遍：
 * 写入 → 首次拉取 → 第二次不重复拉 → 版本升级后重拉。
 * 不需要真 ego，也不碰本机已装插件的状态目录。
 */
/* 端到端：真中台进程 + 真插件客户端，验证运营数据下发与同步 */
import { mkdtemp, mkdir, cp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const root = await mkdtemp(join(tmpdir(), 'e2e-content-'));
const definitions = join(root, 'definitions');
await cp(new URL('../definitions/', import.meta.url), definitions, { recursive: true });

const { identity } = await import('../tests/support.ts');
const generated = identity();
const admin = generated.admin_token;
generated.workers[0].mcp_kind = 'dsh';   // MCP 连接要求执行器声明 DSH 类型
const worker = generated.workers[0].token;
const ulid = () => { const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = String.fromCharCode(48 + Math.floor(Math.random() * 8));
  for (let i = 1; i < 25; i++) out += alphabet[Math.floor(Math.random() * 32)]; return out; };
const clientId = generated.id;
const env = {
  BEACON_DATA_DIR: root,
  BEACON_DEFINITIONS_DIR: definitions,
  BEACON_CLIENTS: JSON.stringify([generated]),
};
const { buildApp } = await import('../task-center/app.ts');
const { readConfig } = await import('../task-center/config.ts');
const app = await buildApp(readConfig(env));
await app.listen({ port: 0, host: '127.0.0.1' });
const port = app.server.address().port;
console.log('中台已启动:', port);

// ① 工作台写入运营数据
const jobs = { updatedAt: '2026-12-11T00:00:00Z', jobs: { 车联网运营专家: { company: '一汽丰田汽车有限公司', city: '天津' } } };
const put = await app.service.putContent(clientId, { name: 'chat.jobs', version: 1, payload: JSON.stringify(jobs) });
console.log('写入 chat.jobs →', put.version, put.sha256.slice(0, 8));

// ② 插件侧客户端同步
const plugin = `${process.env.HOME}/.dsh/profiles/desktop/node_modules/@beacon/dsh-plugin`;
const { BeaconMcpClient } = await import(`file://${plugin}/mcp-client.js`);
const { syncContent, readContentIndex } = await import(`file://${plugin}/content-sync.js`);
const center = new BeaconMcpClient(new URL(`http://127.0.0.1:${port}/api/v1/mcp`), async () => worker, () => {}, {
  plugin_id: 'beacon.dsh', protocol_version: 1, max_concurrency: null, account_ids: [], supported_task_types: [],
});
// 建立 MCP 连接并登记执行器身份（原生协议要求先登记才能用其它工具）
await center.refreshCapabilities([], AbortSignal.timeout(15000));
const dir = join(root, 'content');
const first = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(15000) });
console.log('首次同步 → 拉取:', first.fetched.join(',') || '(无)', '| 失败:', JSON.stringify(first.failed), '| 未下发:', first.missing.join(','));
console.log('索引:', JSON.stringify(await readContentIndex(dir)));

// ③ 再同步一次：不应重复拉
const second = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(15000) });
console.log('第二次 → 已最新:', second.unchanged.join(','));

// ④ 中台更新版本后应重拉
await app.service.putContent(clientId, { name: 'chat.jobs', version: 2,
  payload: JSON.stringify({ ...jobs, jobs: { 新岗位: { company: '新公司' } } }) });
const third = await syncContent({ directory: dir, center, signal: AbortSignal.timeout(15000) });
console.log('版本升级后 → 拉取:', third.fetched.join(','));
const written = JSON.parse(await readFile(join(dir, 'chat.jobs.json'), 'utf8'));
console.log('落地内容:', JSON.stringify(written.jobs));

await center.close();
await app.close();
await rm(root, { recursive: true, force: true });
