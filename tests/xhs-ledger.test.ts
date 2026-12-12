import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DAY_MS, DEFAULT_LIMITS, bumpUsage, dayKey, newLedger, recordReply, replyGate, usageGate,
} from '../worker-dsh/native/vendor/xhs-ledger.js';

const at = (day: number, hour = 2) => Date.UTC(2026, 11, day, hour, 0, 0);
const limits = { ...DEFAULT_LIMITS, repliesPerDay: 3, repliesPerNote: 2, sameUserDays: 30 };

function seed(overrides: (ledger: ReturnType<typeof newLedger>) => void = () => {}) {
  const ledger = newLedger();
  overrides(ledger);
  return ledger;
}

test('新账号第一次留言可以通过闸门', () => {
  const gate = replyGate(seed(), {
    accountId: 'acc_a', commentId: 'c1', userId: 'u1', noteId: 'n1', now: at(11), limits,
  });
  assert.equal(gate.ok, true);
  assert.equal(gate.day, '2026-12-11');
});

test('同一条评论只回一次', () => {
  const ledger = seed();
  recordReply(ledger, { accountId: 'acc_a', commentId: 'c1', userId: 'u1', noteId: 'n1', text: '我这有', now: at(11) });
  const gate = replyGate(ledger, { accountId: 'acc_a', commentId: 'c1', userId: 'u1', noteId: 'n1', now: at(12), limits });
  assert.equal(gate.ok, false);
  assert.equal(gate.code, 'duplicate');
});

test('同一个用户 30 天内不重复触达，过了窗口可以再回', () => {
  const ledger = seed();
  recordReply(ledger, { accountId: 'acc_a', commentId: 'c1', userId: 'u1', noteId: 'n1', text: '我这有', now: at(1) });

  const blocked = replyGate(ledger, { accountId: 'acc_a', commentId: 'c2', userId: 'u1', noteId: 'n2', now: at(20), limits });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'userCooldown');

  const allowed = replyGate(ledger, { accountId: 'acc_a', commentId: 'c2', userId: 'u1', noteId: 'n2', now: at(1) + 31 * DAY_MS, limits });
  assert.equal(allowed.ok, true);
});

test('同一篇笔记每天最多两条，换笔记不受影响', () => {
  const ledger = seed();
  recordReply(ledger, { accountId: 'acc_a', commentId: 'c1', userId: 'u1', noteId: 'n1', text: 'a', now: at(11, 1) });
  recordReply(ledger, { accountId: 'acc_a', commentId: 'c2', userId: 'u2', noteId: 'n1', text: 'b', now: at(11, 3) });

  const sameNote = replyGate(ledger, { accountId: 'acc_a', commentId: 'c3', userId: 'u3', noteId: 'n1', now: at(11, 5), limits });
  assert.equal(sameNote.ok, false);
  assert.equal(sameNote.code, 'noteLimit');

  const otherNote = replyGate(ledger, { accountId: 'acc_a', commentId: 'c4', userId: 'u4', noteId: 'n2', now: at(11, 6), limits });
  assert.equal(otherNote.ok, true);
});

test('账号每日留言上限和跨天重置', () => {
  const ledger = seed();
  for (let i = 1; i <= 3; i += 1) {
    recordReply(ledger, { accountId: 'acc_a', commentId: 'c' + i, userId: 'u' + i, noteId: 'n' + i, text: 'x', now: at(11, i) });
  }
  const today = replyGate(ledger, { accountId: 'acc_a', commentId: 'c9', userId: 'u9', noteId: 'n9', now: at(11, 8), limits });
  assert.equal(today.ok, false);
  assert.equal(today.code, 'dailyLimit');

  const tomorrow = replyGate(ledger, { accountId: 'acc_a', commentId: 'c9', userId: 'u9', noteId: 'n9', now: at(12, 1), limits });
  assert.equal(tomorrow.ok, true);
});

test('账号之间互不占额度', () => {
  const ledger = seed();
  for (let i = 1; i <= 3; i += 1) {
    recordReply(ledger, { accountId: 'acc_a', commentId: 'c' + i, userId: 'u' + i, noteId: 'n' + i, text: 'x', now: at(11, i) });
  }
  const other = replyGate(ledger, { accountId: 'acc_b', commentId: 'c1', userId: 'u1', noteId: 'n1', now: at(11, 9), limits });
  assert.equal(other.ok, true);
});

test('搜索和开笔记的每日用量独立记账', () => {
  const ledger = seed();
  const searchLimits = { ...limits, searchesPerDay: 2, noteOpensPerDay: 1 };

  assert.equal(usageGate(ledger, { accountId: 'acc_a', field: 'searches', now: at(11), limits: searchLimits }).ok, true);
  bumpUsage(ledger, { accountId: 'acc_a', field: 'searches', now: at(11) });
  bumpUsage(ledger, { accountId: 'acc_a', field: 'searches', now: at(11) });
  assert.equal(usageGate(ledger, { accountId: 'acc_a', field: 'searches', now: at(11), limits: searchLimits }).code, 'dailyLimit');

  assert.equal(usageGate(ledger, { accountId: 'acc_a', field: 'noteOpens', now: at(11), limits: searchLimits }).ok, true);
  bumpUsage(ledger, { accountId: 'acc_a', field: 'noteOpens', now: at(11) });
  assert.equal(usageGate(ledger, { accountId: 'acc_a', field: 'noteOpens', now: at(11), limits: searchLimits }).code, 'dailyLimit');
});

test('台账按 UTC 日期分桶', () => {
  assert.equal(dayKey(Date.UTC(2026, 11, 11, 23, 59)), '2026-12-11');
  assert.equal(dayKey(Date.UTC(2026, 11, 12, 0, 1)), '2026-12-12');
});