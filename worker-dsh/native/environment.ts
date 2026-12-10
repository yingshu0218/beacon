/* 本机 ego 环境探测：装没装、装在哪、什么版本
 *
 * 面板要回答的问题只有一个——「这台机器现在能不能驱动 ego」。
 * 探测分三步：路径存在 → 能跑起来（--version 退出码 0）→ 解析出版本。
 * 结果缓存一小段时间，避免反复打开面板时重复拉起进程；失败不缓存。
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { egoCommandCandidates, egoLaunchEnv, resolveEgoCommand } from './ego.ts';

const exec = promisify(execFile);

export interface EgoEnvironment {
  /** 是否找到可用的 ego */
  found: boolean;
  /** 解析到的可执行文件绝对路径；找不到时为空 */
  path: string;
  /** ego-browser 版本号，如 0.6.4.33 */
  version?: string;
  chromium?: string;
  node?: string;
  /** 探测完成时间（ISO） */
  checkedAt: string;
  /** 失败原因，直接给人看 */
  error?: string;
  /** 找不到时列出试过的位置，方便照着手工装 */
  tried: string[];
  /** 是否命中缓存 */
  cached: boolean;
}

export interface EgoProbe {
  (force?: boolean): Promise<EgoEnvironment>;
}

const versionLine = /^ego-browser\s+(\S+)/i;
const chromiumLine = /chromium\s+(\S+)/i;
const nodeLine = /\bnode\s+(v?\d+\.\d+\.\d+)/i;

/** 从 `ego-browser --version` 的多行输出里取出版本号 */
export function parseEgoVersion(output: string) {
  const text = String(output ?? '');
  return {
    version: text.match(versionLine)?.[1],
    chromium: text.match(chromiumLine)?.[1],
    node: text.match(nodeLine)?.[1],
  };
}

/**
 * 探测一次 ego 环境。`command` 是配置里写死的命令（可能为空，为空时按平台候选探测）。
 * 传入的 `exists`/`run` 便于测试替换掉真实进程。
 */
export async function probeEgoEnvironment(options: {
  command?: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  run?: (command: string) => Promise<string>;
} = {}): Promise<EgoEnvironment> {
  const checkedAt = new Date().toISOString();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? undefined;
  const exists = options.exists ?? existsSync;
  const run = options.run ?? (async (command: string) => {
    const result = await exec(command, ['--version'], {
      env: egoLaunchEnv(platform, env), timeout: 5_000, maxBuffer: 64_000,
    });
    return String(result.stdout || '') + String(result.stderr || '');
  });

  let path: string;
  try {
    path = resolveEgoCommand(options.command, {
      platform, ...(home ? { home } : {}), env, exists,
    });
  } catch (error) {
    return {
      found: false, path: '', checkedAt, cached: false,
      error: String((error as Error)?.message ?? error),
      tried: egoCommandCandidates(platform, home ?? require('node:os').homedir(), env),
    };
  }

  /* 路径存在但不可执行（权限、架构不匹配、只装了目录）也要说清楚 */
  try {
    if (options.exists === undefined) {
      const stat = statSync(path);
      if (!stat.isFile()) {
        return { found: false, path, checkedAt, cached: false, tried: [],
          error: '解析到的 ego 不是文件：' + path };
      }
    }
  } catch (error) {
    return { found: false, path, checkedAt, cached: false, tried: [],
      error: '无法读取 ego 文件信息：' + String((error as Error)?.message ?? error) };
  }

  try {
    const output = await run(path);
    const parsed = parseEgoVersion(output);
    if (!parsed.version) {
      return { found: false, path, checkedAt, cached: false, tried: [],
        error: 'ego --version 输出无法解析：' + output.trim().slice(0, 200) };
    }
    return { found: true, path, checkedAt, cached: false, tried: [], ...parsed };
  } catch (error) {
    const detail = error as { stderr?: string; message?: string };
    return { found: false, path, checkedAt, cached: false, tried: [],
      error: 'ego 无法执行：' + String(detail?.stderr || detail?.message || error).trim().slice(0, 300) };
  }
}

/** 带 TTL 的探测包装：面板反复打开不会反复拉进程 */
export function createEgoProbe(
  load: (force: boolean) => Promise<EgoEnvironment>,
  ttlMs = 10_000,
): EgoProbe {
  let cached: EgoEnvironment | undefined;
  let inflight: Promise<EgoEnvironment> | undefined;
  return async (force = false) => {
    const now = Date.now();
    if (!force && cached && Date.parse(cached.checkedAt) + ttlMs > now) {
      return { ...cached, cached: true };
    }
    if (!inflight) {
      inflight = load(force).then(result => {
        cached = result;
        return result;
      }).finally(() => { inflight = undefined; });
    }
    return inflight;
  };
}