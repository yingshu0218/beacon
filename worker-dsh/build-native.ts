import { snapshotPlugin } from './native/installed-files.ts';
import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const dist = path('./dist/');
// A stale file must never reach the bundle: a module deleted from source would
// otherwise stay installed and keep loading.
await rm(path('./dist/compile/'), { recursive: true, force: true });
await rm(path('./dist/plugin/'), { recursive: true, force: true });
await mkdir(dist, { recursive: true });
execFileSync(process.execPath, [path('../node_modules/typescript/bin/tsc'), '-p', path('./native/tsconfig.json')], { stdio: 'inherit' });
await cp(path('./dist/compile/worker-dsh/native/'), path('./dist/plugin/'), { recursive: true });
await Promise.all(['package.json', 'cordis.patch.yml', 'client.js', 'icon.svg']
  .map(name => cp(path('./native/' + name), path('./dist/plugin/' + name))));
/* chat.js / screening.js 是普通 JS，不参与 tsc 编译，所以要手工把本地 import 的 .ts 后缀
 * 改回 .js——否则装到机器上会去找 ego.ts 这种源码文件。 */
for (const name of ['chat.js', 'screening.js']) {
  const source = await readFile(path('./native/' + name), 'utf8');
  await writeFile(path('./dist/plugin/' + name), source.replace(/(from '\.\/[^']+)\.ts'/g, "$1.js'"), 'utf8');
}
// 执行脚本随插件走：一台机器只装插件就能执行，不依赖工作区里的代码
await cp(path('./native/vendor/'), path('./dist/plugin/vendor/'), { recursive: true });
const reportSkill = 'beacon-task-report/SKILL.md';
await cp(path('../.agents/skills/' + reportSkill), path('./dist/plugin/skills/' + reportSkill));
if (process.env.BEACON_RELEASE_PUBLIC_KEY) {
  const key = createPublicKey(process.env.BEACON_RELEASE_PUBLIC_KEY);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('发布验签需要 Ed25519 公钥');
  await writeFile(path('./dist/plugin/release-public.pem'), key.export({ type: 'spki', format: 'pem' }));
}
const snapshot = await snapshotPlugin(path('./dist/plugin/'));
await writeFile(path('./dist/plugin/installed-files.json'), JSON.stringify(snapshot));
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('请通过 npm run dsh:build 构建 Beacon 插件。');
execFileSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', dist, path('./dist/plugin/')], { stdio: 'inherit' });