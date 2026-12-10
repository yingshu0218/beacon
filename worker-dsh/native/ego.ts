import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { observeLiepinPage } from './liepin.ts';
import type { Browser, BrowserPage, Observation } from './runner.ts';

const exec = promisify(execFile);
const marker = 'BEACON_RESULT ';
export function defaultEgoCommand(platform = process.platform, home = homedir()) {
  return platform === 'win32'
    ? win32.join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe')
    : posix.join(home, '.local', 'bin', 'ego-browser');
}

/* 常见安装位置：配置里不写也能找到，避免把某一台机器的路径写死。
 * 顺序即优先级；只取第一个真实存在的。 */
export function egoCommandCandidates(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    return [
      win32.join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe'),
      win32.join(local, 'ego', 'active_version_dir', 'ego-browser.exe'),
      win32.join(local, 'ego', 'ego-browser.exe'),
      win32.join(local, 'Programs', 'ego', 'ego-browser.exe'),
    ];
  }
  const candidates = [
    posix.join(home, '.local', 'bin', 'ego-browser'),
    '/usr/local/bin/ego-browser',
    '/usr/bin/ego-browser',
  ];
  if (platform === 'darwin') candidates.push('/opt/homebrew/bin/ego-browser');
  return [...new Set(candidates)];
}

function pathValue(env: NodeJS.ProcessEnv, name: string) {
  return env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()] ?? '';
}

/** 在 PATH 里找一个可执行文件；Windows 上按 PATHEXT 依次试扩展名，.exe 优先 */
export function searchPath(name: string, platform = process.platform, env = process.env,
  exists: (path: string) => boolean = existsSync) {
  if (platform === 'win32') {
    const windowsEnv = (name: string) => Object.entries(env)
      .find(([key]) => key.toUpperCase() === name)?.[1] ?? '';
    const directories = windowsEnv('PATH').split(';')
      .map(directory => directory.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    const extensions = windowsEnv('PATHEXT').split(';').map(ext => ext.trim().toLowerCase());
    const suffixes = win32.extname(name) ? [''] : ['.exe', '', ...extensions.filter(ext => ext && ext !== '.exe')];
    for (const suffix of suffixes) {
      for (const directory of directories) {
        const candidate = win32.join(directory, name + suffix);
        if (exists(candidate)) return candidate;
      }
    }
    return undefined;
  }
  for (const directory of pathValue(env, 'PATH').split(':')) {
    if (!directory) continue;
    const candidate = posix.join(directory, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

export interface ResolveOptions {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}

function expandHome(value: string, platform: NodeJS.Platform, home: string) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return platform === 'win32' ? win32.join(home, value.slice(2)) : posix.join(home, value.slice(2));
  }
  return value;
}

/**
 * 把配置里的 ego 命令解析成可直接执行的绝对路径。
 *
 * 允许三种写法，不再强制绝对路径：
 *   1. 绝对路径   /opt/ego/ego-browser   C:\Tools\ego\ego-browser.exe
 *   2. 带 ~ 的路径 ~/.local/bin/ego-browser
 *   3. PATH 里的命令名  ego-browser
 * 都不写时按平台常见位置自动探测。Windows 上用 .cmd/.bat 会明确报错，
 * 因为带 shell 传参无法安全转义参数（脚本内容里本身就有引号）。
 */
export function resolveEgoCommand(value?: string, options: ResolveOptions = {}) {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const path = platform === 'win32' ? win32 : posix;

  const configured = typeof value === 'string' ? value.trim() : '';
  if (configured) {
    const expanded = expandHome(configured, platform, home);
    if (path.isAbsolute(expanded)) {
      if (!exists(expanded)) throw new Error('配置的 Ego 命令不存在：' + expanded);
      return expanded;
    }
    if (expanded.includes('/') || expanded.includes('\\'))
      throw new Error('配置的 Ego 命令必须是绝对路径或 PATH 里的命令名：' + configured);
    const found = searchPath(expanded, platform, env, exists);
    if (!found) throw new Error('在 PATH 里找不到配置的 Ego 命令：' + configured);
    return found;
  }

  const candidates = egoCommandCandidates(platform, home, env);
  const hit = candidates.find(candidate => exists(candidate));
  if (hit) return hit;
  throw new Error('找不到 Ego Browser，请在配置里填写 egoCommand。已尝试：' + candidates.join(' | '));
}

/** Windows 上 .cmd/.bat 无法安全带参调用 */
export function assertRunnableCommand(command: string, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    throw new Error('Ego 命令请指向 .exe，不要用 .cmd/.bat：' + command);
  }
  return command;
}

export function egoLaunchEnv(platform = process.platform, env = process.env) {
  const names = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'XDG_RUNTIME_DIR'];
  if (platform === 'win32') {
    names.push('SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
      'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP',
      'COMSPEC', 'PATHEXT', 'ALLUSERSPROFILE', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
      'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE');
  }
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    names.includes(platform === 'win32' ? name.toUpperCase() : name)));
}

