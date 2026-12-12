/* 小红书获客台账（纯函数，ego 侧和测试共用）
 *
 * 只解决三件事：
 *   - 去重：同一条评论只回一次，同一个用户 30 天内只回一次；
 *   - 每篇笔记/每个账号每天留言上限；
 *   - 搜索、开笔记的每日用量。
 *
 * 文件由插件托管在 stateDirectory/ledger/xiaohongshu_leads.json，按账号分桶。
 * 本模块不碰浏览器、不读环境变量，输入输出都是普通对象，方便单测。
 */

export const DAY_MS = 86_400_000;

export const DEFAULT_LIMITS = {
  repliesPerDay: 10,
  repliesPerNote: 2,
  sameUserDays: 30,
  searchesPerDay: 60,
  noteOpensPerDay: 150,
};

export function newLedger() {
  return { version: 1, updatedAt: null, accounts: {} };
}

export function dayKey(now) {
  const value = typeof now === 'string' ? Date.parse(now) : Number(now);
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString().slice(0, 10);
}

function accountOf(ledger, accountId) {
  const key = accountId || 'local';
  ledger.accounts = ledger.accounts || {};
  const account = ledger.accounts[key] = ledger.accounts[key] || { replies: {}, users: {}, daily: {} };
  account.replies = account.replies || {};
  account.users = account.users || {};
  account.daily = account.daily || {};
  return account;
}

function limitsOf(input) {
  return { ...DEFAULT_LIMITS, ...(input && input.limits ? input.limits : {}) };
}

function dailyOf(account, now) {
  const day = dayKey(now);
  const row = account.daily[day] = account.daily[day] || { searches: 0, noteOpens: 0, replies: 0 };
  return { day, row };
}

/** 留言前的闸门：评论去重、用户冷却、单篇上限、账号每日上限。 */
export function replyGate(ledger, input = {}) {
  const account = accountOf(ledger, input.accountId);
  const limits = limitsOf(input);
  const now = Number(input.now) || Date.now();
  const commentId = String(input.commentId || '');
  const userId = String(input.userId || '');
  const noteId = String(input.noteId || '');

  if (commentId && account.replies[commentId]) {
    return { ok: false, code: 'duplicate', detail: { commentId, at: account.replies[commentId].at } };
  }

  if (userId && account.users[userId]) {
    const stored = account.users[userId].lastAt;
    const last = (typeof stored === 'string' ? Date.parse(stored) : Number(stored)) || 0;
    if (now - last < limits.sameUserDays * DAY_MS) {
      return { ok: false, code: 'userCooldown', detail: { userId, lastAt: account.users[userId].lastAt } };
    }
  }

  const { day, row } = dailyOf(account, now);
  if (row.replies >= limits.repliesPerDay) {
    return { ok: false, code: 'dailyLimit', detail: { day, field: 'replies', used: row.replies, limit: limits.repliesPerDay } };
  }

  const forNote = Object.values(account.replies).filter(
    (reply) => reply && reply.noteId === noteId && dayKey(reply.at) === day,
  ).length;
  if (noteId && forNote >= limits.repliesPerNote) {
    return { ok: false, code: 'noteLimit', detail: { noteId, day, used: forNote, limit: limits.repliesPerNote } };
  }

  return { ok: true, day };
}

/** 留言成功后记账；调用方负责把文件写回。 */
export function recordReply(ledger, input = {}) {
  const account = accountOf(ledger, input.accountId);
  const now = Number(input.now) || Date.now();
  const commentId = String(input.commentId || '');
  const userId = String(input.userId || '');
  const noteId = String(input.noteId || '');
  const row = {
    userId, noteId, text: String(input.text || ''), at: new Date(now).toISOString(),
    status: input.status || 'posted',
  };
  if (commentId) account.replies[commentId] = row;
  if (userId) account.users[userId] = { lastAt: row.at, noteId, commentId };
  const { day, row: daily } = dailyOf(account, now);
  daily.replies += 1;
  ledger.updatedAt = row.at;
  return { commentId, userId, noteId, day, daily };
}

/** 搜索/开笔记这类只读动作的每日用量闸门。 */
export function usageGate(ledger, input = {}) {
  const account = accountOf(ledger, input.accountId);
  const limits = limitsOf(input);
  const { day, row } = dailyOf(account, input.now);
  const field = input.field === 'noteOpens' ? 'noteOpens' : 'searches';
  const limit = field === 'noteOpens' ? limits.noteOpensPerDay : limits.searchesPerDay;
  if (row[field] >= limit) {
    return { ok: false, code: 'dailyLimit', detail: { day, field, used: row[field], limit } };
  }
  return { ok: true, day, field, used: row[field], limit };
}

export function bumpUsage(ledger, input = {}) {
  const account = accountOf(ledger, input.accountId);
  const { day, row } = dailyOf(account, input.now);
  const field = input.field === 'noteOpens' ? 'noteOpens' : 'searches';
  row[field] += 1;
  ledger.updatedAt = new Date(Number(input.now) || Date.now()).toISOString();
  return { day, field, used: row[field] };
}