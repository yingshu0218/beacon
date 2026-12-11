import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Claim, Completion, StepUpdate } from '../task-center/model.ts';
import { ModuleRegistry } from '../worker-dsh/native/registry.ts';
import type { Browser, NativeCenter } from '../worker-dsh/native/runner.ts';
import {
  createPostingModule, nextPostingPosition, readPostingBatch, readPostingConfig, readPostingEvents, runPosting,
  type PostingConfig, type PostingEvent,
} from '../worker-dsh/native/posting.ts';

const runKey = '0a1cb07a-a1f0-4e21-b1bd-8f4383c8c77a';
const workspaceRun = (dir: string) => join(dir, 'data', 'runs', 'publish-last.json');

const fakeEgo = `#!/usr/bin/env node
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync('data/fake.json', 'utf8'));
let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
const line = stdin.split('\\n').find((row) => row.startsWith('const injectedSpec = '));
if (!line) { process.exit(3); }
const spec = JSON.parse(line.replace('const injectedSpec = ', '').replace(/;\\s*$/, ''));
const journal = spec.beacon.journal;
const rows = fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').split('\\n').filter(Boolean) : [];
let seq = rows.length;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  for (const event of scenario.events || []) {
    seq += 1;
    fs.appendFileSync(journal, JSON.stringify({ seq, run_key: spec.beacon.runKey, position: spec.beacon.position,
      total: spec.beacon.total, event, occurred_at: new Date().toISOString() }) + '\\n');
    await sleep(scenario.delayMs ?? 5);
  }
  fs.writeFileSync('injected.json', JSON.stringify(spec));
  fs.writeFileSync('injected-script.js', stdin);
  if (scenario.result) {
    fs.mkdirSync('data/runs', { recursive: true });
    fs.writeFileSync('data/runs/publish-last.json', JSON.stringify(scenario.result));
  }
})();
});
`;

interface Fixture {
  workspace: string;
  command: string;
  queueFile: string;
  batchFile: string;
  journal: string;
}

