import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/* 小红书站点动作目录与实现。
 * 盯住四件事：
 *  - 目录声明和实现一一对应，参数/成功判据不能缺；
 *  - 回复图标和回复数字不能混（数字只是展开，图标才是回复）；
 *  - 回复目标核对要能挡住「点错人」和「引用错评论」；
 *  - 风控分类顺序正确：验证码优先于登录，频控不靠刷新解决。 */

interface CatalogAction {
  id: string;
  group: string;
  summary: string;
  params: string[];
  pass: string;
  impl: string;
}

interface Catalog {
  name: string;
  version: number;
  host: string;
  actions: CatalogAction[];
}

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const catalog = JSON.parse(read('worker-dsh/native/vendor/xhs-actions.json')) as Catalog;
const actionsSource = read('worker-dsh/native/vendor/xhs-actions.js');
const flowSource = read('worker-dsh/native/vendor/xhs-flow.js');

const actions = await import('../worker-dsh/native/vendor/xhs-actions.js') as {
  ACTIONS: Record<string, unknown>;
  buildReplyLocators: (id: string) => {
    comment: string;
    icon: { kind: string; value: string };
    count: { kind: string; value: string };
    bar: string;
    editor: string;
    submit: string;
    cancel: string;
  };
  replyTargetMatches: (label: string, quoted: string, nickname: string, text: string) => boolean;
  classifyRisk: (input?: Record<string, unknown>) => string | null;
  budgetGate: (input?: Record<string, unknown>) => { ok: boolean; code?: string; reason?: string };
  budgetSnapshot: (input?: Record<string, unknown>) => Record<string, number | null>;
};

test('动作目录与实现一一对应', () => {
  assert.equal(catalog.name, 'xhs-actions');
  assert.equal(catalog.host, 'www.xiaohongshu.com');

  const declared = new Set(catalog.actions.map((action) => action.impl));
  const implemented = new Set(Object.keys(actions.ACTIONS));
  assert.deepEqual([...declared].sort(), [...implemented].sort(), '目录声明与实现不一致');
  assert.ok(declared.size >= 13, '动作数量不足：' + declared.size);
});

test('每个动作都写了参数和成功判据', () => {
  for (const action of catalog.actions) {
    assert.ok(action.id && action.group && action.summary, `动作缺字段: ${JSON.stringify(action)}`);
    assert.ok(Array.isArray(action.params), `动作缺参数说明: ${action.id}`);
    assert.ok(action.pass && action.pass.length > 4, `动作缺成功判据: ${action.id}`);
    assert.equal(typeof actions.ACTIONS[action.impl], 'function', `动作没实现: ${action.impl}`);
  }
});

test('回复图标与回复数字是两套定位，不能混用', () => {
  for (const id of ['abc', 'comment-abc']) {
    const loc = actions.buildReplyLocators(id);
    assert.equal(loc.comment, '#comment-abc');
    assert.equal(loc.icon.value, '#comment-abc .reply .reply-icon');
    assert.equal(loc.count.value, '#comment-abc .reply .count');
    assert.notEqual(loc.icon.value, loc.count.value);
    assert.match(loc.submit, /btn\.submit/);
    assert.match(loc.cancel, /btn\.cancel/);
    assert.equal(loc.editor, '#content-textarea');
  }
});

test('回复目标核对能挡住点错人和引用错评论', () => {
  const target = '你好，怎么联系呀';
  assert.equal(actions.replyTargetMatches('回复 小柚子💋', target, '小柚子💋', target), true);
  assert.equal(actions.replyTargetMatches('回复 别人', target, '小柚子💋', target), false);
  assert.equal(actions.replyTargetMatches('回复 小柚子💋', '完全不同的评论', '小柚子💋', target), false);
  assert.equal(actions.replyTargetMatches('回复 小柚子💋', target, '', target), false);
  // 引用区被截断时按前缀通过
  assert.equal(actions.replyTargetMatches('回复 小柚子💋', '你好，怎么联', '小柚子💋', target), true);
  // 没有原文时只看昵称
  assert.equal(actions.replyTargetMatches('回复 小柚子💋', '', '小柚子💋', ''), true);
});

