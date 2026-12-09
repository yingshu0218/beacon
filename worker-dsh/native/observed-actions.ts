import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ObservedActionId, ObservedActionRun } from '../../task-center/native-observation.d.ts';

export interface ActionTrace { directory: string; filenamePrefix: string; from: string; until?: string }

const actionIds = ['goto', 'customer.pick', 'title.fill', 'category.pick', 'city.pick', 'salary.pick', 'years.pick',
  'edu.pick', 'desc.fill', 'agreement.check', 'screenshot.pre', 'submit', 'screenshot.post'] as const satisfies readonly ObservedActionId[];
const known = new Set<string>(actionIds);
const fileSuffix = /(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.jsonl$/;
const maxBytes = 128 * 1024;

export function validActionTrace(trace: ActionTrace) {
  const utc = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  return typeof trace.directory === 'string' && isAbsolute(trace.directory) && typeof trace.filenamePrefix === 'string'
    && /^[A-Za-z0-9_-]{2,40}$/.test(trace.filenamePrefix) && utc(trace.from)
    && (trace.until === undefined || (utc(trace.until) && trace.until >= trace.from));
}

function parseActions(source: string) {
  const steps: ObservedActionRun['steps'] = {};
  let latest = 0;
  // The writer appends a newline after each event. Skip a partial line while it is being written.
  for (const line of source.split('\n').slice(0, -1)) {
    let row: { step?: unknown; phase?: unknown; at?: unknown; ms?: unknown; ok?: unknown; blocked?: unknown } | null;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.step !== 'string' || !known.has(row.step)) continue;
    const step = row.step as ObservedActionId;
    if (row.blocked === true && step === 'goto' && steps.goto?.status === 'completed') {
      steps.goto.status = 'stopped';
    } else if (row.phase === 'start') {
      steps[step] = { status: 'running' };
    } else if (row.phase === 'end' && typeof row.ok === 'boolean' && steps[step]?.status === 'running') {
      const duration = typeof row.ms === 'number' && Number.isFinite(row.ms) && row.ms >= 0 && row.ms <= 86_400_000
        ? { duration_ms: Math.round(row.ms) } : {};
      steps[step] = { status: row.ok ? 'completed' : 'failed', ...duration };
    } else continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (Number.isFinite(at)) latest = Math.max(latest, at);
  }
  return { steps, latest };
}

async function readRun(path: string, sessionRunning: boolean, now: number): Promise<ObservedActionRun | undefined> {
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile() || !info.size || info.size > maxBytes) return;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await input.read(buffer, 0, buffer.length, 0);
    const { steps, latest } = parseActions(buffer.toString('utf8', 0, bytesRead));
    const actions = Object.values(steps);
    if (!actions.length) return;
    const report = await lstat(path.slice(0, -1)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const failed = actions.some(step => step.status === 'failed');
    const blocked = actions.some(step => step.status === 'stopped');
    const fresh = latest > 0 && latest <= now && now - latest < 5 * 60_000;
    const status = failed ? 'failed' : actionIds.every(id => steps[id]?.status === 'completed') ? 'completed'
      : sessionRunning && !report?.isFile() && !blocked && fresh ? 'running' : 'stopped';
    if (status !== 'running') for (const action of actions) if (action.status === 'running') action.status = 'stopped';
    const run_id = createHash('sha256').update(`${info.dev}:${info.ino}:${info.birthtimeMs}`).digest('hex').slice(0, 24);
    return { run_id, status, steps };
  } finally { await input.close(); }
}

export async function readActionRuns(trace: ActionTrace, sessionRunning: boolean, now = Date.now()): Promise<ObservedActionRun[]> {
  const entries = await readdir(trace.directory, { withFileTypes: true }).catch(() => []);
  const files = entries.flatMap(entry => {
    if (!entry.isFile() || !entry.name.startsWith(trace.filenamePrefix)) return [];
    const stamp = entry.name.match(fileSuffix);
    if (!stamp) return [];
    const at = `${stamp[1]}:${stamp[2]}:${stamp[3]}.${stamp[4]}Z`;
    if (at < trace.from || (trace.until && at > trace.until)) return [];
    return [{ name: entry.name, at }];
  }).sort((a, b) => a.at.localeCompare(b.at) || a.name.localeCompare(b.name));
  const runs = await Promise.all(files.slice(-12).map(({ name }) =>
    readRun(join(trace.directory, name), sessionRunning, now).catch(() => undefined)));
  return runs.filter(run => run !== undefined);
}
