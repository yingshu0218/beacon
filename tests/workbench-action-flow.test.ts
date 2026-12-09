import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderActionFlow, taskActionNodes, observationActionNodes, tracedActionNodes,
  legacyPostingNodes, postingNodes, renderActionDetails } from '../workbench/action-flow.ts';

test('执行流按定义顺序绘制连接线，仅标记本次领取正在执行的步骤', () => {
  const definition = ['打开', '核对', '回传'].map((label, index) => ({ id: 'step-' + index, label, description: '' }));
  const start = '2026-12-08T10:00:00.000Z';
  const recorded = (step_id: string, status: 'running' | 'completed', finished_at: string | null) =>
    ({ step_id, status, started_at: start, finished_at, start_summary: null, summary: null, artifact_ids: [] });
  const nodes = taskActionNodes(definition, [
    recorded('step-1', 'running', null),
    recorded('step-0', 'completed', '2026-12-08T10:00:01.200Z'),
  ], true);
  assert.deepEqual(nodes.map(node => [node.label, node.status, node.current]), [
    ['打开', 'completed', false], ['核对', 'running', true], ['回传', 'pending', false],
  ]);
  assert.equal(nodes[0]?.durationMs, 1200);
  const html = renderActionFlow(nodes, '等待动作上报');
  assert.match(html, /class="flow-canvas"/);
  assert.equal([...html.matchAll(/class="flow-link"/g)].length, 2);
  assert.match(html, /当前节点<\/span><strong>核对<\/strong>/);
  assert.equal([...html.matchAll(/aria-current="step"/g)].length, 1);
});

test('诚猎通用三个关键节点和两个去向展示进度，旧动作独立展开', () => {
  const trace = { run_id: '0123456789abcdef01234567', status: 'running', steps: {
    goto: { status: 'completed', duration_ms: 4400 }, 'title.fill': { status: 'running' },
  } } as const;
  const cards = legacyPostingNodes(trace, true);
  assert.deepEqual(cards.map(({ label, status, current }) => [label, status, current]), [
    ['执行准备', 'unreported', false],
    ['操作浏览器上架岗位', 'running', true], ['上架完成', 'pending', false],
  ]);
  const canvas = renderActionFlow(cards, '', { posting: {} });
  assert.equal([...canvas.matchAll(/class="flow-step"/g)].length, 3);
  assert.match(canvas, /完成任务/);
  assert.match(canvas, /上架下一个岗位/);
  assert.doesNotMatch(canvas, /获取\s*JD|填写职位名称|data-selected="true"/);
  const history = renderActionDetails(tracedActionNodes(trace, false));
  assert.match(history, /<details[ >][\s\S]*逐动作明细[\s\S]*填写职位名称/);
});

test('发布提交已确认时显示岗位已上架，批次仍由实际去向决定', () => {
  const cards = legacyPostingNodes({ run_id: '0123456789abcdef01234567', status: 'failed', steps: {
    submit: { status: 'completed', duration_ms: 100 }, 'screenshot.post': { status: 'failed' },
  } }, false);
  assert.deepEqual(cards.map(node => node.status), ['unreported', 'completed', 'completed']);
  const html = renderActionFlow(cards, '', { posting: { decision: 'next' } });
  assert.match(html, /岗位已上架/);
  assert.match(html, /data-branch="next" data-selected="true"/);
  assert.doesNotMatch(html, /data-branch="done" data-selected="true"|当前节点/);
});

test('实时画布按执行器报告显示多个岗位的业务进度和明确去向', () => {
  const posting = { phase: 'posted', state: 'completed', decision: 'next', job: { position: 1, total: 3, completed: 1 } } as const;
  const html = renderActionFlow(postingNodes(posting, true), '', { posting });
  assert.match(html, /已上架 1 \/ 3 个岗位/);
  assert.match(html, /data-branch="next" data-selected="true"/);
  const following = { phase: 'browser', state: 'running', job: { position: 2, total: 3, completed: 1 } } as const;
  const current = renderActionFlow(postingNodes(following, true), '', { posting: following });
  assert.match(current, /当前第 2 个岗位/);
  assert.match(current, /当前节点<\/span><strong>操作浏览器上架岗位<\/strong>/);
  assert.doesNotMatch(current, /data-selected="true"/);
});

test('逐动作上报显示固定回读判据并仅高亮当前运行记录的动作', () => {
  const nodes = tracedActionNodes({ run_id: '0123456789abcdef01234567', status: 'running', steps: {
    goto: { status: 'completed', duration_ms: 4400 }, 'title.fill': { status: 'running' },
  } }, true);
  assert.equal(nodes.length, 13);
  assert.equal(nodes[2]?.label, '填写职位名称');
  assert.equal(nodes[3]?.status, 'pending');
  assert.equal(nodes[2]?.current, true);
  assert.match(renderActionFlow(nodes, ''), /发布表单可见/);
  assert.match(renderActionFlow(nodes, ''), /4\.4 秒/);
  const historical = tracedActionNodes({ run_id: '0123456789abcdef01234567', status: 'stopped', steps: {
    goto: { status: 'stopped', duration_ms: 4400 },
  } }, false);
  assert.doesNotMatch(renderActionFlow(historical, ''), /aria-current="step"/);
  assert.match(renderActionFlow(historical, ''), /停在节点/);
});

