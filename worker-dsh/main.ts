import { sampleWorkerFromEnv } from './worker.ts';

const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown.abort());
await sampleWorkerFromEnv(process.env).run(shutdown.signal);
