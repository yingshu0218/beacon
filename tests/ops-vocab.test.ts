import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('../worker-dsh/native/vendor/ops.json', import.meta.url), 'utf8'));

test('词汇表声明与实现一一对应', async () => {
  // vendor 下的脚本是 ego 侧运行的普通 JS，没有类型声明，测试里按松散类型用
  const impl = await import('../worker-dsh/native/vendor/ops.js') as unknown as Record<string, unknown>;
  const declared = new Set<string>(manifest.ops.map((op: { id: string }) => op.id));
  const implemented = new Set<string>(Object.keys(impl).filter(name => typeof impl[name] === 'function'));
  const missing = Array.from(declared).filter(id => !implemented.has(id));
  assert.deepEqual(missing, [], '声明了但没实现的原语：' + missing.join(','));
  assert.ok(declared.size >= 18, '原语数量不足：' + declared.size);
});

test('每个原语都写了成功判据', () => {
  for (const op of manifest.ops) {
    assert.ok(op.id && op.group && op.summary, `原语缺字段: ${JSON.stringify(op)}`);
    assert.ok(op.pass && op.pass.length > 4, `原语缺成功判据: ${op.id}`);
    assert.ok(Array.isArray(op.params), `原语缺参数说明: ${op.id}`);
  }
});

test('拟人参数有默认值且区间合法', () => {
  const timing = manifest.timing;
  // 区间型参数是 [min,max]，步长/上限这类是标量，按类型分别校验
  for (const key of ['moveSteps', 'moveGapMs', 'gapMs', 'typeDelayMs', 'holdMs']) {
    const value = timing[key];
    assert.ok(Array.isArray(value) && value.length === 2, `${key} 必须是 [min,max]`);
    assert.ok(value[0] >= 0 && value[1] >= value[0], `${key} 区间非法`);
  }
  assert.ok(timing.scrollSteps >= 1 && timing.typeCharLimit > 0);
});

test('执行脚本不允许写死本机绝对路径', () => {
  for (const name of ['ops.js', 'publish-flow.js', 'events.mjs']) {
    const text = readFileSync(new URL('../worker-dsh/native/vendor/' + name, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\/Users\//, `${name} 含本机绝对路径`);
  }
});

test('上架任务固定调用 publish-flow，不是旧脚本', async () => {
  const source = readFileSync(new URL('../worker-dsh/native/posting.ts', import.meta.url), 'utf8');
  assert.match(source, /bundledScript\('publish-flow\.js'\)/, 'posting 必须调用 publish-flow.js');
  assert.doesNotMatch(source, /bundledScript\('publish-job\.js'\)/, '不允许再调用旧的 publish-job.js');
});

test('publish-flow 会写插件约定的结果文件', () => {
  const flow = readFileSync(new URL('../worker-dsh/native/vendor/publish-flow.js', import.meta.url), 'utf8');
  assert.match(flow, /publish-last\.json/, '必须写 publish-last.json');
  assert.match(flow, /beacon\?\.emit|beacon\.emit/, '必须上报 Beacon 事件');
  assert.match(flow, /markSubmit/, '真发前必须打提交标记');
});

test('上架任务在面板里能说清流程与判断规则', async () => {
  const { createPostingModule } = await import('../worker-dsh/native/posting.ts');
  const module = createPostingModule({});
  assert.ok(module.panel, '上架模块必须带面板说明');
  assert.ok(Array.isArray(module.panel!.workflow) && module.panel!.workflow.length >= 3, '流程步骤太少');
  for (const step of module.panel!.workflow!) {
    assert.ok(step.id && step.label && step.description, '流程步骤缺字段：' + JSON.stringify(step));
  }
  assert.ok(Array.isArray(module.panel!.logic) && module.panel!.logic.length >= 5, '判断规则太少');
  for (const rule of module.panel!.logic!) {
    assert.ok(rule.title && rule.detail.length > 10, '判断规则缺内容：' + JSON.stringify(rule));
  }
});

test('最近一次判断能被面板读取', () => {
  const source = readFileSync(new URL('../worker-dsh/native/posting-scripts.ts', import.meta.url), 'utf8');
  for (const field of ['companyMode', 'categoryTried', 'salaryAdjusted', 'durationMs']) {
    assert.ok(source.includes(field), '判断读取缺字段：' + field);
  }
});
