import { execFile } from 'node:child_process';
import { createPublicKey, type KeyObject } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { verifyPackage, verifyRelease, compareVersions } from './plugin-release.ts';

interface InstallOptions {
  directory: string;
  previous: string;
  current: string;
  key: KeyObject;
  envelope: { payload: string; signature: string };
  download(url: string): Promise<Uint8Array>;
  installedVersion(): Promise<string>;
  install(file: string): Promise<void>;
}

export async function installRelease(options: InstallOptions) {
  const release = verifyRelease(options.envelope, options.key);
  if (compareVersions(release.version, options.current) <= 0) return;
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const lock = join(options.directory, 'install.lock');
  await mkdir(lock);
  try {
    const installed = await options.installedVersion();
    if (installed === release.version) return;
    if (installed !== options.current) throw new Error('本机版本已变化，请重新检查');
    await access(options.previous);
    const bytes = await options.download(release.url);
    verifyPackage(bytes, release);
    const stage = await mkdtemp(join(options.directory, 'release-'));
    // DSH records the absolute tarball path in its profile for subsequent installs.
    const archive = join(stage, 'beacon-dsh-plugin-' + release.version + '.tgz');
    await writeFile(archive, bytes, { mode: 0o600, flag: 'wx' });
    try {
      await options.install(archive);
      if (await options.installedVersion() !== release.version) throw new Error('安装版本不符');
    } catch {
      await options.install(options.previous);
      if (await options.installedVersion() !== options.current) throw new Error('回滚校验失败');
      throw new Error('升级失败，已恢复之前版本');
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function download(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body) throw new Error('下载失败');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > 32 * 1024 * 1024) throw new Error('安装包过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export interface UpdateJob {
  directory: string; previous: string; current: string; publicKey: string;
  envelope: InstallOptions['envelope']; profile: string; manifest: string; cli: string;
}

export async function runUpdate(job: UpdateJob) {
  await installRelease({ ...job, key: createPublicKey(job.publicKey), download,
    installedVersion: async () => {
      const pkg = JSON.parse(await readFile(job.manifest, 'utf8'));
      if (pkg.name !== '@beacon/dsh-plugin') throw new Error('插件名称不符');
      return pkg.version;
    },
    install: async file => {
      await promisify(execFile)(job.cli, ['plugin', '--profile', job.profile, 'add', file],
        { timeout: 180_000, windowsHide: true });
    },
  });
}