test('历史观察中的进行中待办保留记录语义，避免显示为当前动作', () => {
  const nodes = observationActionNodes([{ summary: '<待核对>', status: 'in_progress' }], false);
  assert.deepEqual(nodes.map(node => [node.label, node.status, node.current]), [['<待核对>', 'running', false]]);
  const html = renderActionFlow(nodes, '等待动作上报');
  assert.doesNotMatch(html, /aria-current="step"|<待核对>/);
  assert.match(html, /&lt;待核对&gt;/);
  assert.match(html, /上次记录为进行中/);
});

test('有开始时间的运行中节点有独立时钟，未开始的卡片同样有耗时栏', () => {
  const startedAt = '2026-12-08T10:00:00.000Z';
  const html = renderActionFlow([
    { label: '执行准备', status: 'running', current: true, startedAt },
    { label: '操作浏览器上架岗位', status: 'pending', current: false },
    { label: '上架完成', status: 'completed', current: false, durationMs: 1200 },
  ], '');
  assert.match(html, new RegExp(`data-elapsed-since="${Date.parse(startedAt)}"`));
  assert.equal([...html.matchAll(/class="step-time"/g)].length, 3);
  assert.match(html, /title="未记录耗时">—/);
  assert.match(html, /1\.2 秒/);
});

test('有明确风控时动态插卡，浏览器耗时冻结，风控等待有自己的时钟', () => {
  const posting = { phase: 'browser', state: 'waiting_human', timings: [
    { node: 'prepare', duration_ms: 2000 }, { node: 'browser', duration_ms: 3500 },
    { node: 'risk', duration_ms: 0, running_since: '2026-12-08T10:00:00.000Z' },
  ] } as const;
  const nodes = postingNodes(posting, false);
  assert.deepEqual(nodes.map(node => node.label), ['执行准备', '操作浏览器上架岗位', '上架完成']);
  const html = renderActionFlow(nodes, '', { posting });
  assert.match(html, /停在节点<\/span><strong>遇到风控<\/strong>/);
  assert.match(html, /3\.5 秒/);
  assert.match(html, /data-state="risk"/);
  assert.equal([...html.matchAll(/data-elapsed-since=/g)].length, 1);
});

test('进入核验后只有上架完成卡是当前节点，核验风控放在该卡之后', () => {
  const confirming = { phase: 'posted', state: 'running', job: { position: 1, total: 2, completed: 0 } } as const;
  const text = renderActionFlow(postingNodes(confirming, true), '', { posting: confirming });
  assert.match(text, /当前节点<\/span><strong>上架完成<\/strong>/);
  assert.match(text, /确认中/);
  assert.equal([...text.matchAll(/aria-current="step"/g)].length, 1);
  const risk = postingNodes({ ...confirming, state: 'waiting_human', timings: [
    { node: 'risk', after: 'posted', duration_ms: 0, running_since: '2026-12-08T10:00:00.000Z' },
  ] }, true);
  assert.deepEqual(risk.map(node => node.label), ['执行准备', '操作浏览器上架岗位', '上架完成']);
  assert.equal(risk[2]?.riskBranch?.after, 'posted');
  assert.equal(risk.filter(node => node.current).length, 0);
  assert.doesNotMatch(renderActionFlow(risk, '', { posting: confirming }), /岗位已上架/);
});

test('先前的已结束区间保持为历史，画布只显示当前中断卡并可定位', () => {
  const posting = { phase: 'browser', state: 'waiting_human', timings: [
    { node: 'risk', after: 'posted', duration_ms: 5000 },
    { node: 'risk', duration_ms: 0, running_since: '2026-12-08T10:00:00.000Z' },
  ] } as const;
  const nodes = postingNodes(posting, false);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[1]?.riskBranch?.duration_ms, 0);
  assert.equal(nodes[2]?.riskBranch, undefined);
  const text = renderActionFlow(nodes, '', { posting });
  assert.equal([...text.matchAll(/class="flow-risk-branch"/g)].length, 1);
  assert.match(text, /class="flow-risk-branch"[\s\S]*data-flow-stopped[\s\S]*<h3>遇到风控<\/h3>/);
  assert.doesNotMatch(text, /风控记录|累计等待|5 秒/);
  assert.match(text, /data-elapsed-base="0"/);
  assert.equal([...text.matchAll(/class="flow-link"/g)].length, 2);
});
