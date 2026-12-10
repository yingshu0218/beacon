import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCredentialStore, validToken } from '../worker-dsh/native/credential-store.ts';

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'beacon-cred-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'credential.json') };
}

test('保存后可读，换中台地址则失效', async t => {
  const { file } = await workspace(t);
  const store = openCredentialStore(file);
  assert.equal(store.read('https://a'), undefined);
  await store.save('https://a', 'dsh_token_value');
  assert.equal(store.read('https://a'), 'dsh_token_value');
  assert.equal(store.read('https://b'), undefined, '不同中台的令牌不能串用');
  assert.equal(store.saved('https://a'), true);
});

test('落盘权限 0600，重开仍生效', async t => {
  const { file } = await workspace(t);
  await openCredentialStore(file).save('https://a', 'dsh_token_value');
  const info = await stat(file);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(openCredentialStore(file).read('https://a'), 'dsh_token_value');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(raw.endpoint, 'https://a');
});

test('清除后文件消失，回到无令牌', async t => {
  const { file } = await workspace(t);
  const store = openCredentialStore(file);
  await store.save('https://a', 'dsh_token_value');
  await store.clear();
  assert.equal(store.read('https://a'), undefined);
  await assert.rejects(() => stat(file), /ENOENT/);
});

test('拒绝空白与控制字符', async t => {
  const { file } = await workspace(t);
  const store = openCredentialStore(file);
  await assert.rejects(() => store.save('https://a', 'has space'), /可打印/);
  await assert.rejects(() => store.save('https://a', ''), /可打印/);
  assert.equal(validToken('good_token'), true);
  assert.equal(validToken('bad token'), false);
});

test('文件损坏时按无令牌处理，不影响启动', async t => {
  const { dir, file } = await workspace(t);
  await writeFile(file, '{ not json', 'utf8');
  const store = openCredentialStore(file);
  assert.equal(store.read('https://a'), undefined);
  assert.ok(dir);
});
