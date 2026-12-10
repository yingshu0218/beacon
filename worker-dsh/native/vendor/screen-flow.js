/* 猎聘 · 人才筛选执行器（随 @beacon/dsh-plugin 发布）
 * 由插件模块 liepin_screening 以 op 为单位调用：每次一个动作，结果返回会话。
 * 最后一次调用 op=end 收尾：关掉 ego space，下次运行重开。
 */
const fs = await import("node:fs/promises");
const ROOT = "__BEACON_WORKSPACE__";
/* 拟人动作层随插件发布：这里指向插件包的 vendor 目录 */
const SCRIPTS = "__BEACON_SCRIPTS_URL__";
/* 插件状态目录：台账放这里 */
const STATE = "__BEACON_STATE__";
const { humanClick, humanClickLocator, humanDelay } = await import(`${SCRIPTS}/human.js`);
const { resolve } = await import(`${SCRIPTS}/locate.js`);

const cfg = __BEACON_OP__;
const CONTENT = `${STATE}/content`;
const COMPANIES = await fs.readFile(`${CONTENT}/screening.job-companies.json`, "utf8")
  .then((raw) => JSON.parse(raw).jobs ?? {})
  .catch(() => {
    /* 公司真名映射由中台下发，缺了开聊会叫错人 */
    console.log(JSON.stringify({ error: "中台未下发 screening.job-companies，无法确认职位对应的公司" }));
    process.exit(1);
  });
const OP = cfg.op;
/* 任务空间：优先用 cfg.spaceId，其次复用 data/screening/space.json，失效就新开一个 */
const spaceFile = `${ROOT}/data/screening/space.json`;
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
  task = spaceId ? await taskSpace(spaceId) : await taskSpace("猎聘每日筛选-" + Date.now());
} catch {
  task = await taskSpace("猎聘每日筛选-" + Date.now());
}
if (task.spaceId !== spaceId) await fs.writeFile(spaceFile, JSON.stringify({ spaceId: task.spaceId, updatedAt: new Date().toISOString() }), "utf8").catch(() => {});
const home = task.page("p1") ?? (await task.pages())[0];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
let out = { op: OP, ok: false };

/* ---------------- 读页面 ---------------- */

const quotaOf = () => home.evaluate(() => {
  const item = [...document.querySelectorAll(".data-rights-item")].find((el) => /主动沟通/.test(el.innerText));
  const m = item && item.innerText.match(/(\d+)\s*主动沟通/);
  return m ? Number(m[1]) : null;
});

const cardsOf = () => home.evaluate(() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  return [...document.querySelectorAll("div.tlog-common-resume-card")].map((c, idx) => {
    let ext = null;
    try { ext = JSON.parse(decodeURIComponent(c.dataset.tlgExt || "")); } catch {}
    const blocks = [...c.querySelectorAll("div._40231WW8us")];
    const rows = (b) => b ? [...b.querySelectorAll("p")].map((p) => {
      const t = norm(p.innerText);
      const m = t.match(/^(.*?)\s+(\d{4}\.\d{2}-.*)$/);
      return { text: m ? norm(m[1]) : t, period: m ? norm(m[2]) : "" };
    }) : [];
    const detail = [...c.querySelectorAll(".new-resume-personal-detail span")].map((s) => norm(s.textContent));
    return {
      idx, resId: ext?.res_id_encode ?? null,
      name: norm(c.querySelector(".new-resume-personal-name em")?.textContent),
      age: detail[0] || "", years: detail[1] || "", eduLevel: detail[2] || "", city: detail[3] || "",
      expect: norm(c.querySelector(".personal-expect-content")?.innerText),
      work: rows(blocks[0]), edu: rows(blocks[1]),
      buttonText: norm([...c.querySelectorAll("button")].find((b) => /立即沟通|继续沟通|已沟通|沟通中/.test(b.innerText))?.innerText),
    };
  });
});

