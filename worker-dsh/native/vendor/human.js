/* 拟人化鼠标输入层（与具体网站无关）
 *
 * 目标：让点击/移动的"行为特征"接近真人，而不是"瞬移 + 匀速直线"。
 * 具体做四件事：
 *   1. 轨迹：三次贝塞尔曲线（控制点随机）+ minimum-jerk 速度分布（慢—快—慢）；
 *   2. 节奏：时长按 Fitts 定律 T ≈ a + b*log2(D/W + 1) 估，再乘随机时长系数；
 *   3. 落点：终点前有概率先冲过头，再停顿一下回修到目标（真人手部惯性）；
 *   4. 停顿：每点带 dwell，到达后有停顿，动作之间用对数正态间隔（不用均匀分布）。
 *
 * 三层结构：
 *   planPath            纯函数，算一条带时间戳的轨迹（可单测，不碰浏览器）
 *   humanMove/humanClick  把轨迹翻译成 CDP Input.dispatchMouseEvent
 *   humanClickLocator   先 resolve 断言可操作，再按轨迹点击
 *
 * 坐标单位统一是 CSS 像素（视口坐标，即 getBoundingClientRect 那一套）。
 *
 * 用法：
 *   import { humanClickLocator, humanDelay } from "./ego-kit/human.js";
 *   const r = await humanClickLocator(page, { kind: "text", value: "立即沟通", tag: "button" });
 *   if (!r.ok) return r;              // 失败码与 act.js 一致：失败即不动作
 *   await humanDelay();               // 以 45–90s 为主的间隔（对数正态），长尾偶发 3–5 分钟
 *
 * profile 是可序列化的纯参数对象（可以存进 data/sites/<host>.json），
 * 只传要改的字段即可覆盖 DEFAULT_PROFILE；传 profile.random（返回 [0,1) 的函数）
 * 可注入确定性随机源，用于测试与回放。
 */

import { resolve } from "./locate.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 默认参数 ---------------- */

export const DEFAULT_PROFILE = {
  // 轨迹形状
  steps: [18, 42], // 主轨迹点数（含首尾）
  curvature: [0.03, 0.11], // 控制点横向偏移，相对移动距离的比例
  jitter: [0.6, 1.8], // 每个中间点的抖动幅度上限（px）

  // 时长（Fitts 定律）
  fitts: { a: 110, b: 95, w: 40 }, // T = a + b*log2(D/W+1)，单位 ms；W 默认按 40px 的按钮估
  fittsJitter: 0.08, // a/b 本身的随机扰动比例（人不会每次按同一个系数动）
  durationFactor: [0.85, 1.3], // 整体时长系数
  minDuration: 120, // 再近也不少于这么久的移动时间（ms）
  maxDuration: 1500, // 再远也不拖过这么久（ms）

  // 终点前的过冲与回修
  overshoot: 0.55, // 过冲概率
  overshootDist: [4, 14], // 冲过目标的距离（px）
  overshootPause: [40, 110], // 冲过头之后的停顿（ms），停完再回修
  fixSteps: [1, 3], // 回修点数

  // 停顿
  settle: [40, 120], // 到达终点后的停顿（ms）
  microPause: 0.08, // 轨迹中途偶发停顿的概率
  microPauseRange: [30, 120], // 中途停顿的时长（ms）

  // 点击
  approachOffset: [6, 18], // 先落到目标附近多少 px，再微调到位
  clickJitter: [0.4, 1.2], // 最终点击点的随机偏移（px），避免永远正中
  microAdjust: [1, 2], // 按下前的微调移动次数
  hoverBeforeDown: [90, 260], // 落点后悬停多久才按下（ms）
  pressHold: [60, 160], // 下压后延迟 = 按下到抬起的按住时长（ms）
  afterClickDelay: [100, 400], // 下压动作完成（抬起）后，多少毫秒内做微小移动
  afterClickMoves: [1, 2], // 抬起后的微小移动次数
  afterClickJitter: [2, 8], // 抬起后微小移动的幅度（px）
  clickSpot: "center", // center | random：点击 rect 中心，或按比例在 rect 内随机取点
  clickSpotRange: [0.25, 0.6], // clickSpot=random 时，取点范围（占宽高的比例，避开边角）

  // 动作间隔（对数正态，避免"均匀随机"这种最强机器特征）
  delayMedianMs: 60000, // 间隔中位数（ms）
  delaySigma: 0.35, // 对数正态的 σ，越大越分散
  delayMinMs: 45000, // 下限（ms）
  delayMaxMs: 120000, // 常规上限（ms）
  delayTailChance: 0.04, // 偶发长尾（"走神"）概率
  delayTailFactor: [3, 5], // 长尾倍数
  delayTailCapMs: 300000, // 长尾封顶（ms）

  // 通道
  cdpTimeoutMs: 3000, // 单条 CDP 命令超时（ms）
  forceNative: false, // true 时不走 CDP，直接用 page.mouse（调试/兜底用）
};

