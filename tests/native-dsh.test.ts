import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BeaconRunner, type NativeCenter, type Browser, type SessionDriver } from '../worker-dsh/native/runner.ts';
import { liepinModule, runLiepinCheck } from '../worker-dsh/native/liepin.ts';
import { ModuleRegistry } from '../worker-dsh/native/registry.ts';
import { EgoBrowser } from '../worker-dsh/native/ego.ts';
import { pluginVersion } from '../worker-dsh/native/mcp-client.ts';
import type { Claim, Completion, Definition } from '../task-center/model.ts';

const profile = 'example-profile';
const entry = 'https://lpt.liepin.com/';
const steps = ['open_profile', 'open_site', 'check_access', 'return_evidence'];
const registry = () => new ModuleRegistry().register(liepinModule);

test('DSH 安装包声明原生 Bundle，由 Bundle 插入插件条目', async () => {
  const root = new URL('../worker-dsh/native/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.ok(manifest.dsh?.bundle?.patch);
  const patch = await readFile(new URL(manifest.dsh.bundle.patch, root), 'utf8');
  assert.match(patch, /^- insert:\s*\n\s*- id: beacon-native\s*\n\s*name: ['"]@beacon\/dsh-plugin['"]/m);
  assert.ok(manifest.files.includes('cordis.patch.yml'));
});

test('Ego Browser 适配实际 CLI 写到 stderr 的结构化响应', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-ego-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, 'ego');
  await writeFile(command, '#!/bin/sh\ncase "$3" in *"await (async"*) exit 12;; esac\nprintf \'BEACON_RESULT ["example-profile"]\\n\' >&2\n', { mode: 0o700 });
  assert.deepEqual(await new EgoBrowser(command).profiles(new AbortController().signal), [profile]);
});

function task(version: 1 | 2 | 3 = 1): Claim {
  const base = { id: 'liepin_access_check', domain: 'recruiting', site_id: 'liepin', executor_kind: 'dsh',
    instructions: '猎聘通只读核对', input_schema: true, output_schema: true };
  const workflow = steps.map(id => ({ id, label: id, description: id }));
  const definition: Definition = version === 1
    ? { ...base, version, workflow }
    : { ...base, version, executor_configured: true, completion_unit: '次核对', ...(version === 2 ? { workflow } : {}) };
  return { id: 'task_example', client_id: 'cli_example', claim_id: 'evt_example', task_type_id: 'liepin_access_check', task_type_version: version,
    attempt: 1, definition,
    params: { ego_profile_id: profile, entry_url: entry }, account: null, site: { id: 'liepin', notes: '' },
    lease_expires_at: new Date(Date.now() + 10_000).toISOString() };
}

function mocks() {
  const calls: string[] = [], completions: Completion[] = [];
  const observation: { result: Awaited<ReturnType<Awaited<ReturnType<Browser['open']>>['observe']>> } = {
    result: { status: 'ready', page_url: entry, management_entry: '职位管理' },
  };
  const browser: Browser = {
    async profiles() { calls.push('profiles'); return [profile]; },
    async open(chosen) {
      calls.push('open:' + chosen);
      return {
        async navigate(url) { calls.push('navigate:' + url); },
        async observe() { calls.push('observe'); return observation.result; },
        async capture() { calls.push('capture'); return Buffer.from('fake image'); },
        async close() { calls.push('close'); },
      };
    },
  };
  const center: NativeCenter = {
    async queueReady() { return true; },
    async claim(mode) { calls.push('claim:' + mode); return task(); },
    async heartbeat() { calls.push('heartbeat'); return { lease_expires_at: new Date(Date.now() + 10_000).toISOString(), cancel_requested: false }; },
    async step(_task, step, _signal) { calls.push(step.step_id + ':' + step.status); },
    async progress(_task: Claim, count: number) { calls.push('count:' + count); },
    async artifact() { calls.push('upload'); return 'art_example'; },
    async complete(_task, completion) { completions.push(completion); },
  };
  const driver: SessionDriver = async (claimed, _module, execute, signal) => {
    calls.push('dsh:' + claimed.id);
    return execute(signal);
  };
  return { browser, center, driver, calls, completions, observation };
}

test('猎聘通只读核对在真实动作前后记录步骤，截图上传后回写原始结构', async () => {
  const { browser, center, calls } = mocks();
  const completion = await runLiepinCheck(task(), browser, center, new AbortController().signal);
  assert.deepEqual(completion, { outcome: 'succeeded', result: {
    logged_in: true, management_entry: '职位管理', page_url: entry, screenshot_artifact_id: 'art_example',
  } });
  assert.deepEqual(calls, ['open_profile:running', 'open:' + profile, 'open_profile:completed', 'open_site:running', 'navigate:' + entry,
    'open_site:completed', 'check_access:running', 'observe', 'check_access:completed', 'return_evidence:running',
    'capture', 'upload', 'return_evidence:completed', 'close']);
});

test('新版猎聘单使用本机配置并先上报核对量，再回传截图和最终结果', async () => {
  const { browser, center, calls } = mocks();
  const claimed = task();
  claimed.task_type_version = 2;
  claimed.definition = { ...claimed.definition, version: 2, executor_configured: true, completion_unit: '次核对' };
  claimed.params = {};
  const localEntry = 'https://h.liepin.com/job/showlistpage';
  const done = await runLiepinCheck(claimed, browser, center, new AbortController().signal, profile, [profile], localEntry);
  assert.equal(done.outcome, 'succeeded');
  assert.deepEqual(done, { outcome: 'succeeded', result: {
    logged_in: true, management_entry: '职位管理', page_url: entry, screenshot_artifact_id: 'art_example',
    completed_count: 1, completed_unit: '次核对',
  } });
  assert.ok(calls.includes('navigate:' + localEntry));
  assert.ok(calls.includes('open:' + profile));
  assert.deepEqual(calls.slice(calls.indexOf('observe'), calls.indexOf('capture')), [
    'observe', 'check_access:completed', 'count:1', 'return_evidence:running',
  ]);
});

test('验证码和登录失效都会在实际核对步骤转人工并停止后续动作', async () => {
  for (const reason of ['CAPTCHA', 'LOGIN_EXPIRED'] as const) {
    const { browser, center, calls, observation } = mocks();
    observation.result = { status: 'waiting_human', reason };
    assert.deepEqual(await runLiepinCheck(task(), browser, center, new AbortController().signal), {
      outcome: 'waiting_human', wait_reason: reason,
    });
    assert.deepEqual(calls.slice(-3), ['observe', 'check_access:waiting_human', 'close']);
    assert.ok(!calls.includes('capture'));
  }
});

test('已配置的不同 Profile 可并行，同一 Profile 在释放前不会再次发送给领取接口', async t => {
  const { browser, center } = mocks();
  browser.profiles = async () => ['profile-a', 'profile-b', 'profile-c'];
  const accounts = { one: { profile: 'profile-a' }, collision: { profile: 'profile-a' },
    two: { profile: 'profile-b' }, three: { profile: 'profile-c' } };
  const queue = Object.keys(accounts);
  const started = new Map<string, () => void>();
  const requests: string[][] = [];
  center.claim = async (_mode, _key, _signal, availability) => {
    const ids = availability?.available_account_ids ?? [];
    requests.push(ids);
    const index = queue.findIndex(key => ids.includes(key));
    if (index < 0) return null;
    const [key] = queue.splice(index, 1);
    return { ...task(2), id: 'task_' + key, claim_id: 'evt_' + key, project_id: 'prj_example', account: { id: key!, label: key! } };
  };
  const runner = new BeaconRunner(center, browser, async (run, _module, _execute, signal) => {
    await new Promise<void>(resolve => {
      started.set(run.id, resolve);
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { outcome: 'waiting_human', wait_reason: 'TEST' };
  }, registry(), { accountProfiles: accounts, maxConcurrency: null });
  t.after(() => runner.stop());
  for (const id of ['one', 'two', 'three']) assert.deepEqual(await runner.take('automatic'), { status: 'started', task_id: 'task_' + id });
  assert.equal((await runner.take('automatic')).status, 'busy');
  assert.deepEqual(requests[1], ['two', 'three']);
  await waitFor(() => started.has('task_one'));
  started.get('task_one')!();
  await waitFor(() => runner.activeCount === 2);
  assert.deepEqual(await runner.take('manual'), { status: 'started', task_id: 'task_collision' });
});

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 80; i++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail('执行状态超时');
}

test('猎聘 v3 在浏览器动作前提交插件的完整步骤清单', async () => {
  const { browser, center, calls } = mocks();
  const claimed = task();
  claimed.task_type_version = 3;
  const { workflow: _workflow, ...definition } = claimed.definition;
  claimed.definition = { ...definition, version: 3, executor_configured: true, completion_unit: '次核对' };
  claimed.params = { goal: { target_count: 1 } };
  const reports: string[][] = [];
  const record = center.step;
  center.step = async (value, step, signal) => {
    if (step.workflow) {
      assert.deepEqual(calls, []);
      assert.equal(step.step_id, step.workflow[0]?.id);
      reports.push(step.workflow.map(row => row.id));
    }
    return record(value, step, signal);
  };
  const completion = await runLiepinCheck(claimed, browser, center, new AbortController().signal, profile, [profile], entry);
  assert.equal(completion.outcome, 'succeeded');
  assert.deepEqual(reports, [['open_profile', 'open_site', 'check_access', 'return_evidence']]);
});

test('Ego 不在线时不领取，自动和手动共用一个设备槽，失锁立即停止且不回写', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  let online = false;
  browser.profiles = async () => online ? [profile] : [];
  const renewOnce = center.heartbeat;
  let heartbeats = 0;
  center.heartbeat = async (...args) => {
    if (++heartbeats === 1) return renewOnce(...args);
    throw Object.assign(new Error('lock lost'), { status: 409 });
  };
  let stopped = false;
  const runner = new BeaconRunner(center, browser, async (claimed, _module, execute, signal) => {
    await driver(claimed, _module, async () => {
      await delay(5000, undefined, { signal }).catch(() => { stopped = true; });
      signal.throwIfAborted();
      return execute(signal);
    }, signal);
    assert.fail('失锁后仍完成了 DSH 执行');
  }, registry(), { heartbeatMs: 20 });
  assert.equal((await runner.take('manual')).status, 'browser_offline');
  assert.ok(!calls.some(call => call.startsWith('claim:')));
  online = true;
  const [wake, manual] = await Promise.all([runner.take('automatic'), runner.take('manual')]);
  assert.deepEqual(wake, { status: 'started', task_id: 'task_example' });
  assert.equal(manual.status, 'busy');
  await runner.idle();
  assert.equal(stopped, true);
  assert.deepEqual(completions, []);
  assert.deepEqual(calls, ['claim:automatic', 'heartbeat', 'dsh:task_example']);
  await runner.stop();
});

test('非项目执行单按领取账号选本机 Profile，入口也用该账号的配置', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  const accountEntry = 'https://h.liepin.com/job/showlistpage';
  browser.profiles = async () => ['profile-mapped'];
  center.claim = async () => ({ ...task(2), account: { id: 'acc_example', label: '示例账号' } });
  const runner = new BeaconRunner(center, browser, driver, registry(), {
    taskProfile: () => 'profile-other', defaultProfile: 'profile-default', accountProfiles: { acc_example: { profile: 'profile-mapped', entry: accountEntry } },
  });
  assert.deepEqual(await runner.take('manual'), { status: 'started', task_id: 'task_example' });
  await runner.idle();
  assert.ok(calls.includes('open:profile-mapped'));
  assert.ok(!calls.includes('open:profile-default'));
  assert.ok(calls.includes('navigate:' + accountEntry));
  assert.equal(completions.length, 1);
  assert.equal(completions[0]!.outcome, 'succeeded');
  await runner.stop();
});

