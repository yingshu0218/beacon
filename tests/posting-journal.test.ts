import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PostingJournal } from '../worker-dsh/native/posting-journal.ts';

test('journal 按已批准批次重放，离线后保留首个未确认的事件，重复行不重复计量', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'beacon-posting-journal-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'events.jsonl');
  const runKey = randomUUID();
  const row = (seq: number, event: string) => JSON.stringify({ seq, run_key: runKey, position: 3, total: 4, event,
    occurred_at: `2026-01-02T03:04:0${seq}.000Z` });
  const config = { file, runKey, completedBefore: 2 };
  const journal = new PostingJournal(config);
  await writeFile(file, [row(1, 'publishing'), row(2, 'confirming'), row(2, 'confirming'), '{"partial":'].join('\n'));
  const attempts: string[] = [];
  await assert.rejects(() => journal.flush(async posting => {
    attempts.push(posting.phase);
    if (posting.phase === 'posted') throw new Error('offline');
  }), /offline/);
  assert.deepEqual(attempts, ['browser', 'posted']);
  assert.equal(journal.current?.phase, 'browser');
  await writeFile(file, [row(1, 'publishing'), row(2, 'confirming'), row(2, 'confirming'), ''].join('\n'));
  await appendFile(file, row(3, 'posted') + '\n');
  await journal.flush(async posting => { attempts.push(`${posting.phase}/${posting.job?.completed}`); });
  assert.deepEqual(attempts.slice(2), ['posted/2', 'posted/3']);
  const replay = new PostingJournal(config);
  await replay.flush(async () => {});
  assert.deepEqual(replay.current, journal.current);
  const link = join(folder, 'unapproved.jsonl');
  await symlink(file, link);
  await assert.rejects(() => new PostingJournal({ ...config, file: link }).flush(async () => {}));
});
