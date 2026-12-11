#!/usr/bin/env node
/* 把一份执行脚本上传到中台，并可顺手绑定到模板版本。
 *
 * 用法：
 *   BEACON_URL=https://... BEACON_ADMIN_TOKEN=... \
 *   node scripts/upload-script.mjs --file worker-dsh/native/vendor/publish-flow.js \
 *     --name liepin-publish-job --version 1 --platform any --api 1 \
 *     --task-type liepin_job_post --task-version 1
 *
 * 令牌只从环境变量读取，不写进命令行或仓库。
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  file: { type: 'string' }, name: { type: 'string' }, version: { type: 'string', default: '1' },
  platform: { type: 'string', default: 'any' }, entry: { type: 'string' }, api: { type: 'string', default: '1' },
  'task-type': { type: 'string' }, 'task-version': { type: 'string' },
} });
const base = process.env.BEACON_URL ?? 'http://127.0.0.1:3000';
const token = process.env.BEACON_ADMIN_TOKEN;
if (!token) throw new Error('请先设置 BEACON_ADMIN_TOKEN');
if (!values.file) throw new Error('请用 --file 指定脚本文件');
const source = await readFile(values.file, 'utf8');
const name = values.name ?? basename(values.file).replace(/\.js$/, '');
const body = { name, version: Number(values.version), platform: values.platform,
  entry: values.entry ?? basename(values.file), api_version: Number(values.api), source };

async function request(method, path, payload) {
  const response = await fetch(new URL(path, base), { method, headers: {
    authorization: 'Bearer ' + token, 'content-type': 'application/json',
  }, body: payload === undefined ? undefined : JSON.stringify(payload), redirect: 'error' });
  const text = await response.text();
  let value;
  try { value = JSON.parse(text); } catch { value = text; }
  if (!response.ok) throw new Error(method + ' ' + path + ' 失败（' + response.status + '）：' + text);
  return value;
}

const uploaded = await request('POST', '/api/v1/scripts', body);
console.log('已上传：' + JSON.stringify(uploaded.script));
if (values['task-type']) {
  if (!values['task-version']) throw new Error('绑定模板时还需要 --task-version');
  const bound = await request('PUT', '/api/v1/task-types/' + encodeURIComponent(values['task-type']) + '/scripts', {
    task_type_version: Number(values['task-version']), script_name: name, api_version: body.api_version,
  });
  console.log('已绑定：' + JSON.stringify(bound));
}
