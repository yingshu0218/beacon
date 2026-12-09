import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const dist = path('./dist/');
// A stale file must never reach the bundle: a module deleted from source would
// otherwise stay installed and keep loading.
await rm(path('./dist/compile/'), { recursive: true, force: true });
await rm(path('./dist/plugin/'), { recursive: true, force: true });
await mkdir(dist, { recursive: true });
execFileSync(path('../node_modules/.bin/tsc'), ['-p', path('./native/tsconfig.json')], { stdio: 'inherit' });
await cp(path('./dist/compile/worker-dsh/native/'), path('./dist/plugin/'), { recursive: true });
await Promise.all(['package.json', 'cordis.patch.yml', 'client.js', 'icon.svg'].map(name => cp(path('./native/' + name), path('./dist/plugin/' + name))));
execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dist, path('./dist/plugin/')], { stdio: 'inherit' });