export class EgoBrowser implements Browser {
  private readonly command: string;
  constructor(command: string) { this.command = command; }

  private async evaluate<T>(body: string, signal?: AbortSignal, timeout = 15_000): Promise<T> {
    const script = `let result;\n${body}\nconsole.log(${JSON.stringify(marker)} + JSON.stringify(result ?? null));`;
    const result = await exec(this.command, ['nodejs', '-e', script], { env: egoLaunchEnv(), signal, timeout, maxBuffer: 256_000 });
    const line = (result.stdout + '\n' + result.stderr).split(/\r?\n/).findLast(row => row.startsWith(marker));
    if (!line) throw new Error('Ego Browser 没有返回结果');
    return JSON.parse(line.slice(marker.length));
  }

  async profiles(signal: AbortSignal) {
    const profiles = await this.evaluate<unknown>('const available = await profiles(); result = available.map(profile => profile.id);', signal, 8000);
    if (!Array.isArray(profiles) || !profiles.every(id => typeof id === 'string')) throw new Error('Ego Profile 响应无效');
    return profiles as string[];
  }

  async open(profile: string, claim: string, signal: AbortSignal): Promise<BrowserPage> {
    const name = 'Beacon ' + claim;
    const byName = `${JSON.stringify(name)}, { profileId: ${JSON.stringify(profile)} }`;
    let spaceId: number;
    try {
      spaceId = await this.evaluate<number>(`const task = await taskSpace(${byName}); result = task.spaceId;`, signal);
      if (!Number.isSafeInteger(spaceId)) throw new Error('Ego 任务空间响应无效');
    } catch (error) {
      await this.evaluate(`const entry = (await listTaskSpaces()).find(s => s.name === ${JSON.stringify(name)} && s.ownership === 'agent');
        if (entry) { const task = await taskSpace(entry.id); await task.finish({ keep: [] }); }`, undefined, 6000).catch(() => {});
      throw error;
    }
    const binding = `const task = await taskSpace(${spaceId}); const page = task.page('p1');\n`;
    return {
      navigate: async (url, stop) => {
        await this.evaluate(binding + `await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded', timeout: 25000 });`, stop, 32_000);
      },
      observe: stop => this.evaluate<Observation>(binding + `const observe = (${observeLiepinPage.toString()});
        try { await page.waitForFunction(observe, undefined, { timeout: 18000 }); } catch {}
        const observed = await page.evaluate(observe); result = observed ?? { status: 'changed' };`, stop, 25_000),
      capture: async stop => {
        const dir = await mkdtemp(join(tmpdir(), 'beacon-ego-'));
        const path = join(dir, 'screenshot.png');
        try {
          await this.evaluate(binding + `await page.screenshot({ path: ${JSON.stringify(path)} });`, stop, 23_000);
          return await readFile(path, { signal: stop });
        } finally { await rm(dir, { recursive: true, force: true }); }
      },
      close: async () => {
        await this.evaluate(`const task = await taskSpace(${spaceId}); await task.finish({ keep: [] });`, undefined, 8000);
      },
    };
  }
}