/* ---------------- 参数与随机 ---------------- */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function num(v, dflt) {
  return Number.isFinite(v) ? v : dflt;
}

/** 归一化成 [min,max]；profile 可能来自 JSON，字段缺失/写错就退回默认值 */
function range(v, dflt) {
  if (Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1])) {
    return v[0] <= v[1] ? [v[0], v[1]] : [v[1], v[0]];
  }
  return dflt;
}

/** 在区间内均匀取一个数 */
function rand(rnd, r) {
  return r[0] + (r[1] - r[0]) * rnd();
}

/** 在区间内取整数（四舍五入） */
function randInt(rnd, r) {
  return Math.round(rand(rnd, r));
}

/** 取 [-m, +m] 之间的随机数 */
function randPm(rnd, m) {
  return (rnd() * 2 - 1) * m;
}

/** 标准正态随机数（Box-Muller） */
function gauss(rnd) {
  const u = Math.max(rnd(), 1e-9); // 防 log(0)
  const v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const round2 = (v) => Math.round(v * 100) / 100;

/** 合并默认参数；只认白名单字段，其余（比如 random）单独处理 */
function mergeProfile(profile) {
  const src = profile && typeof profile === "object" ? profile : {};
  const p = { ...DEFAULT_PROFILE, ...src };

  p.fitts = { ...DEFAULT_PROFILE.fitts, ...(src.fitts && typeof src.fitts === "object" ? src.fitts : {}) };
  p.fitts.a = num(p.fitts.a, DEFAULT_PROFILE.fitts.a);
  p.fitts.b = num(p.fitts.b, DEFAULT_PROFILE.fitts.b);
  p.fitts.w = Math.max(1, num(p.fitts.w, DEFAULT_PROFILE.fitts.w));

  for (const k of [
    "steps",
    "curvature",
    "jitter",
    "durationFactor",
    "overshootDist",
    "overshootPause",
    "fixSteps",
    "settle",
    "microPauseRange",
    "approachOffset",
    "clickJitter",
    "microAdjust",
    "hoverBeforeDown",
    "pressHold",
    "afterClickDelay",
    "afterClickMoves",
    "afterClickJitter",
    "clickSpotRange",
    "delayTailFactor",
  ]) {
    p[k] = range(p[k], DEFAULT_PROFILE[k]);
  }

  p.overshoot = clamp(num(p.overshoot, DEFAULT_PROFILE.overshoot), 0, 1);
  p.microPause = clamp(num(p.microPause, DEFAULT_PROFILE.microPause), 0, 1);
  p.fittsJitter = clamp(num(p.fittsJitter, DEFAULT_PROFILE.fittsJitter), 0, 1);
  p.delayTailChance = clamp(num(p.delayTailChance, DEFAULT_PROFILE.delayTailChance), 0, 1);
  p.minDuration = Math.max(0, num(p.minDuration, DEFAULT_PROFILE.minDuration));
  p.maxDuration = Math.max(p.minDuration, num(p.maxDuration, DEFAULT_PROFILE.maxDuration));
  p.delayMedianMs = Math.max(1, num(p.delayMedianMs, DEFAULT_PROFILE.delayMedianMs));
  p.delaySigma = Math.max(0, num(p.delaySigma, DEFAULT_PROFILE.delaySigma));
  p.delayMinMs = Math.max(0, num(p.delayMinMs, DEFAULT_PROFILE.delayMinMs));
  p.delayMaxMs = Math.max(p.delayMinMs, num(p.delayMaxMs, DEFAULT_PROFILE.delayMaxMs));
  p.delayTailCapMs = Math.max(p.delayMaxMs, num(p.delayTailCapMs, DEFAULT_PROFILE.delayTailCapMs));
  p.cdpTimeoutMs = Math.max(1, num(p.cdpTimeoutMs, DEFAULT_PROFILE.cdpTimeoutMs));

  p.clickSpot = src.clickSpot === "random" ? "random" : "center";
  p.forceNative = src.forceNative === true;
  p.random = typeof src.random === "function" ? src.random : null;
  return p;
}

const randOf = (p) => p.random || Math.random;

/* ---------------- 轨迹规划（纯函数） ---------------- */

/** 最小加加速度（minimum-jerk）位移曲线：真人手臂运动的标准模型，两端速度为 0 */
function minJerk(u) {
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

/** 三次贝塞尔取点 */
function bezier(p0, p1, p2, p3, t) {
  const it = 1 - t;
  const a = it * it * it;
  const b = 3 * it * it * t;
  const c = 3 * it * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** 圆盘内均匀取一个抖动偏移，比两轴各自随机更像手抖 */
function jitterOffset(rnd, amp) {
  if (!(amp > 0)) return { x: 0, y: 0 };
  const r = amp * Math.sqrt(rnd());
  const th = rnd() * Math.PI * 2;
  return { x: Math.cos(th) * r, y: Math.sin(th) * r };
}

/** 围绕某点按随机方向偏移一段距离（用于"先到附近""点击后的微小移动"） */
function offsetPoint(base, dist, rnd) {
  const th = rnd() * Math.PI * 2;
  return { x: round2(base.x + Math.cos(th) * dist), y: round2(base.y + Math.sin(th) * dist) };
}

/**
 * 规划一条从 from 到 to 的鼠标轨迹（纯函数，不碰浏览器）
 *
 * 返回点数组，每点：
 *   x, y   落点（CSS 像素，中间点已叠加抖动；首尾严格等于 from/to）
 *   t      相对起点的时刻（ms）
 *   dwell  到达该点后停留多久（ms）
 *   jitter 本点抖动幅度上限（px）
 *   phase  start | approach | overshoot | fix | settle
 *
 * 总时长 = 末点 t + 末点 dwell。
 * 发生过冲时点数会比 steps 多出 fixSteps 个（过冲点本身算在主轨迹里）。
 */
export function planPath({ from, to, profile } = {}) {
  const p = mergeProfile(profile);
  const rnd = randOf(p);

  const a = { x: num(from && from.x, 0), y: num(from && from.y, 0) };
  const b = { x: num(to && to.x, 0), y: num(to && to.y, 0) };
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy);

  // 距离太近：没有"轨迹"可言，只留起点 + 终点，免得控制点在原地乱抖
  if (dist < 8) {
    return [
      makePoint(a.x, a.y, 0, 0, 0, "start"),
      makePoint(b.x, b.y, randInt(rnd, [70, 140]), randInt(rnd, p.settle), 0, "settle"),
    ];
  }

  // 1. 是否过冲：过冲时轨迹终点落在目标之后，再由回修段收回来
  const dir = { x: dx / dist, y: dy / dist };
  const over = rnd() < p.overshoot;
  const overDist = over ? rand(rnd, p.overshootDist) : 0;
  const end = over ? { x: b.x + dir.x * overDist, y: b.y + dir.y * overDist } : { x: b.x, y: b.y };
  const span = Math.hypot(end.x - a.x, end.y - a.y);

  // 2. Fitts 定律定时长：T ≈ a + b*log2(D/W + 1)；a/b 本身带一点随机扰动
  const fa = p.fitts.a * (1 + randPm(rnd, p.fittsJitter));
  const fb = p.fitts.b * (1 + randPm(rnd, p.fittsJitter));
  const fittsMs = fa + fb * Math.log2(span / p.fitts.w + 1);
  const T = Math.max(40, Math.round(clamp(fittsMs, p.minDuration, p.maxDuration) * rand(rnd, p.durationFactor)));

  // 3. 控制点：沿法线随机偏移，同侧是弓形，异侧是 S 形
  const nx = -dir.y;
  const ny = dir.x;
  const side = rnd() < 0.5 ? 1 : -1;
  const k1 = rand(rnd, p.curvature) * span * side;
  const k2 = rand(rnd, p.curvature) * span * (rnd() < 0.5 ? side : -side);
  const c1 = { x: a.x + (end.x - a.x) * 0.3 + nx * k1, y: a.y + (end.y - a.y) * 0.3 + ny * k1 };
  const c2 = { x: a.x + (end.x - a.x) * 0.7 + nx * k2, y: a.y + (end.y - a.y) * 0.7 + ny * k2 };

  // 4. 采样：时间均匀推进，位移走 minimum-jerk，于是速度是"慢—快—慢"
  const n = Math.max(2, randInt(rnd, p.steps));
  const path = [makePoint(a.x, a.y, 0, 0, 0, "start")];

  for (let i = 1; i < n; i += 1) {
    const u = i / (n - 1);
    const pos = bezier(a, c1, c2, end, minJerk(u));
    const isFinal = i === n - 1 && !over; // 不过冲时，最后一点就是点击点，必须精确
    const amp = isFinal ? 0 : rand(rnd, p.jitter);
    const off = jitterOffset(rnd, amp);

    let dwell = 0;
    let phase = "approach";
    if (isFinal) {
      phase = "settle";
      dwell = randInt(rnd, p.settle);
    } else if (i === n - 1) {
      phase = "overshoot"; // 过冲点：停一下再回修
      dwell = randInt(rnd, p.overshootPause);
    } else if (rnd() < p.microPause) {
      dwell = randInt(rnd, p.microPauseRange); // 中途偶发小停顿
    }

    path.push({
      x: isFinal ? b.x : round2(pos.x + off.x),
      y: isFinal ? b.y : round2(pos.y + off.y),
      t: Math.round(T * u),
      dwell,
      jitter: amp,
      phase,
    });
  }

  // 5. 回修：从过冲点沿一条小弧线收回目标，最后一点精确落在 to
  if (over) {
    const overPt = path[path.length - 1];
    const fixN = Math.max(1, randInt(rnd, p.fixSteps));
    const fixMs = randInt(rnd, [70, 170]);
    const baseT = overPt.t + overPt.dwell; // 过冲点停完之后才开始回修
    const mx = (overPt.x + b.x) / 2;
    const my = (overPt.y + b.y) / 2;
    const spread = Math.max(1.5, Math.hypot(b.x - overPt.x, b.y - overPt.y) * 0.6);
    const q1 = { x: mx + randPm(rnd, spread), y: my + randPm(rnd, spread) };
    const q2 = { x: mx + randPm(rnd, spread * 0.5), y: my + randPm(rnd, spread * 0.5) };

    for (let k = 1; k <= fixN; k += 1) {
      const u = k / fixN;
      const pos = bezier(overPt, q1, q2, b, minJerk(u));
      const isFinal = k === fixN;
      const amp = isFinal ? 0 : rand(rnd, p.jitter) * 0.6; // 回修阶段抖得更小
      const off = jitterOffset(rnd, amp);
      path.push({
        x: isFinal ? b.x : round2(pos.x + off.x),
        y: isFinal ? b.y : round2(pos.y + off.y),
        t: baseT + Math.round(fixMs * u),
        dwell: isFinal ? randInt(rnd, p.settle) : 0,
        jitter: amp,
        phase: isFinal ? "settle" : "fix",
      });
    }
  }

  return path;

  function makePoint(x, y, t, dwell, jitter, phase) {
    return { x, y, t, dwell, jitter, phase };
  }
}

/* ---------------- 把轨迹落到浏览器 ---------------- */

/* 上一次停留的位置：page → {x,y}。用于"从当前光标处出发"，避免每次从原点瞬移过来 */
const lastPositions = new WeakMap();

function isObject(v) {
  return v != null && (typeof v === "object" || typeof v === "function");
}

function remember(page, pos) {
  if (isObject(page)) lastPositions.set(page, { x: pos.x, y: pos.y });
}

function recall(page) {
  const pos = isObject(page) ? lastPositions.get(page) : null;
  return pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) ? pos : null;
}

function isPoint(x, y) {
  return x != null && y != null && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
}

async function sleepUntil(deadline) {
  const wait = deadline - Date.now();
  if (wait > 0) await sleep(wait);
}

/** 派发一条 CDP 鼠标命令；CDP 不可用或报错时返回 false，交给调用方回退 */
async function cdpMouse(page, params, p) {
  if (!page || typeof page.cdp !== "function") return false;
  try {
    await page.cdp("Input.dispatchMouseEvent", params, { timeout: p.cdpTimeoutMs });
    return true;
  } catch (e) {
    return false;
  }
}

async function nativeMove(page, x, y) {
  if (!page || !page.mouse || typeof page.mouse.move !== "function") return false;
  try {
    await page.mouse.move(x, y);
    return true;
  } catch (e) {
    return false;
  }
}

/** 单个点移动：优先 CDP，失败回退 page.mouse.move；返回实际通道或 null（都失败） */
async function moveOnce(page, x, y, p) {
  if (!p.forceNative && (await cdpMouse(page, { type: "mouseMoved", x, y, button: "none", buttons: 0 }, p))) {
    return "cdp";
  }
  return (await nativeMove(page, x, y)) ? "native" : null;
}

/**
 * 按轨迹把光标移到 {x, y}。
 * 逐点发 CDP Input.dispatchMouseEvent(mouseMoved)，按每点 t/dwell 等待；
 * CDP 不可用时整段回退到 page.mouse.move。第 0 点是"当前位置"，不重复派发。
 */
export async function humanMove(page, { x, y, from } = {}, profile) {
  const p = mergeProfile(profile);
  if (!isPoint(x, y)) return { ok: false, code: "badPoint" };

  const to = { x: Number(x), y: Number(y) };
  const rnd = randOf(p);

  // 起点优先级：显式 from > 上一次记录的位置 > 目标附近一个可信位置（首次调用只能猜）
  const known = recall(page);
  const origin = isPoint(from && from.x, from && from.y)
    ? { x: Number(from.x), y: Number(from.y) }
    : known
      ? { x: known.x, y: known.y }
      : offsetPoint(to, rand(rnd, [60, 180]), rnd);

  const points = planPath({ from: origin, to, profile: p });
  const start = Date.now();
  let mode = "cdp";
  let sent = 0;

  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i];
    await sleepUntil(start + pt.t);
    if (i > 0) {
      let moved = false;
      if (mode === "cdp") {
        moved = await cdpMouse(page, { type: "mouseMoved", x: pt.x, y: pt.y, button: "none", buttons: 0 }, p);
        if (!moved) mode = "native"; // 一旦 CDP 失败，后面全部回退
      }
      if (mode === "native") moved = await nativeMove(page, pt.x, pt.y);
      if (!moved) return { ok: false, code: "moveFailed", mode, sent };
      sent += 1;
    }
    if (pt.dwell > 0) await sleep(pt.dwell);
  }

  remember(page, to);
  const last = points[points.length - 1];
  return {
    ok: true,
    code: "ok",
    mode,
    points: points.length,
    sent,
    plannedMs: last.t + last.dwell,
    elapsedMs: Date.now() - start,
    from: origin,
    to,
  };
}

