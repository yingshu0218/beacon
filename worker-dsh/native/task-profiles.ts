import { mkdir, open, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { constants } from 'node:fs';
import { dirname } from 'node:path';
import { log } from './log.ts';

/**
 * The one binding Beacon cannot supply: which Ego Profile on this machine runs
 * a given task. Everything else about the task comes from the center.
 */
export interface TaskProfileStore {
  profile(taskId: string): string | undefined;
  set(taskId: string, profile: string): Promise<void>;
  reset(taskId: string): Promise<void>;
  entries(): Readonly<Record<string, string>>;
}

const maxBytes = 64 * 1024;
export const maxProfile = 120;

/** An Ego Profile name: printable, single line, no path or control characters. */
export function validProfile(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxProfile
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/.test(value) && !/[/\\]/.test(value);
}

/**
 * Opens the profile bindings. A missing file is normal; an unreadable or
 * malformed one is reported and treated as empty so the executor still starts.
 * Reading is synchronous so the plugin's `apply` stays synchronous.
 */
export function openTaskProfiles(file: string): TaskProfileStore {
  let rows: Record<string, string> = {};
  try {
    const contents = readFileSync(file, 'utf8');
    if (contents.length > maxBytes) throw new Error('文件过大');
    const parsed = JSON.parse(contents) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('格式不是对象');
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (/^[a-zA-Z0-9_-]+$/.test(id) && validProfile(value)) rows[id] = value;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('profiles_unreadable', { reason: 'ignored' });
  }

  async function flush() {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp';
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(JSON.stringify(rows, null, 2) + '\n', 'utf8');
    } finally { await handle.close(); }
    await rename(temporary, file);
  }

  return {
    profile: id => rows[id],
    async set(id, profile) {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('任务 ID 无效');
      if (!validProfile(profile)) throw new Error(`Profile 必须是 1 到 ${maxProfile} 个字符的单行名称`);
      rows = { ...rows, [id]: profile.trim() };
      await flush();
    },
    async reset(id) {
      if (!(id in rows)) return;
      const next = { ...rows };
      delete next[id];
      rows = next;
      await flush();
    },
    entries: () => ({ ...rows }),
  };
}