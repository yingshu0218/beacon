/* 猎聘 · 诚猎通聊天执行器（工作区版）
 *
 * 插件版：一次调用 = 一个 op，op 由插件渲染进脚本（__BEACON_OP__），输出 JSON 到 stdout：
 *   { op: "list" }                     只读：读左侧会话列表（含未读、预览、时间）
 *   { op: "more" }                     只读：列表懒加载，滚到底再读一次
 *   { op: "open", imid }               点开会话，返回 header + 消息 + 动作按钮
 *   { op: "read" }                     只读：重读当前会话（消息结构化）
 *   { op: "send", text }               发一条文字，回读确认
 *   { op: "request", kind }            kind=resume|phone：点「索要简历/索要手机」并确认
 *   { op: "saveResume" }               点附件简历 → 抓 iframe 里的签名 URL → 存 PDF
 *   { op: "phone" }                    点「手机号」取号（未提供时返回 needRequest）
 *   { op: "end" }                      收尾：关掉 ego 任务空间，清 space.json
 */
const fs = await import("node:fs/promises");
const path = await import("node:path");
const crypto = await import("node:crypto");
const ROOT = "__BEACON_WORKSPACE__";
/* 拟人动作层随插件发布：这里指向插件包的 vendor 目录 */
const SCRIPTS = "__BEACON_SCRIPTS_URL__";
/* 插件状态目录：台账放这里，由插件统一托管 */
const STATE = "__BEACON_STATE__";
const { humanClick, humanDelay } = await import(`${SCRIPTS}/human.js`);

const cfg = __BEACON_OP__;
const OP = cfg.op;
/* 运营数据由中台下发、插件缓存到状态目录 */
const CONTENT = `${STATE}/content`;
const DATA = `${ROOT}/data/chat`;
const spaceFile = `${DATA}/space.json`;
const ledgerFile = `${STATE}/ledger/liepin_chat_followup.json`;
const IM_URL = "https://h.liepin.com/im/showmsgnewpage";
const JOBS_FILE = `${CONTENT}/chat.jobs.json`;
const TEMPLATES_FILE = `${CONTENT}/chat.reply-templates.json`;

await fs.mkdir(DATA, { recursive: true }).catch(() => {});
await fs.mkdir(`${DATA}/attachments`, { recursive: true }).catch(() => {});

let spaceId = cfg.spaceId;
if (!spaceId) {
  try { spaceId = JSON.parse(await fs.readFile(spaceFile, "utf8")).spaceId; } catch {}
}
if (OP === "end" && !spaceId) {
  console.log(JSON.stringify({ op: "end", ok: true, closed: false, error: "noSpace" }));
  process.exit(0);
}
let task;
try {
  task = spaceId ? await taskSpace(spaceId) : await taskSpace("猎聘聊天跟进-" + new Date().toISOString().slice(0, 10));
} catch {
  task = await taskSpace("猎聘聊天跟进-" + new Date().toISOString().slice(0, 10));
}
if (task.spaceId !== spaceId) {
  await fs.writeFile(spaceFile, JSON.stringify({ spaceId: task.spaceId, updatedAt: new Date().toISOString() }), "utf8").catch(() => {});
}

const pages = await task.pages().catch(() => []);
let home = pages[0] ?? (await task.newPage());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.round(a + Math.random() * (b - a));
let out = { op: OP, ok: false };

/* ---------------- 台账 ---------------- */

/* 取当前会话的 imid：优先用入参，否则按会话头姓名+岗位回查列表条目，
 * 避免调用方漏传时把数据写到 "current" 这种假键上。 */
async function resolveImid(conv) {
  const cfgImid = cfg.imid || null;
  if (cfgImid) return cfgImid;
  const name = (conv?.name || "").replace(/\s+/g, "");
  if (!name) return null;
  const jobTitle = String(cfg.jobTitle || "").replace(/\s+/g, "");
  return home.evaluate(({ name, jobTitle }) => {
    const items = [...document.querySelectorAll(".im-ui-contact-list-item")];
    const hit = items.find((it) => {
      const n = (it.querySelector(".im-ui-contact-title-main")?.innerText || "").replace(/\s+/g, "");
      const j = (it.querySelector(".im-ui-contact-title-sub")?.innerText || "").replace(/\s+/g, "");
      return n === name && (!jobTitle || j.includes(jobTitle) || jobTitle.includes(j));
    });
    if (!hit) return null;
    try { return JSON.parse(decodeURIComponent(hit.getAttribute("data-tlg-ext") || "")).to_imid || null; }
    catch { return null; }
  }, { name, jobTitle }).catch(() => null);
}

