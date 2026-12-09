import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { observeSession } from '../worker-dsh/native/observation.ts';

test('只读取用户指定的 DSH 会话及其待办投影，摘要不含模型和工具附加字段', () => {
  const identifier = 'session-' + randomUUID();
  const watch = { sessionId: identifier, title: '猎聘上架岗位' };
  const live = { id: identifier };
  const projected = { values: { todos: [
    { content: '  准备文件\n并核对  ', status: 'completed', input: '仅留本机' },
    { content: '正在核对', status: 'in_progress' },
    { content: '下一个步骤', status: 'pending' },
    { content: '未知状态', status: 'secret' },
  ], history: '工作台不需要此数据' } };
  const source = { snapshot(session: unknown, keys: string[]) {
    assert.equal(session, live);
    assert.deepEqual(keys, ['todos']);
    return projected;
  } };
  assert.equal(observeSession(watch, { session: { id: 'outside' }, status: 'running' }, source), undefined);
  assert.deepEqual(observeSession(watch, { session: live, status: 'running' }, source), {
    title: '猎聘上架岗位', status: 'running',
    steps: [{ summary: '准备文件 并核对', status: 'completed' }, { summary: '正在核对', status: 'in_progress' },
      { summary: '下一个步骤', status: 'pending' }],
  });
});

test('已选择的会话有后台作业时显示运行中，旧待办显示为历史步骤', () => {
  const identifier = 'session-' + randomUUID();
  const session = { id: identifier, seq: 4, eventAt(index: number) {
    return index === 2 ? { type: 'todo/write', data: { todos: [{ content: '上回的步骤', status: 'completed' }] } } : { type: 'turn/start' };
  } };
  assert.deepEqual(observeSession({ sessionId: identifier, title: '指定会话' }, { session, status: 'idle' },
    { snapshot: () => ({ values: { todos: null } }) }, true), {
    title: '指定会话', status: 'running', historical_steps: true, steps: [{ summary: '上回的步骤', status: 'completed' }],
  });
});
