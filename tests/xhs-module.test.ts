import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  XHS_OPS, createXiaohongshuModule, renderXhsScript,
} from '../worker-dsh/native/xiaohongshu.ts';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
  new (body: string) => () => Promise<unknown>;

const flow = readFileSync(new URL('../worker-dsh/native/vendor/xhs-flow.js', import.meta.url), 'utf8');
const moduleSource = readFileSync(new URL('../worker-dsh/native/xiaohongshu.ts', import.meta.url), 'utf8');

test('动作清单覆盖评论链路，并以 finish 收尾', () => {
  for (const op of ['check', 'search', 'open_note', 'read_comments', 'reply_comment', 'recover', 'finish']) {
    assert.ok(XHS_OPS.includes(op as never), `缺少动作 ${op}`);
  }
  assert.equal(new Set(XHS_OPS).size, XHS_OPS.length);
  const module = createXiaohongshuModule({ config: { workspace: '/tmp/xhs' }, command: '/opt/ego' });
  const parameters = module.session.parameters as { properties: { op: { enum: string[] } } };
  assert.deepEqual(parameters.properties.op.enum, [...XHS_OPS]);
});

test('脚本渲染保留 Windows 路径和 $& 文本', () => {
  const script = renderXhsScript(flow, {
    workspace: String.raw`C:\Users\Beacon User\xhs`,
    stateDirectory: String.raw`C:\Users\Beacon User\.dsh\beacon`,
    op: { op: 'reply_comment', text: 'a$&b', accountId: 'acc_x' },
    scriptsDirectory: String.raw`C:\plugin\vendor`,
  });
  assert.doesNotMatch(script, /__BEACON_WORKSPACE__|__BEACON_STATE__|__BEACON_SCRIPTS_URL__|__BEACON_OP__/);
  assert.match(script, /C:\\\\Users\\\\Beacon User\\\\xhs/);
  assert.match(script, /a\$&b/);
  assert.doesNotThrow(() => new AsyncFunction(script));
});

test('没有 ego 命令时不就绪，运行直接报浏览器不可用', async () => {
  const module = createXiaohongshuModule({ config: { workspace: '/tmp/xhs' } });
  assert.equal(module.ready(2, {} as never), false);

  const context = {
    task: { id: 'task_xhs_1', account: null },
    signal: new AbortController().signal,
    args: { op: 'check' },
    center: {}, browser: {}, profiles: [],
  };
  const outcome = await module.run(context as never);
  assert.equal(outcome.outcome, 'failed');
  assert.equal((outcome as { error: { code: string } }).error.code, 'BROWSER_UNAVAILABLE');
});

test('未知动作不启动浏览器，直接返回执行错误', async () => {
  const module = createXiaohongshuModule({ config: { workspace: '/tmp/xhs' }, command: '/opt/ego' });
  assert.equal(module.ready(2, {} as never), true);

  const context = {
    task: { id: 'task_xhs_2', account: null },
    signal: new AbortController().signal,
    args: { op: 'delete_everything' },
    center: {}, browser: {}, profiles: [],
  };
  const outcome = await module.run(context as never);
  assert.equal(outcome.outcome, 'failed');
  assert.match((outcome as { error: { message: string } }).error.message, /未知的小红书动作/);
});

test('armed 只由本机配置决定，工具参数里不暴露', () => {
  assert.match(moduleSource, /payload\.armed = armed/);
  assert.match(moduleSource, /config\?\.armed === true/);
  assert.doesNotMatch(moduleSource, /armed: \{ type: 'boolean' \}/);
});

test('单 op 有超时和强杀，截图路径由本机决定', () => {
  assert.match(moduleSource, /TIMEOUT/);
  assert.match(moduleSource, /SIGTERM/);
  assert.match(moduleSource, /SIGKILL/);
  assert.match(moduleSource, /shot-/);
  assert.doesNotMatch(moduleSource, /path: \{ type: 'string' \}/);
});