async function jobInfoFor(job, templates) {
  const [jobsRaw, tplRaw] = await Promise.all([
    fs.readFile(JOBS_FILE, "utf8").catch(() => null),
    templates ? fs.readFile(TEMPLATES_FILE, "utf8").catch(() => null) : Promise.resolve(null),
  ]);
  /* 运营数据由中台下发，缺了就别猜：直接报出缺哪一份 */
  if (jobsRaw === null && job) {
    console.log(JSON.stringify({ error: "中台未下发 chat.jobs，无法确定职位对应的公司信息" }));
    process.exit(1);
  }
  if (templates && tplRaw === null) {
    console.log(JSON.stringify({ error: "中台未下发 chat.reply-templates，无法按模板回复" }));
    process.exit(1);
  }
  const jobs = JSON.parse(jobsRaw || "{}").jobs || {};
  const name = String(job || "").trim();
  const hit = jobs[name] || Object.entries(jobs).find(([k]) => name && (name.startsWith(k) || k.startsWith(name)))?.[1] || null;
  const out = hit ? { company: hit.company || null, city: hit.city || null, salary: hit.salary || null, hjobId: hit.hjobId || null } : null;
  if (templates) {
    const t = JSON.parse(tplRaw || "{}");
    out.templates = t.templates || {};
    out.deny_keywords = t.deny_keywords || [];
    out.complex_keywords = t.complex_keywords || [];
  }
  return out;
}

async function loadLedger() {
  try { return JSON.parse(await fs.readFile(ledgerFile, "utf8")); }
  catch { return { updatedAt: null, people: {} }; }
}
async function saveLedger(ledger) {
  await fs.mkdir(`${STATE}/ledger`, { recursive: true });
  ledger.updatedAt = new Date().toISOString();
  await fs.writeFile(ledgerFile, JSON.stringify(ledger, null, 2), "utf8");
}
function personOf(ledger, imid) {
  ledger.people = ledger.people || {};
  const today = new Date().toISOString().slice(0, 10);
  const p = ledger.people[imid] = ledger.people[imid] || { imid, firstSeen: today };
  p.lastSeen = today;
  p.messages = p.messages || [];
  p.requests = p.requests || {};
  return p;
}

/* ---------------- 页面 ---------------- */

async function ensureIm() {
  const url = await home.url().catch(() => "");
  if (/\/im\/showmsgnewpage/.test(url)) {
    const hasList = await home.evaluate(() => !!document.querySelector(".im-ui-contact-list-item")).catch(() => false);
    if (hasList) return { reused: true };
  }
  await home.goto(IM_URL, { timeout: 60000 });
  await home.waitForSelector(".im-ui-contact-list-item", { state: "visible", timeout: 30000 });
  await home.waitForTimeout(rand(900, 1600));
  return { reused: false };
}

async function blocked() {
  return home.evaluate(() => /captchaPage|blankpage|intercept/i.test(location.href)
    || /账号行为异常|暂时禁止访问|验证码/.test((document.title || "") + (document.body?.innerText || "").slice(0, 800)));
}

const listInfo = () => home.evaluate(() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const items = [...document.querySelectorAll(".im-ui-contact-list-item")];
  return items.map((it, i) => {
    let ext = {};
    try { ext = JSON.parse(decodeURIComponent(it.getAttribute("data-tlg-ext") || "")); } catch {}
    const badge = it.querySelector(".ant-im-badge-count");
    return {
      idx: i,
      imid: ext.to_imid || null,
      name: norm(it.querySelector(".im-ui-contact-title-main")?.innerText),
      jobTitle: norm(it.querySelector(".im-ui-contact-title-sub")?.innerText),
      time: norm(it.querySelector(".contact-time")?.innerText),
      preview: norm(it.querySelector(".im-ui-contact-item-message")?.innerText),
      unread: ext.unread === true || (badge ? (Number((badge.textContent || "").trim()) || 0) > 0 : false),
      extUnread: ext.unread === true,
      unreadCount: badge ? Number((badge.textContent || "").trim()) || 0 : 0,
      visible: it.getBoundingClientRect().height > 0,
      selected: /im-ui-contact-list-item-selected|contact-item-active/.test(it.className)
        || it.getAttribute("aria-selected") === "true",
    };
  });
});

async function listScrollPoint() {
  return home.evaluate(() => {
    const wrap = document.querySelector(".im-ui-contacts-wrap");
    const it = document.querySelector(".im-ui-contact-list-item");
    const r = (wrap || it)?.getBoundingClientRect();
    if (!r) return null;
    return { x: r.x + Math.min(150, r.width / 2), y: Math.min(r.y + r.height / 2, window.innerHeight - 120) };
  });
}

async function scrollListOnce(dir = 1) {
  const pt = await listScrollPoint();
  if (!pt) return 0;
  await home.mouse.move(pt.x, pt.y);
  await home.mouse.wheel(0, dir * rand(700, 900));
  await home.waitForTimeout(rand(700, 1100));
  return home.evaluate(() => document.querySelectorAll(".im-ui-contact-list-item").length);
}

