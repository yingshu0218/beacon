/* 小红书站点动作（ego 侧）
 *
 * 一个动作 = 一个可独立调用、可回读的页面操作。动作只描述「做什么」和「做到什么算成功」，
 * 像人怎么点、怎么输入、停多久，全部复用猎聘的 vendor/human.js + vendor/locate.js：
 *   - humanClickLocator：贝塞尔轨迹 + Fitts 时长 + 过冲回修 + 按住/悬停停顿；
 *   - humanDelay：对数正态间隔（browse / act 两套 profile 来自 xhs-human.json）；
 *   - locate.resolve：css / text / xpath 定位，失败码 noMatch / multiMatch / notVisible / covered。
 *
 * 约束（与 docs/xiaohongshu-human-ops.md 一致）：
 *   - 只走 CDP 鼠标/键盘，不用 el.click()、fill()、setValue、dispatchEvent、scrollTo；
 *   - 写动作（回复留言）先核对目标，再输入，发送后必须回读；
 *   - 失败即返回结构化失败码，由调用方决定跳过还是停，动作本身不猜、不重试。
 */

const SCRIPTS = new URL('.', import.meta.url).href;
const { humanClickLocator, humanDelay, humanMove } = await import(`${SCRIPTS}human.js`);
const { resolve } = await import(`${SCRIPTS}locate.js`);

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const rnd = (min, max) => min + Math.random() * (max - min);
const rint = (min, max) => Math.round(rnd(min, max));
const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const ORIGIN = 'https://www.xiaohongshu.com';
const REPLY_ICON = '.reply .reply-icon';
const REPLY_BAR = '.engage-bar.active';
const REPLY_TEXT = '#content-textarea';

const profileOf = (ctx, name) => ctx?.human?.profiles?.[name];

async function pause(ctx, name = 'browse') {
  await humanDelay(profileOf(ctx, name));
}

function fail(op, code, extra = {}) {
  return { op, ok: false, code, ...extra };
}

async function visible(page, selector) {
  return page.evaluate((value) => {
    const el = document.querySelector(value);
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }, selector);
}