/** A workspace with the script the module spawns, a queue, a batch and a scripted fake Ego. */
async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<Fixture> {
  const workspace = await mkdtemp(join(tmpdir(), 'beacon-posting-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, 'runner'), { recursive: true });
  await mkdir(join(workspace, 'data', 'tasks'), { recursive: true });
  await writeFile(join(workspace, 'runner', 'publish-flow.js'), '// script under test runs in the fake Ego\n');
  const command = join(workspace, 'fake-ego');
  await writeFile(command, fakeEgo, { mode: 0o700 });
  const queueFile = join(workspace, 'queue.json');
  const batchFile = join(workspace, 'batch.json');
  const journal = join(workspace, 'events.jsonl');
  await writeFile(queueFile, JSON.stringify({ jobs: Array.from({ length: 8 }, (_, index) =>
    ({ id: 'SF-0' + (index + 1), title: '岗位 ' + (index + 1) })) }));
  await writeFile(batchFile, JSON.stringify({ journal, runKey, total: 6, completedBefore: 4,
    positions: { 5: 4, 6: 5, 7: 6 } }));
  await writeFile(journal, [
    { seq: 1, run_key: runKey, position: 5, total: 6, event: 'publishing', occurred_at: '2026-12-08T13:55:51.618Z' },
    { seq: 2, run_key: runKey, position: 5, total: 6, event: 'confirming', occurred_at: '2026-12-08T13:57:18.982Z' },
    { seq: 3, run_key: runKey, position: 5, total: 6, event: 'posted', occurred_at: '2026-12-08T13:57:24.473Z' },
    { seq: 4, run_key: runKey, position: 5, total: 6, event: 'next', occurred_at: '2026-12-08T13:57:26.873Z' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  return { workspace, command, queueFile, batchFile, journal };
}

function config(f: Fixture, overrides: Partial<PostingConfig> = {}): PostingConfig {
  return { workspace: f.workspace, stateDir: f.workspace, queueFile: f.queueFile, batchFile: f.batchFile,
    command: f.command, submit: true, dryRun: false, timeoutMs: 60_000, pollMs: 5, ...overrides };
}

function claim(): Claim {
  return { id: 'task_post', client_id: 'cli_example', claim_id: 'evt_example', task_type_id: 'liepin_job_post',
    task_type_version: 1, attempt: 1, params: { goal: { target_count: 1 } }, account: null,
    site: { id: 'liepin', notes: '' }, lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    definition: { id: 'liepin_job_post', version: 1, domain: 'recruiting', site_id: 'liepin', executor_kind: 'dsh',
      instructions: '诚猎通岗位上架', input_schema: true, output_schema: true, executor_configured: true,
      completion_unit: '个岗位' } };
}

function harness() {
  const steps: string[] = [], progress: number[] = [], artifacts: string[] = [], completions: Completion[] = [];
  const center: NativeCenter = {
    async queueReady() { return true; },
    async claim() { return null; },
    async heartbeat() { return { lease_expires_at: new Date(Date.now() + 60_000).toISOString(), cancel_requested: false }; },
    async step(_task: Claim, update: StepUpdate) { steps.push(update.step_id + ':' + update.status); },
    async progress(_task: Claim, count: number) { progress.push(count); },
    async artifact() { artifacts.push('posted'); return 'art_test'; },
    async complete(_task: Claim, completion: Completion) { completions.push(completion); },
  };
  const browser = {} as Browser;
  const run = (task: Claim, posting: PostingConfig) =>
    runPosting({ task, center, browser, signal: new AbortController().signal, profiles: ['Default'] }, posting);
  return { center, browser, run, steps, progress, artifacts, completions };
}

async function scenario(f: Fixture, value: unknown) {
  await mkdir(join(f.workspace, 'data'), { recursive: true });
  await writeFile(join(f.workspace, 'data', 'fake.json'), JSON.stringify(value));
}

test('批次读取校验 journal、runKey、总数和岗位表', async t => {
  const f = await fixture(t);
  const batch = await readPostingBatch(f.batchFile);
  assert.equal(batch.total, 6);
  assert.deepEqual(batch.positions, { 5: 4, 6: 5, 7: 6 });
  await writeFile(f.batchFile, JSON.stringify({ journal: 'relative.jsonl', runKey, total: 6 }));
  await assert.rejects(() => readPostingBatch(f.batchFile), /journal/);
});

test('已确认岗位不再重复提交，选下一个未确认岗位', () => {
  const batch = { journal: '/tmp/x.jsonl', runKey, total: 6, completedBefore: 4,
    positions: { 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6 } as Record<number, number> };
  const rows: PostingEvent[] = [
    { seq: 1, runKey, position: 5, event: 'posted' },
    { seq: 2, runKey, position: 5, event: 'next' },
    { seq: 3, runKey: 'ffffffff-ffff-ffff-ffff-ffffffffffff', position: 6, event: 'posted' },
  ];
  assert.equal(nextPostingPosition(batch, rows), 6);
  assert.equal(nextPostingPosition(batch, [...rows, { seq: 4, runKey, position: 6, event: 'finished' }]), 7);
  // 2、3、4 是本批之前就已确认的岗位，映射存在也不能重发。
  assert.equal(nextPostingPosition({ ...batch, completedBefore: 0, positions: { 2: 1, 6: 5 } }, []), 2);
  assert.equal(nextPostingPosition(batch, [...rows, { seq: 4, runKey, position: 6, event: 'finished' },
    { seq: 5, runKey, position: 7, event: 'posted' }]), undefined);
});

test('输入默认落在插件状态目录，工作区只要求绝对路径', () => {
  const posting = readPostingConfig({ workspace: '/tmp/work', submit: true }, '/usr/local/bin/ego-browser');
  assert.ok(posting);
  // 待发岗位与批次由插件管理，不再默认放工作区
  assert.match(posting.stateDir, /\.dsh[\/\\]beacon[\/\\]posting$/);
  assert.equal(posting.batchFile, join(posting.stateDir, 'batch.json'));
  assert.equal(posting.queueFile, join(posting.stateDir, 'queue.json'));
  assert.equal(posting.submit, true);
  assert.throws(() => readPostingConfig({ workspace: 'relative' }, '/bin/ego'), /绝对路径/);
  assert.throws(() => readPostingConfig({ workspace: '/tmp/work', submit: 'yes' }, '/bin/ego'), /submit/);
});

test('未配置时只登记任务、不上报就绪', () => {
  const registry = new ModuleRegistry().register(createPostingModule());
  assert.deepEqual(registry.slots(), ['liepin_job_post@1']);
  assert.deepEqual(registry.supported({ defaultProfile: 'Default', accounts: [] }), [{ id: 'liepin_job_post', version: 1, ready: false }]);
});

test('确认配置和 Profile 后就绪', () => {
  const module = createPostingModule({ config: { workspace: '/tmp/work', stateDir: '/tmp/work', queueFile: '/tmp/work/q.json',
    batchFile: '/tmp/work/b.json', command: '/bin/ego', submit: true, dryRun: false, timeoutMs: 60_000, pollMs: 1_000 } });
  assert.equal(module.ready(1, { defaultProfile: 'Default', accounts: [] }), true);
  assert.equal(module.ready(1, { accounts: [] }), false);
  const unarmed = createPostingModule({ config: { workspace: '/tmp/work', stateDir: '/tmp/work', queueFile: '/tmp/work/q.json',
    batchFile: '/tmp/work/b.json', command: '/bin/ego', submit: false, dryRun: false, timeoutMs: 60_000, pollMs: 1_000 } });
  assert.equal(unarmed.ready(1, { defaultProfile: 'Default', accounts: [] }), false);
});

test('未显式放行提交时直接转人工，不启动浏览器', async t => {
  const f = await fixture(t);
  const h = harness();
  const completion = await h.run(claim(), config(f, { submit: false }));
  assert.deepEqual(completion, { outcome: 'waiting_human', wait_reason: 'POSTING_NOT_ARMED' });
  assert.deepEqual(h.steps, []);
});

test('批次全部确认时转人工，不写发布参数', async t => {
  const f = await fixture(t);
  const h = harness();
  await writeFile(f.journal, [5, 6, 7].map((position, index) => JSON.stringify({ seq: index + 1, run_key: runKey,
    position, total: 6, event: 'posted', occurred_at: '2026-12-08T13:57:24.473Z' })).join('\n') + '\n');
  const completion = await h.run(claim(), config(f));
  assert.deepEqual(completion, { outcome: 'waiting_human', wait_reason: 'BATCH_COMPLETE' });
  await assert.rejects(() => readFile(join(f.workspace, 'injected.json'), 'utf8'), /ENOENT/);
  assert.deepEqual(h.steps, ['prepare_batch:running', 'prepare_batch:failed']);
  await assert.rejects(() => readFile(join(f.workspace, 'injected.json'), 'utf8'), /ENOENT/);
});

test('岗位提交成功时按脚本事件推进阶段、计 1 个岗位并上传回执', async t => {
  const f = await fixture(t);
  const h = harness();
  const shot = join(f.workspace, 'data', 'shot.png');
  await mkdir(join(f.workspace, 'data'), { recursive: true });
  await writeFile(shot, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await scenario(f, { events: ['preparing', 'publishing', 'confirming', 'posted'],
    result: { ok: true, code: 'OK', result: { cfg: { id: 'SF-06', title: '岗位 6' }, toast: '职位已提交',
      screenshots: { post: shot } } } });
  const completion = await h.run(claim(), config(f));
  const injected = JSON.parse(await readFile(join(f.workspace, 'injected.json'), 'utf8'));
  // 结论要能回到中台：岗位、每步耗时、平台回读值都随 result 上报
  assert.deepEqual(completion, { outcome: 'succeeded', result: { posted: true, position: 6, job_id: 'SF-06',
    job_title: '岗位 6', summary: '岗位 6｜已提交，等待平台审核', duration_ms: null, steps: [], readback: null,
    screenshot_artifact_id: 'art_test', completed_count: 1, completed_unit: '个岗位' } });
  assert.deepEqual(h.steps, ['prepare_batch:running', 'prepare_batch:completed', 'publish_job:running',
    'publish_job:completed', 'confirm_receipt:running', 'confirm_receipt:completed',
    'return_evidence:running', 'return_evidence:completed']);
  assert.deepEqual(h.progress, [1]);
  // 岗位随脚本注入，工作区不再产生 publish.json
  await assert.rejects(() => readFile(join(f.workspace, 'data', 'tasks', 'publish.json'), 'utf8'), /ENOENT/);
  assert.deepEqual(injected, { dryRun: false, job: { id: 'SF-06', title: '岗位 6' }, index: 5,
    source: 'local', beacon: { journal: f.journal, runKey, position: 6, total: 6 } });
});

test('风控事件立即停止并转人工', async t => {
  const f = await fixture(t);
  const h = harness();
  await scenario(f, { events: ['publishing', 'risk_control'], delayMs: 30,
    result: { ok: false, code: 'BLOCKED', result: { cfg: { id: 'SF-06' } } } });
  const completion = await h.run(claim(), config(f));
  assert.deepEqual(completion, { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' });
  assert.deepEqual(h.steps, ['prepare_batch:running', 'prepare_batch:completed', 'publish_job:running',
    'publish_job:waiting_human']);
});

test('脚本拒绝发布时回不可重试的失败', async t => {
  const f = await fixture(t);
  const h = harness();
  await scenario(f, { events: ['failed'], result: { ok: false, code: 'REFUSED', result: { cfg: { id: 'SF-06' } } } });
  const completion = await h.run(claim(), config(f));
  assert.deepEqual(completion, { outcome: 'failed', error: { code: 'REFUSED', message: '岗位信息未通过脱敏核对', retryable: false } });
});

test('脚本没有写出结果时不冒充成功', async t => {
  const f = await fixture(t);
  const h = harness();
  await scenario(f, { events: ['preparing'] });
  await mkdir(join(f.workspace, 'data', 'runs'), { recursive: true });
  await writeFile(workspaceRun(f.workspace), JSON.stringify({ ok: false, code: 'STALE' }));
  const completion = await h.run(claim(), config(f));
  assert.equal(completion.outcome, 'failed');
  assert.equal((completion as { error: { code: string } }).error.code, 'EXECUTOR_ERROR');
  assert.deepEqual(h.steps.slice(-1), ['publish_job:failed']);
});

test('事件文件按 run_key 过滤，其他批次的事件不算确认', async t => {
  const f = await fixture(t);
  await writeFile(f.journal, JSON.stringify({ seq: 1, run_key: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    position: 6, total: 6, event: 'posted', occurred_at: '2026-12-08T13:57:24.473Z' }) + '\n');
  const rows = await readPostingEvents(f.journal);
  const batch = await readPostingBatch(f.batchFile);
  assert.equal(nextPostingPosition(batch, rows), 5);
});
test('带中台脚本的领取执行中台源码，即使旧摘要与源码不同', async t => {
  const f = await fixture(t);
  const source = '/* center-script-marker */\nconst injectedSpec = __BEACON_SPEC__;\n';
  const sha256 = createHash('sha256').update(source.trimEnd()).digest('hex');
  const h = harness();
  h.center.script = async () => ({ source, sha256 });
  const task: Claim = { ...claim(), script: { name: 'liepin-publish-job', version: 1, platform: 'any',
    entry: 'publish-flow.js', sha256, api_version: 1 } };
  await scenario(f, { events: ['publishing', 'confirming', 'posted', 'next'],
    result: { ok: true, code: 'SUBMITTED', durationMs: 10, steps: [], result: { screenshots: {} } } });
  const outcome = await h.run(task, config(f));
  assert.equal(outcome.outcome, 'succeeded');
  const injected = await readFile(join(f.workspace, 'injected-script.js'), 'utf8');
  assert.match(injected, /center-script-marker/);
});