const filterText = () => home.evaluate(() => document.querySelector(".job-filter-wrapper")?.innerText.replace(/\s+/g, " ").trim() ?? "");
const firstResId = () => home.evaluate(() => {
  const c = document.querySelector("div.tlog-common-resume-card");
  try { return JSON.parse(decodeURIComponent(c.dataset.tlgExt)).res_id_encode; } catch { return null; }
});

async function gotoHome(force = false) {
  const url = await home.url();
  const onHome = /^https:\/\/h\.liepin\.com\/?(\?.*)?$/.test(url);
  const cards = await home.evaluate(() => document.querySelectorAll("div.tlog-common-resume-card").length).catch(() => 0);
  if (!force && onHome && cards > 0) return;
  await home.goto("https://h.liepin.com/", { timeout: 60000 });
  await home.waitForSelector("div.tlog-common-resume-card", { state: "visible", timeout: 30000 });
  await home.waitForTimeout(1200);
}

async function blocked() {
  return home.evaluate(() => /captchaPage|blankpage|intercept/i.test(location.href)
    || /账号行为异常|暂时禁止访问|安全中心-验证码/.test(document.title + document.body.innerText.slice(0, 800)));
}

async function dropdownJobs() {
  return home.evaluate(() => {
    const list = document.querySelector(".job-filter-list");
    if (!list) return null;
    return [...list.querySelectorAll(".job-filter-list-item")].map((li) => {
      const r = li.getBoundingClientRect();
      return { name: li.innerText.replace(/\s+/g, "").trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  });
}

/* 切岗位：点开下拉 → 按全等名定位 → 按坐标点 → 回读筛选器文字确认。
 * 回读不一致就 Esc 关掉重试一次；两次都不行就报错，绝不闷头读旧列表。 */
async function selectJob(job) {
  const want = String(job || "").replace(/\s+/g, "").trim();
  const current = async () => (await filterText()).replace(/\s+/g, "");
  if (want && (await current()) === want) return { ok: true, filter: await filterText(), jobs: null, switched: false };

  let jobs = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    await home.click(".job-filter-wrapper").catch(() => {});
    await home.waitForTimeout(700);
    jobs = await dropdownJobs();
    if (!jobs) {
      await home.keyboard.press("Escape");
      await home.waitForTimeout(400);
      if (attempt === 1) { await gotoHome(true); }
      continue;
    }
    if (!want) return { ok: true, filter: await filterText(), jobs: jobs.map((j) => j.name), switched: false };
    const target = jobs.find((j) => j.name === want);
    if (!target) return { ok: false, code: "unknownJob", jobs: jobs.map((j) => j.name), filter: await filterText() };
    const oldFirst = await firstResId();
    await home.mouse.click(target.x, target.y, { label: "切换到 " + target.name });
    await home.waitForTimeout(2600);
    for (let i = 0; i < 8; i++) {
      if ((await current()) === want) break;
      await home.waitForTimeout(500);
    }
    if ((await current()) === want) {
      for (let i = 0; i < 6; i++) { if ((await firstResId()) !== oldFirst) break; await home.waitForTimeout(600); }
      await home.evaluate(() => window.scrollTo(0, 0));
      await home.waitForTimeout(500);
      return { ok: true, filter: await filterText(), jobs: jobs.map((j) => j.name), switched: true };
    }
    await home.keyboard.press("Escape");
    await home.waitForTimeout(500);
  }
  return { ok: false, code: "switchFailed", filter: await filterText(), jobs: jobs ? jobs.map((j) => j.name) : null };
}

async function readCards(limit) {
  let cards = await cardsOf();
  let guard = 0;
  while (cards.length < limit && guard < 6) {
    const before = cards.length;
    await home.mouse.move(760, 700);
    await home.mouse.wheel(0, 1100, { label: "向下加载推荐卡片" });
    await home.waitForTimeout(1500);
    cards = await cardsOf();
    guard++;
    if (cards.length === before) {
      await home.mouse.wheel(0, 800, { label: "再滚一次确认到底" });
      await home.waitForTimeout(1200);
      cards = await cardsOf();
      if (cards.length === before) break;
    }
  }
  return cards.slice(0, limit);
}

/* ---------------- 打开详情 ---------------- */

async function ensureCardLoaded(resId) {
  for (let round = 0; round < 8; round++) {
    const found = await home.evaluate((id) => {
      const card = [...document.querySelectorAll("div.tlog-common-resume-card")].find((c) => {
        try { return JSON.parse(decodeURIComponent(c.dataset.tlgExt || "")).res_id_encode === id; } catch { return false; }
      });
      if (!card) return null;
      card.scrollIntoView({ block: "center" });
      const el = card.querySelector(".new-resume-personal-expect") || card.querySelector("div._40231aNtdM");
      const r = (el || card).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, resId);
    if (found) return found;
    await home.mouse.move(760, 700);
    await home.mouse.wheel(0, 1000, { label: "继续加载找目标卡" });
    await home.waitForTimeout(1400);
  }
  return null;
}

async function openDetail(resId) {
  await gotoHome();
  if (cfg.job) await selectJob(cfg.job);
  const pos = await ensureCardLoaded(resId);
  if (!pos) return { ok: false, code: "noCard" };
  const popupPromise = home.waitForEvent("popup", { timeout: 20000 }).catch(() => null);
  await humanClick(home, { x: pos.x, y: pos.y });
  const popup = await popupPromise;
  if (!popup) return { ok: false, code: "noPopup" };
  const page = popup.label ? task.page(popup.label) : await task.adopt(popup.page);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1800);
  const url = await page.url();
  if (!/showresumedetail/.test(url)) return { ok: false, code: "wrongPage", url };
  return { ok: true, label: page.label, url };
}

async function detailPage() {
  const pages = await task.pages();
  for (const p of pages) {
    if (p.label === home.label) continue;
    const url = await p.url();
    if (/showresumedetail/.test(url)) return p;
  }
  return null;
}

async function readResume(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const secText = (heading) => {
      const h = [...document.querySelectorAll("h3")].find((x) => norm(x.innerText) === heading);
      return h ? norm(h.parentElement.innerText).slice(0, 800) : "";
    };
    const work = [...document.querySelectorAll("#resume-detail-work-info .rd-work-item-cont")].map((item) => ({
      company: norm(item.querySelector("h5")?.getAttribute("title") || item.querySelector("h5")?.innerText),
      title: norm(item.querySelector("h6.job-name")?.innerText),
      period: norm(item.querySelector(".rd-work-time")?.innerText),
    }));
    const edu = [...document.querySelectorAll("#resume-detail-edu-info .rd-edu-info-item")].map((item) => ({
      school: norm(item.querySelector(".school-name")?.getAttribute("title") || item.querySelector(".school-name")?.innerText),
      major: norm(item.querySelector(".school-special")?.getAttribute("title") || item.querySelector(".school-special")?.innerText),
      degree: norm(item.querySelector(".school-degree")?.innerText),
      time: norm(item.querySelector(".school-time")?.innerText),
      tags: [...item.querySelectorAll(".edu-school-tags .tag-item")].map((t) => norm(t.innerText)),
    }));
    const body = document.body.innerText;
    return {
      name: norm(document.querySelector("h4.name")?.innerText),
      basic: norm(document.querySelector(".name-box")?.innerText).slice(0, 60),
      intent: secText("求职意向"),
      work,
      edu,
      has211: edu.some((e) => e.tags.includes("211")),
      hasDoubleFirst: edu.some((e) => e.tags.includes("双一流")),
      selfEvaluation: secText("自我评价"),
      hasAttachment: /附件简历/.test(body),
      source: "detail",
    };
  });
}

