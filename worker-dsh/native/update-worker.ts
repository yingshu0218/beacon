import { runUpdate, type UpdateJob } from './updater.ts';

process.once('message', async (job: UpdateJob) => {
  try {
    await runUpdate(job);
    process.exitCode = 0;
  } catch {
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
});
