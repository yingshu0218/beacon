/* 动作词汇表的唯一实现（ego 侧运行）
 *
 * 设计约束：
 *   1. 每个动作都真实走 ego 的输入通道（mouse/keyboard），不合成事件；
 *   2. 每个写动作都回读校验，做不到就返回失败码，由编排层决定停不停；
 *   3. 拟人参数集中在 TIMING，业务脚本只描述做什么，不描述怎么做。
 */
export const TIMING = {
  moveSteps: [2, 4],
  moveGapMs: [30, 80],
  gapMs: [250, 900],
  typeDelayMs: [50, 110],
  typeCharLimit: 120,
  scrollStepPx: 700,
  scrollSteps: 3,
  scrollGapMs: 260,
  holdMs: [120, 400],
  retries: 2,
};

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rnd = (min, max) => min + Math.random() * (max - min);
const pick = range => rnd(range[0], range[1]);

/** 失败即抛：编排层用 must() 表达「这一步不做下去就停」 */
export function must(result) {
  if (!result || result.ok !== true) {
    const error = new Error(`op ${result?.op ?? "?"} failed: ${result?.code ?? "unknown"}`);
    error.code = result?.code;
    error.detail = result;
    throw error;
  }
  return result;
}

/* ---------------- 定位 ---------------- */

/* 定位器支持：
 *   "#id"                       CSS
 *   { css, text, index }        在 CSS 结果里按文本过滤
 *   { text }                    全页按文本精确匹配，再退化为包含匹配
 *   { x, y }                    直接坐标
 * 返回元素的中心点与状态，不代替点击。 */
export async function locate(page, locator, options = {}) {
  if (locator && typeof locator === "object" && typeof locator.x === "number" && typeof locator.y === "number") {
    return { ok: true, code: "ok", x: locator.x, y: locator.y, count: 1, visible: true, disabled: false, covered: false };
  }
  const spec = typeof locator === "string" ? { css: locator } : { ...locator };
  const found = await page.evaluate(payload => {
    const { css, text, index, tag } = payload;
    let list = [];
    const scope = css ? [...document.querySelectorAll(css)] : [];
    if (css && !text) list = scope;
    else {
      const pool = (css ? scope : [...document.querySelectorAll("*")]).filter(el => {
        if (!css && ["SCRIPT", "STYLE", "HTML", "BODY"].includes(el.tagName)) return false;
        return true;
      });
      const textOf = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const exact = pool.filter(el => textOf(el) === text && el.children.length <= 3);
      const loose = pool.filter(el => textOf(el).includes(text) && el.children.length <= 3);
      const hits = exact.length ? exact : loose;
      list = hits.slice(0, 40);
    }
    if (tag) list = list.filter(el => el.tagName.toLowerCase() === tag);
    if (index) list = [list[index]].filter(Boolean);
    const el = list[0];
    if (!el) return { count: list.length };
    el.scrollIntoView({ block: "center", inline: "center" });
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true";
    const visible = rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const top = document.elementFromPoint(cx, cy);
    // 祖先或后代盖住不算遮挡：input 常年被自己的 .ant-select-selector 包着
    const covered = Boolean(top && top !== el && !el.contains(top) && !top.contains(el));
    return { count: list.length, x: cx, y: cy, visible, disabled, covered,
      value: "value" in el ? el.value : null, text: (el.innerText || el.textContent || "").trim(),
      tag: el.tagName.toLowerCase(), checked: el.checked === true };
  }, { css: spec.css, text: spec.text, index: spec.index, tag: spec.tag });

  if (!found || !found.count) return { ok: false, code: "notFound", count: 0 };
  return { ok: true, code: "ok", count: found.count, x: found.x, y: found.y,
    visible: found.visible, disabled: found.disabled, covered: found.covered,
    value: found.value, text: found.text, tag: found.tag, checked: found.checked };
}

/* ---------------- 指针 ---------------- */

async function moveTo(page, x, y) {
  const steps = Math.round(pick(TIMING.moveSteps));
  const from = await page.evaluate(() => ({ x: window.__opsLastX ?? 0, y: window.__opsLastY ?? 0 })).catch(() => ({ x: 0, y: 0 }));
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const px = from.x + (x - from.x) * t;
    const py = from.y + (y - from.y) * t;
    await page.mouse.move(px, py);
    await sleep(pick(TIMING.moveGapMs));
  }
  await page.evaluate(([px, py]) => { window.__opsLastX = px; window.__opsLastY = py; }, [x, y]).catch(() => {});
}

async function clickable(page, locator, label) {
  const spot = await locate(page, locator);
  if (!spot.ok) return spot;
  if (!spot.visible) return { ok: false, code: "notVisible", op: "click", detail: spot, label };
  if (spot.disabled) return { ok: false, code: "disabled", op: "click", detail: spot, label };
  if (spot.covered) return { ok: false, code: "covered", op: "click", detail: spot, label };
  return spot;
}

