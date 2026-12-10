import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { verifyRelease } from './native/plugin-release.ts';

export function signPackage(bytes: Uint8Array, version: string, minimum: string, url: string, privatePem: string) {
  const key = createPrivateKey(privatePem);
  const payload = JSON.stringify({ version, minimum, url, sha256: createHash('sha256').update(bytes).digest('hex') });
  const envelope = { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
  verifyRelease(envelope, createPublicKey(key));
  return envelope;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [url, minimum] = process.argv.slice(2);
  const key = process.env.BEACON_RELEASE_PRIVATE_KEY;
  const publicKey = process.env.BEACON_RELEASE_PUBLIC_KEY;
  if (!key || !publicKey || !url || !minimum) throw new Error('需要发布密钥、验签公钥、HTTPS 下载地址和最低兼容版本');
  const dist = new URL('./dist/', import.meta.url);
  const { version } = JSON.parse(await readFile(new URL('plugin/package.json', dist), 'utf8'));
  const archive = new URL('beacon-dsh-plugin-' + version + '.tgz', dist);
  const envelope = signPackage(await readFile(archive), version, minimum, url, key);
  verifyRelease(envelope, createPublicKey(publicKey));
  const file = new URL(archive.href + '.json');
  await writeFile(file, JSON.stringify(envelope, null, 2) + '\n', { flag: 'wx' });
  console.log(file.pathname);
}
