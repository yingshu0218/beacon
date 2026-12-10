/* 上架脚本清单：执行时到底引用哪几个文件
 *
 * 目的很单纯——让「DSH 执行上架时引用了哪个脚本」看得见，
 * 并且保证它不会跑去引用包里别的东西。
 * 不是防篡改，不做指纹。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 上架链路允许引用的文件，白名单之外的一律不算数 */
export const postingScriptNames = ['publish-flow.js', 'ops.js', 'ops.json', 'events.mjs'] as const;

/** 唯一执行入口：其他文件都只是它的依赖 */
export const postingEntry = 'publish-flow.js';

/** 上架输入的两种来源：中台任务参数优先，没有就退回本地队列文件 */
export type PostingInputSource = 'center' | 'local';

export interface PostingQueueInfo {
  /** 本地队列文件路径 */
  file: string;
  /** 队列里有多少个岗位；读不到为 null */
  jobs: number | null;
}

export interface PostingScriptList {
  /** 相对插件包的目录名；面板只显示相对路径，换机器不用改任何东西 */
  base: string;
  /** 执行入口相对插件包的位置，如 vendor/publish-flow.js */
  entry: string;
  /** 本机解析出来的绝对目录，仅用于排查，不作为展示主信息 */
  directory: string;
  /** 白名单内、磁盘上真实存在的文件 */
  files: string[];
  /** 白名单里有、磁盘上没有的 */
  missing: string[];

  ready: boolean;
}

export function readPostingScripts(directory: string): PostingScriptList {
  let present: string[] = [];
  try {
    if (statSync(directory).isDirectory()) present = readdirSync(directory);
  } catch { /* 目录不存在：全部算缺失 */ }

  const files = postingScriptNames.filter(name => present.includes(name));
  const missing = postingScriptNames.filter(name => !present.includes(name));

  return {
    base: "vendor",
    entry: `vendor/${postingEntry}`,
    directory,
    files: [...files],
    missing: [...missing],
    // 就绪只看上架自己的文件齐不齐；vendor 里别的任务脚本不属于这里的判断范围
    ready: missing.length === 0,
  };
}

/** 本地队列概况：只数岗位个数，读不到就返回 null，不影响面板打开 */
export function readPostingQueue(file: string): PostingQueueInfo {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { jobs?: unknown };
    return { file, jobs: Array.isArray(parsed.jobs) ? parsed.jobs.length : null };
  } catch {
    return { file, jobs: null };
  }
}

/** 最近一次上架实际做出的判断：企业怎么匹配的、类目怎么选的、薪资怎么对齐的 */
export interface PostingDecision {
  at: string | null;
  code: string | null;
  title: string | null;
  company: { mode: string | null; picked: string | null; score: number | null };
  category: { picked: string | null; keyword: string | null; tried: string[] };
  salary: { picked: string[]; adjusted: string[] };
  durationMs: number | null;
  steps: { name: string; ms: number; ok: boolean }[];
}

export function readPostingDecision(file: string): PostingDecision | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const result = (raw.result ?? {}) as Record<string, unknown>;
    const job = (result.cfg ?? {}) as Record<string, unknown>;
    const companyMode = typeof raw.companyMode === 'string' ? raw.companyMode : null;
    const companyPicked = typeof raw.companyPicked === 'string' ? raw.companyPicked : null;
    const categoryPicked = typeof raw.categoryPicked === 'string' ? raw.categoryPicked : null;
    const steps = Array.isArray(raw.steps)
      ? (raw.steps as Record<string, unknown>[]).map(step => ({
          name: String(step.name ?? ''), ms: Number(step.ms ?? 0), ok: step.ok === true }))
      : [];
    /* 老版本结果文件只有 readback/analysis 字段，缺什么就置空，不猜 */
    const analysis = (raw.analysis ?? {}) as Record<string, unknown>;
    return {
      at: typeof raw.at === 'string' ? raw.at : null,
      code: typeof raw.code === 'string' ? raw.code : null,
      title: typeof job.title === 'string' ? job.title : null,
      company: {
        mode: companyMode ?? (typeof analysis.companyMode === 'string' ? analysis.companyMode : null),
        picked: companyPicked,
        score: typeof raw.companyScore === 'number' ? raw.companyScore : null,
      },
      category: {
        picked: categoryPicked,
        keyword: typeof raw.categoryKeyword === 'string' ? raw.categoryKeyword : null,
        tried: Array.isArray(raw.categoryTried) ? (raw.categoryTried as string[]) : [],
      },
      salary: {
        picked: Array.isArray(raw.salaryPicked) ? (raw.salaryPicked as string[]) : [],
        adjusted: Array.isArray(raw.salaryAdjusted) ? (raw.salaryAdjusted as string[]) : [],
      },
      durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : null,
      steps,
    };
  } catch {
    return null;
  }
}