/* ---------------- 开聊 ---------------- */

async function closePopup(page) {
  for (let i = 0; i < 3; i++) {
    const r = await page.evaluate(() => {
      const m = [...document.querySelectorAll(".ant-im-modal-wrap")].find((n) => n.getBoundingClientRect().height > 50);
      if (!m) return { visible: false };
      const x = m.querySelector(".ant-im-modal-close-x") || m.querySelector(".ant-im-modal-close");
      const rect = x ? x.getBoundingClientRect() : null;
      return { visible: true, x: rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null };
    });
    if (!r.visible) return { ok: true };
    if (!r.x) return { ok: false, code: "noClose" };
    await humanClick(page, r.x);
    await page.waitForTimeout(700);
    const still = await page.evaluate(() => [...document.querySelectorAll(".ant-im-modal-wrap")].some((n) => n.getBoundingClientRect().height > 50));
    if (!still) return { ok: true };
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  const still = await page.evaluate(() => [...document.querySelectorAll(".ant-im-modal-wrap")].some((n) => n.getBoundingClientRect().height > 50));
  return still ? { ok: false, code: "stillOpen" } : { ok: true, via: "escape" };
}

async function maybeSuppressPopup(page) {
  // 勾「七天内不再提示」；失败不影响主流程，浮层照旧关掉
  return page.evaluate(() => {
    const leaf = [...document.querySelectorAll(".ant-im-modal-wrap *")].find((e) => e.children.length === 0 && /七天内不再提示/.test(e.textContent));
    if (!leaf) return { found: false };
    const label = leaf.closest("label") || leaf.parentElement;
    const input = label?.querySelector("input[type=checkbox]");
    if (!input) return { found: true, input: false };
    if (input.checked) return { found: true, checked: true };
    input.click();
    return { found: true, checked: input.checked, clicked: true };
  }).catch(() => ({ found: false }));
}

async function greetCurrent(ledger) {
  const page = await detailPage();
  if (!page) return { ok: false, code: "noDetailTab" };
  const btn = await page.evaluate(() => {
    const b = document.querySelector("button.chat-btn");
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { text: b.innerText.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!btn) return { ok: false, code: "noChatButton" };
  if (/继续沟通|已沟通/.test(btn.text)) {
    await page.close();
    return { ok: true, already: true, code: "alreadyGreeted" };
  }
  const quotaBefore = await quotaOf();
  if (quotaBefore !== null && quotaBefore <= 0) return { ok: false, code: "quotaEmpty", quota: 0 };

  await humanClick(page, { x: btn.x, y: btn.y });
  // 等按钮变「继续沟通」或浮层出现
  let after = "";
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const s = await page.evaluate(() => ({
      text: document.querySelector("button.chat-btn")?.innerText.trim() || "",
      modal: [...document.querySelectorAll(".ant-im-modal-wrap")].some((n) => n.getBoundingClientRect().height > 50),
    }));
    after = s.text;
    if (/继续沟通|已沟通/.test(s.text) || s.modal) break;
  }
  if (!/继续沟通|已沟通/.test(after)) {
    const shot = await page.screenshot({ path: `${ROOT}/data/shots/greet-fail-${Date.now()}.png` });
    return { ok: false, code: "noStateChange", after, shot };
  }

  const tip = await maybeSuppressPopup(page);
  const closed = await closePopup(page);
  const quotaAfter = await quotaOf();
  const shot = await page.screenshot({ path: `${ROOT}/data/shots/greet-ok-${Date.now()}.png` }).catch(() => null);
  await page.close();
  return { ok: true, greeted: true, buttonAfter: after, quotaBefore, quotaAfter, tip, popup: closed, shot };
}

/* ---------------- 继续沟通：弹窗里补发第二句 ---------------- */

function secondSentence(job) {
  const company = COMPANIES[job];
  if (!company) return null;
  return `这个岗位服务的是${company}，如果可以的话，提供一下简历和联系方式，我这边同步给实际用人部门。`;
}

async function cardChatButton(resId) {
  return home.evaluate((id) => {
    const card = [...document.querySelectorAll("div.tlog-common-resume-card")].find((c) => {
      try { return JSON.parse(decodeURIComponent(c.dataset.tlgExt || "")).res_id_encode === id; } catch { return false; }
    });
    if (!card) return null;
    card.scrollIntoView({ block: "center" });
    const btn = [...card.querySelectorAll("button")].find((b) => /立即沟通|继续沟通|已沟通/.test(b.innerText));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { text: btn.innerText.replace(/\s+/g, "").trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, resId);
}

async function chatBoxInfo() {
  return home.evaluate(() => {
    const box = document.querySelector(".ant-im-modal.im-ui-basic-chat-modal") || document.querySelector(".im-ui-chat-container");
    if (!box) return null;
    const input = box.querySelector(".im-ui-chat-input textarea") || box.querySelector("textarea");
    const send = [...box.querySelectorAll("button")].find((b) => /发送/.test(b.innerText));
    const close = box.querySelector(".im-ui-basic-chat-header-modal-close");
    if (!input || !send) return null;
    const rc = (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
    return {
      who: box.innerText.replace(/\s+/g, " ").slice(0, 40),
      input: rc(input), send: rc(send), close: close ? rc(close) : null,
    };
  });
}

/* 打完招呼：重载列表 → 重选岗位 → 找到同一张卡（此时按钮应变成「继续沟通」）
 * → 点开弹窗 → 发第二句 → 关弹窗。 */
async function sendFollowUp(resId, job) {
  const text = secondSentence(job);
  if (!text) return { ok: false, code: "noCompanyMapping", job };
  await gotoHome(true);
  if (job) await selectJob(job);
  const card = await ensureCardLoaded(resId);
  if (!card) return { ok: false, code: "cardGone" };

  let btn = await cardChatButton(resId);
  if (!btn) return { ok: false, code: "noButton" };
  if (!/继续沟通/.test(btn.text)) {
    await home.waitForTimeout(1500);
    btn = await cardChatButton(resId);
  }
  if (!btn || !/继续沟通/.test(btn.text)) {
    return { ok: false, code: "notGreeted", button: btn ? btn.text : null };
  }
  await humanClick(home, { x: btn.x, y: btn.y });
  let box = null;
  for (let i = 0; i < 14 && !box; i++) {
    await home.waitForTimeout(500);
    box = await chatBoxInfo();
  }
  if (!box) {
    const shot = await home.screenshot({ path: `${ROOT}/data/shots/followup-nobox-${Date.now()}.png` }).catch(() => null);
    return { ok: false, code: "noChatPopup", shot };
  }
  await humanClick(home, { x: box.input.x, y: box.input.y });
  await home.waitForTimeout(300);
  await home.fill(".im-ui-chat-input textarea", text).catch(async () => { await home.keyboard.insertText(text); });
  await home.waitForTimeout(400);
  const typed = await home.evaluate(() => document.querySelector(".im-ui-chat-input textarea")?.value ?? "");
  if (!typed || !typed.includes(text.slice(0, 6))) {
    const shot = await home.screenshot({ path: `${ROOT}/data/shots/followup-typed-${Date.now()}.png` }).catch(() => null);
    return { ok: false, code: "textNotStuck", typed: typed.slice(0, 40), shot };
  }
  await humanClick(home, { x: box.send.x, y: box.send.y });
  await home.waitForTimeout(2000);
  const after = await home.evaluate(() => {
    const box = document.querySelector(".im-ui-chat-container");
    if (!box) return null;
    return { text: box.innerText.replace(/\s+/g, " "), left: box.querySelector("textarea")?.value ?? "" };
  });
  const sent = Boolean(after && after.text.includes(text.slice(0, 10)));
  const shot = await home.screenshot({ path: `${ROOT}/data/shots/followup-${sent ? "ok" : "fail"}-${Date.now()}.png` }).catch(() => null);
  if (box.close) await humanClick(home, { x: box.close.x, y: box.close.y });
  await home.waitForTimeout(700);
  const closed = await home.evaluate(() => !document.querySelector(".ant-im-modal.im-ui-basic-chat-modal"));
  return { ok: sent && closed, sent, closed, text, shot };
}

/* ---------------- 台账 ---------------- */

async function loadLedger() {
  try { return JSON.parse(await fs.readFile(`${STATE}/ledger/liepin_screening.json`, "utf8")); }
  catch { return { updatedAt: null, greeted: {} }; }
}
async function saveLedger(ledger) {
  await fs.mkdir(`${STATE}/ledger`, { recursive: true });
  ledger.updatedAt = new Date().toISOString();
  await fs.writeFile(`${STATE}/ledger/liepin_screening.json`, JSON.stringify(ledger, null, 2), "utf8");
}

/* ---------------- 分派 ---------------- */

if (OP === "scan") {
  await gotoHome();
  if (await blocked()) { console.log(JSON.stringify({ op: OP, ok: false, code: "BLOCKED" })); process.exit(0); }
  const quota = await quotaOf();
  const sw = await selectJob(cfg.job);
  if (!sw.ok) {
    out = { ...out, ok: false, code: sw.code, jobs: sw.jobs ?? null, filter: sw.filter };
    console.log(JSON.stringify(out));
    process.exit(0);
  }
  const cards = await readCards(cfg.limit ?? 20);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
  const file = `${ROOT}/data/screening/scan-${stamp}.json`;
  await fs.writeFile(file, JSON.stringify({ job: cfg.job, scannedAt: new Date().toISOString(), quota, filter: sw.filter, count: cards.length, cards }, null, 2), "utf8");
  out = { ...out, ok: true, file, job: cfg.job, quota, filter: sw.filter, jobs: sw.jobs ?? null, count: cards.length, cards };
} else if (OP === "open") {
  const r = await openDetail(cfg.resId);
  out = { ...out, ...r };
} else if (OP === "read") {
  const page = await detailPage();
  if (!page) out = { ...out, ok: false, code: "noDetailTab" };
  else out = { ...out, ok: true, label: page.label, resume: await readResume(page) };
} else if (OP === "greetById") {
  const opened = await openDetail(cfg.resId);
  if (!opened.ok) { out = { ...out, ok: false, code: opened.code ?? "openFailed", detail: opened }; }
  else {
    const ledger = await loadLedger();
    const r = await greetCurrent(ledger);
    out = { ...out, ...r, label: opened.label };
    if (r.ok && r.greeted) {
      ledger.greeted[cfg.resId] = { date: new Date().toISOString().slice(0, 10), job: cfg.job ?? null, name: cfg.name ?? null, quotaAfter: r.quotaAfter };
      await saveLedger(ledger);
      if (!cfg.skipFollowUp) {
        out.followUp = await sendFollowUp(cfg.resId, cfg.job).catch((e) => ({ ok: false, code: String(e && e.message) }));
      }
      const pause = cfg.pauseMs ?? [50000, 95000];
      const ms = Math.round(rand(pause[0], pause[1]));
      out.pauseMs = ms;
      if (!cfg.noPause) await sleep(ms);
    }
  }
} else if (OP === "greet") {
  const ledger = await loadLedger();
  const r = await greetCurrent(ledger);
  out = { ...out, ...r };
  if (r.ok && r.greeted && cfg.resId) {
    ledger.greeted[cfg.resId] = { date: new Date().toISOString().slice(0, 10), job: cfg.job ?? null, name: cfg.name ?? null, quotaAfter: r.quotaAfter };
    await saveLedger(ledger);
  }
  if (r.ok) {
    const pause = cfg.pauseMs ?? [55000, 130000];
    const ms = Math.round(rand(pause[0], pause[1]));
    out.pauseMs = ms;
    if (!cfg.noPause) await sleep(ms);
  }
} else if (OP === "followUp") {
  const r = await sendFollowUp(cfg.resId, cfg.job);
  out = { ...out, ...r };
} else if (OP === "close") {
  const page = await detailPage();
  if (!page) out = { ...out, ok: false, code: "noDetailTab" };
  else { await page.close(); out = { ...out, ok: true }; }
} else if (OP === "end") {
  /* 任务收尾：关掉 ego space，并清掉 space.json，下次运行重新开一个干净空间 */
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
} else if (OP === "quota") {
  /* 额度只在页面加载时渲染，读之前必须强制刷新，否则拿到的是旧值 */
  await gotoHome(true);
  out = { ...out, ok: true, quota: await quotaOf() };
} else {
  out = { ...out, ok: false, code: "unknownOp" };
}

console.log(JSON.stringify(out));