/** 按下：优先 CDP mousePressed，失败回退 page.mouse.down（先把光标挪到位） */
async function pressMouse(page, x, y, p) {
  const params = { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 };
  if (!p.forceNative && (await cdpMouse(page, params, p))) return "cdp";
  if (!page || !page.mouse || typeof page.mouse.down !== "function") return null;
  try {
    await nativeMove(page, x, y); // page.mouse 的坐标是隐式的，先挪过去
    await page.mouse.down();
    return "native";
  } catch (e) {
    return null;
  }
}

/** 抬起：CDP 优先，失败回退 page.mouse.up */
async function releaseMouse(page, x, y, p) {
  const params = { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 };
  if (!p.forceNative && (await cdpMouse(page, params, p))) return "cdp";
  if (!page || !page.mouse || typeof page.mouse.up !== "function") return null;
  try {
    await page.mouse.up();
    return "native";
  } catch (e) {
    return null;
  }
}

/**
 * 拟人点击：humanMove 到目标附近 → 悬停 → 微调抖动 → 按下 → 按住 60–160ms → 抬起
 * → 抬起后 100–400ms 内做 1–2 次微小移动（"点完手收回来"）。
 */
export async function humanClick(page, { x, y } = {}, profile) {
  const p = mergeProfile(profile);
  if (!isPoint(x, y)) return { ok: false, code: "badPoint" };

  const rnd = randOf(p);
  const target = { x: Number(x), y: Number(y) };

  // 1. 先落到目标附近（真人也不会一上来就精准停在按钮中心），再微调过去
  const approach = offsetPoint(target, rand(rnd, p.approachOffset), rnd);
  const moved = await humanMove(page, { x: approach.x, y: approach.y }, p);
  if (!moved.ok) return moved;

  // 2. 落点后停顿一下才按
  await sleep(randInt(rnd, p.hoverBeforeDown));

  // 3. 微调抖动：1–2 次短移，最后停在"目标 + 轻微偏移"上
  const finalPoint = offsetPoint(target, rand(rnd, p.clickJitter), rnd);
  const adjN = Math.max(0, randInt(rnd, p.microAdjust));
  for (let i = 1; i <= adjN; i += 1) {
    const u = i / adjN;
    const at = {
      x: round2(approach.x + (finalPoint.x - approach.x) * u + randPm(rnd, 0.6)),
      y: round2(approach.y + (finalPoint.y - approach.y) * u + randPm(rnd, 0.6)),
    };
    await sleep(randInt(rnd, [12, 40]));
    if (!(await moveOnce(page, at.x, at.y, p))) return { ok: false, code: "moveFailed", point: finalPoint };
  }

  // 4. 按下 → 按住 → 抬起；任何一步失败都要先把按键松开，不能让鼠标卡在按下状态
  const pressedMode = await pressMouse(page, finalPoint.x, finalPoint.y, p);
  if (!pressedMode) return { ok: false, code: "pressFailed", point: finalPoint };

  const hold = randInt(rnd, p.pressHold);
  let releasedMode = null;
  try {
    await sleep(hold);
    releasedMode = await releaseMouse(page, finalPoint.x, finalPoint.y, p);
  } catch (e) {
    releasedMode = null;
  }
  if (!releasedMode) {
    try {
      if (page && page.mouse && typeof page.mouse.up === "function") await page.mouse.up();
    } catch (e) {
      // 已经尽力，交给调用方处理
    }
    return { ok: false, code: "releaseFailed", point: finalPoint };
  }

  remember(page, finalPoint);

  // 5. 抬起后的微小移动：把 n 次移动摊在 100–400ms 的窗口里
  const windowMs = randInt(rnd, p.afterClickDelay);
  const n = Math.max(0, randInt(rnd, p.afterClickMoves));
  const started = Date.now();
  let afterMoves = 0;
  for (let i = 1; i <= n; i += 1) {
    await sleepUntil(started + Math.round((windowMs * i) / n));
    const at = offsetPoint(finalPoint, rand(rnd, p.afterClickJitter), rnd);
    if (await moveOnce(page, at.x, at.y, p)) afterMoves += 1;
  }

  return {
    ok: true,
    code: "ok",
    mode: releasedMode === "cdp" ? "cdp" : "native",
    target,
    point: finalPoint,
    holdMs: hold,
    afterMoves,
  };
}