test('风控分类顺序正确', () => {
  const base = { href: 'https://www.xiaohongshu.com/explore', bodyText: '正常内容', hasProfileLink: true };
  assert.equal(actions.classifyRisk({ ...base, hasCaptcha: true, bodyText: '请完成安全验证' }), 'captcha');
  assert.equal(actions.classifyRisk({ ...base, href: 'https://www.xiaohongshu.com/website-login' }), 'login');
  assert.equal(actions.classifyRisk({ ...base, hasLoginContainer: true }), 'login');
  assert.equal(actions.classifyRisk({ ...base, bodyText: '操作频繁，请稍后再试' }), 'rate');
  assert.equal(actions.classifyRisk({ ...base, bodyText: '当前笔记暂时无法浏览' }), 'noteUnavailable');
  assert.equal(actions.classifyRisk({ href: 'https://example.com/', bodyText: '' }), 'network');
  assert.equal(actions.classifyRisk(base), null);
});

test('停止闸门覆盖时间、动作数、留言数、连续失败和人工 STOP', () => {
  const config = { maxDurationMs: 600_000, maxOps: 10, maxWrites: 3, maxConsecutiveFailures: 3 };
  assert.deepEqual(actions.budgetGate({ now: 1000, startedAt: 1000, config }), { ok: true });
  assert.equal(actions.budgetGate({ now: 601_001, startedAt: 1000, config }).code, 'budgetExceeded');
  assert.equal(actions.budgetGate({ now: 1000, startedAt: 1000, ops: 10, config }).code, 'opsLimit');
  assert.equal(actions.budgetGate({ now: 1000, startedAt: 1000, writes: 3, config }).code, 'writesLimit');
  assert.equal(actions.budgetGate({ now: 1000, startedAt: 1000, failures: 3, config }).code, 'consecutiveFailures');
  assert.equal(actions.budgetGate({ stopped: true, config }).code, 'stopped');

  const snapshot = actions.budgetSnapshot({ now: 31_000, startedAt: 1000, ops: 2, writes: 1, failures: 0, config });
  assert.equal(snapshot.elapsedMs, 30_000);
  assert.equal(snapshot.remainingMs, 570_000);
});

test('写动作先核对再输入、发送后回读，dry-run 不点发送', () => {
  for (const text of ['armed !== true', 'targetMismatch', 'valueNotStuck', 'btn.submit', 'btn.cancel',
    'submitUnconfirmed']) {
    assert.ok(actionsSource.includes(text), `回复动作缺少：${text}`);
  }
  assert.match(actionsSource, /humanClickLocator/, '必须走拟人点击');
  assert.match(actionsSource, /keyboard\.type/, '必须逐字输入');
  assert.match(actionsSource, /replyTargetMatches/, '发送前必须核对目标');
  assert.match(actionsSource, /ourReply/, '发送后必须回读');
  assert.match(actionsSource, /badUrl/, '只允许小红书域名');
  assert.match(actionsSource, /submitUnconfirmed/, '回读不到要返回待核对');
});

test('调度器复用 ego 空间并支持 end 收尾', () => {
  assert.match(flowSource, /xhs-actions\.js/);
  assert.match(flowSource, /taskSpace/);
  assert.match(flowSource, /space\.json/);
  assert.match(flowSource, /task\.finish\(\{ keep: \[\] \}\)/);
  assert.match(flowSource, /__BEACON_OP__/);
  assert.match(flowSource, /budgetGate/);
  assert.match(flowSource, /stopFile|STOP/);
});

test('动作和调度器不写死本机绝对路径', () => {
  for (const source of [actionsSource, flowSource, JSON.stringify(catalog)]) {
    assert.doesNotMatch(source, /\/Users\/|C:\\\\Users/);
  }
});