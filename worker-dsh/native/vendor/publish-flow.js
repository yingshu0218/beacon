/* 一个岗位上架：全部由 ops 词汇表编排，脚本里不出现任何裸 ego 动作
 *
 * 与旧版 publish-job.js 的区别：
 *   - 每个动作都经 ops（真实鼠标/键盘 + 回读 + 拟人停顿）
 *   - 表单严格自上而下：代招企业 → 职位名 → 类别 → 城市 → 薪资 → 年限 → 学历 → 描述 → 协议 → 提交
 *   - dryRun 默认开启；只有显式 dryRun:false 才点发布
 *
 * 输入：<workspace>/data/tasks/publish.json  { dryRun, queueFile, index }
 * 输出：<workspace>/data/runs/flow-last.json + data/runs/shots/*.png
 */
import fs from "node:fs/promises";

const ROOT = "__BEACON_WORKSPACE__";
const SCRIPTS = "__BEACON_SCRIPTS_URL__";
const ops = await import(`${SCRIPTS}/ops.js`);

const HOME = "https://h.liepin.com/";
const LIST_RE = /job\/showlistpage/;
const FORM_RE = /job\/showaddpage/;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

/* 岗位由插件在渲染时注入（任务参数 → 脚本），脚本不依赖工作区的输入文件。
 * 只有本地单跑排障时才退回读 data/tasks/publish.json。 */
const injectedSpec = __BEACON_SPEC__;
const spec = injectedSpec
  ?? JSON.parse(await fs.readFile(`${ROOT}/data/tasks/publish.json`, "utf8"));
const dryRun = spec.dryRun !== false;

let cfg = spec.job ?? null;
if (!cfg) {
  const queueFile = String(spec.queueFile || "").startsWith("/") ? spec.queueFile : `${ROOT}/${spec.queueFile}`;
  const queue = JSON.parse(await fs.readFile(queueFile, "utf8"));
  cfg = queue.jobs[Number(spec.index ?? 0)];
}
if (!cfg) throw new Error("没有拿到要发布的岗位（spec.job 与队列都为空）");

/* Beacon 上报：只有真发（dryRun=false）且带了批次信息时才写 journal，
 * 插件的 posting 模块靠这些事件推进步骤。 */
const beacon = spec.beacon && !dryRun
  ? await (async () => {
      const { openPostingReporter } = await import(`${SCRIPTS}/events.mjs`);
      return openPostingReporter(spec.beacon);
    })()
  : null;
if (beacon && !beacon.resumed) await beacon.emit("preparing");

const steps = [];
const startedAt = Date.now();
const shotDir = `${ROOT}/data/runs/shots`;
await fs.mkdir(shotDir, { recursive: true });

async function step(name, run) {
  const at = Date.now();
  try {
    const value = await run();
    steps.push({ name, ok: true, ms: Date.now() - at, value });
    return value;
  } catch (error) {
    steps.push({ name, ok: false, ms: Date.now() - at, error: error.message, detail: error.detail ?? null });
    throw error;
  }
}

/* ---- 组合：下拉选一项 ---- */
async function pickOption(inputSelector, text, label) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await openSelectByInput(inputSelector);
    const option = await findOption(text);
    if (option) {
      ops.must(await ops.click(page, { x: option.x, y: option.y }, { label: `pick ${text}` }));
      await ops.pause(450);
      await ops.press(page, "Escape");
      await ops.pause(200);
      return text;
    }
    await ops.press(page, "Escape");
    await ops.pause(300);
  }
  throw new Error(`下拉里找不到选项：${label} / ${text}`);
}

/* ---- 组合：比较用的归一化 ----
 * 平台会对字符做规范化（连字符↔一字线、全角↔半角括号、空格），
 * 所以比对名称时先抹掉这些差异，只比可读内容。 */
function normText(value) {
  return String(value ?? "")
    .replace(/[\s\u3000]/g, "")
    .replace(/[（）()【】\[\]{}<>《》]/g, "")
    .replace(/[·•・.。,，、;；:：'"'"'""\-—–－_/\\|]/g, "")
    .toLowerCase();
}

/** 0-1 相似度：先看包含关系，再看二元组重合 */
function similarity(a, b) {
  const x = normText(a);
  const y = normText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.9;
  const grams = s => { const out = new Set(); for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2)); return out; };
  const ga = grams(x);
  const gb = grams(y);
  if (!ga.size || !gb.size) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.max(ga.size, gb.size);
}