/* 列表是懒加载窗口：滚动会换出一批新会话。这里从顶滚到底，按 imid 去重汇总。 */
async function collectList(maxScrolls = 30) {
  const byId = new Map();
  const push = (arr) => { for (const c of arr) if (c.imid) byId.set(c.imid, { ...c, seenVisible: byId.get(c.imid)?.seenVisible || c.visible }); };
  push(await listInfo());
  const pt = await listScrollPoint();
  if (!pt) return { conversations: [...byId.values()], windows: 0 };
  await home.mouse.move(pt.x, pt.y);
  await home.mouse.wheel(0, -3000);
  await home.waitForTimeout(700);
  let windows = 0, stable = 0;
  for (let i = 0; i < maxScrolls; i++) {
    const before = byId.size;
    const pt2 = await listScrollPoint();
    if (!pt2) break;
    await home.mouse.move(pt2.x, pt2.y);
    await home.mouse.wheel(0, rand(700, 900));
    await home.waitForTimeout(rand(650, 950));
    push(await listInfo());
    windows++;
    if (byId.size === before) { stable++; if (stable >= 3) break; } else stable = 0;
  }
  return { conversations: [...byId.values()], windows };
}

async function filterState() {
  return home.evaluate(() => {
    const sel = [...document.querySelectorAll(".ant-im-segmented-item")].find((x) => /ant-im-segmented-item-selected/.test(x.className));
    const cb = [...document.querySelectorAll(".ant-im-checkbox-wrapper")].find((x) => /未读/.test(x.innerText));
    return { tab: sel ? (sel.innerText || "").trim() : null, unreadOnly: !!cb?.querySelector("input")?.checked };
  }).catch(() => ({ tab: null, unreadOnly: null }));
}

async function resetFilters({ tab = "全部", unread = false } = {}) {
  const st = await filterState();
  if (tab && st.tab !== tab) {
    await home.evaluate((t) => {
      const l = [...document.querySelectorAll(".ant-im-segmented-item-label")].find((d) => d.textContent.trim() === t);
      l?.parentElement?.click();
    }, tab).catch(() => {});
    await home.waitForTimeout(rand(1200, 1800));
  }
  if (unread === false) {
    await home.evaluate(() => {
      const w = [...document.querySelectorAll(".ant-im-checkbox-wrapper")].find((x) => /未读/.test(x.innerText));
      const input = w?.querySelector("input");
      if (input?.checked) input.click();
    }).catch(() => {});
    await home.waitForTimeout(rand(900, 1400));
  }
  return filterState();
}

const selectedName = () => home.evaluate(() =>
  (document.querySelector(".im-ui-pro-chat-header-name")?.innerText || "").replace(/\s+/g, "").trim());

async function findItem(imid) {
  for (let i = 0; i < 6; i++) {
    const pt = await home.evaluate(({ imid }) => {
      const it = [...document.querySelectorAll(".im-ui-contact-list-item")].find((x) =>
        (x.getAttribute("data-tlg-ext") || "").includes(imid));
      if (!it) return null;
      const r = it.getBoundingClientRect();
      if (r.height === 0) return { domClick: true };
      return { x: r.x + Math.min(140, r.width / 2), y: r.y + r.height / 2 };
    }, { imid });
    if (pt && (pt.x || pt.domClick)) return pt;
    await scrollListOnce(1);
  }
  return null;
}

async function openConversation(imid, name, preview, jobTitle) {
  // 列表会随新消息实时重排，坐标点击会点错人；这里按 imid 现查现点。
  const found = await home.evaluate(({ imid }) => {
    const it = [...document.querySelectorAll(".im-ui-contact-list-item")].find((x) =>
      (x.getAttribute("data-tlg-ext") || "").includes(imid));
    if (!it) return false;
    it.click();
    return true;
  }, { imid });
  if (!found) return { ok: false, code: "notInList" };
  await home.waitForTimeout(rand(400, 700));
  const deadline = Date.now() + 15000;
  let loaded = false;
  while (Date.now() < deadline) {
    await home.waitForTimeout(400);
    const cur = await selectedName();
    const n = await home.evaluate(() => document.querySelectorAll(".im-ui-message-item").length).catch(() => 0);
    if (cur && (!name || cur === name.replace(/\s+/g, "")) && n > 0) { loaded = true; break; }
  }
  if (!loaded) {
    const cur = await selectedName().catch(() => "");
    return { ok: false, code: "loadTimeout", selected: cur, want: name };
  }
  {
    const conv = await readConversation();
    const head = (conv.headerText || "").replace(/\s+/g, "");
    const jobOk = jobTitle ? head.includes(String(jobTitle).replace(/\s+/g, "")) : null;
    const want = (preview || "").replace(/^\[(已读|未读|手机号|微信)\]\s*/, "").replace(/\s+/g, "");
    const hay = conv.messages.map((m) => (m.text || "") + (m.card ? (m.card.items || []).join("") : "") + (m.systemCard ? m.systemCard.content || "" : "")).join(" ").replace(/\s+/g, "");
    const previewOk = want ? hay.includes(want.slice(0, 12)) : null;
    if (jobOk === false && previewOk === false) {
      return { ok: false, code: "threadMismatch", selected: conv.name, job: jobTitle, preview: want.slice(0, 40) };
    }
  }
  await home.waitForTimeout(rand(700, 1400));
  return { ok: true };
}

/* ---------------- 读会话 ---------------- */