test('模块注册的版本和动作目录一致', () => {
  const catalog = JSON.parse(readFileSync(new URL('../worker-dsh/native/vendor/xhs-actions.json', import.meta.url), 'utf8')) as
    { actions: { impl: string }[] };
  const module = createXiaohongshuModule({ config: {}, command: '/opt/ego' });
  assert.deepEqual(module.versions, [2]);
  // 目录里的每个动作都要在工具 op 列表里（finish 是调度器收尾，不在目录）
  for (const action of catalog.actions) assert.ok(XHS_OPS.includes(action.impl as never), `工具缺少 ${action.impl}`);
});
test('小红书按账号与领取隔离，锁定脚本并拒绝其他项目话术，预演不计发送', async t => {
  const { mkdtemp, writeFile, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'beacon-xhs-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const command = join(dir,'ego');
  await writeFile(command, '#!/usr/bin/env node\n' + `
    let source='';
    for await(const part of process.stdin) source+=part;
    const cfg=JSON.parse(source.match(/const cfg = (.*);/)[1]);
    require('node:fs').appendFileSync(${JSON.stringify(join(dir,'trace'))},JSON.stringify(cfg)+'\\n');
    console.log(JSON.stringify({ok:true,posted:cfg.armed===true}));
  `.replace('let source=', '(async()=>{let source=')+'})();', {mode:0o700});
  const mod = createXiaohongshuModule({config:{workspace:dir,stateDirectory:dir},command});
  const steps:string[]=[];
  let loads=0;
  const make = (key:string) => ({
    task:{id:key,claim_id:key,project_id:key,account:{id:key},script:{api_version:1},params:{
      materials:{keywords:[key],talk_tracks:[key],references:[{name:'a.txt',text:key}]},goal:{target_count:1},objective:key}},
    signal:new AbortController().signal,profiles:[key],local:{profile:key},profile:key,
    center:{script:async()=>{loads++;return {source:flow}},step:async(_:unknown,v:{step_id:string;status:string})=>steps.push(v.step_id+'/'+v.status)}
  });
  const a=make('a'),b=make('b');
  const call=(ctx:unknown,op:string,fields={})=>mod.run({...ctx as object,args:{op,...fields}} as never);
  assert.equal((await call({...a,local:undefined},'check')).outcome,'waiting_human');
  for(const ctx of [a,b]) {
    const key=ctx.task.id;
    const start=await call(ctx,'check');
    assert.equal(start.outcome,'succeeded',JSON.stringify(start));
    assert.deepEqual((start as any).result.materials,ctx.task.params.materials);
    for(const op of ['search','open_note','read_comments']) await call(ctx,op,{keyword:key});
    const rejected=await call(ctx,'reply_comment',{text:'other'});
    assert.equal((rejected as any).result.ok,false);
    await call(ctx,'reply_comment',{text:key,armed:true,profileId:'wrong',accountId:'wrong'});
    assert.deepEqual(await call(ctx,'finish'),{outcome:'succeeded',result:{completed_count:0,completed_unit:'条评论',dry_run:true}});
  }
  assert.equal(loads,2);
  const trace=(await readFile(join(dir,'trace'),'utf8')).trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(trace.length,12);
  assert.equal(new Set(trace.map(row=>row.ledgerFile)).size,2);
  assert.ok(trace.every(row=>row.profileId===row.accountId && !row.armed));
  assert.equal(steps.filter(s=>s.endsWith('/completed')).length,12);
});

test('小红书能力只认分配给本机的小红书账号，不使用默认或其他站点身份', () => {
  const mod = createXiaohongshuModule({command:'ego'});
  const context = { accounts:['other'], defaultProfile:'fallback', xhsAccounts:[] as string[] };
  assert.equal(mod.ready(2, context),false);
  context.xhsAccounts.push('xhs');
  assert.equal(mod.ready(2, context),true);
});
