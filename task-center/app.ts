import Fastify, { type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { mkdir, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { extname, join } from 'node:path';
import type { Config, Principal } from './config.ts';
import { ApiError, forbidden, id, invalid, timing, type Completion, type CreateTask } from './model.ts';
import { openStore, type Store } from './storage/store.ts';
import { TaskService } from './service.ts';

declare module 'fastify' {
  interface FastifyInstance { store: Store; service: TaskService }
  interface FastifyRequest { principal: Principal }
}
const string = { type: 'string', minLength: 1 };
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const owner = { executor_id: string, claim_id: string };
type Owner = { executor_id: string; claim_id: string };
type TaskParams = { task_id: string };
const executionError = object({ code: string, message: { type: 'string' }, retryable: { type: 'boolean' } });
function worker(req: FastifyRequest) {
  if (req.principal.role !== 'worker') throw forbidden();
  return req.principal;
}
function admin(req: FastifyRequest) {
  if (req.principal.role !== 'admin') throw forbidden();
  return req.principal.clientId;
}

export async function buildApp(config: Config, clock: () => Date = () => new Date()) {
  const app = Fastify({ logger: false, ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } } });
  const store = await openStore(config, clock());
  const service = new TaskService(store, config, clock);
  app.decorate('store', store);
  app.decorate('service', service);
  let timer: NodeJS.Timeout | undefined, scanning: Promise<void> | undefined;
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await scanning;
    await store.db.destroy();
  });
  app.addHook('onReady', async () => {
    timer = setInterval(() => {
      if (!scanning) scanning = service.sweep().catch(() => { console.error('任务锁回收失败'); }).finally(() => { scanning = undefined; });
    }, timing.scanMs);
    timer.unref();
  });
  app.decorateRequest('principal');
  app.addHook('onRequest', async req => { req.principal = config.authenticate(req.headers.authorization); });
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    if (err.validation || (err.statusCode && err.statusCode >= 400 && err.statusCode < 500)) {
      return reply.code(422).send({ error: { code: 'INVALID_REQUEST', message: '请求参数或文件格式不合法' } });
    }
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: '任务中心处理请求失败' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } }));
  try {
    await app.register(multipart, { limits: { fileSize: Infinity, files: 1 } });
    const base = '/api/v1';
    app.post<{ Body: CreateTask }>(base + '/tasks', { schema: { body: object({
      client_id: string, task_type_id: string, params: {}, account_id: nullable(string), idempotency_key: string,
    }, ['client_id', 'task_type_id', 'params', 'idempotency_key']) } }, async (req, reply) => {
      const { created, ...response } = await service.create(admin(req), req.body);
      return reply.code(created ? 201 : 200).send(response);
    });
    app.get<{ Params: TaskParams }>(base + '/tasks/:task_id', async req => service.detail(admin(req), req.params.task_id));
    app.post<{ Body: { name: string; kinds: string[]; version: string } }>(base + '/executors/register', { schema: { body: object({
      name: string, version: string, kinds: { type: 'array', minItems: 1, items: string },
    }) } }, async req => service.register(worker(req), req.body.name, req.body.kinds));
    app.post<{ Params: { executor_id: string } }>(base + '/executors/:executor_id/claim', { schema: { body: object({}) } },
      async req => service.claim(worker(req), req.params.executor_id));
    app.post<{ Params: TaskParams; Body: Owner }>(base + '/tasks/:task_id/heartbeat', { schema: {
      body: object({ ...owner, progress: { type: 'string' } }, Object.keys(owner)),
    } }, async req => service.heartbeat(worker(req), req.body.executor_id, req.params.task_id, req.body.claim_id));
    app.post<{ Params: TaskParams; Body: Owner & Completion }>(base + '/tasks/:task_id/complete', { schema: { body: {
      ...object({ ...owner, outcome: { enum: ['succeeded', 'failed', 'waiting_human'] }, result: {},
        error: nullable(executionError), wait_reason: nullable(string) }, [...Object.keys(owner), 'outcome']),
      allOf: [
        { if: { properties: { outcome: { const: 'failed' } } }, then: { required: ['error'], properties: { error: executionError } } },
        { if: { properties: { outcome: { const: 'waiting_human' } } }, then: { required: ['wait_reason'], properties: { wait_reason: string } } },
      ],
    } } }, async req => service.complete(worker(req), req.body.executor_id, req.params.task_id, req.body.claim_id, req.body));
    const artifactDir = join(config.dataDir, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    app.post<{ Params: TaskParams }>(base + '/tasks/:task_id/artifacts', async req => {
      const identity = worker(req);
      if (!req.isMultipart()) throw invalid('证据需要 multipart 表单');
      const key = id('art');
      const fields = new Map<string, string>();
      let filename: string | undefined;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'file') {
            if (part.fieldname !== 'file' || filename) { part.file.resume(); throw invalid('需要一个 file 字段'); }
            const extension = extname(part.filename ?? '');
            filename = key + (/^\.[a-z0-9]{1,12}$/i.test(extension) ? extension : '');
            await pipeline(part.file, createWriteStream(join(artifactDir, filename), { flags: 'wx' }));
            if (part.file.truncated) throw invalid('证据文件不完整');
          } else {
            if (!['executor_id', 'claim_id', 'kind'].includes(part.fieldname) || fields.has(part.fieldname) ||
                typeof part.value !== 'string' || part.valueTruncated) throw invalid('证据字段不合法');
            fields.set(part.fieldname, part.value);
          }
        }
        const executor = fields.get('executor_id'), claim = fields.get('claim_id'), kind = fields.get('kind');
        if (!executor || !claim || !filename || (kind !== 'log' && kind !== 'file' && kind !== 'screenshot')) throw invalid('证据字段不完整');
        return await service.addArtifact(identity, executor, req.params.task_id, claim, kind, key, filename);
      } catch (e) {
        if (filename) await rm(join(artifactDir, filename), { force: true });
        throw e;
      }
    });
    await app.ready();
    return app;
  } catch (error) { await app.close(); throw error; }
}