const readConversation = () => home.evaluate(() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const headerEl = document.querySelector(".im-ui-pro-chat-header");
  const headerText = norm(headerEl?.innerText || "");
  const name = norm(document.querySelector(".im-ui-pro-chat-header-name")?.innerText);

  const messages = [...document.querySelectorAll(".im-ui-message-item")].map((it, idx) => {
    const send = !!it.querySelector(".im-ui-message-item-send");
    const recv = !!it.querySelector(".im-ui-message-item-receive");
    const time = norm(it.querySelector(".im-ui-system-tip.format-time")?.innerText);
    const txt = norm(it.querySelector(".im-ui-txt .text")?.innerText);
    const cardEl = it.querySelector(".im-ui-send-attachment-card");
    const common = it.querySelector(".im-ui-common-message-card");
    const phoneText = cardEl ? "" : (it.innerText.match(/1[3-9]\d{9}/) || [""])[0];
    const extra = norm(it.querySelector(".im-ui-message-item-extra-info")?.innerText);
    let type = "text";
    if (cardEl) type = "resumeCard";
    else if (common) type = "systemCard";
    else if (!txt) type = send || recv ? "other" : "systemTip";
    const card = cardEl ? {
      title: norm(cardEl.querySelector(".im-ui-send-attachment-card-info-title")?.innerText),
      items: [...cardEl.querySelectorAll(".im-ui-send-attachment-card-info-item-content")].map((p) => norm(p.innerText)),
    } : null;
    const sysCard = common ? {
      header: norm(common.querySelector(".im-ui-common-message-card-header")?.innerText),
      content: norm(common.querySelector(".im-ui-common-message-card-content")?.innerText),
    } : null;
    const jobLink = it.querySelector('a[data-tlg-elem-id="h_pc_im_link_btn"]');
    return {
      idx, dir: send ? "out" : recv ? "in" : "sys", type, time,
      text: txt || (card ? "" : norm(it.innerText)),
      card, systemCard: sysCard,
      phone: phoneText || null,
      job: jobLink ? norm(jobLink.innerText) : null,
      read: /已读/.test(extra) ? true : /未读/.test(extra) ? false : null,
      extra: extra || null,
    };
  });

  const job = (messages.find((m) => m.job) || {}).job || null;
  const lastInIdx = messages.reduce((acc, m, i) => (m.dir === "in" ? i : acc), -1);
  const lastOutIdx = messages.reduce((acc, m, i) => (m.dir === "out" ? i : acc), -1);
  const incoming = messages.filter((m) => m.dir === "in");
  const outgoing = messages.filter((m) => m.dir === "out");
  const resumeCards = messages.filter((m) => m.type === "resumeCard");
  const phoneCards = messages.filter((m) => m.type === "systemCard" && /手机号/.test(m.systemCard.header));
  const phoneFromCard = phoneCards.length
    ? (phoneCards[phoneCards.length - 1].systemCard.content.match(/1[3-9]\d{9}/) || [null])[0]
    : null;

  const btn = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return {
      text: norm(el.innerText),
      hasCheck: !!el.querySelector(".anticon-check-circle"),
    };
  };
  const r = btn(".action-resume");
  const p = btn(".action-phone");
  const w = btn(".action-wechat");

  return {
    name,
    headerText,
    headerLines: headerText.split(" ").filter(Boolean).slice(0, 12),
    job,
    messages,
    counts: { total: messages.length, incoming: incoming.length, outgoing: outgoing.length },
    lastIncoming: incoming.length ? incoming[incoming.length - 1].text : null,
    /* awaitingThem：我们最后说话，对方没回；needsReply：对方最后说话，等我们回 */
    threadState: lastOutIdx > lastInIdx ? "awaitingThem" : "needsReply",
    lastOutgoing: outgoing.length ? outgoing[outgoing.length - 1] : null,
    resumeCard: resumeCards.length ? resumeCards[resumeCards.length - 1].card : null,
    resumeCardCount: resumeCards.length,
    phone: phoneFromCard,
    buttons: {
      resume: r, phone: p, wechat: w,
      resumeIsRequest: r ? /索要/.test(r.text) : null,
      phoneIsRequest: p ? /索要/.test(p.text) : null,
    },
  };
});

/* ---------------- 动作 ---------------- */

async function clickBtn(sel, label) {
  const pt = await home.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, sel);
  if (!pt) return false;
  await humanClick(home, pt);
  return true;
}

async function waitToast(re) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const t = await home.evaluate((reSrc) => {
      const rx = new RegExp(reSrc);
      const hits = [...document.querySelectorAll("div, span")].filter((e) =>
        e.children.length === 0 && e.offsetWidth > 0 && rx.test(e.textContent || ""));
      return hits.length ? (hits[hits.length - 1].textContent || "").trim() : null;
    }, re.source).catch(() => null);
    if (t) return t;
    await home.waitForTimeout(350);
  }
  return null;
}

async function confirmDialog(titleRe) {
  const d = await home.evaluate(() => {
    const m = [...document.querySelectorAll(".ant-im-modal-confirm")].filter((e) => e.offsetWidth > 0).pop();
    return m ? (m.innerText || "").replace(/\s+/g, " ") : null;
  }).catch(() => null);
  if (!d) return { seen: false };
  if (titleRe && !titleRe.test(d)) return { seen: true, text: d, mismatched: true };
  await clickBtn(".ant-im-modal-confirm .ant-im-modal-confirm-btns button.ant-im-btn-primary", "确认");
  await home.waitForTimeout(rand(700, 1200));
  return { seen: true, text: d, confirmed: true };
}

