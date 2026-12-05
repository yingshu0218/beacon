import { buildApp } from './app.ts';
import { readConfig } from './config.ts';

const app = await buildApp(readConfig());
try {
  const address = await app.listen({ host: process.env.BEACON_HOST ?? '127.0.0.1', port: Number(process.env.BEACON_PORT ?? 3000) });
  console.log('任务中心已启动 ' + address);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void app.close(); });
} catch (error) { await app.close(); throw error; }
