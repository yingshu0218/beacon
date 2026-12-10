import { mkdir, open, rename } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { constants } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { log } from './log.ts';

/**
 * The bindings only this machine can decide for a task: which Ego Profile runs
 * it, and which workspace its conversation opens in. Everything else about the
 * task comes from the center.
 */
export interface TaskBinding {
  profile?: string;
  sessionDirectory?: string;
}

export interface TaskBindingStore {
  binding(taskId: string): TaskBinding;
  profile(taskId: string): string | undefined;
  sessionDirectory(taskId: string): string | undefined;
  setProfile(taskId: string, profile: string): Promise<void>;
  resetProfile(taskId: string): Promise<void>;
  setSessionDirectory(taskId: string, directory: string): Promise<void>;
  resetSessionDirectory(taskId: string): Promise<void>;
  entries(): Readonly<Record<string, TaskBinding>>;
}

const maxBytes = 64 * 1024;
export const maxProfile = 120;
export const maxDirectory = 1_024;
const taskId = /^[a-zA-Z0-9_-]+$/;

/** An Ego Profile name: printable, single line, no path or control characters. */
export function validProfile(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxProfile
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/.test(value) && !/[/\\]/.test(value);
}

/** A workspace path: absolute, single line. Existence is checked where it is used. */
export function validSessionDirectory(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value.trim()) && value.trim().length <= maxDirectory
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function directoryExists(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * Opens the bindings. A missing file is normal; an unreadable or malformed one
 * is reported and treated as empty so the executor still starts. Plain string
 * entries from the older format are read as Profile-only bindings.
 */
export function openTaskBindings(file: string): TaskBindingStore {
  let rows: Record<string, TaskBinding> = {};
  try {
    const contents = readFileSync(file, 'utf8');
    if (contents.length > maxBytes) throw new Error('文件过大');
    const parsed = JSON.parse(contents) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('格式不是对象');
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!taskId.test(id)) continue;
      if (typeof value === 'string') {
        if (validProfile(value)) rows[id] = { profile: value };
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const { profile, sessionDirectory } = value as Record<string, unknown>;
      const binding: TaskBinding = {};
      if (validProfile(profile)) binding.profile = profile;
      if (validSessionDirectory(sessionDirectory)) binding.sessionDirectory = sessionDirectory.trim();
      if (binding.profile || binding.sessionDirectory) rows[id] = binding;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('bindings_unreadable', { reason: 'ignored' });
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

  async function patch(id: string, change: Partial<TaskBinding>, remove: (keyof TaskBinding)[] = []) {
    if (!taskId.test(id)) throw new Error('任务 ID 无效');
    const current = { ...(rows[id] ?? {}) };
    for (const key of remove) delete current[key];
    Object.assign(current, change);
    const next = { ...rows };
    if (current.profile || current.sessionDirectory) next[id] = current;
    else delete next[id];
    rows = next;
    await flush();
  }

  return {
    binding: id => ({ ...(rows[id] ?? {}) }),
    profile: id => rows[id]?.profile,
    sessionDirectory: id => rows[id]?.sessionDirectory,
    async setProfile(id, profile) {
      if (!validProfile(profile)) throw new Error(`Profile 必须是 1 到 ${maxProfile} 个字符的单行名称`);
      await patch(id, { profile: profile.trim() });
    },
    resetProfile: id => patch(id, {}, ['profile']),
    async setSessionDirectory(id, directory) {
      if (!validSessionDirectory(directory)) throw new Error('会话目录必须是绝对路径');
      if (!directoryExists(directory.trim())) throw new Error('会话目录不存在：' + directory.trim());
      await patch(id, { sessionDirectory: directory.trim() });
    },
    resetSessionDirectory: id => patch(id, {}, ['sessionDirectory']),
    entries: () => JSON.parse(JSON.stringify(rows)) as Record<string, TaskBinding>,
  };
}