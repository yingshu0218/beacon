/* 中台运营数据同步
 *
 * 聊天话术、职位映射、上架队列这类数据由中台统一下发。插件按 sha256 判断要不要重拉，
 * 拉到后落到插件状态目录，脚本直接读本地文件——不让模型每单去中台取，
 * 那条路既慢又没法确认用的是哪一版。
 *
 * 目录结构：
 *   ~/.dsh/beacon/content/<name>.json    数据本体
 *   ~/.dsh/beacon/content/index.json     版本与摘要（下次启动据此判断是否需要拉取）
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './log.ts';

export interface ContentMeta {
  name: string;
  version: number;
  sha256: string;
  updated_at?: string;
}

export interface ContentCenter {
  contentList(signal: AbortSignal): Promise<{ contents: ContentMeta[] }>;
  contentGet(name: string, signal: AbortSignal): Promise<ContentMeta & { payload: unknown }>;
}

export interface ContentIndex {
  [name: string]: { version: number; sha256: string; syncedAt: string };
}

/** 数据名只接受中台白名单里的写法，防止写到别的文件 */
export const contentNames = ['chat.jobs', 'chat.reply-templates', 'screening.job-companies', 'posting.queue'] as const;
export type ContentName = typeof contentNames[number];

export function isContentName(value: unknown): value is ContentName {
  return typeof value === 'string' && (contentNames as readonly string[]).includes(value);
}

/** 数据在插件目录下的落地文件名：`chat.jobs` → `chat.jobs.json` */
export function contentFile(directory: string, name: string) {
  if (!isContentName(name)) throw new Error('未知的运营数据：' + name);
  return join(directory, name + '.json');
}

async function readIndex(file: string): Promise<ContentIndex> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as ContentIndex : {};
  } catch { return {}; }
}

async function writeAtomic(file: string, text: string) {
  const temporary = file + '.tmp';
  await writeFile(temporary, text, 'utf8');
  await rename(temporary, file);
}

export interface SyncResult {
  /** 本次真正拉取的数据名 */
  fetched: string[];
  /** 已是最新的数据名 */
  unchanged: string[];
  /** 中台还没有的数据名 */
  missing: string[];
  /** 拉取失败的数据名与原因 */
  failed: { name: string; reason: string }[];
}

/**
 * 同步一次。只拉版本或摘要变化的项；任何一项失败不影响其它项。
 * 中台没下发某个名字时，脚本读不到对应文件，任务会明确失败——这里只记录缺失。
 */
export async function syncContent(options: {
  directory: string;
  center: ContentCenter;
  signal: AbortSignal;
}): Promise<SyncResult> {
  const { directory, center, signal } = options;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const indexPath = join(directory, 'index.json');
  const index = await readIndex(indexPath);
  const result: SyncResult = { fetched: [], unchanged: [], missing: [], failed: [] };

  let available: ContentMeta[];
  try {
    available = (await center.contentList(signal)).contents;
  } catch (error) {
    log('content_list_failed', { reason: String((error as Error)?.message ?? error) });
    return { ...result, failed: [{ name: '*', reason: String((error as Error)?.message ?? error) }] };
  }

  for (const name of contentNames) {
    const meta = available.find(row => row.name === name);
    if (!meta) { delete index[name]; result.missing.push(name); continue; }
    const known = index[name];
    if (known && known.version === meta.version && known.sha256 === meta.sha256) {
      result.unchanged.push(name);
      continue;
    }
    try {
      const fetched = await center.contentGet(name, signal);
      const text = JSON.stringify(fetched.payload, null, 2) + '\n';
      await writeAtomic(contentFile(directory, name), text);
      index[name] = { version: fetched.version, sha256: fetched.sha256, syncedAt: new Date().toISOString() };
      result.fetched.push(name);
    } catch (error) {
      result.failed.push({ name, reason: String((error as Error)?.message ?? error) });
    }
  }

  await writeAtomic(indexPath, JSON.stringify(index, null, 2) + '\n');
  return result;
}

/** 面板展示用：本地已缓存的数据与版本 */
export async function readContentIndex(directory: string) {
  const index = await readIndex(join(directory, 'index.json'));
  return contentNames.map(name => ({ name, version: index[name]?.version ?? null,
    sha256: index[name]?.sha256 ?? null, syncedAt: index[name]?.syncedAt ?? null }));
}