async function guardConversation() {
  const conv = await readConversation();
  if (!conv.name) return { ok: false, code: "noConversation" };
  if (cfg.name && conv.name.replace(/\s+/g, "") !== String(cfg.name).replace(/\s+/g, "")) {
    return { ok: false, code: "wrongConversation", open: conv.name, want: cfg.name };
  }
  if (cfg.jobTitle && !(conv.headerText || "").includes(String(cfg.jobTitle))) {
    return { ok: false, code: "wrongConversationThread", open: conv.name, wantJob: cfg.jobTitle, header: (conv.headerText || "").slice(0, 80) };
  }
  return { ok: true, name: conv.name, jobTitle: cfg.jobTitle || null };
}

async function headerName() {
  return home.evaluate(() => (document.querySelector(".im-ui-pro-chat-header-name")?.innerText || "").replace(/\s+/g, "").trim()).catch(() => "");
}

async function sendText(text, expectedName, expectedJob) {
  const box = ".im-ui-textarea";
  await clickBtn(box, "聚焦输入框");
  await home.waitForTimeout(rand(200, 400));
  await home.fill(box, text).catch(async () => { await home.keyboard.insertText(text); });
  await home.waitForTimeout(rand(350, 700));
  const typed = await home.evaluate((sel) => document.querySelector(sel)?.value ?? "", box);
  if (!typed || !typed.includes(text.slice(0, 8))) {
    return { ok: false, code: "textNotStuck", typed: (typed || "").slice(0, 60) };
  }
  const pre = await headerName();
  if (expectedName && pre !== String(expectedName).replace(/\s+/g, "")) {
    return { ok: false, code: "conversationChanged", expected: expectedName, header: pre };
  }
  if (expectedJob) {
    const head = await home.evaluate(() => (document.querySelector(".im-ui-pro-chat-header")?.innerText || "").replace(/\s+/g, ""));
    if (!head.includes(String(expectedJob))) return { ok: false, code: "conversationChanged", expectedJob, header: head.slice(0, 60) };
  }
  await clickBtn(".im-ui-basic-send-btn", "发送");
  await home.waitForTimeout(600);
  const post = await headerName();
  if (expectedName && post && post !== pre) {
    return { ok: false, code: "conversationChangedAfterSend", expected: expectedName, header: post };
  }
  const deadline = Date.now() + 8000;
  let verified = false;
  while (Date.now() < deadline) {
    await home.waitForTimeout(400);
    const conv = await readConversation();
    const lastOut = conv.lastOutgoing;
    if (lastOut && lastOut.text.includes(text.slice(0, 10))) { verified = true; break; }
    const empty = await home.evaluate((sel) => !(document.querySelector(sel)?.value || ""), box);
    if (empty && !verified) continue;
  }
  const conv = await readConversation();
  return { ok: verified, verified, text, sent: conv.lastOutgoing };
}

/* ---------------- 分派 ---------------- */

