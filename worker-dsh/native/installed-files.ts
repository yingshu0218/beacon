import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export async function snapshotPlugin(root: string) {
  const files: Record<string, string> = {};
  async function visit(prefix: string) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (name === 'installed-files.json' || entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) throw new Error('本机插件包含链接，暂停升级');
      if (entry.isDirectory()) {
        await visit(name + '/');
      } else if (entry.isFile() && (/\.(?:[mc]?js|json|pem|yml|svg)$/.test(name) || /^skills\/[^/]+\/SKILL\.md$/.test(name))) {
        files[name] = createHash('sha256').update(await readFile(join(root, name))).digest('hex');
      }
    }
  }
  await visit('');
  return files;
}

export async function verifyInstalledFiles(root: string) {
  const expected = JSON.parse(await readFile(join(root, 'installed-files.json'), 'utf8'));
  if (!isDeepStrictEqual(expected, await snapshotPlugin(root)))
    throw new Error('本机插件文件有改动，暂停自动升级');
}
