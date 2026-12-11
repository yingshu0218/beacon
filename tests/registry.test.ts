import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModuleRegistry, parseTaskTypeRef, sessionInstruction } from '../worker-dsh/native/registry.ts';
import type { BeaconModule } from '../worker-dsh/native/registry.ts';
import type { Claim } from '../task-center/model.ts';
import { BeaconRunner, type NativeCenter, type Browser } from '../worker-dsh/native/runner.ts';

const ready = { defaultProfile: 'Default', accounts: ['acc_a'], entryUrl: 'https://h.liepin.com/job/showlistpage' };

/* 账号核对任务 2026-12-10 下线，这里用同形状的桩模块继续覆盖注册表行为 */
const liepinModule: BeaconModule = {
  id: 'liepin_access_check',
  versions: [1, 2, 3],
  session: { toolName: 'noop', toolDescription: '', instruction: () => '' },
  ready(version, context) {
    if (version === 1) return true;
    return Boolean((context.defaultProfile && context.entryUrl) || context.accounts.length);
  },
  run: async () => ({ outcome: 'succeeded', result: {} }),
};
const empty = { accounts: [] as string[] };

function claim(id: string, version: number): Claim {
  return { id: 'task_x', client_id: 'cli_x', claim_id: 'evt_x', task_type_id: id, task_type_version: version, attempt: 1,
    definition: { id, version, domain: 'recruiting', site_id: 'liepin', executor_kind: 'dsh', instructions: '',
      input_schema: true, output_schema: true },
    params: {}, account: null, site: { id: 'liepin', notes: '' }, lease_expires_at: new Date(Date.now() + 10_000).toISOString() };
}

function stub(id: string, versions: number[]): BeaconModule {
  return { id, versions, session: { toolName: 'noop', toolDescription: '', instruction: () => '' },
    ready: () => true, run: async () => ({ outcome: 'succeeded', result: {} }) };
}

test('执行器等待配置的两个步骤间隔后才开始下一步', async () => {
  const task = { ...claim('timed', 1), step_waits: [{ step_id: 'next', min_ms: 40, jitter_ms: 0 }] };
  let completedAt = 0;
  let nextAt = 0;
  const center: NativeCenter = {
    queueReady: async () => true, claim: async () => task,
    heartbeat: async () => ({ lease_expires_at: task.lease_expires_at, cancel_requested: false }),
    async step(_task, update) {
      if (update.step_id === 'previous' && update.status === 'completed') completedAt = performance.now();
      if (update.step_id === 'next' && update.status === 'running') nextAt = performance.now();
    },
    progress: async () => {}, artifact: async () => '', complete: async () => {},
  };
  const browser: Browser = { profiles: async () => ['test'], open: async () => { throw new Error('无需打开浏览器'); } };
  const modules = new ModuleRegistry().register({ ...stub('timed', [1]),
    async run({ center, signal }) {
      await center.step(task, { step_id: 'previous', status: 'running' }, signal);
      await center.step(task, { step_id: 'previous', status: 'completed' }, signal);
      await center.step(task, { step_id: 'next', status: 'running' }, signal);
      return { outcome: 'succeeded', result: {} };
    },
  });
  const runner = new BeaconRunner(center, browser, (_task, _module, execute, signal) => execute(signal), modules);
  assert.equal((await runner.take('manual')).status, 'started');
  await runner.idle();
  assert.ok(nextAt - completedAt >= 38, `actual wait: ${nextAt - completedAt} ms`);
});

test('注册表按 (id, version) 精确路由，未声明的版本落空', () => {
  const registry = new ModuleRegistry().register(liepinModule);
  assert.equal(registry.route(claim('liepin_access_check', 1)), liepinModule);
  assert.equal(registry.route(claim('liepin_access_check', 3)), liepinModule);
  assert.equal(registry.route(claim('liepin_access_check', 4)), undefined);
  assert.equal(registry.route(claim('unknown_task', 1)), undefined);
});