export async function click(page, locator, options = {}) {
  const spot = await clickable(page, locator, options.label);
  if (!spot.ok) return spot;
  await moveTo(page, spot.x, spot.y);
  await page.mouse.click(spot.x, spot.y, { label: options.label || "click" });
  await pause();
  return { ok: true, code: "ok", op: "click", before: spot, count: spot.count };
}

export async function dblclick(page, locator, options = {}) {
  const spot = await clickable(page, locator, options.label);
  if (!spot.ok) return spot;
  await moveTo(page, spot.x, spot.y);
  if (page.mouse.dblclick) await page.mouse.dblclick(spot.x, spot.y);
  else { await page.mouse.click(spot.x, spot.y); await sleep(60); await page.mouse.click(spot.x, spot.y); }
  await pause();
  return { ok: true, code: "ok", op: "dblclick", before: spot };
}

export async function hover(page, locator, options = {}) {
  const spot = await locate(page, locator);
  if (!spot.ok) return spot;
  await moveTo(page, spot.x, spot.y);
  await sleep(options.holdMs ?? pick(TIMING.holdMs));
  return { ok: true, code: "ok", op: "hover", before: spot };
}

export async function scroll(page, target = {}, options = {}) {
  const steps = Math.max(1, options.steps ?? TIMING.scrollSteps);
  let cx = 640;
  let cy = 400;
  let wantY = null;

  if (typeof target.to === "string" && target.to === "bottom") {
    wantY = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  } else if (target.to) {
    const spot = await locate(page, target.to);
    if (!spot.ok) return spot;
    cx = spot.x;
    cy = spot.y;
    wantY = await page.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return rect.top < 60 || rect.bottom > window.innerHeight - 60 ? window.scrollY + rect.top - window.innerHeight / 2 : null;
    }, [cx, cy]);
  } else if (typeof target.by === "number") {
    wantY = await page.evaluate(() => window.scrollY) + target.by;
  }

  // at：把滚轮事件打在指定元素/坐标上。虚拟列表只能靠滚轮继续加载，jS 滚动无效。
  if (target.at) {
    const at = typeof target.at === "object" && typeof target.at.x === "number"
      ? target.at : await locate(page, target.at);
    if (at && at.ok !== false) { cx = at.x; cy = at.y; wantY = null; }
  }

  await page.mouse.move(cx, cy);
  for (let i = 0; i < steps; i += 1) {
    // 方向只由 by 的正负决定，deltaY 只给幅度，避免双负号把向上滚成向下
    const magnitude = options.deltaY !== undefined ? Math.abs(options.deltaY) : TIMING.scrollStepPx;
    const delta = target.by < 0 ? -magnitude : magnitude;
    await page.mouse.wheel(0, delta);
    await sleep(TIMING.scrollGapMs);
  }
  await sleep(300);
  const after = await page.evaluate(() => window.scrollY);
  const reached = wantY === null ? true : Math.abs(after - wantY) < 240;
  return { ok: true, code: reached ? "ok" : "partialScroll", op: "scroll", scrollY: after, wantY };
}

