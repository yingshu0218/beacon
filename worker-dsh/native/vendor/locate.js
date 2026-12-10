/* 通用元素寻址层（与具体网站无关）
 *
 * 一个 locator 就是一段可序列化的寻址描述，跨调用、跨会话都能复用：
 *   { kind: "css", value: "#submit" }
 *   { kind: "text", value: "立即沟通", tag: "button", exact: true }
 *   { kind: "xpath", value: "//div[@id='x']//button" }
 *   { kind: "css", value: ".card", text: "立即沟通" }   // css + 文本过滤
 *
 * 所有函数都设计成可以直接传给 page.evaluate，因此必须自包含。
 */

/* ---------------- 页面内实现 ---------------- */

export function resolveInPage({ loc }) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

  function search(root) {
    let list = [];
    if (loc.kind === "css") {
      list = [...root.querySelectorAll(loc.value)];
    } else if (loc.kind === "xpath") {
      const r = document.evaluate(loc.value, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < r.snapshotLength; i += 1) list.push(r.snapshotItem(i));
    } else if (loc.kind === "text") {
      const scope = root === document ? document.body || document.documentElement : root;
      list = [...scope.querySelectorAll(loc.tag || "*")].filter((e) => {
        const t = norm(e.textContent);
        return loc.exact ? t === loc.value : t.includes(loc.value);
      });
    } else {
      return [];
    }
    if (loc.tag && loc.kind !== "text") {
      list = list.filter((e) => e.tagName.toLowerCase() === loc.tag.toLowerCase());
    }
    if (loc.text) {
      list = list.filter((e) => {
        const t = norm(e.textContent);
        return loc.exact ? t === loc.text : t.includes(loc.text);
      });
    }
    return list;
  }

  const roots = loc.scope ? [...document.querySelectorAll(loc.scope)] : [document];
  let found = [];
  for (const r of roots) found.push(...search(r));

  const count = found.length;
  if (count === 0) return { code: "noMatch", count: 0 };

  let el = found[0];
  if (loc.nth != null) {
    if (count <= loc.nth) return { code: "noMatch", count };
    el = found[loc.nth];
  } else if (count > 1) {
    return { code: "multiMatch", count };
  }

  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const style = getComputedStyle(el);
  const visible = r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  const disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true";

  let covered = false;
  if (visible) {
    const hit = document.elementFromPoint(cx, cy);
    covered = !(hit === el || el.contains(hit));
  }

  return {
    code: "ok",
    count,
    tag: el.tagName.toLowerCase(),
    text: norm(el.textContent).slice(0, 80),
    value: "value" in el ? String(el.value || "") : null,
    rect: { x: cx, y: cy, w: r.width, h: r.height },
    visible,
    disabled,
    covered,
    fingerprint: fingerprint(el),
  };

  function fingerprint(el) {
    const attrs = [...el.attributes]
      .filter((a) => /^(id|name|type|role|aria-|data-|title|placeholder)/.test(a.name))
      .map((a) => `${a.name}=${a.value}`)
      .sort()
      .join("&");
    return `${el.tagName.toLowerCase()}|${norm(el.textContent).slice(0, 40)}|${attrs}`;
  }
}

/** 给元素生成候选定位器，按稳定性排序 */
export function recordInPage({ probe }) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));

  function uniq(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (e) {
      return false;
    }
  }

  let el = null;
  if (probe.kind === "css") {
    const list = [...document.querySelectorAll(probe.value)];
    el = probe.index != null ? list[probe.index] : list[0];
  } else if (probe.kind === "text") {
    const list = [...document.querySelectorAll(probe.tag || "*")].filter((e) => {
      const t = norm(e.textContent);
      return probe.exact ? t === probe.value : t.includes(probe.value);
    });
    el = probe.index != null ? list[probe.index] : list[0];
  }
  if (!el) return { code: "noMatch" };

  const tag = el.tagName.toLowerCase();
  const out = [];

  // 1. id（排除明显的自动生成 id）
  if (el.id && uniq(`#${esc(el.id)}`)) {
    const dynamic = /[0-9a-f]{8,}|:|\d{6,}/i.test(el.id);
    out.push({ kind: "css", value: `#${esc(el.id)}`, score: dynamic ? 60 : 100, why: dynamic ? "id(疑似动态)" : "id" });
  }

  // 2. data-* 属性
  for (const a of [...el.attributes]) {
    if (!/^data-/.test(a.name) || !a.value || a.value.length > 80) continue;
    const sel = `${tag}[${a.name}="${esc(a.value)}"]`;
    if (uniq(sel)) out.push({ kind: "css", value: sel, score: 85, why: a.name });
  }

  // 3. name / aria-label / title / placeholder / type
  for (const name of ["name", "aria-label", "title", "placeholder"]) {
    const v = el.getAttribute(name);
    if (!v) continue;
    const sel = `${tag}[${name}="${esc(v)}"]`;
    if (uniq(sel)) out.push({ kind: "css", value: sel, score: 70, why: name });
  }

  // 4. 精确文本
  const text = norm(el.textContent);
  if (text && text.length <= 40) {
    const sel = `${tag}`;
    const same = [...document.querySelectorAll(sel)].filter((e) => norm(e.textContent) === text);
    if (same.length === 1) out.push({ kind: "text", value: text, tag, exact: true, score: 55, why: "唯一文本" });
    else out.push({ kind: "text", value: text, tag, exact: true, score: 30, why: "文本(需去重)" });
  }

  // 5. 结构路径兜底
  const path = cssPath(el);
  if (path && uniq(path)) out.push({ kind: "css", value: path, score: 20, why: "结构路径" });

  out.sort((a, b) => b.score - a.score);

  return {
    code: "ok",
    desc: { tag, text: text.slice(0, 80), id: el.id || "", role: el.getAttribute("role") || "" },
    candidates: out,
    fingerprint: (() => {
      const attrs = [...el.attributes]
        .filter((a) => /^(id|name|type|role|aria-|data-|title|placeholder)/.test(a.name))
        .map((a) => `${a.name}=${a.value}`)
        .sort()
        .join("&");
      return `${tag}|${text.slice(0, 40)}|${attrs}`;
    })(),
  };

  function cssPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      let seg = cur.tagName.toLowerCase();
      const cls = [...cur.classList].filter((c) => c && !/^[0-9]/.test(c)).slice(0, 2);
      if (cls.length) seg += cls.map((c) => `.${esc(c)}`).join("");
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(seg);
      if (cur.id) break;
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  }
}

