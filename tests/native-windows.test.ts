import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { defaultEgoCommand, egoLaunchEnv } from '../worker-dsh/native/ego.ts';

test('native bundle applies on Windows without pinning DSH', () => {
  const manifest = JSON.parse(readFileSync(new URL('../worker-dsh/native/package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.dsh.bundle.platforms.includes('win32'));
  assert.ok(manifest.dsh.bundle.platforms.includes('darwin'));
  assert.equal(manifest.engines.dsh, undefined);
});

test('Windows uses the installed Ego executable and passes Windows runtime paths only', () => {
  const profile = String.raw`C:\Users\Beacon User`;
  assert.equal(defaultEgoCommand('win32', profile), profile + String.raw`\.local\share\ego\active_version_dir\ego-browser.exe`);
  assert.equal(defaultEgoCommand('darwin', '/Users/beacon'), '/Users/beacon/.local/bin/ego-browser');
  assert.deepEqual(egoLaunchEnv('win32', { Path: 'path', SystemRoot: 'root', USERPROFILE: profile,
    LOCALAPPDATA: 'local', TEMP: 'temp', BEACON_DSH_TOKEN: 'fixture' }),
  { Path: 'path', SystemRoot: 'root', USERPROFILE: profile, LOCALAPPDATA: 'local', TEMP: 'temp' });
});

test('unconfigured bundles explain the missing endpoint in the host log', async t => {
  const { apply } = await import('../worker-dsh/native/index.ts');
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  apply({} as Parameters<typeof apply>[0], {} as Parameters<typeof apply>[1]);
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /config_endpoint_missing/);
});

test('Windows-capable bundle identifies itself separately from the macOS-only release', async () => {
  const { pluginVersion } = await import('../worker-dsh/native/mcp-client.ts');
  const manifest = JSON.parse(readFileSync(new URL('../worker-dsh/native/package.json', import.meta.url), 'utf8'));
  assert.notEqual(manifest.version, '1.5.0');
  assert.equal(pluginVersion, manifest.version);
});

test('Ego 命令不再限定绝对路径：支持 ~、PATH 命令名与自动探测', async () => {
  const { resolveEgoCommand, egoCommandCandidates, searchPath } = await import('../worker-dsh/native/ego.ts');
  const exists = (allowed: string[]) => (path: string) => allowed.includes(path);

  // 1) 绝对路径
  assert.equal(resolveEgoCommand('/opt/ego/ego-browser', { platform: 'darwin', exists: exists(['/opt/ego/ego-browser']) }), '/opt/ego/ego-browser');
  // 2) ~ 展开
  assert.equal(resolveEgoCommand('~/.local/bin/ego-browser',
    { platform: 'darwin', home: '/Users/beacon', exists: exists(['/Users/beacon/.local/bin/ego-browser']) }),
    '/Users/beacon/.local/bin/ego-browser');
  // 3) PATH 命令名
  assert.equal(resolveEgoCommand('ego-browser', { platform: 'darwin', env: { PATH: '/a:/opt/tools' },
    exists: exists(['/a/ego-browser', '/opt/tools/ego-browser']) }), '/a/ego-browser');
  // 4) 不写则按平台候选探测
  const candidates = egoCommandCandidates('darwin', '/Users/beacon', {});
  assert.equal(resolveEgoCommand(undefined, { platform: 'darwin', home: '/Users/beacon',
    exists: exists([candidates[0]!]) }), candidates[0]);
  // 5) 找不到时给出可操作的信息
  assert.throws(() => resolveEgoCommand('ego-browser', { env: { PATH: '' }, exists: () => false }),
    /PATH/);
  assert.throws(() => resolveEgoCommand('/missing/ego', { platform: 'darwin', exists: () => false }), /不存在/);
  assert.throws(() => resolveEgoCommand(undefined, { platform: 'linux', home: '/home/x', env: {},
    exists: () => false }), /egoCommand/);
});

test('Windows 上用 .cmd 会明确拒绝，PATH 里优先 .exe', async () => {
  const { resolveEgoCommand, assertRunnableCommand, searchPath } = await import('../worker-dsh/native/ego.ts');
  const winExists = (allowed: string[]) => (path: string) => allowed.includes(path);
  const cmdPath = String.raw`C:\Tools\ego\ego-browser.cmd`;
  assert.throws(() => assertRunnableCommand(cmdPath, 'win32'), /\.exe/);
  // .exe 排在 .cmd 前面
  const exe = String.raw`C:\Tools\ego\ego-browser.exe`;
  const cmd = String.raw`C:\Tools\ego\ego-browser.cmd`;
  const found = searchPath('ego-browser', 'win32', { PATH: String.raw`C:\Tools\ego`, PATHEXT: '.COM;.EXE;.CMD' },
    path => path === exe || path === cmd);
  assert.equal(found, exe, '.exe 必须优先于 .cmd');
  assert.equal(resolveEgoCommand(String.raw`C:\Tools\ego\ego-browser.exe`,
    { platform: 'win32', exists: winExists([String.raw`C:\Tools\ego\ego-browser.exe`]) }),
    String.raw`C:\Tools\ego\ego-browser.exe`);
});

test('Windows 环境变量透传补齐 shell 所需项', async () => {
  const { egoLaunchEnv } = await import('../worker-dsh/native/ego.ts');
  const env = egoLaunchEnv('win32', { Path: 'p', SystemRoot: 'r', COMSPEC: 'c', PATHEXT: 'x',
    TEMP: 't', BEACON_DSH_TOKEN: 'secret' });
  assert.equal(env.COMSPEC, 'c');
  assert.equal(env.PATHEXT, 'x');
  assert.equal(env.BEACON_DSH_TOKEN, undefined);
});

test('执行脚本随插件发布：从包内读取，注入工作区路径', async () => {
  const { bundledScript, renderPostingScript } = await import('../worker-dsh/native/posting.ts');
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  // 包内路径必须是 vendor/ 下的文件，而不是工作区的 runner/
  const scriptPath = bundledScript('publish-flow.js');
  assert.match(scriptPath, /vendor[\\/]publish-flow\.js$/);
  assert.doesNotMatch(scriptPath, /[\\/]runner[\\/]/);

  const template = readFileSync(new URL('../worker-dsh/native/vendor/publish-flow.js', import.meta.url), 'utf8');
  // 模板里不允许出现任何写死的绝对路径
  assert.doesNotMatch(template, /\/Users\//, '模板不能包含本机绝对路径');
  assert.ok(template.includes('__BEACON_WORKSPACE__'));
  assert.ok(template.includes('__BEACON_SCRIPTS_URL__'));

  const workspace = resolve('work', '猎聘操作');
  const scriptsDirectory = resolve('plugin', 'vendor');
  const rendered = renderPostingScript(template, { workspace, scriptsDirectory });
  assert.ok(rendered.includes(JSON.stringify(workspace)));
  assert.ok(rendered.includes(pathToFileURL(scriptsDirectory).href));
  assert.doesNotMatch(rendered, /__BEACON_/, '占位符必须全部被替换');
  assert.ok(dirname(scriptPath).endsWith('vendor'));
});

test('Windows PATH skips wrappers in earlier directories and accepts quoted entries', async () => {
  const { searchPath } = await import('../worker-dsh/native/ego.ts');
  const wrapper = String.raw`C:\Shims\ego-browser.cmd`;
  const executable = String.raw`C:\Program Files\Ego\ego-browser.exe`;
  assert.equal(searchPath('ego-browser', 'win32', {
    Path: String.raw`C:\Shims;"C:\Program Files\Ego"`, PATHEXT: '.CMD;.EXE',
  }, path => path === wrapper || path === executable), executable);
});

test('posting script preserves Windows workspace backslashes in JavaScript', async () => {
  const { renderPostingScript } = await import('../worker-dsh/native/posting.ts');
  const workspace = 'C:\\Users\\Beacon User\\招聘';
  const source = renderPostingScript('return "__BEACON_WORKSPACE__";', { workspace, scriptsDirectory: '.' });
  assert.equal(new Function(source)(), workspace);
});
