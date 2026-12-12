/* 小红书 · 单 op 调度器（ego 侧）
 *
 * 与 chat-flow.js / screen-flow.js 同构：每次调用只做一个动作，stdout 一行 JSON。
 * 动作实现集中在 xhs-actions.js；这里只负责：
 *   - 复用/创建 ego 任务空间（space.json 存 spaceId，跨 op 保留页面）；
 *   - 读 xhs-human.json 的节奏参数；
 *   - 按 op 调动作，记录自己的昵称，end 时校验归属再关空间。
 *
 * 占位符由插件渲染（见 worker-dsh/native 的模块），脚本里不写死任何本机路径。
 */

const fs = await import('node:fs/promises');
const path = await import('node:path');
const ROOT = "__BEACON_WORKSPACE__";
const STATE = "__BEACON_STATE__";
const SCRIPTS = "__BEACON_SCRIPTS_URL__";
const cfg = __BEACON_OP__;
const OP = cfg && cfg.op ? String(cfg.op) : '';

const { ACTIONS, budgetGate, budgetSnapshot } = await import(`${SCRIPTS}/xhs-actions.js`);
const { replyGate, recordReply, usageGate, bumpUsage } = await import(`${SCRIPTS}/xhs-ledger.js`);

const SPACE_DIR = `${STATE}/xhs`;
const spaceFile = `${SPACE_DIR}/space.json`;
await fs.mkdir(SPACE_DIR, { recursive: true }).catch(() => {});
await fs.mkdir(`${ROOT}/data/xhs`, { recursive: true }).catch(() => {});

