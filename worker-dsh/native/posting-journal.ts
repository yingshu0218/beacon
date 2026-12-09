import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { PostingProgress } from '../../task-center/native-observation.d.ts';
import { applyPostingUpdate, type LocalPosting } from './posting-progress.ts';

export interface PostingJournalConfig { file: string; runKey: string; completedBefore?: number }
export function validPostingJournal(config: PostingJournalConfig) {
  return typeof config.file === 'string' && isAbsolute(config.file) && config.file.endsWith('.jsonl')
    && typeof config.runKey === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(config.runKey)
    && (config.completedBefore === undefined || (Number.isSafeInteger(config.completedBefore) && config.completedBefore >= 0));
}

const snapshot = (row: LocalPosting): PostingProgress => ({ ...row.progress, timeline: row.timeline });
const maxBytes = 256 * 1024;

async function completeLines(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return [];
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('上架事件文件无效');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, stat.size, 0);
    return buffer.toString('utf8', 0, bytesRead).split('\n').slice(0, -1).filter(Boolean);
  } finally { await file.close(); }
}

export class PostingJournal {
  private readonly config: PostingJournalConfig;
  private acknowledged: string[] = [];
  private state?: LocalPosting;
  private archived: PostingProgress[] = [];
  private lastAt = 0;

  constructor(config: PostingJournalConfig) {
    if (!validPostingJournal(config)) throw new Error('Beacon 上架事件文件配置无效');
    this.config = config;
  }

  get current() { return this.state && snapshot(this.state); }
  get history() { return this.archived; }
  get active() { return this.state?.progress.state === 'running' && Date.now() - this.lastAt < 5 * 60_000; }

  async flush(send: (current: PostingProgress, history: PostingProgress[], active: boolean) => Promise<void>) {
    const lines = await completeLines(this.config.file);
    const entries = new Map<number, string>();
    for (const line of lines) {
      const { seq, ...event } = JSON.parse(line);
      if (!Number.isSafeInteger(seq) || seq < 1 || event.run_key !== this.config.runKey || typeof event.occurred_at !== 'string') {
        throw new Error('上架事件与批准的批次不匹配');
      }
      const existing = entries.get(seq);
      if (existing !== undefined ? existing !== line : seq !== entries.size + 1) throw new Error('上架事件序号不连续或已被改写');
      if (existing !== undefined) continue;
      entries.set(seq, line);
      if (seq <= this.acknowledged.length) {
        if (this.acknowledged[seq - 1] !== line) throw new Error('已确认的上架事件发生改写');
        continue;
      }
      const previous = this.state;
      const next = applyPostingUpdate(previous, event, this.config.completedBefore ?? 0);
      const history = previous && previous.progress.job.position !== next.progress.job.position
        ? [...this.archived, snapshot(previous)].slice(-12) : this.archived;
      const at = Date.parse(event.occurred_at);
      await send(snapshot(next), history, next.progress.state === 'running' && Date.now() - at < 5 * 60_000);
      this.acknowledged.push(line);
      this.state = next;
      this.archived = history;
      this.lastAt = at;
    }
  }
}