if (OP === "list" || OP === "more" || OP === "open" || OP === "read") {
  const ensured = await ensureIm();
  if (await blocked()) {
    console.log(JSON.stringify({ op: OP, ok: false, code: "BLOCKED" }));
    process.exit(0);
  }
  let conversations = [];
  let windows = 0;
  if (OP === "list" || OP === "more") {
    if (cfg.tab) await resetFilters({ tab: cfg.tab, unread: cfg.unread ?? false });
    const r = await collectList(cfg.maxScrolls ?? 30);
    conversations = r.conversations;
    windows = r.windows;
  } else {
    conversations = await listInfo();
  }

  if (OP === "open") {
    let target = conversations.find((c) => c.imid === cfg.imid);
    if (!target && cfg.autoUnfilter !== false) {
      await resetFilters({ tab: "全部", unread: false });
      const r = await collectList(cfg.maxScrolls ?? 30);
      conversations = r.conversations;
      target = conversations.find((c) => c.imid === cfg.imid);
    }
    if (!target) {
      out = { ...out, ok: false, code: "notInList", imid: cfg.imid, count: conversations.length };
    } else {
      const r = await openConversation(cfg.imid, target.name, target.preview, target.jobTitle);
      if (!r.ok) out = { ...out, ...r, target };
      else {
        const conv = await readConversation();
        const ledger = await loadLedger();
        const p = personOf(ledger, cfg.imid);
        p.name = conv.name || target.name;
        p.job = conv.job || p.job;
        p.lastOpenedAt = new Date().toISOString();
        await saveLedger(ledger);
        conv.jobInfo = await jobInfoFor(conv.job, true);
        const hasAttachment = Boolean(conv.resumeCard && conv.resumeCard.items.some((t) => /附件/.test(t)));
        const hasPhone = Boolean(conv.phone || p.phone);
        /* 已收齐材料、且最后一句是我们说的：这个人本轮不用再动，避免重复索要和重复回复 */
        conv.handled = hasAttachment && hasPhone && conv.threadState === "awaitingThem";
        conv.material = { hasAttachment, hasPhone, onlineResume: Boolean(conv.resumeCard), threadState: conv.threadState };
        out = { ...out, ok: true, imid: cfg.imid, target, conversation: conv, jobInfo: conv.jobInfo };
      }
    }
  } else if (OP === "read") {
    const conv = await readConversation();
    conv.jobInfo = conv.name ? await jobInfoFor(conv.job, true) : null;
    if (conv.name) {
      const hasAttachment = Boolean(conv.resumeCard && conv.resumeCard.items.some((t) => /附件/.test(t)));
      const hasPhone = Boolean(conv.phone);
      conv.material = { hasAttachment, hasPhone, onlineResume: Boolean(conv.resumeCard), threadState: conv.threadState };
      conv.handled = hasAttachment && hasPhone && conv.threadState === "awaitingThem";
    }
    out = { ...out, ok: !!conv.name, conversation: conv, jobInfo: conv.jobInfo };
  } else if (OP === "list" || OP === "more") {
    const fstate = await filterState();
    const unread = conversations.filter((c) => c.unread);
    out = { ...out, ok: true, reused: ensured.reused, windows, filters: fstate,
      conversations, unread, unreadCount: unread.length,
      unreadTotal: unread.reduce((n, c) => n + (c.unreadCount || 1), 0),
      count: conversations.length };
  }
} else if (OP === "filter") {
  const ensured = await ensureIm();
  if (cfg.unread === true || cfg.unread === false) {
    const cur = await home.evaluate(() => {
      const w = [...document.querySelectorAll(".ant-im-checkbox-wrapper")].find((x) => /未读/.test(x.innerText));
      return w ? w.querySelector("input")?.checked : null;
    });
    if (cur !== cfg.unread) {
      await home.evaluate(() => {
        const w = [...document.querySelectorAll(".ant-im-checkbox-wrapper")].find((x) => /未读/.test(x.innerText));
        w?.querySelector("input")?.click();
      });
      await home.waitForTimeout(rand(1200, 1900));
    }
  }
  if (cfg.tab) {
    const okTab = await home.evaluate((tab) => {
      const l = [...document.querySelectorAll(".ant-im-segmented-item-label")].find((d) => d.textContent.trim() === tab);
      if (!l) return false;
      l.parentElement.click();
      return true;
    }, cfg.tab);
    if (okTab) await home.waitForTimeout(rand(1200, 1900));
  }
  const all = await listInfo();
  const conversations = all.filter((c) => c.visible !== false);
  out = { ...out, ok: true, reused: ensured.reused, filtered: { unread: cfg.unread ?? null, tab: cfg.tab ?? null },
    count: conversations.length, conversations };
} else if (OP === "send") {
  if (await blocked()) { console.log(JSON.stringify({ op: OP, ok: false, code: "BLOCKED" })); process.exit(0); }
  const g = await guardConversation();
  const text = String(cfg.text || "").trim();
  const ledger0 = await loadLedger();
  const dupImid = (await resolveImid(await readConversation())) || cfg.imid || "current";
  const recent = (ledger0.people?.[dupImid]?.messages || [])
    .filter((m) => m.dir === "out" && m.text === text)
    .map((m) => m.at).pop();
  if (!g.ok) out = { ...out, ...g };
  else if (!text) out = { ...out, ok: false, code: "emptyText" };
  else if (recent && Date.now() - Date.parse(recent) < 30 * 60_000) {
    out = { ...out, ok: false, code: "duplicateSend", sentAt: recent,
      hint: "同一句话 30 分钟内已经发过，不要重复发送；换下一个人或直接 finish" };
  }
  else {
    const r = await sendText(text, g.name, cfg.jobTitle);
    if (r.ok) {
      const conv = await readConversation();
      const ledger = await loadLedger();
      const imid = (await resolveImid(conv)) || "current";
      const p = personOf(ledger, imid);
      p.name = p.name || conv.name;
      p.messages.push({ at: new Date().toISOString(), dir: "out", text });
      await saveLedger(ledger);
    }
    out = { ...out, ...r };
  }
} else if (OP === "request") {
  const g = await guardConversation();
  if (!g.ok) { out = { ...out, ...g }; } else {
  const kind = cfg.kind === "phone" ? "phone" : "resume";
  const sel = kind === "phone" ? ".action-phone" : ".action-resume";
  const btnText = await home.evaluate((sel) => (document.querySelector(sel)?.innerText || "").trim(), sel);
  if (!btnText) out = { ...out, ok: false, code: "noButton", kind };
  else if (!/索要/.test(btnText)) {
    /* 按钮已经是「看简历/手机号」：对方给过在线简历或电话，平台没有可索要的东西。
     * 附件简历只能靠文字去要，所以带上 hasAttachment 让调用方决定说什么。 */
    const conv = await readConversation();
    const hasAttachment = Boolean(conv.resumeCard && conv.resumeCard.items.some((t) => /附件/.test(t)));
    out = { ...out, ok: false, code: "alreadyProvided", kind, buttonText: btnText,
      hasAttachment, hasOnlineResume: Boolean(conv.resumeCard), phone: conv.phone,
      hint: kind === "resume"
        ? (hasAttachment ? "对方已提供附件简历，直接 saveResume" : "对方只有在线简历，平台不支持索要；用文字请对方补发附件")
        : "对方已提供手机号，直接读取" };
  }
  else {
    const pre = await headerName();
    if (pre !== String(g.name).replace(/\s+/g, "")) {
      out = { ...out, ok: false, code: "conversationChanged", expected: g.name, header: pre };
      console.log(JSON.stringify(out));
      process.exit(0);
    }
    const clicked = await clickBtn(sel, kind === "phone" ? "索要手机" : "索要简历");
    if (!clicked) out = { ...out, ok: false, code: "clickFailed", kind };
    else {
      await home.waitForTimeout(rand(800, 1400));
      const dlg = await confirmDialog(kind === "phone" ? /索要手机号/ : /索要简历/);
      const toast = await waitToast(kind === "phone" ? /索要手机号请求|索要中/ : /索要简历请求/);
      const ok = !!toast || !!dlg.confirmed;
      if (ok) {
        const ledger = await loadLedger();
        const p = personOf(ledger, (await resolveImid(await readConversation())) || "current");
        p.requests[kind] = { at: new Date().toISOString(), ok: true };
        await saveLedger(ledger);
      }
      out = { ...out, ok, kind, buttonText: btnText, dialog: dlg, toast };
    }
  }
  }
} else if (OP === "saveResume") {
  const conv = await readConversation();
  const name = (cfg.name || conv.name || "unknown").replace(/[\\/:*?"<>|\s]+/g, "");
  const imid = String(cfg.imid || "").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "cur";
  const day = new Date().toISOString().slice(0, 10);
  const dir = `${DATA}/attachments/${day}`;
  await fs.mkdir(dir, { recursive: true });
  const ledgerNow = await loadLedger();
  const saved = cfg.imid ? ledgerNow.people?.[cfg.imid]?.attachment : null;
  const savedFile = saved?.path ? `${ROOT}/${saved.path}` : null;
  const savedStat = savedFile ? await fs.stat(savedFile).catch(() => null) : null;
  if (savedStat && savedStat.size > 10240) {
    /* 同一份附件已经下过、文件还在，就不重复点预览、不重复下载 */
    out = { ...out, ok: true, cached: true, file: savedFile, size: savedStat.size, sha256_16: saved.sha256_16 ?? null, name, title: conv.resumeCard?.title ?? null };
  } else if (!conv.resumeCard) {
    out = { ...out, ok: false, code: "noResumeCard", name };
  } else if (!conv.resumeCard.items.some((t) => /附件/.test(t))) {
    out = { ...out, ok: false, code: "noAttachment", card: conv.resumeCard };
  } else {
    // 点最后一张卡的「附件简历」前，确认会话没被切走
    const preName = await headerName();
    if (preName !== String(name).replace(/\s+/g, "")) {
      out = { ...out, ok: false, code: "conversationChanged", expected: name, header: preName };
      console.log(JSON.stringify(out));
      process.exit(0);
    }
    const clicked = await home.evaluate(() => {
      const cards = [...document.querySelectorAll(".im-ui-send-attachment-card")];
      const card = cards[cards.length - 1];
      if (!card) return false;
      const item = [...card.querySelectorAll(".im-ui-send-attachment-card-info-item")].find((i) => /附件/.test(i.innerText));
      if (!item) return false;
      item.click();
      return true;
    });
    if (!clicked) out = { ...out, ok: false, code: "clickFailed" };
    else {
      const deadline = Date.now() + 10000;
      let info = null;
      while (Date.now() < deadline) {
        await home.waitForTimeout(400);
        info = await home.evaluate(() => {
          const f = [...document.querySelectorAll("iframe")].find((x) => (x.src || "").includes("tdoss") || (x.src || "").includes("attachment"));
          if (!f) return null;
          const u = new URL(f.src);
          return { src: f.src, file: u.searchParams.get("file"), filename: u.searchParams.get("filename") };
        }).catch(() => null);
        if (info && info.file) break;
      }
      if (!info || !info.file) {
        out = { ...out, ok: false, code: "noPreviewFrame" };
      } else {
        const file = `${dir}/${name}-附件简历-${day}.pdf`;
        let saved = false, size = 0, err = null;
        for (let attempt = 0; attempt < 2 && !saved; attempt++) {
          try {
            const r = await home.fetch(info.file, { credentials: "include", timeout: 45000, saveAs: file });
            const st = await fs.stat(file);
            if (r.ok && st.size > 10240) { saved = true; size = st.size; }
            else err = `http:${r.status}:${st.size}`;
          } catch (e) { err = String(e && e.message ? e.message : e); await sleep(800); }
        }
        const sha = saved ? crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex").slice(0, 16) : null;
        if (saved) {
          const ledger = await loadLedger();
          const p = personOf(ledger, (await resolveImid(conv)) || "current");
          p.name = name;
          p.attachment = { path: file.replace(`${ROOT}/`, ""), size, sha256_16: sha, savedAt: new Date().toISOString(), title: conv.resumeCard.title };
          await saveLedger(ledger);
        }
        out = { ...out, ok: saved, file: saved ? file : null, size, sha256_16: sha, filename: info.filename, error: err };
      }
      // 关预览弹窗
      await home.keyboard.press("Escape").catch(() => {});
      await home.waitForTimeout(500);
      const still = await home.evaluate(() => !!document.querySelector(".im-ui-preview-modal-title-box"));
      if (still) {
        await home.evaluate(() => {
          const b = document.querySelector(".im-ui-preview-modal-title-box");
          const close = b?.querySelectorAll(".im-ui-new-window-open");
          close?.[close.length - 1]?.click();
        });
        await home.waitForTimeout(400);
      }
    }
  }
} else if (OP === "phone") {
  const conv = await readConversation();
  if (conv.phone) {
    const imid = await resolveImid(conv);
    if (imid) {
      const ledger = await loadLedger();
      const p = personOf(ledger, imid);
      p.name = p.name || conv.name;
      p.phone = conv.phone;
      p.phoneAt = p.phoneAt || new Date().toISOString();
      p.phoneSource = p.phoneSource || "history";
      await saveLedger(ledger);
    }
    out = { ...out, ok: true, phone: conv.phone, via: "history", imid };
  } else {
    const btnText = conv.buttons.phone?.text || "";
    if (!btnText) out = { ...out, ok: false, code: "noButton" };
    else if (/索要/.test(btnText)) {
      if (!cfg.request) out = { ...out, ok: false, code: "needRequest", buttonText: btnText };
      else {
        const pre = await headerName();
        if (conv.name && pre !== conv.name.replace(/\s+/g, "")) {
          out = { ...out, ok: false, code: "conversationChanged", expected: conv.name, header: pre };
          console.log(JSON.stringify(out));
          process.exit(0);
        }
        const clicked = await clickBtn(".action-phone", "索要手机");
        await home.waitForTimeout(rand(900, 1500));
        const dlg = await confirmDialog(/索要手机号/);
        const toast = await waitToast(/索要手机号请求/);
        const after = await readConversation();
        out = { ...out, ok: !!dlg.confirmed || !!toast, requested: true, dialog: dlg, toast, phone: after.phone };
      }
    } else {
      const pre = await headerName();
      if (conv.name && pre !== conv.name.replace(/\s+/g, "")) {
        out = { ...out, ok: false, code: "conversationChanged", expected: conv.name, header: pre };
        console.log(JSON.stringify(out));
        process.exit(0);
      }
      const clicked = await clickBtn(".action-phone", "查看手机号");
      let phone = null;
      const findPhone = () => home.evaluate(() => {
        const cards = [...document.querySelectorAll(".im-ui-common-message-card")].filter((c) => /手机号/.test(c.innerText));
        const last = cards.pop();
        const m = (last?.innerText || "").match(/1[3-9]\d{9}/);
        return m ? m[0] : null;
      }).catch(() => null);
      if (clicked) {
        let deadline = Date.now() + 8000;
        while (Date.now() < deadline && !phone) {
          await home.waitForTimeout(500);
          phone = await findPhone();
        }
        // 点完手机号偶尔会把会话取消选中（页面回到「未选中会话」），重开一次再取
        if (!phone) {
          const gone = await home.evaluate(() => !document.querySelector(".im-ui-pro-chat-header-name"));
          if (gone && cfg.imid) {
            const reopened = await openConversation(cfg.imid, null, null);
            if (reopened.ok) {
              deadline = Date.now() + 6000;
              while (Date.now() < deadline && !phone) {
                await home.waitForTimeout(400);
                phone = await findPhone();
              }
            }
          }
        }
        // 也扫一遍文本消息里的手机号（人才直接打在聊天里的）
        if (!phone) {
          phone = await home.evaluate(() => {
            const txt = [...document.querySelectorAll(".im-ui-message-item .im-ui-txt .text")].map((t) => t.innerText).join(" ");
            const m = txt.match(/(?<!\d)1[3-9]\d{9}(?!\d)/);
            return m ? m[0] : null;
          }).catch(() => null);
        }
      }
      if (phone) {
        const ledger = await loadLedger();
        const p = personOf(ledger, cfg.imid || "current");
        p.phone = phone;
        p.phoneAt = new Date().toISOString();
        await saveLedger(ledger);
      }
      out = { ...out, ok: !!phone, phone, via: "card", buttonText: btnText };
    }
  }
} else if (OP === "end") {
  const entry = (await listTaskSpaces()).find((s) => s.id === task.spaceId);
  let closed = false, error = null;
  try {
    if (entry && entry.ownership === "agent") {
      await task.finish({ keep: [] });
      closed = true;
    } else {
      error = "ownership:" + (entry ? entry.ownership : "missing");
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  if (closed) await fs.rm(spaceFile, { force: true }).catch(() => {});
  out = { ...out, ok: closed, spaceId: task.spaceId, closed, error };
} else {
  out = { ...out, ok: false, code: "unknownOp" };
}

console.log(JSON.stringify(out));
