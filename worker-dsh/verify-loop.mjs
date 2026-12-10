/* 链路验证：中台任务参数 → 插件 → ego → 上架脚本 → 上报
 *
 *   node worker-dsh/verify-loop.mjs
 *
 * 用真实 ego、真实平台、真实插件脚本；dryRun 打开，只填表不提交。
 * center 用记录器代替（真中台由 runner 负责调 beacon_complete），
 * 把插件每一步上报打印出来，用来确认链路和数据形状都没问题。
 *
 * 要换成真岗位，改下面的 job 常量即可。
 */
const plugin = `${process.env.HOME}/.dsh/profiles/desktop/node_modules/@beacon/dsh-plugin`;
const { runPosting } = await import(`file://${plugin}/posting.js`);
const fs = await import("node:fs/promises");

const calls = [];
const recorded = (name) => async (...args) => { calls.push({ name, args }); };

const center = {
  step: async (task, body) => calls.push({ name: "step", step_id: body.step_id, status: body.status, summary: body.summary }),
  progress: async (task, count) => calls.push({ name: "progress", completed_count: count }),
  artifact: async (task, stepId, bytes) => { calls.push({ name: "artifact", step_id: stepId, bytes: bytes.length }); return "art_verify"; },
  complete: async (task, result) => calls.push({ name: "complete", result }),
};

const job = {
  id: "VERIFY-01",
  title: "AI算法工程师",
  company: "深信服科技股份有限公司",
  companyKeyword: "深信服",
  categorySearch: "算法",
  categoryTitle: "算法工程师",
  province: "广东", city: "深圳", cityLabel: "全深圳",
  salaryMin: "40k", salaryMax: "50k", salaryMonths: "12个月",
  yearsMode: "custom", yearsMin: "1", yearsMax: "3",
  edu: "本科",
  desc: "工作职责\n1、负责模型训练相关工作，如微调、强化学习、性能优化等。\n任职要求\n1、计算机、数学、人工智能等相关专业毕业。",
};

const task = {
  id: "task_verify", client_id: "cli_verify", claim_id: "evt_verify",
  task_type_id: "liepin_job_post", task_type_version: 1, attempt: 1,
  params: { job, batch: { journal: "/Users/infinity/Desktop/work/4-AI/猎聘操作/data/runs/verify.jsonl",
    runKey: "0a1cb07a-a1f0-4e21-b1bd-8f4383c8c77a", total: 1 } },
  definition: { instructions: "" },
  account: null, site: { id: "liepin", notes: "" },
  lease_expires_at: new Date(Date.now() + 600000).toISOString(),
};

const config = {
  workspace: "/Users/infinity/Desktop/work/4-AI/猎聘操作",
  stateDir: "/tmp/beacon-state", queueFile: "/tmp/beacon-state/queue.json", batchFile: "/tmp/beacon-state/batch.json",
  command: `${process.env.HOME}/.local/bin/ego-browser`,
  submit: true, dryRun: true, timeoutMs: 300000, pollMs: 500,
};

await fs.rm("/Users/infinity/Desktop/work/4-AI/猎聘操作/data/runs/verify.jsonl", { force: true });
const started = Date.now();
const completion = await runPosting({ task, center, signal: new AbortController().signal }, config);
console.log("耗时:", ((Date.now() - started) / 1000).toFixed(1) + "s");
console.log("结论:", JSON.stringify(completion, null, 1).slice(0, 900));
console.log("\n上报序列:");
for (const call of calls) {
  if (call.name === "step") console.log(`  step ${call.status.padEnd(9)} ${call.step_id.padEnd(16)} ${call.summary || ""}`);
  else if (call.name === "progress") console.log(`  progress ${call.completed_count}`);
  else if (call.name === "artifact") console.log(`  artifact ${call.step_id} (${call.bytes} bytes)`);
  else if (call.name === "complete") console.log(`  complete ${JSON.stringify(call.result).slice(0, 300)}`);
}