let state = {};
try {
  state = JSON.parse(await fs.readFile(spaceFile, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

let human = {};
try {
  // SCRIPTS 是 file URL，fs 读字符串会把 file:// 当普通路径；这里换成 URL 再读
  const base = SCRIPTS.endsWith('/') ? SCRIPTS : `${SCRIPTS}/`;
  human = JSON.parse(await fs.readFile(new URL('xhs-human.json', base), 'utf8'));
} catch { /* 参数缺失时用 human.js 的默认值 */ }

const budgetConfig = human.runBudget || {};
const STOP_FILE = cfg.stopFile || `${SPACE_DIR}/${budgetConfig.stopFile || 'STOP'}`;
const LIMITS = human.limits || {};
const LEDGER_FILE = cfg.ledgerFile || `${STATE}/ledger/xiaohongshu_leads.json`;
const ACCOUNT = cfg.accountId || 'local';

async function loadLedger() {
  try { return JSON.parse(await fs.readFile(LEDGER_FILE, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, updatedAt: null, accounts: {} };
  }
}
async function saveLedger(ledger) {
  await fs.mkdir(path.dirname(LEDGER_FILE), { recursive: true }).catch(() => {});
  const temporary = LEDGER_FILE + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(ledger, null, 2), 'utf8');
  await fs.rename(temporary, LEDGER_FILE);
}

async function saveState() {
  await fs.writeFile(spaceFile, JSON.stringify(state, null, 2), 'utf8');
}

function emit(value) {
  console.log(JSON.stringify(value));
}

/* STOP 是人工闸门：在开空间之前就拦住，避免为了「停」反而多开一个浏览器空间 */
if (OP !== 'end' && await fs.access(STOP_FILE).then(() => true).catch(() => false)) {
  emit({
    op: OP, ok: false, code: 'stopped', stop: true, reason: 'STOP 文件存在',
    budget: budgetSnapshot({
      startedAt: state.startedAt, ops: state.ops || 0,
      writes: state.writes || 0, failures: state.failures || 0, config: budgetConfig,
    }),
  });
  process.exit(0);
}

if (OP === 'end' && !state.spaceId && !cfg.spaceId) {
  emit({ op: 'end', ok: true, closed: false, error: 'noSpace' });
  process.exit(0);
}

if (!cfg.profileId || !cfg.spaceName || !cfg.accountId) throw Error('missing account binding');
let task;
if (state.spaceId) {
  const entry = (await listTaskSpaces()).find(s => s.id === state.spaceId);
  if (!entry || entry.name !== cfg.spaceName || entry.ownership !== 'agent' || state.profileId !== cfg.profileId) {
    emit({ op: OP, ok: false, code: 'spaceUnavailable' });
    process.exit(0);
  }
  task = await taskSpace(state.spaceId);
} else {
  if (OP !== 'check') throw Error('missing task space');
  task = await taskSpace(cfg.spaceName, { profileId: cfg.profileId });
  state = { spaceId: task.spaceId, profileId: cfg.profileId };
  await saveState();
}

if (OP === 'end') {
  const spaces = await listTaskSpaces().catch(() => []);
  const entry = spaces.find((row) => row.id === task.spaceId);
  let closed = false;
  let error = null;
  try {
    if (entry && entry.ownership === 'agent') {
      await task.finish({ keep: [] });
      closed = true;
    } else {
      error = 'ownership:' + (entry ? entry.ownership : 'missing');
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  if (closed) await fs.rm(spaceFile, { force: true }).catch(() => {});
  emit({ op: 'end', ok: closed, closed, spaceId: task.spaceId, error });
  process.exit(0);
}

const pages = await task.pages().catch(() => []);
const page = pages[0] ?? (await task.newPage());

const now = Date.now();
if (!state.startedAt) state.startedAt = now;
const gate = budgetGate({
  now,
  startedAt: state.startedAt,
  ops: state.ops || 0,
  writes: state.writes || 0,
  failures: state.failures || 0,
  config: budgetConfig,
});

if (!gate.ok) {
  const budget = budgetSnapshot({
    now, startedAt: state.startedAt, ops: state.ops || 0,
    writes: state.writes || 0, failures: state.failures || 0, config: budgetConfig,
  });
  // 预算类停止顺手收空间，避免下一单接着撞同一个旧计数
  let closed = false;
  try {
    const spaces = await listTaskSpaces().catch(() => []);
    const entry = spaces.find((row) => row.id === task.spaceId);
    if (entry && entry.ownership === 'agent') {
      await task.finish({ keep: [] });
      closed = true;
      await fs.rm(spaceFile, { force: true }).catch(() => {});
    }
  } catch { /* 收尾失败不影响停止结果 */ }
  emit({ op: OP, ok: false, code: gate.code, stop: true, reason: gate.reason, budget, closed });
  process.exit(0);
}

const ctx = {
  task,
  page,
  human,
  selfName: state.selfName || null,
  spaceId: task.spaceId,
};

state.ops = (state.ops || 0) + 1;

/* 台账闸门：去重、用户冷却、单篇/每日留言上限、搜索/开笔记每日用量。
 * 这些是「跳过」，不是失败：返回 skipped 让任务换目标或收尾，不累计连续失败。 */
const ledger = await loadLedger();
let targetNoteId = null;
let targetUserId = null;
let skip = null;
if (OP === 'search' || OP === 'open_note') {
  const field = OP === 'search' ? 'searches' : 'noteOpens';
  const usage = usageGate(ledger, { accountId: ACCOUNT, field, limits: LIMITS, now: Date.now() });
  if (!usage.ok) skip = { code: usage.code, detail: usage.detail };
}
if (!skip && OP === 'reply_comment' && cfg.armed === true) {
  const commentId = String(cfg.comment_id || '').replace(/^comment-/, '');
  targetNoteId = (String(await page.url()).match(/\/(?:explore|search_result)\/([0-9a-f]{24})/) || [])[1] || null;
  targetUserId = await page.evaluate((id) => {
    const name = document.querySelector(`#comment-${id} .author .name`);
    return name?.getAttribute('data-user-id') || null;
  }, commentId).catch(() => null);
  if (!state.selfName || !targetUserId || !targetNoteId || !commentId) {
    emit({ op: OP, ok: false, code: 'targetMismatch', skipped: true });
    process.exit(0);
  }
  const reply = replyGate(ledger, {
    accountId: ACCOUNT, commentId, userId: targetUserId, noteId: targetNoteId,
    limits: LIMITS, now: Date.now(),
  });
  if (!reply.ok) skip = { code: reply.code, detail: reply.detail };
}
if (skip) {
  const budget = budgetSnapshot({
    now: Date.now(), startedAt: state.startedAt, ops: state.ops,
    writes: state.writes || 0, failures: state.failures || 0, config: budgetConfig,
  });
  emit({ op: OP, ok: true, skipped: true, exhausted: skip.code === 'dailyLimit',
    code: skip.code, detail: skip.detail, budget });
  await saveState();
  process.exit(0);
}

let out;
const action = ACTIONS[OP];
if (typeof action !== 'function') {
  out = { op: OP, ok: false, code: 'unknownOp' };
} else {
  try {
    out = await action(page, cfg, ctx);
  } catch (e) {
    out = { op: OP, ok: false, code: 'exception', message: String(e && e.message ? e.message : e).slice(0, 400) };
  }
}

// 目标不符/找不到属于「跳过」，不计入连续失败；真正执行失败才累计
const skipFailures = new Set(['targetMismatch', 'replyBarMissing', 'notFound', 'noResult', 'commentClosed', 'dryRun']);
if (out && out.ok) state.failures = 0;
else if (out && !skipFailures.has(out.code)) state.failures = (state.failures || 0) + 1;
if (OP === 'reply_comment' && cfg.armed === true && out && (out.posted || out.code === 'submitUnconfirmed')) {
  state.writes = (state.writes || 0) + 1;
}
if (out && typeof out.selfName === 'string' && out.selfName) state.selfName = out.selfName;

/* 成功的动作才记账；失败/跳过不占额度，避免一次网络抖动把当天额度吃掉 */
let ledgerChanged = false;
if (out && (out.ok || out.code === 'submitUnconfirmed')) {
  if (OP === 'search') { bumpUsage(ledger, { accountId: ACCOUNT, field: 'searches', now: Date.now() }); ledgerChanged = true; }
  if (OP === 'open_note') { bumpUsage(ledger, { accountId: ACCOUNT, field: 'noteOpens', now: Date.now() }); ledgerChanged = true; }
  if (OP === 'reply_comment' && cfg.armed === true && (out.posted || out.code === 'submitUnconfirmed')) {
    recordReply(ledger, {
      accountId: ACCOUNT,
      commentId: String(cfg.comment_id || '').replace(/^comment-/, ''),
      userId: targetUserId, noteId: targetNoteId, text: cfg.text,
      status: out.posted ? 'posted' : 'unconfirmed',
      now: Date.now(),
    });
    ledgerChanged = true;
  }
}
if (ledgerChanged) await saveLedger(ledger);

out.budget = budgetSnapshot({
  now: Date.now(), startedAt: state.startedAt, ops: state.ops,
  writes: state.writes || 0, failures: state.failures || 0, config: budgetConfig,
});
await saveState();
emit(out);