/**
 * 定位 → 断言可操作 → 拟人点击。
 * 失败码与 act.js 完全一致：noMatch/multiMatch/notVisible/disabled/covered，
 * 任何一条不满足都不动作，绝不"点一下试试"。
 */
export async function humanClickLocator(page, loc, profile) {
  const res = await resolve(page, loc);
  if (res.code !== "ok") return { ok: false, code: res.code, count: res.count };
  if (!res.visible) return { ok: false, code: "notVisible", detail: res };
  if (res.disabled) return { ok: false, code: "disabled", detail: res };
  if (res.covered) return { ok: false, code: "covered", detail: res };

  const p = mergeProfile(profile);
  const rnd = randOf(p);
  const r = res.rect;

  // locate.js 的 rect.x/rect.y 就是元素中心；clickSpot=random 时按比例在元素内取非中心点
  let spot = { x: r.x, y: r.y };
  if (p.clickSpot === "random" && r.w > 0 && r.h > 0) {
    spot = {
      x: r.x - r.w / 2 + r.w * rand(rnd, p.clickSpotRange),
      y: r.y - r.h / 2 + r.h * rand(rnd, p.clickSpotRange),
    };
  }

  const clicked = await humanClick(page, spot, p);
  if (!clicked.ok) return { ...clicked, before: res };
  return { ok: true, code: "ok", before: res, point: clicked.point };
}