test('领取带账号但本机没有绑定时转人工，不启动浏览器', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  center.claim = async () => ({ ...task(2), account: { id: 'acc_missing', label: '未绑定' } });
  const runner = new BeaconRunner(center, browser, driver, registry(), { defaultProfile: 'profile-default', accountProfiles: {} });
  assert.deepEqual(await runner.take('manual'), { status: 'started', task_id: 'task_example' });
  await runner.idle();
  assert.deepEqual(completions, [{ outcome: 'waiting_human', wait_reason: 'BROWSER_UNAVAILABLE' }]);
  assert.ok(!calls.some(call => call.startsWith('open:')));
  assert.ok(!calls.includes('observe'));
  await runner.stop();
});

test('v1 历史执行单不占 Profile 槽位，因此与其他并发领取互斥', async () => {
  const { browser, center } = mocks();
  browser.profiles = async () => ['profile-a', 'profile-b'];
  const queue = [task(), { ...task(2), id: 'task_two', claim_id: 'evt_two', account: { id: 'acc_two', label: '二' } }];
  center.claim = async () => queue.shift() ?? null;
  let started = false;
  const runner = new BeaconRunner(center, browser, async (_run, _module, _execute, signal) => {
    started = true;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { outcome: 'waiting_human', wait_reason: 'TEST' };
  }, registry(), { accountProfiles: { acc_two: { profile: 'profile-b' } }, maxConcurrency: null });
  assert.equal((await runner.take('manual')).status, 'started');
  await waitFor(() => started);
  assert.equal((await runner.take('automatic')).status, 'busy');
  await runner.stop();
});