/** 从职位名推类目搜索词：去掉通用后缀，再从前往后取二元组 */
function categoryKeywords(title, provided) {
  const generic = /(专家|资深|高级|中级|初级|工程师|主管|经理|总监|专员|主任|负责人|架构师|设计师|分析师|顾问|助理)$/;
  const base = String(title || "").replace(generic, "").replace(generic, "");
  const windows = [];
  for (let i = 0; i + 2 <= base.length; i += 1) windows.push(base.slice(i, i + 2));
  return [...new Set([provided, base, ...windows].filter(Boolean))];
}

/* ---- 组合：平台薪资档位 ----
 * 实测档位：1k–30k 每 1k、35k–100k 每 5k、110k–500k 每 10k。
 * 下拉不支持输入过滤，只能滚，所以先算出最近档位再定位，避免反复滚动。 */
const SALARY_BUCKETS = (() => {
  const list = [];
  for (let k = 1; k <= 30; k += 1) list.push(k);
  for (let k = 35; k <= 100; k += 5) list.push(k);
  for (let k = 110; k <= 500; k += 10) list.push(k);
  return list;
})();

/** 就近取档：返回 { text, diff }，差值相同时取较小的 */
function nearestBucket(value) {
  const want = Number(String(value ?? "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(want) || !want) return null;
  let best = null;
  for (const k of SALARY_BUCKETS) {
    const diff = Math.abs(k - want);
    if (!best || diff < best.diff || (diff === best.diff && k < best.k)) best = { k, diff };
  }
  return best ? { text: `${best.k}k`, diff: best.diff, want } : null;
}

/* ---- 组合：点开某个 ant-select（按输入框反查它的包裹层） ---- */
async function openSelectByInput(inputSelector) {
  const index = await ops.evaluate(page, sel => {
    const within = document.querySelector(sel);
    const box = within?.closest(".ant-select-selector");
    return box ? [...document.querySelectorAll(".ant-select-selector")].indexOf(box) : -1;
  }, inputSelector).then(r => r.value);
  if (index < 0) throw new Error("选择器没找到：" + inputSelector);
  ops.must(await ops.click(page, { css: ".ant-select-selector", index }, { label: "open " + inputSelector }));
  await ops.pause(650);
}

/* ---- 组合：在虚拟列表里找选项 ----
 * ant-select 的下拉是虚拟列表，靠后的选项要滚动才会渲染，所以找不到就滚一段再看。 */
const DROPDOWN = ".ant-select-dropdown:not(.ant-select-dropdown-hidden)";
async function findOption(text, { maxScrolls = 12, deltaY = 300 } = {}) {
  for (let i = 0; i < maxScrolls; i += 1) {
    const hit = await ops.locate(page, { css: `${DROPDOWN} .ant-select-item-option`, text });
    if (hit.ok && hit.visible && !hit.covered) return hit;
    const holder = await ops.locate(page, { css: `${DROPDOWN} .rc-virtual-list-holder` });
    if (!holder.ok) return null;
    await ops.scroll(page, { at: { x: holder.x, y: holder.y }, by: 120 }, { steps: 1, deltaY });
    await ops.pause(220);
  }
  return null;
}

/* ---- 组合：读某个表单项当前显示值 ----
 * 平台的选中值有时候挂在 .ant-select-selection-item，有时候直接渲染成文本，
 * 所以统一读整个表单项的文本，再做包含判断。 */
async function readField(label) {
  const result = await ops.read(page, { css: ".ant-form-item", text: label }, { what: "text" });
  if (!result.ok) return "";
  return String(result.value).replace(/\s+/g, " ").trim();
}
function expectField(label, value, actual) {
  if (!String(actual).includes(value)) {
    throw new Error(`${label} 回读不符：期望包含「${value}」，实际「${String(actual).slice(0, 120)}」`);
  }
  return actual;
}

const task = await ops.openSpace("Beacon 上架 " + stamp, { profileId: spec.profile || "Default" });
const page = (await task.task.page("p1"));
const result = { ok: false, code: "FAILED", id: cfg.id, title: cfg.title, dryRun, steps, readback: {} };
let submitAttempted = false;

try {
  /* 1) 首页 → 职位 → 发职位 */
  await step("open.form", async () => {
    ops.must(await ops.open(page, HOME));
    ops.must(await ops.click(page, { css: "a", text: "职位" }, { label: "首页-职位" }));
    ops.must(await ops.waitFor(page, LIST_RE));
    ops.must(await ops.click(page, { text: "发职位" }, { label: "职位-发职位" }));
    ops.must(await ops.waitFor(page, FORM_RE));
    ops.must(await ops.waitFor(page, { css: "#hjobTitle" }));
    const url = await page.url();
    if (!FORM_RE.test(url)) {
      // 被拦截时通常停在验证页而不是发布页
      const body = await ops.read(page, { css: "body" }, { what: "text" });
      if (/验证码|安全验证|行为异常|暂时禁止/.test(String(body.value || ""))) {
        const blocked = new Error("页面出现安全验证");
        blocked.blocked = true;
        throw blocked;
      }
      throw new Error("没进发布页：" + url);
    }
    return url;
  });

  await beacon?.emit("publishing");

  /* 2) 代招企业（自上而下第一步） */
  result.readback.company = await step("customer.pick", async () => {
    /* 企业名以平台为准：JD 里的「一汽-大众」和平台存的「一汽—大众」不是一个字符，
     * 所以先按关键词搜，再按归一化后的相似度挑最接近的那个，只有确实没有才新建。 */
    const options = async () => ops.evaluate(page, () => [...document.querySelectorAll(
      ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option")]
      .map(el => { const r = el.getBoundingClientRect();
        return { text: el.innerText.replace(/\s+/g, " ").trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 }; })
      .filter(o => o.x > 0 && o.y > 0)).then(r => r.value || []);

    ops.must(await ops.click(page, "#customerId"));
    await ops.pause(500);
    ops.must(await ops.type(page, "#customerId", cfg.companyKeyword || cfg.company));
    await ops.pause(1200);

    let list = await options();
    // 关键词搜不到就再放宽一次：用企业名前几个字
    if (!list.length) {
      ops.must(await ops.type(page, "#customerId", cfg.company.slice(0, 2)));
      await ops.pause(1200);
      list = await options();
    }

    const scored = list
      .map(item => ({ ...item, score: similarity(item.text, cfg.company) }))
      .sort((a, b) => b.score - a.score);
    const best = scored[0];

    if (best && best.score >= 0.6) {
      ops.must(await ops.click(page, { x: best.x, y: best.y }, { label: "选平台企业" }));
      await ops.pause(500);
      result.companyMode = best.score === 1 ? "exact" : "fuzzy";
      result.companyPicked = best.text;
      result.companyScore = Number(best.score.toFixed(2));
    } else {
      // 平台确实没有这家企业：新建，对外展示名称保持平台默认
      await ops.press(page, "Escape");
      await ops.pause(400);
      ops.must(await ops.click(page, { text: "+新增代招企业" }, { label: "打开新增企业" }));
      await ops.pause(900);
      ops.must(await ops.type(page, { css: ".ant-modal input", index: 0 }, cfg.company, { label: "企业名称" }));
      ops.must(await ops.click(page, { css: ".ant-modal button", text: "确认" }, { label: "确认新增" }));
      await ops.pause(1500);
      result.companyMode = "created";
      result.companyPicked = cfg.company;
    }

    const shown = await ops.read(page, "#customerId", { what: "value" });
    const value = String(shown.value || "");
    // 回读同样按归一化比对，不再要求字符全等
    if (similarity(value, cfg.company) < 0.6 && similarity(value, result.companyPicked) < 0.6) {
      throw new Error("代招企业回读不符：" + JSON.stringify(value));
    }
    return value;
  });

  /* 3) 职位名称 */
  result.readback.title = await step("title.fill", async () => {
    ops.must(await ops.type(page, "#hjobTitle", cfg.title));
    ops.must(await ops.press(page, "Tab"));
    return (await ops.read(page, "#hjobTitle", { what: "value" })).value;
  });

  /* 4) 职位类别 */
  result.readback.category = await step("category.pick", async () => {
    /* 类目名 JD 里没有，平台上的叫法也对不齐。策略：
     *   1. 先按给定名精确找；
     *   2. 找不到就用关键词搜，优先取名字里带「经理」的，其次「主管」；
     *   3. 关键词还不命中，就把职位名拆成二元组逐个试。
     * 每一步都记录实际选中的平台类目，便于事后核对。 */
    const listOptions = () => ops.evaluate(page, () => [...document.querySelectorAll(".jobs-wrap li")]
      .map(el => { const title = el.querySelector(".list-title")?.innerText.replace(/\s+/g, " ").trim() || "";
        const r = el.getBoundingClientRect();
        return title ? { text: title, x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })
      .filter(o => o && o.x > 0 && o.y > 0)).then(r => r.value || []);

    async function search(keyword) {
      ops.must(await ops.click(page, { css: "input.search-component-input" }));
      await ops.pause(600);
      ops.must(await ops.type(page, { css: "input.search-component-input" }, keyword));
      await ops.pause(1200);
      return listOptions();
    }

    const keywords = categoryKeywords(cfg.title, cfg.categorySearch);
    const tried = [];
    for (const keyword of keywords) {
      const list = await search(keyword);
      if (!list.length) { tried.push(`${keyword}: 无结果`); continue; }

      const want = cfg.categoryTitle || cfg.title;
      const rank = o => similarity(o.text, want) + (/经理/.test(o.text) ? 0.3 : /主管/.test(o.text) ? 0.2 : 0);
      const exact = list.find(o => normText(o.text) === normText(cfg.categoryTitle));
      const preferred = [...list]
        .filter(o => /经理|主管/.test(o.text))
        .sort((a, b) => rank(b) - rank(a))[0];
      const chosen = exact || preferred || [...list].sort((a, b) => rank(b) - rank(a))[0];
      tried.push(`${keyword} → ${chosen.text}${exact ? "(精确)" : /经理/.test(chosen.text) ? "(经理)" : /主管/.test(chosen.text) ? "(主管)" : "(首项)"}`);

      ops.must(await ops.click(page, { x: chosen.x, y: chosen.y }, { label: "选类目" }));
      await ops.pause(600);
      await ops.press(page, "Escape");
      await ops.pause(400);
      // 平台会弹「根据名称推荐你选择以下职类」，它会挡住下面的控件，先点空白处收掉
      await ops.click(page, { x: 700, y: 200 }, { label: "收推荐浮层" }).catch(() => {});
      await ops.pause(300);
      const picked = await readField("职位类别");
      if (normText(picked).includes(normText(chosen.text))) {
        result.categoryPicked = chosen.text;
        result.categoryKeyword = keyword;
        result.categoryTried = tried;
        return picked;
      }
      tried.push(`${keyword}: 选中后回读不符`);
    }
    result.categoryTried = tried;
    throw new Error("类目一个都没选上：" + tried.join(" | "));
  });

  /* 5) 工作城市 */
  result.readback.city = await step("city.pick", async () => {
    // 城市是 ant-select，点开后是省份菜单，再选「全<市>」
    await ops.press(page, "Escape");
    await ops.pause(300);
    ops.must(await ops.click(page, { css: ".antd-lp-city .ant-select-selector" }, { label: "打开城市" }));
    await ops.pause(1100);
    ops.must(await ops.click(page, { css: "[role=menuitem]", text: cfg.province }, { label: "选省份" }));
    await ops.pause(1100);
    const all = await ops.locate(page, { text: cfg.cityLabel });
    if (!all.ok) {
      ops.must(await ops.click(page, { text: cfg.city }, { label: "展开城市" }));
      await ops.pause(900);
    }
    ops.must(await ops.click(page, { text: cfg.cityLabel }, { label: "选全市" }));
    await ops.pause(900);
    return expectField("工作城市", cfg.city, await readField("工作城市"));
  });

  /* 6) 薪资：下限 → 上限 → 月数（三个 ant-select，逐个点开、选值、回读） */
  result.readback.salary = await step("salary.pick", async () => {
    /* 薪资档位是平台定的：30k 以下 1k 一档，30k 以上 5k 一档。
     * 中台已经对齐过一次，执行器这里再兜一次底——实在没有选中值就取最近的档位。 */
    const targets = [
      { value: cfg.salaryMin, label: "下限" },
      { value: cfg.salaryMax, label: "上限" },
      { value: cfg.salaryMonths, label: "月数" },
    ];
    const picked = [];
    for (let i = 0; i < targets.length; i += 1) {
      const index = await ops.evaluate(page, ([label, nth]) => {
        const item = [...document.querySelectorAll(".ant-form-item")].find(x => x.innerText.includes(label));
        const box = item?.querySelectorAll(".ant-select-selector")?.[nth];
        return box ? [...document.querySelectorAll(".ant-select-selector")].indexOf(box) : -1;
      }, ["职位薪资", i]).then(r => r.value);
      if (index < 0) throw new Error("薪资第 " + i + " 个选择器没找到");
      ops.must(await ops.click(page, { css: ".ant-select-selector", index }, { label: "打开薪资" + targets[i].label }));
      await ops.pause(800);

      /* k 档位先就近换算成平台真实存在的值，再去下拉里定位；
       * 月数不是 k 档（如「12个月」），保持原值。 */
      let wanted = targets[i].value;
      const bucket = /个月/.test(String(targets[i].value)) ? null : nearestBucket(targets[i].value);
      if (bucket) {
        wanted = bucket.text;
        if (bucket.diff > 0) {
          result.salaryAdjusted = [...(result.salaryAdjusted || []),
            `${targets[i].value} → ${bucket.text}（就近，差 ${bucket.diff}k）`];
        }
      }

      const option = await findOption(wanted, { maxScrolls: 20, deltaY: 500 });
      if (!option) throw new Error(`薪资选项缺失：${targets[i].value}`);
      ops.must(await ops.click(page, { x: option.x, y: option.y }, { label: "选薪资" + wanted }));
      await ops.pause(600);
      picked.push(wanted);
    }
    result.salaryPicked = picked;
    return readField("职位薪资");
  });

  /* 7) 工作年限 */
  result.readback.years = await step("years.pick", async () => {
    await ops.press(page, "Escape");
    await ops.pause(300);
    await pickOption("#workYear", cfg.yearsMode === "range" ? "10年以上" : "自定义", "年限模式");
    if (cfg.yearsMode !== "range") {
      await pickOption("#minSelect", cfg.yearsMin + "年", "年限下限");
      await pickOption("#maxSelect", cfg.yearsMax, "年限上限");
    }
    return expectField("工作年限", cfg.yearsMin + "年", await readField("工作年限"));
  });

  /* 8) 学历 */
  result.readback.edu = await step("edu.pick", async () => {
    await ops.press(page, "Escape");
    await ops.pause(300);
    await pickOption("#eduLevelCode", cfg.edu, "学历");
    return expectField("学历要求", cfg.edu, await readField("学历要求"));
  });

  /* 9) 职位描述 */
  result.readback.desc = await step("desc.fill", async () => {
    ops.must(await ops.type(page, "#detailDuty", cfg.desc, { mode: "insert" }));
    const read = await ops.read(page, "#detailDuty", { what: "value" });
    if (String(read.value || "").length !== cfg.desc.length) {
      throw new Error(`描述回读长度不符：${String(read.value || "").length} != ${cfg.desc.length}`);
    }
    return read.value.length;
  });

  await ops.pause([600, 1200]);
  await step("shot.pre", async () => ops.screenshot(page, `${shotDir}/${cfg.id}-pre-${stamp}.png`, { fullPage: true }));

  /* 10) 协议 */
  result.readback.agreement = await step("agreement.check", async () => {
    ops.must(await ops.scroll(page, { to: "bottom" }));
    // 勾选框本身很小，且外层 label 里的协议链接会偷点击，所以点 .ant-checkbox 中心
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const spot = await ops.evaluate(page, () => {
        const input = document.querySelector("#agreement");
        const box = input?.closest(".ant-checkbox") ?? input;
        if (!box) return null;
        box.scrollIntoView({ block: "center" });
        const r = box.getBoundingClientRect();
        return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }).then(r => r.value);
      if (!spot) throw new Error("找不到协议勾选框");
      ops.must(await ops.click(page, spot, { label: "协议复选框" }));
      await ops.pause(500);
      if ((await ops.read(page, "#agreement", { what: "checked" })).value === true) return true;
      const on = await ops.evaluate(page, () => document.querySelector("#agreement")?.checked === true);
      if (on.value === true) return true;
    }
    throw new Error("协议未勾上");
  });

  if (dryRun) {
    result.ok = true;
    result.code = "DRY_RUN_OK";
  } else {
    await step("submit", async () => {
      await beacon?.markSubmit();
      await beacon?.emit("confirming");
      submitAttempted = true;
      ops.must(await ops.click(page, { css: "button", text: "发布职位" }, { label: "发布" }));
      await ops.waitFor(page, 3000);
      const text = await ops.read(page, { css: "body" }, { what: "text" });
      if (!/已提交|提交成功/.test(String(text.value || ""))) {
        const uncertain = new Error("点击发布后没有看到明确的提交提示");
        uncertain.toast = true;
        throw uncertain;
      }
      return true;
    });
    result.ok = true;
    result.code = "SUBMITTED";
    await beacon?.emit("posted");
  }
  await step("shot.post", async () => ops.screenshot(page, `${shotDir}/${cfg.id}-post-${stamp}.png`, { fullPage: true }));
} catch (error) {
  result.code = error.blocked ? "BLOCKED"
    : error.toast ? "SUBMIT_UNCERTAIN"
    : error.code === "op" ? "OP_FAILED" : "FAILED";
  result.error = error.message;
  if (error.toast) result.toast = true;
  await beacon?.emit(error.blocked ? "risk_control" : submitAttempted ? "waiting_human" : "failed").catch(() => {});
  await ops.screenshot(page, `${shotDir}/${cfg.id}-fail-${stamp}.png`, { fullPage: true }).catch(() => {});
} finally {
  await ops.closeSpace(task.task).catch(() => {});
}

result.durationMs = Date.now() - startedAt;
/* 插件（posting.ts）按这个文件名与结构判断结果，字段不能随意改 */
const shots = {
  pre: (steps.find(s => s.name === "shot.pre")?.value?.path) || null,
  post: (steps.find(s => s.name === "shot.post")?.value?.path) || null,
};
const last = {
  ok: result.ok === true,
  code: result.code,
  at: new Date().toISOString(),
  durationMs: result.durationMs,
  cfg: { id: cfg.id, title: cfg.title },
  result: {
    cfg: { id: cfg.id, title: cfg.title },
    screenshots: shots,
    ...(result.toast ? { toast: true } : {}),
    readback: result.readback,
  },
  steps: result.steps,
  /* 判断过程单独留在顶层，面板直接展示：企业怎么匹配、类目怎么选、薪资怎么对齐 */
  companyMode: result.companyMode ?? null,
  companyPicked: result.companyPicked ?? null,
  companyScore: result.companyScore ?? null,
  categoryPicked: result.categoryPicked ?? null,
  categoryKeyword: result.categoryKeyword ?? null,
  categoryTried: result.categoryTried ?? [],
  salaryPicked: result.salaryPicked ?? [],
  salaryAdjusted: result.salaryAdjusted ?? [],
  ...(result.error ? { error: result.error } : {}),
};
await fs.mkdir(`${ROOT}/data/runs`, { recursive: true });
await fs.writeFile(`${ROOT}/data/runs/publish-last.json`, JSON.stringify(last, null, 2), "utf8");
await fs.writeFile(`${ROOT}/data/runs/flow-last.json`, JSON.stringify(result, null, 2), "utf8");
await fs.appendFile(`${ROOT}/data/runs/index.jsonl`, JSON.stringify({
  kind: "flow", id: cfg.id, title: cfg.title, code: result.code, ok: result.ok,
  durationMs: result.durationMs, dryRun, at: new Date().toISOString(),
}) + "\n", "utf8");
if (beacon) {
  await beacon.emit(result.ok ? (spec.beacon.position < spec.beacon.total ? "next" : "finished") : "finished").catch(() => {});
  await beacon.close().catch(() => {});
}
console.log(JSON.stringify(result, null, 1));