async function waitVisible(page, selector, timeoutMs = 10_000) {
  try {
    await page.waitForSelector(selector, { state: 'visible', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

async function waitGone(page, selector, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await visible(page, selector))) return true;
    await sleep(300);
  }
  return false;
}

async function readText(page, selector) {
  const value = await page.evaluate((sel) => document.querySelector(sel)?.innerText ?? null, selector);
  return value == null ? null : norm(value);
}

/* ---------------- 纯函数（可单测） ---------------- */

/** 回复图标和数字是两个不同入口：图标进入回复，数字只展开子评论。 */
export function buildReplyLocators(commentId) {
  const id = 'comment-' + String(commentId || '').replace(/^comment-/, '');
  return {
    comment: `#${id}`,
    icon: { kind: 'css', value: `#${id} ${REPLY_ICON}` },
    count: { kind: 'css', value: `#${id} .reply .count` },
    bar: REPLY_BAR,
    editor: REPLY_TEXT,
    submit: `${REPLY_BAR} .btn.submit`,
    cancel: `${REPLY_BAR} .btn.cancel`,
  };
}

/** 回复条写的「回复 昵称」和引用的原文，必须和我们要回的那条一致。 */
export function replyTargetMatches(label, quoted, nickname, text) {
  const wantName = norm(nickname);
  const gotLabel = norm(label).replace(/^回复\s*/, '');
  if (!wantName || !gotLabel.includes(wantName)) return false;

  const wantText = norm(text);
  const gotText = norm(quoted);
  if (!wantText) return true;
  if (!gotText) return false;
  if (gotText === wantText) return true;
  // 引用区可能被截断：短文本按前缀比，长文本至少比前 20 个字
  const head = wantText.slice(0, Math.min(20, wantText.length));
  return gotText.startsWith(head) || wantText.startsWith(gotText);
}

/** 站点异常分类。顺序很重要：验证码优先于登录，频控不能靠刷新解决。 */
export function classifyRisk(input = {}) {
  const href = String(input.href || '');
  const text = norm(`${input.title || ''} ${input.bodyText || ''} ${input.toast || ''}`);
  const onXhs = /xiaohongshu\.com/.test(href);

  if (onXhs && (input.hasCaptcha || /captcha|安全验证|滑动验证|拖动滑块|请完成验证/i.test(href + ' ' + text))) {
    return 'captcha';
  }
  if (input.hasLoginContainer || /website-login|\/login(?:[/?#]|$)/.test(href)) return 'login';
  if (/操作频繁|请求过于频繁|操作过快|稍后再试|系统繁忙|访问频繁/.test(text)) return 'rate';
  if (/笔记不存在|暂时无法浏览|笔记已删除|当前笔记无法/.test(text)) return 'noteUnavailable';
  if (!onXhs) return 'network';
  if (input.readyState && input.readyState !== 'complete' && norm(input.bodyText || '').length < 20) return 'network';
  return null;
}

export function riskCode(risk) {
  if (risk === 'login') return 'loginRequired';
  if (risk === 'captcha' || risk === 'rate') return 'blocked';
  if (risk === 'noteUnavailable') return 'notFound';
  if (risk === 'network') return 'networkError';
  return null;
}


/** 本次执行的停止闸门：时间、动作数、留言数、连续失败、人工 STOP 文件。 */
export function budgetGate(input = {}) {
  const config = input.config || {};
  const now = Number(input.now) || Date.now();
  const startedAt = Number(input.startedAt) || 0;
  const ops = Number(input.ops) || 0;
  const writes = Number(input.writes) || 0;
  const failures = Number(input.failures) || 0;

  if (input.stopped) return { ok: false, code: 'stopped', reason: 'STOP 文件存在' };
  if (startedAt && config.maxDurationMs && now - startedAt >= config.maxDurationMs) {
    return { ok: false, code: 'budgetExceeded', reason: '本次执行超过时间预算' };
  }
  if (config.maxOps && ops >= config.maxOps) return { ok: false, code: 'opsLimit', reason: '动作数达到上限' };
  if (config.maxWrites && writes >= config.maxWrites) return { ok: false, code: 'writesLimit', reason: '留言数达到上限' };
  if (config.maxConsecutiveFailures && failures >= config.maxConsecutiveFailures) {
    return { ok: false, code: 'consecutiveFailures', reason: '连续失败达到上限' };
  }
  return { ok: true };
}

export function budgetSnapshot(input = {}) {
  const config = input.config || {};
  const now = Number(input.now) || Date.now();
  const startedAt = Number(input.startedAt) || 0;
  const elapsedMs = startedAt ? Math.max(0, now - startedAt) : 0;
  return {
    elapsedMs,
    remainingMs: config.maxDurationMs ? Math.max(0, config.maxDurationMs - elapsedMs) : null,
    ops: Number(input.ops) || 0,
    maxOps: config.maxOps ?? null,
    writes: Number(input.writes) || 0,
    maxWrites: config.maxWrites ?? null,
    failures: Number(input.failures) || 0,
  };
}

/* ---------------- 页面观察 ---------------- */

async function probe(page) {
  const href = await page.url();
  const title = await page.title();
  const dom = await page.evaluate(() => {
    const bodyText = (document.body?.innerText || '').slice(0, 1600);
    const toast = [...document.querySelectorAll('.reds-toast, [class*="toast"]')]
      .map((el) => (el.innerText || '').trim()).filter(Boolean).join(' | ');
    return {
      readyState: document.readyState,
      bodyText,
      toast,
      hasProfileLink: Boolean(document.querySelector('a[href^="/user/profile/"]')),
      hasLoginContainer: Boolean(document.querySelector('.login-container, .login-modal, #login-btn')),
      hasCaptcha: Boolean(document.querySelector('#captcha, .captcha, iframe[src*="captcha"]')),
    };
  });
  const risk = classifyRisk({ href, title, ...dom });
  return { href, title, ...dom, risk };
}

async function readSelfName(page, ctx) {
  const href = await page.evaluate(() => document.querySelector('a[href^="/user/profile/"]')?.getAttribute('href') || null);
  if (!href) return null;
  const own = await ctx.task.newPage();
  try {
    await own.goto(ORIGIN + href, { timeout: 30_000 });
    await own.waitForTimeout(rint(800, 1500));
    const name = await own.evaluate(() => (document.querySelector('.user-name, .user-nickname')?.innerText || '').trim() || null);
    return name;
  } finally {
    await own.close().catch(() => {});
  }
}

/* ---------------- 动作 ---------------- */

async function open(page, params) {
  const url = String(params.url || '');
  if (!/^https?:\/\//.test(url)) return fail('open', 'badParams', { url });
  let host = '';
  try { host = new URL(url).hostname; } catch { return fail('open', 'badParams', { url }); }
  if (!/(^|\.)xiaohongshu\.com$/.test(host)) return fail('open', 'badUrl', { url });
  await page.goto(url, { timeout: 30_000, waitUntil: 'domcontentloaded' });
  await sleep(rint(700, 1400));
  return { op: 'open', ok: true, url: await page.url(), title: await page.title() };
}

async function reload(page, params, ctx) {
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  await sleep(rint(800, 1500));
  await pause(ctx, 'browse');
  return { op: 'reload', ok: true, url: await page.url() };
}

async function recover(page, params, ctx) {
  const attempts = Math.max(1, Math.min(2, Number(params.attempts) || 2));
  let last = await probe(page);
  for (let i = 0; i < attempts; i += 1) {
    if (!/xiaohongshu\.com/.test(last.href)) {
      await page.goto(`${ORIGIN}/explore`, { timeout: 30_000, waitUntil: 'domcontentloaded' }).catch(() => {});
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    }
    await sleep(rint(900, 1600));
    await pause(ctx, 'browse');
    last = await probe(page);
    if (!last.risk && last.hasProfileLink) {
      return { op: 'recover', ok: true, attempts: i + 1, url: last.href, risk: null };
    }
    if (i < attempts - 1) await sleep(rint(5000, 15000));
  }
  return fail('recover', riskCode(last.risk) || 'recoverFailed', {
    attempts, risk: last.risk, href: last.href, toast: last.toast,
  });
}

async function search(page, params, ctx) {
  const keyword = String(params.keyword || '').trim();
  if (!keyword) return fail('search', 'badParams');

  const before = await page.url();
  if (!/xiaohongshu\.com\/explore/.test(before) || /search_result/.test(before)) {
    await page.goto(`${ORIGIN}/explore`, { timeout: 30_000 });
    await sleep(rint(700, 1400));
  }
  if (!(await waitVisible(page, '#search-input', 10_000))) {
    const p = await probe(page);
    return fail('search', riskCode(p.risk) || 'searchInputMissing', { risk: p.risk, href: p.href });
  }

  const focus = await humanClickLocator(page, { kind: 'css', value: '#search-input' }, profileOf(ctx, 'browse'));
  if (!focus.ok) return fail('search', focus.code || 'searchFocusFailed');
  await sleep(rint(300, 600));

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(keyword, { delay: rint(50, 110) });

  const typed = await page.evaluate(() => document.querySelector('#search-input')?.value || '');
  if (norm(typed) !== norm(keyword)) return fail('search', 'valueNotStuck', { wrote: keyword, readback: typed });

  await sleep(rint(300, 800));
  await page.keyboard.press('Enter');
  await page.waitForURL(/search_result/, { timeout: 20_000 }).catch(() => {});
  if (!(await waitVisible(page, 'section.note-item', 20_000))) {
    const p = await probe(page);
    return fail('search', riskCode(p.risk) || 'noResult', { risk: p.risk, href: p.href });
  }

  if (params.tab && ['all', 'image', 'video', 'user'].includes(params.tab)) {
    const tab = await humanClickLocator(page, { kind: 'css', value: `#channel-container #${params.tab}` }, profileOf(ctx, 'browse'));
    if (tab.ok) await sleep(rint(1200, 2000));
  }

  await pause(ctx, 'browse');
  const count = await page.evaluate(() => document.querySelectorAll('section.note-item[data-note-id]').length);
  return { op: 'search', ok: true, keyword, url: await page.url(), count };
}

async function list_notes(page, params) {
  const max = Math.max(1, Math.min(50, Number(params.max) || 20));
  const notes = await page.evaluate((limit) => {
    const normText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('section.note-item[data-note-id]')].slice(0, limit).map((card) => ({
      note_id: card.getAttribute('data-note-id'),
      href: card.querySelector('a.cover')?.getAttribute('href') || null,
      title: normText(card.querySelector('.footer .title')?.innerText),
      author: normText(card.querySelector('.footer .author .name')?.innerText),
      likes: normText(card.querySelector('.footer .like-wrapper .count')?.innerText),
      video: Boolean(card.querySelector('.play-icon, [class*="play"]')),
    }));
  }, max);
  return { op: 'list_notes', ok: true, count: notes.length, notes };
}

async function open_note(page, params, ctx) {
  const href = String(params.href || '');
  if (!href) return fail('open_note', 'badParams');
  let url;
  try {
    const parsed = new URL(href, ORIGIN);
    if (!/(^|\.)xiaohongshu\.com$/.test(parsed.hostname)) return fail('open_note', 'badUrl', { href });
    url = parsed.href;
  } catch {
    return fail('open_note', 'badParams', { href });
  }

  await page.goto(url, { timeout: 30_000, waitUntil: 'domcontentloaded' });
  const ok = await waitVisible(page, '#noteContainer', 20_000) || await waitVisible(page, '.note-content', 2_000);
  if (!ok) {
    const p = await probe(page);
    return fail('open_note', riskCode(p.risk) || 'notFound', { risk: p.risk, href: p.href });
  }
  await waitVisible(page, '#noteContainer .title', 8_000);
  await sleep(rint(800, 1600));
  await pause(ctx, 'browse');

  const title = await readText(page, '#noteContainer .title');
  const finalUrl = await page.url();
  const noteId = (finalUrl.match(/\/(?:explore|search_result)\/([0-9a-f]{24})/) || [])[1] || null;
  return { op: 'open_note', ok: true, note_id: noteId, title, url: finalUrl };
}

async function read_note(page) {
  const note = await page.evaluate(() => {
    const root = document.querySelector('#noteContainer');
    if (!root) return null;
    const normText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const q = (selector) => root.querySelector(selector);
    const author = q('.author-wrapper .author a.name');
    return {
      title: normText(q('.title')?.innerText),
      desc: normText(q('.desc')?.innerText),
      tags: [...root.querySelectorAll('.desc a.tag')].map((a) => normText(a.innerText)).filter(Boolean),
      author: normText(author?.innerText),
      author_id: author?.getAttribute('data-user-id') || null,
      author_href: author?.getAttribute('href') || null,
      date: normText(q('.date')?.innerText),
      likes: normText(q('.interact-container .like-wrapper .count')?.innerText),
      collects: normText(q('.interact-container .collect-wrapper .count')?.innerText),
      comment_count: normText(q('.interact-container .chat-wrapper .count')?.innerText),
    };
  });
  if (!note) return fail('read_note', 'notOnNote', { url: await page.url() });
  return { op: 'read_note', ok: true, note, url: await page.url() };
}

async function read_comments(page, params, ctx) {
  const max = Math.max(1, Math.min(100, Number(params.max) || 50));
  const data = await page.evaluate(({ limit, selfName }) => {
    const root = document.querySelector('.comments-container');
    if (!root) return null;
    const normText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    // 子评论在 .parent-comment > .reply-container 里，不是父评论的 DOM 子节点
    const mainOf = (el) => {
      if (!el.classList.contains('comment-item-sub')) return null;
      const wrapper = el.closest('.parent-comment');
      const main = wrapper?.querySelector('.comment-item:not(.comment-item-sub)');
      return main && main !== el ? main : null;
    };

    const ours = new Set();
    if (selfName) {
      root.querySelectorAll('.comment-item-sub').forEach((sub) => {
        if (normText(sub.querySelector('.author .name')?.innerText) === selfName) {
          const main = mainOf(sub);
          if (main?.id) ours.add(main.id);
        }
      });
    }

    const items = [...root.querySelectorAll('.comment-item')].slice(0, limit);
    return {
      total: root.querySelectorAll('.comment-item').length,
      comments: items.map((el) => {
        const nameEl = el.querySelector('.author-wrapper .author a.name') || el.querySelector('.author .name');
        const dayEl = el.querySelector('.info .date');
        const spans = dayEl ? [...dayEl.querySelectorAll('span')].map((s) => normText(s.innerText)).filter(Boolean) : [];
        const isSub = el.classList.contains('comment-item-sub');
        const parent = mainOf(el);
        const replyLabel = normText(el.querySelector('.reply .count')?.innerText);
        return {
          comment_id: (el.id || '').replace(/^comment-/, ''),
          is_sub: isSub,
          parent_comment_id: (parent?.id || '').replace(/^comment-/, '') || null,
          user_id: nameEl?.getAttribute('data-user-id') || null,
          nickname: normText(nameEl?.innerText),
          author_href: nameEl?.getAttribute('href') || null,
          text: normText(el.querySelector('.content .note-text')?.innerText),
          date: spans[0] || null,
          location: spans[1] || null,
          likes: normText(el.querySelector('.info .interactions .like-wrapper .count')?.innerText),
          reply_count: /^\d+$/.test(replyLabel || '') ? Number(replyLabel) : 0,
          is_author: /作者/.test(el.querySelector('.author-wrapper')?.innerText || ''),
          has_our_reply: ours.has(el.id),
        };
      }),
    };
  }, { limit: max, selfName: ctx?.selfName || null });

  if (!data) return fail('read_comments', 'commentClosed', { url: await page.url() });
  return { op: 'read_comments', ok: true, total: data.total, comments: data.comments };
}

async function expand_replies(page, params, ctx) {
  const commentId = String(params.comment_id || '').replace(/^comment-/, '');
  if (!commentId) return fail('expand_replies', 'badParams');
  const loc = buildReplyLocators(commentId);
  const label = await readText(page, loc.count.value);
  if (!/^\d+$/.test(label || '')) return { op: 'expand_replies', ok: true, expanded: false, count: 0 };

  const clicked = await humanClickLocator(page, loc.count, profileOf(ctx, 'browse'));
  if (!clicked.ok) return fail('expand_replies', clicked.code || 'clickFailed');
  // 子评论在 .parent-comment > .reply-container 里，不是评论元素的子节点
  let count = 0;
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    count = await page.evaluate((id) => {
      const main = document.getElementById('comment-' + id);
      const wrap = main?.closest('.parent-comment');
      return wrap ? wrap.querySelectorAll('.reply-container .comment-item-sub').length : 0;
    }, commentId);
    if (count > 0) break;
    await sleep(300);
  }
  return { op: 'expand_replies', ok: true, expanded: true, count };
}

async function cancelReply(page, ctx) {
  if (!(await visible(page, REPLY_BAR))) return true;
  const clicked = await humanClickLocator(page, { kind: 'css', value: `${REPLY_BAR} .btn.cancel` }, profileOf(ctx, 'act'));
  if (!clicked.ok) return false;
  await sleep(rint(300, 700));
  return !(await visible(page, REPLY_BAR));
}

async function ourReply(page, loc, selfName, text) {
  return page.evaluate(({ comment, nickname, body }) => {
    const root = document.querySelector(comment);
    if (!root) return null;
    // 父评论和它的回复容器都在 .parent-comment 下，回复要从这个范围找
    const scope = root.closest('.parent-comment') || root;
    const normText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    for (const sub of scope.querySelectorAll('.reply-container .comment-item-sub')) {
      const name = normText(sub.querySelector('.author .name')?.innerText);
      const value = normText(sub.querySelector('.content .note-text')?.innerText);
      if (nickname && name === nickname && value === normText(body)) {
        return { comment_id: (sub.id || '').replace(/^comment-/, ''), nickname: name, text: value };
      }
    }
    return null;
  }, { comment: loc.comment, nickname: selfName || null, body: text });
}

async function reply_comment(page, params, ctx) {
  const commentId = String(params.comment_id || '').replace(/^comment-/, '');
  const text = String(params.text || '').trim();
  if (!commentId || !text) return fail('reply_comment', 'badParams');

  const loc = buildReplyLocators(commentId);
  const target = await resolve(page, { kind: 'css', value: loc.comment });
  if (target.code !== 'ok') return fail('reply_comment', 'notFound', { detail: target.code });
  const targetText = await readText(page, `${loc.comment} .content .note-text`);
  if (!targetText) return fail('reply_comment', 'notFound', { reason: 'emptyComment' });

  // 模型没传昵称时，用页面上的评论作者补齐，作为回复条的第二因子
  let nickname = norm(params.nickname);
  if (!nickname) nickname = await readText(page, `${loc.comment} .author .name`);

  // 像人一样先看一眼这条评论，再移到回复图标
  await humanMove(page, { x: target.rect.x, y: target.rect.y }, profileOf(ctx, 'act'));
  await sleep(rint(200, 500));

  const icon = await humanClickLocator(page, loc.icon, profileOf(ctx, 'act'));
  if (!icon.ok) return fail('reply_comment', 'replyIconMissing', { detail: icon.code });
  if (!(await waitVisible(page, REPLY_BAR, 6_000))) {
    const p = await probe(page);
    return fail('reply_comment', riskCode(p.risk) || 'replyBarMissing', { risk: p.risk, toast: p.toast });
  }

  const bar = await page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (!root) return null;
    return {
      label: root.querySelector('.reply-content .reply')?.innerText || '',
      quoted: root.querySelector('.reply-content .content')?.innerText || '',
    };
  }, REPLY_BAR);

  if (!bar || !replyTargetMatches(bar.label, bar.quoted, nickname, targetText)) {
    await cancelReply(page, ctx);
    return fail('reply_comment', 'targetMismatch', {
      expected: { nickname, text: targetText }, got: bar,
    });
  }

  const editor = await humanClickLocator(page, { kind: 'css', value: REPLY_TEXT }, profileOf(ctx, 'act'));
  if (!editor.ok) {
    await cancelReply(page, ctx);
    return fail('reply_comment', 'editorMissing', { detail: editor.code });
  }
  await sleep(rint(300, 600));
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text, { delay: rint(50, 110) });

  const typed = await page.evaluate((selector) => document.querySelector(selector)?.innerText ?? '', REPLY_TEXT);
  if (norm(typed) !== norm(text)) {
    await cancelReply(page, ctx);
    return fail('reply_comment', 'valueNotStuck', { wrote: text, readback: typed });
  }

  if (params.armed !== true) {
    const canceled = await cancelReply(page, ctx);
    return {
      op: 'reply_comment', ok: true, code: 'dryRun', prepared: true, canceled,
      armed: false, target: { comment_id: commentId, nickname, text: targetText }, reply_text: text,
    };
  }

  await sleep(rint(1000, 3000));
  const submit = await humanClickLocator(page, { kind: 'css', value: `${REPLY_BAR} .btn.submit` }, profileOf(ctx, 'act'));
  if (!submit.ok) {
    await cancelReply(page, ctx);
    return fail('reply_comment', 'submitFailed', { detail: submit.code });
  }
  await sleep(rint(500, 1000));

  if (!(await waitGone(page, REPLY_BAR, 8_000))) {
    const p = await probe(page);
    await cancelReply(page, ctx);
    return fail('reply_comment', 'submitUnconfirmed', { risk: p.risk, toast: p.toast, sentText: text });
  }

  // 发送后回读：先直接找，找不到再展开一次子评论，仍找不到就交给调用方刷新核对
  let found = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !found) {
    found = await ourReply(page, loc, ctx.selfName, text);
    if (found) break;
    await sleep(800);
  }
  if (!found) {
    const countLoc = loc.count;
    await humanClickLocator(page, countLoc, profileOf(ctx, 'browse')).catch(() => {});
    await sleep(rint(800, 1200));
    found = await ourReply(page, loc, ctx.selfName, text);
  }
  if (!found) {
    // 可能是网络慢或审核延迟：刷新一次再核对，避免立刻判失败/重发
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await sleep(rint(1500, 2500));
    if (await waitVisible(page, '#noteContainer', 15_000)) {
      await sleep(rint(1000, 1800));
      const deadlineReload = Date.now() + 8_000;
      while (Date.now() < deadlineReload && !found) {
        found = await ourReply(page, loc, ctx.selfName, text);
        if (!found) await sleep(800);
      }
    }
  }
  if (!found) return fail('reply_comment', 'submitUnconfirmed', { needs_check: true, reloaded: true, sentText: text });

  await pause(ctx, 'act');
  return {
    op: 'reply_comment', ok: true, code: 'ok', posted: true,
    our_comment_id: found.comment_id, reply_text: text,
    target: { comment_id: commentId, nickname, text: targetText },
  };
}