test('插件上报的版本与安装包版本一致', async () => {
  const root = new URL('../worker-dsh/native/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(pluginVersion, manifest.version);
});

test('领取到未注册的任务版本时直接失败，不启动浏览器', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  center.claim = async () => ({ ...task(3), task_type_id: 'headhunter_recruiting', task_type_version: 9 });
  const runner = new BeaconRunner(center, browser, driver, registry(), { defaultProfile: profile });
  assert.deepEqual(await runner.take('manual'), { status: 'started', task_id: 'task_example' });
  await runner.idle();
  assert.equal(completions.length, 1);
  assert.equal(completions[0]!.outcome, 'failed');
  assert.equal((completions[0] as { error: { retryable: boolean } }).error.retryable, false);
  assert.ok(!calls.some(call => call.startsWith('open:')), '未注册版本不应打开浏览器');
  assert.ok(!calls.includes('observe'));
  await runner.stop();
});

test('本机白名单之外的版本即使被领取也不执行', async () => {
  const registry = new ModuleRegistry().register(liepinModule);
  const { browser, center, calls, completions, driver } = mocks();
  center.claim = async () => task(2);
  assert.deepEqual(registry.supported({ defaultProfile: profile, accounts: [], entryUrl: entry }, ['liepin_access_check@1'])
    .map(type => type.version), [1], '白名单只上报被允许的版本');
  assert.equal(registry.route(task(2), ['liepin_access_check@1']), undefined, '白名单同时约束路由');
  const runner = new BeaconRunner(center, browser, driver, registry, { defaultProfile: profile, taskTypes: ['liepin_access_check@1'] });
  assert.equal((await runner.take('manual')).status, 'started');
  await runner.idle();
  assert.equal(completions[0]!.outcome, 'failed');
  assert.equal((completions[0] as { error: { retryable: boolean } }).error.retryable, false);
  assert.ok(!calls.some(call => call.startsWith('open:')), '白名单外的版本不应打开浏览器');
  await runner.stop();
});

