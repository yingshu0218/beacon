import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { verifyRelease, verifyPackage, updateDecision } from '../worker-dsh/native/plugin-release.ts';

const keys = generateKeyPairSync('ed25519');
const bytes = Buffer.from('package');
const release = { version: '1.23.0', minimum: '1.20.0', sha256: createHash('sha256').update(bytes).digest('hex'),
  url: 'https://example.org/beacon.tgz' };
function signed(data: unknown) {
  const payload = JSON.stringify(data);
  return { payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString('base64') };
}
test('签名同时保护版本、最低版本和下载地址，安装前核对包内容', () => {
  const envelope = signed(release);
  const manifest = verifyRelease(envelope, keys.publicKey);
  assert.deepEqual(manifest, release);
  verifyPackage(bytes, manifest);
  assert.throws(() => verifyPackage(Buffer.from('other'), manifest));
  assert.throws(() => verifyRelease({ ...envelope, payload: envelope.payload.replace('1.23', '1.24') }, keys.publicKey));
  assert.throws(() => verifyRelease(signed({ ...release, url: 'http://example.org/a' }), keys.publicKey));
  assert.throws(() => verifyRelease(signed({ ...release, minimum: '1.30.0' }), keys.publicKey));
});
test('空闲自动升级，旧版先停止领取，保留运行任务，手动策略等待批准', () => {
  assert.equal(updateDecision(release, '1.23.0', false, 'auto'), 'current');
  assert.equal(updateDecision(release, '1.22.0', true, 'auto'), 'drain');
  assert.equal(updateDecision(release, '1.22.0', false, 'auto'), 'install');
  assert.equal(updateDecision(release, '1.22.0', false, 'manual'), 'available');
  assert.equal(updateDecision(release, '1.9.0', true, 'manual'), 'drain');
  assert.equal(updateDecision(release, '1.9.0', false, 'manual'), 'install');
  assert.equal(updateDecision(release, '1.24.0', false, 'auto'), 'newer');
});

test('发布清单按工作台隔离，只有管理员可发布，DSH 只读且重启后可查询', async t => {
  const { fixture, openCenter, bearer } = await import('./support.ts');
  const f = await fixture(t);
  const client = { ...f.a, workers: f.a.workers.map(w => ({ ...w, mcp_kind: 'dsh' })) };
  const setup = { now: f.now, env: { ...f.env, BEACON_CLIENTS: JSON.stringify([client, f.b]),
    BEACON_RELEASE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() } };
  let app = await openCenter(setup);
  t.after(async () => { await app.close(); });
  const url = '/api/v1/plugin-release';
  const envelope = signed(release);
  const publish = (token: string, payload = envelope) => app.inject({ method: 'PUT', url, headers: bearer(token), payload });
  const read = (token: string) => app.inject({ method: 'GET', url, headers: bearer(token) });
  assert.equal((await publish(f.worker.token)).statusCode, 403);
  assert.equal((await publish(f.a.admin_token)).statusCode, 200);
  assert.equal((await publish(f.a.admin_token, { ...envelope, payload: '{}' })).statusCode, 422);
  assert.equal((await read(f.b.admin_token)).json().release, null);
  assert.equal((await read(f.b.workers[0]!.token)).statusCode, 403);
  await app.close();
  app = await openCenter(setup);
  assert.deepEqual((await read(f.worker.token)).json().release, envelope);
});

test('更新器验签和校验后才安装，版本不符时恢复原包，禁止重复安装', async t => {
  const { installRelease } = await import('../worker-dsh/native/updater.ts');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'beacon-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = join(root, 'old.tgz');
  await writeFile(previous, 'original');
  const calls: string[] = [];
  const options = { directory: root, previous, current: '1.22.0', key: keys.publicKey,
    envelope: signed(release), download: async () => bytes,
    installedVersion: async () => '1.22.0', install: async (file: string) => { calls.push(file); } };
  await assert.rejects(installRelease({ ...options, download: async () => Buffer.from('wrong') }));
  assert.equal(calls.length, 0);
  await assert.rejects(installRelease(options), /恢复/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], previous);
  await installRelease({ ...options, installedVersion: async () => release.version });
  assert.equal(calls.length, 2);
});

test('更新目标从实际安装路径识别，拒绝跨 Profile 更新', async () => {
  const { installedProfile } = await import('../worker-dsh/native/update-check.ts');
  const { resolve } = await import('node:path');
  const home = resolve('test-dsh');
  const path = resolve(home, 'profiles', 'web', 'node_modules', '@beacon', 'dsh-plugin', 'package.json');
  assert.equal(installedProfile(home, path), 'web');
  assert.throws(() => installedProfile(home, path, 'desktop'));
  assert.throws(() => installedProfile(home, resolve('package.json')));
});

test('发布工具用环境中的私钥签名，安装包和公钥可独立校验', async () => {
  const { signPackage } = await import('../worker-dsh/sign-package.ts');
  const envelope = signPackage(bytes, release.version, release.minimum, release.url,
    keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  assert.deepEqual(verifyRelease(envelope, keys.publicKey), release);
  assert.throws(() => signPackage(bytes, release.version, release.minimum, 'http://example.org/x', ''));
});

test('自动升级前保护本机新增模块和修改过的脚本，保留运行时配置', async t => {
  const { snapshotPlugin, verifyInstalledFiles } = await import('../worker-dsh/native/installed-files.ts');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'beacon-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'vendor'));
  await writeFile(join(root, 'index.js'), 'original');
  await writeFile(join(root, 'vendor', 'flow.js'), 'flow');
  const expected = await snapshotPlugin(root);
  await writeFile(join(root, 'installed-files.json'), JSON.stringify(expected));
  await verifyInstalledFiles(root);
  await writeFile(join(root, 'chat.js'), 'custom');
  await assert.rejects(verifyInstalledFiles(root), /本机/);
  await rm(join(root, 'chat.js'));
  await writeFile(join(root, 'vendor', 'flow.js'), 'changed');
  await assert.rejects(verifyInstalledFiles(root), /本机/);
});

test('自动升级前校验随插件发布的 Skill 正文', async t => {
  const { snapshotPlugin, verifyInstalledFiles } = await import('../worker-dsh/native/installed-files.ts');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'beacon-skill-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'skills', 'beacon-task-report');
  const skill = join(directory, 'SKILL.md');
  await mkdir(directory, { recursive: true });
  await writeFile(skill, 'original');
  const expected = await snapshotPlugin(root);
  await writeFile(join(root, 'installed-files.json'), JSON.stringify(expected));
  await verifyInstalledFiles(root);
  await writeFile(skill, 'changed');
  await assert.rejects(verifyInstalledFiles(root), /本机/);
  await rm(skill);
  await assert.rejects(verifyInstalledFiles(root), /本机/);
});
