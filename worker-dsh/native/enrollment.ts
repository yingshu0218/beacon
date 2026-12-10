import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hostname } from 'node:os';

function deviceVariable(endpoint: URL) {
  const scope = createHash('sha256').update(endpoint.href).digest('hex');
  return 'BEACON_DEVICE_' + scope.toUpperCase();
}

export function enrollmentCredential(endpoint: URL, env = process.env) {
  const key = deviceVariable(endpoint);
  return env[key] ??= 'dsh_' + randomBytes(32).toString('hex');
}

// The candidate travels only through the child environment, never command arguments.
async function userVariable(name: string, candidate: string) {
  const root = process.env.SystemRoot;
  if (!root) throw new Error('Windows 系统目录不可用');
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    $ErrorActionPreference = 'Stop'
    $key = $env:BEACON_VARIABLE_NAME
    $mutex = [Threading.Mutex]::new($false, $key)
    try {
      if (!$mutex.WaitOne(5000)) { throw 'busy' }
      try {
        $value = [Environment]::GetEnvironmentVariable($key, 'User')
        if (!$value) {
          $value = $env:BEACON_CANDIDATE
          [Environment]::SetEnvironmentVariable($key, $value, 'User')
        }
        [Console]::Write($value)
      } finally { $mutex.ReleaseMutex() }
    } finally { $mutex.Dispose() }
  `;
  const result = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 15000, windowsHide: true, maxBuffer: 4096,
    env: { SystemRoot: root, USERPROFILE: process.env.USERPROFILE, BEACON_VARIABLE_NAME: name, BEACON_CANDIDATE: candidate },
  });
  return result.stdout.trim();
}

export async function windowsCredential(endpoint: URL, env = process.env, persist = userVariable) {
  const key = deviceVariable(endpoint);
  const credential = await persist(key, env[key] || 'dsh_' + randomBytes(32).toString('hex'));
  if (!/^dsh_[a-f0-9]{64}$/.test(credential)) throw new Error('Windows 设备凭据无效');
  env[key] = credential;
  return credential;
}

export function deviceEnrollment(endpoint: URL) {
  let pending: Promise<string> | undefined;
  let approved: string | undefined;
  return async () => {
    if (approved) return approved;
    const token = process.platform === 'win32'
      ? await (pending ??= windowsCredential(endpoint).catch(error => { pending = undefined; throw error; }))
      : enrollmentCredential(endpoint);
    const response = await fetch(new URL('./device-enrollments', endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: hostname().slice(0, 64), platform: process.platform }),
    });
    if (!response.ok) return undefined;
    const result = await response.json() as { status?: string };
    if (result.status === 'approved') approved = token;
    return approved;
  };
}
