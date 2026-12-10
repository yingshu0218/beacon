/* 中台连接令牌的本机存储
 *
 * 令牌由中台生成，操作者在面板里粘贴。文件权限 0600，原子写，
 * 同名 endpoint 才算有效——换了中台地址旧令牌作废，避免拿着 A 的令牌连 B。
 */
import { constants, readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { log } from './log.ts';

export interface CredentialRecord {
  /** 这枚令牌属于哪个中台；与当前配置不一致时视为无效 */
  endpoint: string;
  token: string;
  updatedAt: string;
}

export interface CredentialStore {
  read(endpoint: string): string | undefined;
  saved(endpoint: string): boolean;
  save(endpoint: string, token: string): Promise<void>;
  clear(): Promise<void>;
}

export const maxToken = 4096;

/** 令牌只允许可打印字符，不能有空白 */
export function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxToken
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u0020\u007f]/.test(value);
}

/**
 * 打开令牌存储。文件缺失是正常的；损坏或不可读时按「没有令牌」处理并记一行日志，
 * 这样插件还能靠环境变量或自动注册启动。
 */
export function openCredentialStore(file: string): CredentialStore {
  let record: CredentialRecord | undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const row = parsed as Record<string, unknown>;
      if (typeof row.endpoint === 'string' && validToken(row.token) && typeof row.updatedAt === 'string') {
        record = { endpoint: row.endpoint, token: row.token, updatedAt: row.updatedAt };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('credential_unreadable', { reason: 'ignored' });
  }

  async function flush(next: CredentialRecord | undefined) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    if (!next) {
      await unlink(file).catch(() => {});
      return;
    }
    const temporary = file + '.tmp';
    const handle = await open(temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(JSON.stringify(next, null, 2) + '\n', 'utf8');
    } finally { await handle.close(); }
    await rename(temporary, file);
  }

  return {
    read(endpoint) {
      return record && record.endpoint === endpoint ? record.token : undefined;
    },
    saved(endpoint) {
      return Boolean(record && record.endpoint === endpoint);
    },
    async save(endpoint, token) {
      if (!validToken(token)) throw new Error('连接令牌必须是可打印字符，且不含空白');
      record = { endpoint, token: token.trim(), updatedAt: new Date().toISOString() };
      await flush(record);
    },
    async clear() {
      record = undefined;
      await flush(undefined);
    },
  };
}

