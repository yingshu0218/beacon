import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { updateCheck, reloadHost } from '../worker-dsh/native/update-check.ts';
import { connectionProbe } from '../worker-dsh/native/maintenance.ts';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type:'spki',format:'pem' }).toString();
const payload = JSON.stringify({ version:'99.0.0', minimum:'1.0.0', url:'https://example.org/a.tgz',sha256:'a'.repeat(64) });
const release = { payload, signature:sign(null,Buffer.from(payload),keys.privateKey).toString('base64') };
const endpoint = new URL('https://example.org/api/v1/mcp');
const signal = new AbortController().signal;

test('手动策略收到明确更新操作才安装，重复更新只执行一次，等任务结束后热加载', async () => {
  let resolve!: () => void;
  const idle = new Promise<void>(done => { resolve = done; });
  const calls:string[] = [];
  const update = updateCheck(endpoint,async()=>'test',{idle:()=>idle,activeCount:1},undefined,'manual',{
    publicKey, fetch:async()=>Response.json({release}),
    install:async()=>{calls.push('install')},reload:async()=>{calls.push('reload')},
  });
  await update.check(signal);
  assert.equal(String(update.state.status),'available');
  const first = update.check(signal,true);
  const second = update.check(signal,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(String(update.state.status),'drain');
  assert.equal(update.state.paused,true);
  assert.deepEqual(calls,[]);
  resolve();
  await Promise.all([first,second]);
  assert.deepEqual(calls,['install','reload']);
  assert.equal(String(update.state.status),'restart_required');
  await update.check(signal);
  assert.equal(calls.length,2);
});
test('签名不符和安装失败均不进入热加载，失败状态明确',async()=>{
  for (const valid of [false,true]) {
    let installs=0;
    const update=updateCheck(endpoint,async()=>'test',{idle:async()=>{},activeCount:0},undefined,'auto',{
      publicKey,fetch:async()=>Response.json({release:valid?release:{...release,payload:payload+' '}}),
      install:async()=>{installs++;throw Error('failure')},reload:async()=>assert.fail(),
    });
    await update.check(signal,true);
    assert.equal(update.state.status,'failed');
    assert.equal(installs,Number(valid));
    assert.equal(update.state.paused,false);
  }
});
test('热加载仅通过宿主的独占事务请求 Beacon 入口',async()=>{
  const calls:string[]=[];
  await reloadHost(undefined);
  await reloadHost({runExclusive:async fn=>{calls.push('lock');await fn()},reconcileProfile:async ids=>{calls.push(...ids)}});
  assert.deepEqual(calls,['lock','beacon-native']);
});
test('仅真实 MCP 回执确认在线，过期或检测失败不显示绿灯',async()=>{
  let now=1000, ok=true;
  const probe=connectionProbe(async()=>{now+=7;if(!ok)throw Error('private');return {status:'online',executor_id:'exe_test'}},()=>now);
  await probe.check(signal);
  assert.equal(probe.snapshot().status,'online');
  assert.equal(probe.snapshot().latency_ms,7);
  now+=90001;
  assert.equal(probe.snapshot().status,'stale');
  ok=false;
  await probe.check(signal);
  assert.equal(probe.snapshot().status,'offline');
  assert.doesNotMatch(JSON.stringify(probe.snapshot()),/private/);
  probe.heartbeat();
  assert.equal(probe.snapshot().status,'online');
});

test('DSH 安装路径允许同一根目录别名，仍拒绝外部目录',async t=>{
  const { installationRoot } = await import('../worker-dsh/native/update-check.ts');
  const { mkdtemp, mkdir, symlink, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const parent = await mkdtemp(join(tmpdir(),'beacon-check-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const home = join(parent,'test'), alias = join(parent,'alias');
  const dir = join(home,'profiles','desktop','node_modules','@beacon','dsh-plugin');
  await mkdir(dir,{recursive:true});
  await symlink(home,alias,'junction');
  const manifest=join(dir,'package.json');
  await writeFile(manifest,'{}');
  assert.equal((await installationRoot(alias,manifest)).profile,'desktop');
  await assert.rejects(installationRoot(parent,manifest));
});

test('DSH 面板初始化完成后才探测本机环境，绿灯跟随连接状态',async()=>{
  const { readFile } = await import('node:fs/promises');
  const native = new URL('../worker-dsh/native/', import.meta.url);
  const host = await readFile(new URL('index.ts',native),'utf8');
  const client = await readFile(new URL('client.js',native),'utf8');
  assert.ok(host.indexOf('void refreshEnvironment();') > host.indexOf('const view:'));
  assert.ok(host.indexOf('void refreshEnvironment();') > host.indexOf('const contentDirectory ='));
  assert.match(client,/background: connected \?/);
  for (const op of ['check','sync','update']) assert.ok(client.includes('", "'+op+'"'));
});
