import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { scriptApi, type Claim } from '../task-center/model.ts';
import type { NativeCenter } from '../worker-dsh/native/runner.ts';
import { loadClaimScript, ScriptError, scriptApiVersion } from '../worker-dsh/native/script-delivery.ts';

const source = 'console.log("center");';
assert.equal(scriptApiVersion, scriptApi);
const sha256 = createHash('sha256').update(source, 'utf8').digest('hex');

function claim(): Claim {
  return { id: 'task_script', claim_id: 'evt_script', client_id: 'cli_example', task_type_id: 'liepin_job_post',
    task_type_version: 1, attempt: 1, params: { goal: { target_count: 1 } }, account: null,
    site: { id: 'liepin', notes: '' }, lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    definition: { id: 'liepin_job_post', version: 1, domain: 'recruiting', site_id: 'liepin', executor_kind: 'dsh',
      instructions: '上架', input_schema: true, output_schema: true, executor_configured: true },
    script: { name: 'liepin-publish-job', version: 1, platform: 'any', entry: 'publish-flow.js', sha256, api_version: 1 } };
}

function center(onFetch: () => void, reply = { source, sha256 }): NativeCenter {
  return {
    async queueReady() { return true; }, async claim() { return null; },
    async heartbeat() { return { lease_expires_at: new Date(Date.now() + 60_000).toISOString(), cancel_requested: false }; },
    async step() {}, async progress() {}, async artifact() { return ''; }, async complete() {},
    async script() { onFetch(); return reply; },
  };
}

test('每次领取使用中台返回的脚本，摘要变化不影响执行', async () => {
  const task = claim();
  const canonical = 'console.log( "center" );\r\n';
  const stop = new AbortController().signal;
  const downloads: string[] = [];
  const gateway = center(() => {}, { source: canonical, sha256 });
  gateway.script = async claim => {
    downloads.push(claim.claim_id);
    return { source: canonical, sha256 };
  };
  assert.equal(await loadClaimScript(gateway, task, stop), canonical);
  assert.equal(await loadClaimScript(gateway, { ...task, claim_id: 'evt_next' }, stop), canonical);
  assert.deepEqual(downloads, ['evt_script', 'evt_next']);
});

test('接口版本不兼容时拒绝读取脚本', async () => {
  const incompatible = claim();
  incompatible.script = { ...incompatible.script!, api_version: 2 };
  await assert.rejects(loadClaimScript(center(() => {}), incompatible, new AbortController().signal),
    (error: unknown) => error instanceof ScriptError && error.scriptCode === 'SCRIPT_API_UNSUPPORTED');
});