export async function drag(page, from, to, options = {}) {
  const a = await locate(page, from);
  if (!a.ok) return a;
  const b = await locate(page, to);
  if (!b.ok) return b;
  const steps = Math.max(2, options.steps ?? 8);
  await moveTo(page, a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    await page.mouse.move(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    await sleep(pick(TIMING.moveGapMs));
  }
  await page.mouse.up();
  await pause();
  return { ok: true, code: "ok", op: "drag", from: a, to: b };
}

/* ---------------- 输入 ---------------- */

export async function type(page, locator, text, options = {}) {
  const spot = await locate(page, locator);
  if (!spot.ok) return spot;
  if (!spot.visible) return { ok: false, code: "notVisible", op: "type", detail: spot };
  const value = String(text ?? "");

  await moveTo(page, spot.x, spot.y);
  await page.mouse.click(spot.x, spot.y, { label: options.label || "focus" });
  await sleep(80);
  if (options.clear !== false) {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await sleep(40);
    if (!value) await page.keyboard.press("Backspace");
  }
  const mode = options.mode ?? (value.length <= TIMING.typeCharLimit ? "char" : "insert");
  if (value) {
    if (mode === "char") await page.keyboard.type(value, { delay: Math.round(pick(TIMING.typeDelayMs)) });
    else await page.keyboard.insertText(value);
  }
  await pause();

  const back = await read(page, locator, { what: spot.tag === "input" || spot.tag === "textarea" ? "value" : "text" });
  const got = String(back.value ?? "");
  const same = spot.tag === "input" || spot.tag === "textarea" ? got === value : got.includes(value);
  if (!same) return { ok: false, code: "valueNotStuck", op: "type", wrote: value, readback: got.slice(0, 120), mode };
  return { ok: true, code: "ok", op: "type", mode, length: value.length };
}

export async function press(page, keys) {
  await page.keyboard.press(keys);
  await sleep(rnd(60, 160));
  return { ok: true, code: "ok", op: "press", keys };
}

export async function upload(page, locator, files) {
  const spot = await locate(page, locator);
  if (!spot.ok) return spot;
  await page.setInputFiles(spot.tag === "input" ? locator : locator, files);
  return { ok: true, code: "ok", op: "upload", files };
}

export async function dialog(page, action = "accept") {
  if (action === "accept") await page.acceptDialog();
  else await page.dismissDialog();
  return { ok: true, code: "ok", op: "dialog", action };
}

/* ---------------- 读 ---------------- */

export async function read(page, locator, options = {}) {
  const spot = await locate(page, locator);
  if (!spot.ok) return { ...spot, op: "read", what: options.what ?? "text" };
  const what = options.what ?? "text";
  let value;
  if (what === "count") value = spot.count;
  else if (what === "visible") value = spot.visible;
  else if (what === "checked") value = spot.checked;
  else if (what === "value") value = spot.value;
  else if (what === "attr") {
    value = await page.evaluate(sel => document.querySelector(sel)?.getAttribute(arguments[0]), locator?.css ?? locator);
  } else value = spot.text;
  return { ok: true, code: "ok", op: "read", what, value, count: spot.count, visible: spot.visible };
}

export async function evaluate(page, fn, arg) {
  // ego 要求参数必须可 JSON 序列化：不传参数时不要传 undefined
  const value = arg === undefined ? await page.evaluate(fn) : await page.evaluate(fn, arg);
  return { ok: true, code: "ok", op: "evaluate", value };
}

export async function snapshot(page) {
  const value = await page.snapshot();
  return { ok: true, code: "ok", op: "snapshot", value };
}

export async function screenshot(page, path, options = {}) {
  await page.screenshot({ path, ...(options.fullPage ? { fullPage: true } : {}) });
  return { ok: true, code: "ok", op: "screenshot", path };
}

/* ---------------- 导航 ---------------- */

export async function open(page, url, options = {}) {
  await page.goto(url, { waitUntil: options.waitUntil ?? "domcontentloaded", timeout: options.timeoutMs ?? 25_000 });
  await sleep(rnd(400, 900));
  return { ok: true, code: "ok", op: "open", url, finalUrl: await page.url() };
}

export async function reload(page, options = {}) {
  await page.reload({ waitUntil: options.waitUntil ?? "domcontentloaded", timeout: options.timeoutMs ?? 25_000 });
  await sleep(rnd(300, 700));
  return { ok: true, code: "ok", op: "reload", url: await page.url() };
}

export async function waitFor(page, target, options = {}) {
  const timeout = options.timeoutMs ?? 10_000;
  if (typeof target === "number") { await sleep(target); return { ok: true, code: "ok", op: "waitFor", waitedMs: target }; }
  if (target instanceof RegExp || (typeof target === "string" && target.startsWith("http"))) {
    await page.waitForURL(target, { timeout });
    return { ok: true, code: "ok", op: "waitFor", url: await page.url() };
  }
  if (target && typeof target === "object" && target.css) {
    await page.waitForSelector(target.css, { state: target.state ?? "visible", timeout });
    return { ok: true, code: "ok", op: "waitFor", css: target.css };
  }
  const spot = await locate(page, target);
  if (spot.ok) return { ok: true, code: "ok", op: "waitFor", found: true };
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await sleep(250);
    const again = await locate(page, target);
    if (again.ok) return { ok: true, code: "ok", op: "waitFor", found: true };
  }
  return { ok: false, code: "timeout", op: "waitFor", target };
}

export async function pause(ms) {
  const wait = ms === undefined ? pick(TIMING.gapMs) : typeof ms === "number" ? ms : pick(ms);
  await sleep(wait);
  return { ok: true, code: "ok", op: "pause", waitedMs: Math.round(wait) };
}

/* ---------------- 任务空间 ---------------- */

export async function openSpace(name, options = {}) {
  const task = await globalThis.taskSpace(name, options.profileId ? { profileId: options.profileId } : undefined);
  return { ok: true, code: "ok", op: "openSpace", task, spaceId: task.spaceId };
}

export async function closeSpace(task) {
  await task.finish({ keep: [] });
  return { ok: true, code: "ok", op: "closeSpace" };
}

export async function tabs(task) {
  const list = await task.tabs();
  return { ok: true, code: "ok", op: "tabs", count: list.length, value: list };
}