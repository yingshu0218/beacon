/* 台账由插件统一托管
 *
 * 聊天跟进和简历筛选都要记「谁已经处理过、要过什么材料」。这份东西以前放在工作区
 * 由脚本自己读写，换机器就丢。现在统一放在插件状态目录，按任务类型分开：
 *
 *   ~/.dsh/beacon/ledger/liepin_chat_followup.json
 *   ~/.dsh/beacon/ledger/liepin_screening.json
 *
 * 首次运行会把工作区里的旧台账复制过来一次（带 migratedFrom 标记），之后以插件为准。
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface LedgerSummary {
  /** 台账文件绝对路径 */
  file: string;
  /** 是否存在 */
  exists: boolean;
  /** 记录条数：people/threads/entries 里最多的那个 */
  entries: number;
  /** 台账自己记的更新时间 */
  updatedAt?: string;
  /** 文件最后修改时间 */
  modifiedAt?: string;
  /** 从工作区迁移过来的来源 */
  migratedFrom?: string;
}

/** 台账文件名只接受任务类型 id，避免路径注入 */
export function ledgerFile(directory: string, taskType: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskType)) throw new Error('任务类型无效：' + taskType);
  return join(directory, taskType + '.json');
}

function countEntries(value: unknown) {
  if (!value || typeof value !== 'object') return 0;
  const row = value as Record<string, unknown>;
  const sizes = ['people', 'threads', 'entries', 'records']
    .map(key => (row[key] && typeof row[key] === 'object' ? Object.keys(row[key] as object).length : 0));
  return Math.max(0, ...sizes);
}

/** 读台账摘要；文件不存在或损坏时返回 exists:false，不抛错 */
export async function readLedgerSummary(file: string): Promise<LedgerSummary> {
  try {
    const info = await stat(file);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    return {
      file,
      exists: true,
      entries: countEntries(parsed),
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      modifiedAt: info.mtime.toISOString(),
      ...(typeof parsed.migratedFrom === 'string' ? { migratedFrom: parsed.migratedFrom } : {}),
    };
  } catch {
    return { file, exists: false, entries: 0 };
  }
}

/**
 * 首次迁移：插件目录还没有台账、工作区里有，就复制一份。
 * 只在目标不存在时动作，重复调用安全。
 */
export async function migrateLedger(directory: string, taskType: string, legacyFile: string) {
  const target = ledgerFile(directory, taskType);
  const already = await stat(target).then(() => true).catch(() => false);
  if (already) return { migrated: false, file: target };
  const legacy = await stat(legacyFile).then(info => info.isFile()).catch(() => false);
  if (!legacy) return { migrated: false, file: target };

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const content = JSON.parse(await readFile(legacyFile, 'utf8')) as Record<string, unknown>;
  content.migratedFrom = legacyFile;
  content.migratedAt = new Date().toISOString();
  await writeFile(target, JSON.stringify(content, null, 2) + '\n', 'utf8');
  return { migrated: true, file: target };
}