test('同一版本只能有一个实现，非法声明直接拒绝', () => {
  const registry = new ModuleRegistry().register(stub('a', [1, 2]));
  assert.throws(() => registry.register(stub('a', [2])), /只能有一个实现/);
  assert.throws(() => registry.register(stub('b', [])), /未声明版本/);
  assert.throws(() => registry.register(stub('b', [1, 1])), /版本重复/);
  assert.throws(() => registry.register(stub('b', [0])), /版本无效/);
  assert.throws(() => registry.register(stub('bad id', [1])), /ID 无效/);
});

test('能力清单由注册表生成，ready 按版本与位本配置判定', () => {
  const registry = new ModuleRegistry().register(liepinModule);
  assert.deepEqual(registry.supported(ready), [
    { id: 'liepin_access_check', version: 1, ready: true },
    { id: 'liepin_access_check', version: 2, ready: true },
    { id: 'liepin_access_check', version: 3, ready: true },
  ]);
  // v1 用锁定的 params，不需要本机 Profile；v2/v3 需要。
  assert.deepEqual(registry.supported(empty), [
    { id: 'liepin_access_check', version: 1, ready: true },
    { id: 'liepin_access_check', version: 2, ready: false },
    { id: 'liepin_access_check', version: 3, ready: false },
  ]);
});

test('本机白名单只上报被允许的版本', () => {
  const registry = new ModuleRegistry().register(liepinModule);
  assert.deepEqual(registry.supported(ready, ['liepin_access_check@3']).map(type => type.version), [3]);
  assert.deepEqual(registry.supported(ready, ['liepin_access_check@1', 'liepin_access_check@2']).map(type => type.version), [1, 2]);
});

test('id@version 引用解析拒绝畸形输入', () => {
  assert.deepEqual(parseTaskTypeRef('liepin_access_check@3'), { id: 'liepin_access_check', version: 3 });
  for (const bad of ['', '@1', 'a@', 'a@0', 'a@-1', 'a@1.5', 'a@x', 'bad id@1', 'a@1@2']) {
    const parsed = parseTaskTypeRef(bad);
    // 'a@1@2' 会被当作 id 'a@1'，随后由 ID 校验拦下
    assert.equal(parsed === undefined || !/^[a-zA-Z0-9_-]+$/.test(parsed.id), true, bad);
  }
  assert.equal(parseTaskTypeRef('a@1@2'), undefined);
});
test('已注册任务按 ID 归组，并给出当前版本与就绪版本', () => {
  const registry = new ModuleRegistry().register(stub('alpha', [2, 1])).register(stub('beta', [5]));
  const rows = registry.catalog({ accounts: [] });
  assert.deepEqual(rows.map(row => [row.id, row.currentVersion, row.versions]), [
    ['alpha', 2, [1, 2]],
    ['beta', 5, [5]],
  ]);
  assert.deepEqual(rows[0]!.readyVersions, [1, 2]);
  // 白名单收窄后，归组只包含被允许的版本
  const narrowed = registry.catalog({ accounts: [] }, ['alpha@1']);
  assert.deepEqual(narrowed.map(row => [row.id, row.currentVersion]), [['alpha', 1]]);
});

test('任务会话指令以中台锁定定义为准，缺省时回落到模块文案', () => {
  const module = stub('alpha', [1]);
  const base = claim('alpha', 1);
  const withDefinition = { ...base, definition: { ...base.definition, instructions: '核对登录状态并回传截图。' } };
  const composed = sessionInstruction(withDefinition, module);
  assert.match(composed, /核对登录状态并回传截图。/, '中台定义里的业务指令必须进入会话');
  assert.match(composed, /noop/, '仍需告诉模型调用模块入口工具');
  assert.match(composed, /task_x/, '会话指令带上任务编号');

  const withoutInstructions = { ...base, definition: { ...base.definition, instructions: '   ' } };
  assert.equal(sessionInstruction(withoutInstructions, module), module.session.instruction('task_x'));
});

test('任务单独绑定后只更新该任务的能力，取消绑定后撤销就绪', () => {
  const registry = new ModuleRegistry().register(liepinModule);
  let selected: string | undefined = 'local';
  const context = { accounts: [], entryUrl: ready.entryUrl, taskProfile: (id: string) => id === liepinModule.id ? selected : undefined };
  assert.equal(registry.supported(context).find(row => row.version === 3)?.ready, true);
  selected = undefined;
  assert.equal(registry.supported(context).find(row => row.version === 3)?.ready, false);
});
