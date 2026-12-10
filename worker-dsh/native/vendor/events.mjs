import { constants, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const events = new Set(['preparing', 'publishing', 'confirming', 'posted', 'next', 'finished', 'risk_control', 'waiting_human', 'failed']);

export async function openPostingReporter(config) {
  if (!config) return { emit: async () => {}, markSubmit: async () => {}, close: async () => {}, resumed: false };
  const { journal, runKey, position, total } = config;
  if (typeof journal !== 'string' || !isAbsolute(journal) || !journal.endsWith('.jsonl')
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(runKey)
    || !Number.isSafeInteger(position) || position < 1 || !Number.isSafeInteger(total) || total < position) throw new Error('Beacon 上架事件配置无效');

  const lockPath = journal + '.lock';
  const lock = await open(lockPath, 'wx', 0o600);
  const unlock = () => { try { unlinkSync(lockPath); } catch { /* Already removed. */ } };
  process.once('exit', unlock);
  let log;
  const close = async () => {
    try { await log?.close(); }
    finally { await lock.close(); process.removeListener('exit', unlock); unlock(); }
  };
  try {
    const intent = `${journal}.submit-${position}`;
    const previousIntent = await open(intent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previousIntent) {
      await previousIntent.close();
      throw new Error('此岗位已有发布请求标记，须先只读核对平台结果');
    }
    log = await open(journal, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const stat = await log.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Beacon 上架事件文件无效');
    const content = await log.readFile('utf8');
    if (content && !content.endsWith('\n')) throw new Error('Beacon 上架事件文件需要修复最后一行');
    const rows = content.split('\n').filter(Boolean).map(row => JSON.parse(row));
    const last = rows.at(-1);
    if (rows.some((row, i) => row.run_key !== runKey || row.seq !== i + 1 || row.total !== total)
      || (last && last.position !== position && (last.event !== 'next' || last.position + 1 !== position))
      || rows.some(row => row.position === position && ['confirming', 'posted', 'next', 'finished'].includes(row.event))) {
      throw new Error('Beacon 岗位未核对或已经确认，禁止再次运行发布脚本');
    }
    let seq = rows.length;
    let lastEvent = last?.position === position ? last.event : undefined;
    return { resumed: Boolean(lastEvent), close, async markSubmit() {
      const marker = await open(intent, 'wx', 0o600);
      try { await marker.sync(); } finally { await marker.close(); }
    }, async emit(event, occurred_at = new Date().toISOString()) {
      if (!events.has(event)) throw new Error('未知 Beacon 上架事件');
      if (event === lastEvent) return;
      const line = JSON.stringify({ seq: seq + 1, run_key: runKey, position, total, event, occurred_at });
      await log.appendFile(line + '\n');
      await log.sync();
      seq++;
      lastEvent = event;
    } };
  } catch (error) { await close(); throw error; }
}
