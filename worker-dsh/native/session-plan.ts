/* 任务会话的落点与续接策略
 *
 * 会话目录只决定「这次任务对话开在哪个工作区」：影响 DSH 侧栏分组、可见的
 * 工作区级说明，以及以后给会话开放文件工具时的根目录；模块真正干活的脚本
 * 路径仍由各模块自己的配置决定。
 *
 * 续接由中台决定：只有带 resume_session_id 的领取才续接。本机唯一需要的是
 * 一个排障用的降级开关——强制新建。中台会校验“续接单必须用原会话”，所以
 * 本机拒绝续接时不能偷偷换会话，只能明确转人工。
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Claim } from '../../task-center/model.ts';

export type SessionPolicy = 'follow' | 'fresh';

export interface SessionSettings {
  /** Where Beacon task conversations live when the type has no mapping. */
  defaultDirectory: string;
  /** Per task-type workspace overrides. */
  directories: Readonly<Record<string, string>>;
  policy: SessionPolicy;
}

const idPattern = /^[a-zA-Z0-9_-]+$/;

/** Beacon task conversations get their own workspace so they do not mix with daily chats. */
export function defaultSessionDirectory() {
  return join(homedir(), 'Documents', 'deepseek-harness', 'beacon-tasks');
}

export function readSessionSettings(config: { sessionDirectory?: unknown; sessionDirectories?: unknown;
  sessionPolicy?: unknown }, fallback: string): SessionSettings {
  const directory = config.sessionDirectory ?? fallback;
  if (typeof directory !== 'string' || !isAbsolute(directory))
    throw new Error('Beacon 任务会话目录必须是绝对路径');
  const directories: Record<string, string> = {};
  if (config.sessionDirectories !== undefined) {
    if (!config.sessionDirectories || typeof config.sessionDirectories !== 'object' || Array.isArray(config.sessionDirectories))
      throw new Error('Beacon 任务会话目录映射必须是对象');
    for (const [type, value] of Object.entries(config.sessionDirectories as Record<string, unknown>)) {
      if (!idPattern.test(type) || typeof value !== 'string' || !isAbsolute(value))
        throw new Error('Beacon 任务会话目录映射无效：' + type);
      directories[type] = value;
    }
  }
  const policy = config.sessionPolicy ?? 'follow';
  if (policy !== 'follow' && policy !== 'fresh')
    throw new Error('Beacon 任务会话策略必须是 follow 或 fresh');
  return { defaultDirectory: directory, directories, policy };
}

/** The workspace this task type's conversation opens in. */
export function sessionDirectory(settings: SessionSettings, taskType: string) {
  return settings.directories[taskType] ?? settings.defaultDirectory;
}

export type SessionPlan =
  | { kind: 'create' }
  | { kind: 'resume'; sessionId: string }
  | { kind: 'reject'; reason: 'SESSION_REJECTED' };

/**
 * Whether this claim continues the locked session. A fresh policy can only
 * refuse: the center rejects a different session id on the first attempt, so
 * silently creating one would just burn the claim.
 */
export function sessionPlan(task: Pick<Claim, 'resume_session_id'>, settings: SessionSettings): SessionPlan {
  if (!task.resume_session_id) return { kind: 'create' };
  if (settings.policy === 'fresh') return { kind: 'reject', reason: 'SESSION_REJECTED' };
  return { kind: 'resume', sessionId: task.resume_session_id };
}