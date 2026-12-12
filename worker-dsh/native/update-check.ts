import type { Maintenance } from '../../task-center/model.ts';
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

export async function installationRoot(homePath: string, packagePath: string, configured?: string) {
  const home = await realpath(homePath);
  const loaded = await realpath(packagePath);
  const profile = installedProfile(home, loaded, configured);
  const root = join(home, 'profiles', profile);
  const manifest = join(root, 'node_modules', '@beacon', 'dsh-plugin', 'package.json');
  if (await realpath(manifest) !== loaded) throw new Error('当前插件与更新目标不匹配');
  return { home, profile, root, manifest };
}

async function runInstaller(envelope: UpdateJob['envelope'], publicKey: string, configured?: string) {
  const { home, profile, root, manifest } = await installationRoot(process.env.DSH_HOME || join(homedir(), '.dsh'),
    fileURLToPath(new URL('./package.json', import.meta.url)), configured);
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

export interface HotReload {
  runExclusive(operation: () => Promise<void>): Promise<void>;
  reconcileProfile(ids: string[]): Promise<unknown>;
}

export async function reloadHost(host?: HotReload) {
  if (!host?.runExclusive || !host.reconcileProfile) return;
  await host.runExclusive(async () => { await host.reconcileProfile(['beacon-native']); });
}

interface UpdateRuntime {
  fetch?: typeof fetch;
  publicKey?: string;
  install?: typeof runInstaller;
  reload?: () => Promise<void>;
  changed?: () => void;
}

export function updateCheck(endpoint: URL, token: () => Promise<string | undefined>,
  worker: { idle(): Promise<void>; activeCount: number }, profile: string | undefined, policy: 'manual' | 'auto',
  runtime: UpdateRuntime = {}) {
  const pinned = new URL('./release-public.pem', import.meta.url);
  const publicKey = runtime.publicKey ?? (existsSync(pinned) ? readFileSync(pinned, 'utf8') : process.env.BEACON_RELEASE_PUBLIC_KEY);
  const state: { paused: boolean; status: Maintenance['update']; target: string; checked_at?: string } =
    { paused: false, status: publicKey ? 'checking' : 'disabled', target: '' };
  let operation: Promise<void> | undefined;
  let requested = false;
  function change(status: Maintenance['update']) {
    state.status = status;
    runtime.changed?.();
  }
  async function activate(signal: AbortSignal) {
    if (signal.aborted) return;
    change('reloading');
    try { await runtime.reload?.(); } catch { /* The verified package remains installed. */ }
    // A real replacement disposes this instance. Never claim a new running
    // version based on an installer exit code or host acknowledgement.
    if (!signal.aborted) {
      change('restart_required');
      log('update_restart_required');
    }
  }
  async function run(signal: AbortSignal) {
    if (!publicKey) return;
    if (state.status === 'restart_required') {
      if (requested) await activate(signal);
      return;
    }
    let mandatory = state.paused;
    try {
      change('checking');
      const credential = await token();
      if (!credential) throw new Error('未连接');
      const response = await (runtime.fetch ?? fetch)(new URL('./plugin-release', endpoint), {
        headers: { authorization: 'Bearer ' + credential }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error('版本查询失败');
      const { release } = await response.json() as { release: UpdateJob['envelope'] | null };
      state.checked_at = new Date().toISOString();
      if (release === null) { state.target = ''; state.paused = false; change('unpublished'); return; }
      const manifest = verifyRelease(release, createPublicKey(publicKey));
      state.target = manifest.version;
      mandatory = compareVersions(pluginVersion, manifest.minimum) < 0;
      const decision = updateDecision(manifest, pluginVersion, worker.activeCount > 0, requested ? 'auto' : policy);
      state.paused = decision === 'install' || decision === 'drain';
      change(decision);
      if (!state.paused) return;
      await worker.idle();
      signal.throwIfAborted();
      change('installing');
      await (runtime.install ?? runInstaller)(release, publicKey, profile);
      await activate(signal);
    } catch {
      state.paused = mandatory;
      change('failed');
      if (!signal.aborted) log('update_failed');
    }
  }
  function check(signal: AbortSignal, manual = false) {
    requested ||= manual;
    operation ??= run(signal).finally(() => { operation = undefined; requested = false; });
    return operation;
  }
  return { state, check };
}