/* ---------------- 动作间隔 ---------------- */

/** 对数正态采样：中位数可控、右偏长尾，落在区间外就重抽（硬夹会在边界堆积，反而更像机器） */
function sampleDelay(rnd, p) {
  let ms = p.delayMedianMs * Math.exp(p.delaySigma * gauss(rnd));
  for (let i = 0; i < 8 && (ms < p.delayMinMs || ms > p.delayMaxMs); i += 1) {
    ms = p.delayMedianMs * Math.exp(p.delaySigma * gauss(rnd));
  }
  ms = clamp(ms, p.delayMinMs, p.delayMaxMs);

  // 长尾：偶发一次"走神"，间隔拉长到 3–5 分钟
  if (rnd() < p.delayTailChance) {
    ms = Math.min(ms * rand(rnd, p.delayTailFactor), p.delayTailCapMs);
  }
  return Math.round(ms);
}

/**
 * 拟人动作间隔：等待一段对数正态分布的时长，返回实际毫秒数。
 * 传 { noWait: true } 只采样不等待（测试/预算计算用）。
 */
export async function humanDelay(profile, opts = {}) {
  const p = mergeProfile(profile);
  const ms = sampleDelay(randOf(p), p);
  if (!opts.noWait) await sleep(ms);
  return ms;
}