test('面板能读到在办任务的当前步骤，结束后进入最近结束列表', async () => {
  const { browser, center, driver } = mocks();
  browser.profiles = async () => ['profile-mapped'];
  center.claim = async () => ({ ...task(2), account: { id: 'acc_example', label: '示例账号' } });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const paused = center.step;
  center.step = async (claimed, update, signal) => {
    await paused(claimed, update, signal);
    if (update.step_id === 'open_site' && update.status === 'running') await gate;
  };
  const runner = new BeaconRunner(center, browser, driver, registry(), {
    defaultProfile: 'profile-default',
    accountProfiles: { acc_example: { profile: 'profile-mapped', entry: 'https://h.liepin.com/job/showlistpage' } },
  });
  assert.equal((await runner.take('automatic')).status, 'started');
  await waitFor(() => runner.claims()[0]?.step === 'open_site');
  const [running] = runner.claims();
  assert.equal(running!.task_id, 'task_example');
  assert.equal(running!.task_type_id, 'liepin_access_check');
  assert.equal(running!.task_type_version, 2);
  assert.equal(running!.profile, 'profile-mapped');
  assert.equal(running!.state, 'running');
  assert.equal(running!.claim_id, 'evt_example');
  release();
  await runner.idle();
  assert.deepEqual(runner.claims(), []);
  const [finished] = runner.history();
  assert.equal(finished!.state, 'succeeded');
  assert.equal(finished!.step, 'return_evidence');
  assert.equal(finished!.completed_count, 1);
  assert.equal(finished!.reason, null);
  assert.ok(finished!.finished_at);
  await runner.stop();
});

test('本机为任务指定的 Profile 优先生效，并记录中台下发的脚本', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  browser.profiles = async () => ['profile-default', 'profile-task'];
  const received = { ...task(2), account: null,
    definition: { ...task(2).definition, instructions: '中台给的执行脚本' } };
  center.claim = async () => received;
  const bound: Record<string, string> = { liepin_access_check: 'profile-task' };
  const runner = new BeaconRunner(center, browser, driver, registry(), {
    defaultProfile: 'profile-default', liepinEntryUrl: 'https://h.liepin.com/job/showlistpage',
    taskProfile: id => bound[id],
  });
  assert.equal((await runner.take('automatic')).status, 'started');
  await runner.idle();
  assert.ok(calls.includes('open:profile-task'), '应使用任务绑定的 Profile');
  assert.ok(!calls.includes('open:profile-default'));
  assert.equal(completions[0]!.outcome, 'succeeded');

  const script = runner.script('liepin_access_check');
  assert.equal(script!.version, 2);
  assert.equal(script!.instructions, '中台给的执行脚本');
  assert.ok(script!.received_at);
  assert.equal(runner.script('unknown_task'), null);
  await runner.stop();
});

test('任务绑定的 Profile 不在本机时转人工，不启动浏览器', async () => {
  const { browser, center, calls, completions, driver } = mocks();
  browser.profiles = async () => ['profile-default'];
  center.claim = async () => task(2);
  const runner = new BeaconRunner(center, browser, driver, registry(), {
    defaultProfile: 'profile-default', taskProfile: () => 'profile-missing',
  });
  assert.equal((await runner.take('automatic')).status, 'started');
  await runner.idle();
  assert.deepEqual(completions, [{ outcome: 'waiting_human', wait_reason: 'BROWSER_UNAVAILABLE' }]);
  assert.ok(!calls.some(call => call.startsWith('open:')));
  await runner.stop();
});
