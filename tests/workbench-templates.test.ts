import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { CatalogType } from '../workbench/api.ts';

const template = (id: string, fields: Partial<CatalogType> = {}): CatalogType => ({
  id, version: 3, name: id, instructions: '按项目目标执行', executor_kind: 'dsh', site_id: 'liepin', ...fields,
});

test('任务模板保留原入口，并按建单能力优先展示且保留目标与指标', async () => {
  const { renderTemplates } = await import('../workbench/tasks.ts');
  const index = await readFile(new URL('../workbench/index.html', import.meta.url), 'utf8');
  assert.match(index, /href="#tasks" title="任务模板"[^\n]*<span class="tx">任务模板<\/span>/);
  const ready = template('ready', { name: '核对 <入口>', executor_configured: true, completion_unit: '次核对', goal: { default_count: 1, fixed: true } });
  const draft = template('draft', { draft: true, executor_configured: true });
  const legacy = template('legacy');
  const html = renderTemplates({ task_types: [draft, legacy, ready], accounts: [] });
  assert.match(html, /<h1>任务模板<\/h1>/);
  assert.match(html, /#tasks\/template\/ready[\s\S]*核对 &lt;入口&gt;[\s\S]*单次目标 1 次核对[\s\S]*支持建单[\s\S]*#tasks\/template\/legacy[\s\S]*仅通过接口建单[\s\S]*#tasks\/template\/draft[\s\S]*待定义执行/);
  assert.doesNotMatch(html, /\/new\b|待定义执行[\s\S]*支持建单/);
});

test('没有模板时显示空态且省去列标题', async () => {
  const { renderTemplates } = await import('../workbench/tasks.ts');
  const html = renderTemplates({ task_types: [], accounts: [] });
  assert.match(html, /当前没有任务模板/);
  assert.doesNotMatch(html, /模板名称/);
});

test('小红书项目展示独立资料和账号登记，业务内容安全转义', async () => {
  const { renderProjectForm } = await import('../workbench/tasks.ts');
  const type = template('xiaohongshu_leads', { site_id:'xiaohongshu' });
  const html = renderProjectForm(type,{task_types:[type],accounts:[]},{
    id:'test',name:'项目',objective:'测试',account_id:null,task_type_id:type.id,allow_parallel:true,
    materials:{keywords:['词条'],talk_tracks:['</textarea><script>'],references:[{name:'指南.txt',text:'参考'}]},
  });
  assert.match(html,/指南.txt/);
  assert.match(html,/词条/);
  assert.match(html,/登记账号/);
  assert.match(html,/话术库/);
  assert.doesNotMatch(html,/<script>/);
});

test('账号目录区分登记、已绑定和登录失效，关联具体项目', async () => {
  const { renderAccountDirectory } = await import('../workbench/tasks.ts');
  const accounts = ['甲','乙','丙'].map((label,i)=>({label,id:label,site_id:'xiaohongshu',executor_id:'d',
    status:i===2?'login_expired' as const:'active' as const}));
  const html = renderAccountDirectory(accounts,[{id:'d',name:'设备',kinds:['dsh'],status:'online',last_heartbeat_at:'',account_ids:['甲']}],
    [{id:'project',account_id:'甲',name:'项目甲',objective:'示例',allow_parallel:false,task_type_id:'xiaohongshu_leads'}]);
  for (const word of ['项目甲','待绑定','已绑定','登录失效']) assert.ok(html.includes(word));
});
