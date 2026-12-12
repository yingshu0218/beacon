import { createHash, createPublicKey } from 'node:crypto';
import { verifyRelease } from '../worker-dsh/native/plugin-release.ts';
import Fastify, { type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { mkdir, open, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { basename, extname, join } from 'node:path';
import type { Config, Principal } from './config.ts';
import { ApiError, dispatchModes, forbidden, id, invalid, missing, statuses, timing,
  type Completion, type CreateTask, type DailyPlanCreate, type ProjectCreate, type ProjectFields, type Status,
  type PutScript, type BindScript } from './model.ts';
import { assignmentFields, dailyPlanInput, executionPlanningFields, projectFields, projectInput, projectRequired, scheduleEdit, scheduleItem, taskId, utcTimestamp } from './contracts.ts';
import { openStore, type Store } from './storage/store.ts';
import { TaskService } from './service.ts';
import { registerMcp } from './mcp.ts';
import { registerEntryMcp } from './entry-mcp.ts';
import { registerWebAuth } from './web-auth.ts';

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
  if (req.principal.role !== 'worker' || req.principal.mcpKind) throw forbidden();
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
  app.decorateRequest('principal');
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    if (err.validation || (err.statusCode && err.statusCode >= 400 && err.statusCode < 500)) {
      return reply.code(422).send({ error: { code: 'INVALID_REQUEST', message: '请求参数或文件格式不合法' } });
    }
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: '任务中心处理请求失败' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } }));
  try {
    registerWebAuth(app, config, clock);
    const artifactDir = join(config.dataDir, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    const connections = registerMcp(app, service, clock, artifactDir);
    app.addHook('onReady', async () => {
      function tick() {
        if (scanning) return;
        const plans = async () => {
          for (const { client, target } of await service.scheduleDaily()) void connections.notifyQueue(client, target);
        };
        scanning = Promise.all([
          service.sweep().catch(() => { console.error('任务锁回收失败'); }),
          plans().catch(() => { console.error('每日计划调度失败'); }),
        ]).then(() => { scanning = undefined; });
      }
      tick();
      timer = setInterval(tick, timing.scanMs);
      timer.unref();
    });
    registerEntryMcp(app, service, (client, target) => connections.notifyQueue(client, target));
    await app.register(multipart, { limits: { fileSize: Infinity, files: 1 } });
    const base = '/api/v1';
    const enrollments = base + '/device-enrollments';
    app.post<{ Body: { name: string; platform: string } }>(enrollments, {
      config: { enrollmentEndpoint: true }, bodyLimit: 1024,
      schema: { body: object({ name: { ...string, maxLength: 64, pattern: '^[^\\x00-\\x1f\\x7f]+$' },
        platform: { enum: ['win32', 'darwin'] } }) },
    }, async (req, reply) => {
      const clientId = config.enrollmentClientId;
      const token = /^Bearer (dsh_[0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw forbidden();
      reply.header('Cache-Control', 'no-store');
      let known: Principal | undefined;
      try { known = config.authenticate(req.headers.authorization); }
      catch (error) {
        if (!(error instanceof ApiError && error.statusCode === 401)) throw error;
      }
      if (known) {
        if (known.role !== 'worker' || known.mcpKind !== 'dsh') throw forbidden();
        const approved = await store.read(repo => repo.approvedDevice(known.clientId, known.hash));
        if (!approved) throw forbidden();
        return approved;
      }
      if (!clientId) throw missing('设备审批入口');
      const hash = createHash('sha256').update(token).digest('hex');
      return store.write(repo => repo.enrollDevice(clientId, hash, req.body.name, req.body.platform, clock().toISOString()));
    });
    app.get(enrollments, async req => {
      const clientId = admin(req);
      return { devices: await store.read(repo => repo.pendingDevices(clientId, clock().toISOString())) };
    });
    app.post<{ Params: { id: string } }>(enrollments + '/:id/approve', async req => {
      const clientId = admin(req);
      const device = await store.write(repo => repo.approveDevice(clientId, req.params.id, clock().toISOString()));
      config.bindDevice(clientId, device.name, device.token_hash);
      return { status: 'approved' };
    });
    app.get(base + '/plugin-release', async (req, reply) => {
      const identity = req.principal;
      if (identity.role === 'worker' && identity.mcpKind !== 'dsh') throw forbidden();
      reply.header('Cache-Control', 'no-store');
      return { release: await store.read(repo => repo.pluginRelease(identity.clientId)) };
    });
    app.put<{ Body: { payload: string; signature: string } }>(base + '/plugin-release', {
      schema: { body: object({ payload: string, signature: string }) }, bodyLimit: 16384,
    }, async req => {
      const clientId = admin(req);
      if (!config.releasePublicKey) throw new ApiError(503, 'RELEASE_DISABLED', '尚未配置发布验签公钥');
      try { verifyRelease(req.body, createPublicKey(config.releasePublicKey)); }
      catch { throw invalid('插件版本清单或签名无效'); }
      await store.write(repo => repo.publishPluginRelease(clientId, req.body, clock().toISOString()));
      return { release: req.body };
    });
    const taskIdentity = { client_id: string, task_type_id: string, idempotency_key: string };
    app.post<{ Body: CreateTask }>(base + '/tasks', { schema: { body: { oneOf: [
      object({ ...taskIdentity, params: {}, account_id: nullable(string), dispatch_mode: { enum: dispatchModes } }, [...Object.keys(taskIdentity), 'params']),
      object({ ...taskIdentity, ...assignmentFields, ...executionPlanningFields },
        [...Object.keys(taskIdentity), 'task_name', 'target_executor_id']),
    ] } } }, async (req, reply) => {
      const { created, ...response } = await service.create(admin(req), req.body);
      if (created && 'dispatch_mode' in req.body && req.body.dispatch_mode === 'immediate') void connections.notifyQueue(req.principal.clientId);
      return reply.code(created ? 201 : 200).send(response);
    });
    app.post<{ Params: TaskParams }>(base + '/tasks/:task_id/dispatch', { schema: { body: object({}) } }, async req => {
      const client = admin(req);
      const { target, changed, ...response } = await service.dispatch(client, req.params.task_id);
      if (changed) void connections.notifyQueue(client, target);
      return response;
    });
    app.get<{ Querystring: { limit?: string; before?: string; status?: Status; task_type_id?: string; project_id?: string } }>(base + '/tasks', { schema: {
      querystring: object({ limit: { type: 'string', pattern: '^(?:[1-9][0-9]?|100)$' }, before: string,
        status: { enum: statuses }, task_type_id: string, project_id: string }, []),
    } }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { limit, before, status, task_type_id, project_id } = req.query;
      return service.list(admin(req), Number(limit ?? 50), before, status, task_type_id, project_id);
    });
    app.post<{ Body: { site_id: 'xiaohongshu'; label: string; executor_id: string } }>(base + '/accounts', {
      schema: { body: object({ site_id: { const: 'xiaohongshu' }, label: { ...string, maxLength: 120 }, executor_id: string }) },
    }, async (req, reply) => {
      const { created, account } = await service.registerAccount(admin(req), req.body);
      return reply.code(created ? 201 : 200).send({ account });
    });
    app.patch<{ Params: { id: string } }>(base + '/accounts/:id', {
      schema: { body: object({ status: { const: 'active' } }) },
    }, async req => service.restoreAccount(admin(req), req.params.id));
    app.get(base + '/task-catalog', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return service.catalog(admin(req));
    });
    // 只改中文显示名：模板 id 仍是唯一调用名，版本也不动，已登记的执行器不受影响。
    app.patch<{ Params: { task_type_id: string }; Body: { name: string | null } }>(base + '/task-types/:task_type_id', {
      schema: { body: object({ name: { anyOf: [{ type: 'string', minLength: 1, maxLength: 120 }, { type: 'null' }] } }) },
    }, async req => service.renameTemplate(admin(req), req.params.task_type_id, req.body.name));
    app.get<{ Querystring: { from: string; until: string; include_drafts?: 'true' } }>(base + '/execution-board', {
      schema: { querystring: object({ from: utcTimestamp, until: utcTimestamp, include_drafts: { const: 'true' } }, ['from', 'until']) },
    }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return service.executionBoard(admin(req), req.query.from, req.query.until, req.query.include_drafts === 'true');
    });
    app.patch<{ Params: TaskParams; Body: { planned_at: string | null; expected_planned_at: string | null } }>(base + '/tasks/:task_id/schedule', {
      schema: { params: object({ task_id: taskId }), body: scheduleEdit },
    }, async req => service.saveScheduleTime(admin(req), req.params.task_id, req.body.planned_at, req.body.expected_planned_at));
    app.post<{ Body: { tasks: { task_id: string; planned_at: string; expected_planned_at?: string | null }[] } }>(base + '/execution-board/dispatch', {
      schema: { body: object({ tasks: { type: 'array', minItems: 1, maxItems: 100, items: scheduleItem } }) },
    }, async req => {
      const client = admin(req);
      const receipts = await service.dispatchSchedule(client, req.body.tasks);
      for (const target of new Set(receipts.filter(receipt => receipt.changed).map(receipt => receipt.target))) {
        void connections.notifyQueue(client, target);
      }
      return { tasks: receipts.map(({ target: _target, changed: _changed, ...receipt }) => receipt) };
    });
    app.get(base + '/daily-plans', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return service.dailyPlans(admin(req));
    });
    app.post<{ Body: DailyPlanCreate }>(base + '/daily-plans', {
      schema: { body: dailyPlanInput },
    }, async (req, reply) => {
      const { created, plan } = await service.saveDailyPlan(admin(req), req.body);
      return reply.code(created ? 201 : 200).send({ plan });
    });
    app.patch<{ Params: { plan_id: string }; Body: { enabled: boolean } }>(base + '/daily-plans/:plan_id', {
      schema: { body: object({ enabled: { type: 'boolean' } }) },
    }, async req => service.enableDailyPlan(admin(req), req.params.plan_id, req.body.enabled));
    app.get<{ Querystring: { task_type_id?: string } }>(base + '/projects', {
      schema: { querystring: object({ task_type_id: string }, []) },
    }, async req => service.projects(admin(req), req.query.task_type_id));
    app.get<{ Params: { project_id: string } }>(base + '/projects/:project_id',
      async req => service.project(admin(req), req.params.project_id));
    app.post<{ Body: ProjectCreate }>(base + '/projects', { schema: { body: object(projectInput, projectRequired) } }, async (req, reply) => {
      const { created, project } = await service.saveProject(admin(req), req.body);
      return reply.code(created ? 201 : 200).send({ project });
    });
    app.patch<{ Params: { project_id: string }; Body: Partial<ProjectFields> }>(base + '/projects/:project_id',
      { schema: { body: object(projectFields, []) } }, async req => service.editProject(admin(req), req.params.project_id, req.body));
    app.post<{ Body: PutScript }>(base + '/scripts', { bodyLimit: 2 * 1024 * 1024, schema: { body: object({
      name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' },
      version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      platform: { enum: ['any', 'darwin', 'win32', 'linux'] },
      entry: { type: 'string', pattern: '^[A-Za-z0-9._-]+\\.js$' },
      api_version: { type: 'integer', minimum: 1, maximum: 100 },
      source: { type: 'string', minLength: 1, maxLength: 1024 * 1024 },
    }) } }, async (req, reply) => reply.code(201).send({ script: await service.putScript(admin(req), req.body) }));
    app.get<{ Querystring: { name?: string } }>(base + '/scripts',
      async req => ({ scripts: await service.listScripts(admin(req), req.query.name) }));
    app.put<{ Params: { task_type_id: string }; Body: BindScript }>(base + '/task-types/:task_type_id/scripts', { schema: { body: object({
      task_type_version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      script_name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' },
      api_version: { type: 'integer', minimum: 1, maximum: 100 },
      pinned_version: { anyOf: [{ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' }] },
    }, ['task_type_version', 'script_name', 'api_version']) } }, async req =>
      service.bindScript(admin(req), req.params.task_type_id, req.body));
    app.get<{ Params: { task_type_id: string }; Querystring: { version: string } }>(base + '/task-types/:task_type_id/scripts',
      async req => service.getBinding(admin(req), req.params.task_type_id, Number(req.query.version)));
    app.delete<{ Params: { task_type_id: string }; Querystring: { version: string } }>(base + '/task-types/:task_type_id/scripts',
      async req => service.unbindScript(admin(req), req.params.task_type_id, Number(req.query.version)));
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
    app.get<{ Params: TaskParams & { artifact_id: string } }>(base + '/tasks/:task_id/artifacts/:artifact_id', async (req, reply) => {
      const artifact = await service.downloadArtifact(admin(req), req.params.task_id, req.params.artifact_id);
      if (basename(artifact.path) !== artifact.path) throw missing('证据');
      const file = await open(join(artifactDir, artifact.path), 'r').catch(error => {
        if (error.code === 'ENOENT') throw missing('证据');
        throw error;
      });
      const png = artifact.kind === 'screenshot' && extname(artifact.path).toLowerCase() === '.png';
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', (png ? 'inline' : 'attachment') + '; filename="' + artifact.path + '"');
      return reply.type(png ? 'image/png' : 'application/octet-stream').send(file.createReadStream());
    });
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