/** 在页面上高亮所有匹配项并编号，便于人工确认"就是它" */
export function highlightInPage({ probe, limit = 20 }) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

  document.querySelectorAll("[data-ego-pick]").forEach((n) => n.remove());

  let list = [];
  if (probe.kind === "css") list = [...document.querySelectorAll(probe.value)];
  else if (probe.kind === "text") {
    list = [...document.querySelectorAll(probe.tag || "*")].filter((e) => {
      const t = norm(e.textContent);
      return probe.exact ? t === probe.value : t.includes(probe.value);
    });
  }
  list = list.slice(0, limit);
  if (!list.length) return { code: "noMatch", count: 0, items: [] };

  // 只把第一个滚进视口，避免多处滚动导致截图错位
  list[0].scrollIntoView({ block: "center", inline: "center" });

  const out = [];
  list.forEach((el, i) => {
    const r = el.getBoundingClientRect();
    const inView = r.bottom > -40 && r.top < window.innerHeight + 40 && r.right > 0 && r.left < window.innerWidth;
    if (!inView && out.length > 0) return;
    const box = document.createElement("div");
    box.setAttribute("data-ego-pick", String(i + 1));
    Object.assign(box.style, {
      position: "fixed",
      left: `${r.x}px`,
      top: `${r.y}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
      border: "2px solid #ff4d4f",
      background: "rgba(255,77,79,0.15)",
      zIndex: 2147483647,
      pointerEvents: "none",
      boxSizing: "border-box",
    });
    const badge = document.createElement("span");
    badge.textContent = String(i + 1);
    Object.assign(badge.style, {
      position: "absolute",
      left: "-2px",
      top: "-18px",
      background: "#ff4d4f",
      color: "#fff",
      font: "12px/16px sans-serif",
      padding: "0 4px",
      borderRadius: "2px",
    });
    box.appendChild(badge);
    document.body.appendChild(box);
    out.push({
      index: i + 1,
      tag: el.tagName.toLowerCase(),
      text: norm(el.textContent).slice(0, 60),
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    });
  });

  return { code: out.length ? "ok" : "noMatch", count: out.length, items: out };
}

export function clearHighlightsInPage() {
  document.querySelectorAll("[data-ego-pick]").forEach((n) => n.remove());
  return true;
}

/* ---------------- 对外接口 ---------------- */

export async function resolve(page, loc) {
  return page.evaluate(resolveInPage, { loc });
}

export async function record(page, probe) {
  return page.evaluate(recordInPage, { probe });
}

export async function highlight(page, probe, limit = 20) {
  return page.evaluate(highlightInPage, { probe, limit });
}

export async function clearHighlights(page) {
  return page.evaluate(clearHighlightsInPage, {});
}

/** 从属性里的 URL 编码 JSON 取值（猎聘卡片把 resId 藏在 data-tlg-ext 里） */
export function readAttrJsonInPage({ scope, attr, path }) {
  const nodes = scope ? [...document.querySelectorAll(scope)] : [];
  const out = [];
  for (const node of nodes) {
    const raw = node.getAttribute(attr);
    if (!raw) continue;
    let obj = null;
    try {
      obj = JSON.parse(decodeURIComponent(raw));
    } catch (e) {
      continue;
    }
    const parts = String(path || "").split(".").filter(Boolean);
    let v = obj;
    for (const k of parts) v = v == null ? v : v[k];
    if (v != null && v !== "") out.push(String(v));
  }
  return { count: out.length, values: out };
}

export async function readAttrJson(page, { scope, attr, path }) {
  return page.evaluate(readAttrJsonInPage, { scope, attr, path });
}
