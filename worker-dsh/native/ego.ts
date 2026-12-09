import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { observeLiepinPage } from './liepin.ts';
import type { Browser, BrowserPage, Observation } from './runner.ts';

const exec = promisify(execFile);
const marker = 'BEACON_RESULT ';
const launchEnv = () => Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'XDG_RUNTIME_DIR']
  .map(name => [name, process.env[name]]));

export class EgoBrowser implements Browser {
  private readonly command: string;
  constructor(command: string) { this.command = command; }

  private async evaluate<T>(body: string, signal?: AbortSignal, timeout = 15_000): Promise<T> {
    const script = `let result;\n${body}\nconsole.log(${JSON.stringify(marker)} + JSON.stringify(result ?? null));`;
    const result = await exec(this.command, ['nodejs', '-e', script], { env: launchEnv(), signal, timeout, maxBuffer: 256_000 });
    const line = (result.stdout + '\n' + result.stderr).split(/\r?\n/).findLast(row => row.startsWith(marker));
    if (!line) throw new Error('Ego Browser 没有返回结果');
    return JSON.parse(line.slice(marker.length));
  }

  async profiles(signal: AbortSignal) {
    const profiles = await this.evaluate<unknown>('const available = await profiles(); result = available.map(profile => profile.id);', signal, 8000);
    if (!Array.isArray(profiles) || !profiles.every(id => typeof id === 'string')) throw new Error('Ego Profile 响应无效');
    return profiles as string[];
  }

  async open(profile: string, claim: string, signal: AbortSignal): Promise<BrowserPage> {
    const name = 'Beacon ' + claim;
    const byName = `${JSON.stringify(name)}, { profileId: ${JSON.stringify(profile)} }`;
    let spaceId: number;
    try {
      spaceId = await this.evaluate<number>(`const task = await taskSpace(${byName}); result = task.spaceId;`, signal);
      if (!Number.isSafeInteger(spaceId)) throw new Error('Ego 任务空间响应无效');
    } catch (error) {
      await this.evaluate(`const entry = (await listTaskSpaces()).find(s => s.name === ${JSON.stringify(name)} && s.ownership === 'agent');
        if (entry) { const task = await taskSpace(entry.id); await task.finish({ keep: [] }); }`, undefined, 6000).catch(() => {});
      throw error;
    }
    const binding = `const task = await taskSpace(${spaceId}); const page = task.page('p1');\n`;
    return {
      navigate: async (url, stop) => {
        await this.evaluate(binding + `await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded', timeout: 25000 });`, stop, 32_000);
      },
      observe: stop => this.evaluate<Observation>(binding + `const observe = (${observeLiepinPage.toString()});
        try { await page.waitForFunction(observe, undefined, { timeout: 18000 }); } catch {}
        const observed = await page.evaluate(observe); result = observed ?? { status: 'changed' };`, stop, 25_000),
      capture: async stop => {
        const dir = await mkdtemp(join(tmpdir(), 'beacon-ego-'));
        const path = join(dir, 'screenshot.png');
        try {
          await this.evaluate(binding + `await page.screenshot({ path: ${JSON.stringify(path)} });`, stop, 23_000);
          return await readFile(path, { signal: stop });
        } finally { await rm(dir, { recursive: true, force: true }); }
      },
      close: async () => {
        await this.evaluate(`const task = await taskSpace(${spaceId}); await task.finish({ keep: [] });`, undefined, 8000);
      },
    };
  }
}