async function cancel_reply(page, params, ctx) {
  const canceled = await cancelReply(page, ctx);
  return { op: 'cancel_reply', ok: canceled, canceled, code: canceled ? 'ok' : 'cancelFailed' };
}

async function scroll(page, params, ctx) {
  const size = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const by = Number(params.by) || 700;
  const steps = Math.max(1, Math.min(10, Number(params.steps) || 3));
  // 先把指针用拟人轨迹移到视口中心，再发滚轮
  await humanMove(page, { x: size.w / 2, y: size.h / 2 }, profileOf(ctx, 'browse'));
  const positions = [];
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, by);
    await sleep(rint(250, 400));
    positions.push(await page.evaluate(() => window.scrollY));
  }
  return { op: 'scroll', ok: true, by, steps, positions };
}

async function screenshot(page, params) {
  const path = String(params.path || '');
  if (!path) return fail('screenshot', 'badParams');
  await page.screenshot({ path, ...(params.fullPage ? { fullPage: true } : {}) });
  return { op: 'screenshot', ok: true, path };
}

async function check(page, params, ctx) {
  let p = await probe(page);
  // 新空间默认停在 chrome://new-tab-page，先落到发现页再判断登录/风控
  if (!/xiaohongshu\.com/.test(p.href)) {
    await page.goto(`${ORIGIN}/explore`, { timeout: 30_000, waitUntil: 'domcontentloaded' });
    await sleep(rint(800, 1500));
    p = await probe(page);
  }
  if (p.risk) {
    return fail('check', riskCode(p.risk) || 'blocked', {
      risk: p.risk, href: p.href, toast: p.toast, title: p.title,
    });
  }
  if (!p.hasProfileLink) {
    return fail('check', 'loginRequired', { href: p.href, title: p.title });
  }
  let selfName = norm(params.selfName) || ctx.selfName || null;
  if (!selfName) selfName = await readSelfName(page, ctx);
  if (selfName) ctx.selfName = selfName;
  return { op: 'check', ok: true, loggedIn: true, selfName, risk: null, href: p.href };
}

export const ACTIONS = {
  open, reload, recover, search, list_notes, open_note, read_note, read_comments,
  expand_replies, reply_comment, cancel_reply, scroll, screenshot, check,
};