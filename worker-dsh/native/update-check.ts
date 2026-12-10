import { fork } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyInstalledFiles } from './installed-files.ts';
import { pluginVersion } from './mcp-client.ts';
import { compareVersions, updateDecision, verifyRelease } from './plugin-release.ts';
import type { UpdateJob } from './updater.ts';
import { log } from './log.ts';

export function installedProfile(home: string, path: string, configured?: string) {
  const [profile, modules] = relative(join(home, 'profiles'), path).split(sep);
  if (!profile || modules !== 'node_modules' || (configured && configured !== profile))
    throw new Error('当前插件与更新目标不匹配');
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error('DSH Profile 无效');
  return profile;
}

async function runInstaller(envelope: UpdateJob['envelope'], publicKey: string, configured?: string) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profile = installedProfile(home, fileURLToPath(new URL('./package.json', import.meta.url)), configured);
  const root = join(home, 'profiles', profile);
  const manifest = join(root, 'node_modules', '@beacon', 'dsh-plugin', 'package.json');
  if (await realpath(manifest) !== await realpath(fileURLToPath(new URL('./package.json', import.meta.url))))
    throw new Error('当前插件与更新目标不匹配');
  await verifyInstalledFiles(dirname(manifest));
  const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const source = project.dependencies?.['@beacon/dsh-plugin'];
  if (typeof source !== 'string' || !source.startsWith('file:') || !source.endsWith('.tgz'))
    throw new Error('找不到可回滚的安装包');
  const previous = resolve(root, source.slice(5));
  const cli = process.env.BEACON_DSH_CLI || (process.platform === 'darwin'
    ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' : 'dsh.exe');
  if (process.env.BEACON_DSH_CLI && !isAbsolute(cli)) throw new Error('DSH CLI 路径无效');
  const job: UpdateJob = { envelope, previous, publicKey, current: pluginVersion, profile, manifest, cli,
    directory: join(home, 'beacon', 'updates', profile) };
  await new Promise<void>((done, fail) => {
    const child = fork(new URL('./update-worker.js', import.meta.url), [], {
      execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.once('error', fail);
    child.once('exit', code => code === 0 ? done() : fail(new Error('更新器安装失败')));
    child.send(job, error => { if (error) fail(error); });
  });
}

export function updateCheck(endpoint: URL, token: () => Promise<string | undefined>,
  worker: { idle(): Promise<void>; activeCount: number }, profile: string | undefined, policy: 'manual' | 'auto') {
  const pinned = new URL('./release-public.pem', import.meta.url);
  const publicKey = existsSync(pinned) ? readFileSync(pinned, 'utf8') : process.env.BEACON_RELEASE_PUBLIC_KEY;
  const state = { paused: false, status: publicKey ? 'checking' : 'disabled', target: '' };
  let checking = false;
  async function check(signal: AbortSignal) {
    if (!publicKey || checking || state.status === 'restart_required') return;
    checking = true;
    let mandatory = state.paused;
    try {
      const credential = await token();
      if (!credential) return;
      const response = await fetch(new URL('./plugin-release', endpoint), {
        headers: { authorization: 'Bearer ' + credential }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error('版本查询失败');
      const { release } = await response.json() as { release: UpdateJob['envelope'] | null };
      if (!release) { state.status = 'unpublished'; state.paused = false; return; }
      const manifest = verifyRelease(release, createPublicKey(publicKey));
      state.target = manifest.version;
      mandatory = compareVersions(pluginVersion, manifest.minimum) < 0;
      state.status = updateDecision(manifest, pluginVersion, worker.activeCount > 0, policy);
      state.paused = state.status === 'install' || state.status === 'drain';
      if (!state.paused) return;
      await worker.idle();
      signal.throwIfAborted();
      state.status = 'installing';
      await runInstaller(release, publicKey, profile);
      state.status = 'restart_required';
      log('update_restart_required');
    } catch {
      state.status = 'failed';
      state.paused = mandatory;
      if (!signal.aborted) log('update_failed');
    } finally { checking = false; }
  }
  return { state, check };
}
