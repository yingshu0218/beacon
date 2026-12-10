import { createHash, verify, type KeyObject } from 'node:crypto';

export interface PluginRelease {
  version: string;
  minimum: string;
  sha256: string;
  url: string;
}

function parts(version: string) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version))
    throw new Error('插件正式版本号无效');
  return version.split('.').map(Number);
}

export function compareVersions(left: string, right: string) {
  const a = parts(left);
  const b = parts(right);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

export function verifyRelease(envelope: { payload: string; signature: string }, key: KeyObject): PluginRelease {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519'
      || typeof envelope?.payload !== 'string' || envelope.payload.length > 8192
      || typeof envelope.signature !== 'string' || envelope.signature.length !== 88
      || !verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'base64')))
    throw new Error('Beacon 插件发布签名无效');
  const release = JSON.parse(envelope.payload);
  const url = typeof release?.url === 'string' && URL.parse(release.url);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash
      || typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.sha256)
      || compareVersions(release.minimum, release.version) > 0)
    throw new Error('Beacon 插件发布清单无效');
  return release;
}

export function verifyPackage(bytes: Uint8Array, release: PluginRelease) {
  if (createHash('sha256').update(bytes).digest('hex') !== release.sha256)
    throw new Error('Beacon 插件安装包校验失败');
}

export function updateDecision(release: PluginRelease, current: string, busy: boolean, policy: 'auto' | 'manual') {
  const delta = compareVersions(current, release.version);
  if (delta === 0) return 'current';
  if (delta > 0) return 'newer';
  if (policy === 'manual' && compareVersions(current, release.minimum) >= 0) return 'available';
  return busy ? 'drain' : 'install';
}
