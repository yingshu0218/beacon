import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, EmptyResultSchema, ErrorCode, isInitializeRequest, ListResourcesRequestSchema, ListToolsRequestSchema,
  McpError, ReadResourceRequestSchema, SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { WorkerIdentity } from './config.ts';
import type { TaskService } from './service.ts';
import { forbidden, nativeMcpClientName, queueResourceUri, type NativePresence, type NativeRegistration } from './model.ts';
import { callNativeTool, isNativeTool, nativeMcpBodyLimit, nativeTools, toolValue } from './native-tools.ts';

const probeInterval = 30_000;
const expiresAfter = 90_000;
const connector = { name: 'beacon', version: '0.1.0' };
interface Session {
  id: string; who: WorkerIdentity; server: Server; transport: StreamableHTTPServerTransport; created: number;
  verified?: number; registration?: Promise<string>; probe?: Promise<void>; subscribed?: boolean;
  nativeRegistration?: NativeRegistration;
  presence?: NativePresence & { reported_at: string };
  reportPresence(value: NativePresence): void;
}
const queue = { uri: queueResourceUri, name: 'beacon_queue', description: '本机可自动领取的 Beacon 任务队列', mimeType: 'application/json' };

export class McpConnections {
  private sessions = new Map<string, Session>();
  private writes = new Map<string, Promise<void>>();
  private nativeOwners = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private service: TaskService;
  private clock: () => Date;
  private artifactDir: string;
  constructor(service: TaskService, clock: () => Date, artifactDir: string) {
    this.service = service;
    this.clock = clock;
    this.artifactDir = artifactDir;
  }

  start() {
    this.timer = setInterval(() => { void this.sweep().catch(() => console.error('MCP 连接检查失败')); }, probeInterval);
    this.timer.unref();
  }
  private online(name: string, clientId: string) {
    const now = this.clock().getTime();
    return Array.from(this.sessions.values()).some(s => s.who.name === name && s.who.clientId === clientId
      && s.verified !== undefined && now - s.verified < expiresAfter);
  }
  async list(clientId: string) {
    const rows = await this.service.listMcpExecutors(clientId);
    const active = await this.service.executorRuns(clientId, rows.map(row => row.id));
    const now = this.clock().getTime();
    return { executors: rows.map(row => {
      const presence = Array.from(this.sessions.values()).find(s => s.who.clientId === clientId && s.who.name === row.name
        && this.nativeOwners.get(s.who.hash) === s.id)?.presence;
      const current = active.get(row.id);
      return { ...row, status: this.online(row.name, clientId) ? 'online' : 'offline',
        ...(row.protocol_version || current ? { active_executions: current ?? [] } : {}),
        ...(presence && now - Date.parse(presence.reported_at) < expiresAfter ? { presence } : {}) };
    }) };
  }
  async notifyQueue(clientId: string, target?: string) {
    await Promise.all(Array.from(this.sessions.values()).filter(s => s.subscribed && s.who.clientId === clientId)
      .map(async s => {
        try {
          if (!target || await s.registration === target) await s.server.sendResourceUpdated({ uri: queue.uri });
        } catch { /* Reconnection reads the queue. */ }
      }));
  }

  // Order registration, ping replies and disconnects for a single credential.
  private write<T>(who: WorkerIdentity, work: () => Promise<T>) {
    const job = (this.writes.get(who.hash) ?? Promise.resolve()).then(work);
    const settled = job.then(() => {}, () => {});
    this.writes.set(who.hash, settled);
    void settled.then(() => { if (this.writes.get(who.hash) === settled) this.writes.delete(who.hash); });
    return job;
  }
  private async confirm(s: Session) {
    if (!s.registration || !this.sessions.has(s.id)) throw new McpError(-32002, '需要重新建立 MCP 连接');
    const id = await s.registration;
    if (!this.sessions.has(s.id)) throw new McpError(-32002, '连接已关闭');
    const at = this.clock();
    s.verified = at.getTime();
    await this.write(s.who, () => this.service.updateMcpPresence(s.who, true, at.toISOString()));
    return id;
  }
  private async detach(s: Session) {
    if (this.nativeOwners.get(s.who.hash) === s.id) this.nativeOwners.delete(s.who.hash);
    if (!this.sessions.delete(s.id) || !s.registration || this.online(s.who.name, s.who.clientId)) return;
    await this.write(s.who, () => this.service.updateMcpPresence(s.who, false, this.clock().toISOString()));
  }
  private async closeSession(s: Session) {
    try { await this.detach(s); }
    finally { await s.server.close(); }
  }

  private async create(who: WorkerIdentity) {
    const id = randomUUID();
    const server = new Server(connector, { capabilities: { tools: {}, resources: { subscribe: true } } });
    const native = () => server.getClientVersion()?.name === nativeMcpClientName;
    function checkResource(uri: string) {
      if (uri !== queue.uri || !native()) throw new McpError(ErrorCode.InvalidParams, '资源不存在');
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id, enableJsonResponse: true,
      onsessioninitialized: () => { this.sessions.set(id, session); },
      onsessionclosed: () => this.detach(session),
    });
    const session: Session = { id, who, server, transport, created: this.clock().getTime(),
      reportPresence: value => { session.presence = { ...value, reported_at: this.clock().toISOString() }; } };
    server.oninitialized = () => {
      if (session.registration) return;
      session.verified = this.clock().getTime();
      session.registration = this.write(who, async () => (await this.service.register(who, who.name, ['dsh'])).executor_id);
      void session.registration.catch(() => this.closeSession(session)).catch(() => {});
    };
    server.onclose = () => { void this.detach(session).catch(() => console.error('MCP 断连记录失败')); };
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await this.confirm(session);
      return { tools: [{ name: 'beacon_status', description: '检查本机与 Beacon 的连接，返回执行器身份。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
      ...(native() ? nativeTools : [])] };
    });
    server.setRequestHandler(CallToolRequestSchema, async request => {
      const { name, arguments: args } = request.params;
      if (name !== 'beacon_status' && (!native() || !isNativeTool(name))) throw new McpError(ErrorCode.MethodNotFound, '未知工具');
      const executor_id = await this.confirm(session);
      if (name === 'beacon_status') return toolValue({ executor_id, name: who.name, kind: 'dsh', status: 'online' });
      return this.write(who, async () => {
        const owner = this.nativeOwners.get(who.hash);
        if (owner && owner !== session.id && name !== 'beacon_register') throw new McpError(-32002, '执行插件已重新连接');
        const result = await callNativeTool(this.service, this.artifactDir, who, executor_id, name, args ?? {}, session,
          () => { void this.notifyQueue(who.clientId, executor_id); });
        if (name === 'beacon_register' && !result.isError && session.nativeRegistration?.protocol_version === 1) {
          this.nativeOwners.set(who.hash, session.id);
          const previous = owner ? this.sessions.get(owner) : undefined;
          if (previous && previous !== session) void this.closeSession(previous).catch(() => {});
        }
        return result;
      });
    });
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      await this.confirm(session);
      return { resources: native() ? [queue] : [] };
    });
    server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => {
      checkResource(params.uri);
      await this.confirm(session);
      session.subscribed = true;
      return {};
    });
    server.setRequestHandler(UnsubscribeRequestSchema, async ({ params }) => {
      checkResource(params.uri);
      await this.confirm(session);
      session.subscribed = false;
      return {};
    });
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
      checkResource(params.uri);
      const executor = await this.confirm(session);
      const owner = this.nativeOwners.get(who.hash);
      const available = (!owner || owner === session.id) && await this.service.queueReady(who, executor, session.nativeRegistration);
      return { contents: [{ uri: queue.uri, mimeType: queue.mimeType, text: JSON.stringify({ available }) }] };
    });
    await server.connect(transport);
    return session;
  }

  async handle(req: FastifyRequest, reply: FastifyReply) {
    const who = req.principal;
    if (who.role !== 'worker' || who.mcpKind !== 'dsh') throw forbidden();
    if (req.headers.origin) {
      const origin = URL.parse(req.headers.origin);
      if (!origin || !['https:', 'http:'].includes(origin.protocol) || origin.host !== req.headers.host) throw forbidden();
    }
    const sessionId = req.headers['mcp-session-id'];
    let session = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined;
    if (sessionId && (!session || session.who.hash !== who.hash || session.who.clientId !== who.clientId)) {
      return reply.code(404).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } });
    }
    if (!session) {
      if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
        return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP initialize required' } });
      }
      session = await this.create(who);
    }
    const current = session;
    reply.hijack();
    if (req.method === 'GET') {
      // Only a successfully opened SSE stream owns the disconnect signal.
      const raw = reply.raw;
      raw.once('close', () => {
        if (raw.headersSent && raw.statusCode === 200) {
          void this.closeSession(current).catch(() => console.error('MCP 连接关闭失败'));
        }
      });
    }
    await current.transport.handleRequest(req.raw, reply.raw, req.body);
    if (!current.transport.sessionId) await current.server.close();
  }

  async sweep() {
    const now = this.clock().getTime();
    await Promise.all(Array.from(this.sessions.values(), async s => {
      if (now - (s.verified ?? s.created) >= expiresAfter) return this.closeSession(s);
      if (!s.registration || s.probe) return;
      s.probe = s.server.request({ method: 'ping' }, EmptyResultSchema, { timeout: 10_000 })
        .then(async () => { await this.confirm(s); })
        .catch(() => { /* An unanswered probe never extends presence. */ })
        .finally(() => { s.probe = undefined; });
      await s.probe;
    }));
  }
  async close() {
    clearInterval(this.timer);
    await Promise.all(Array.from(this.sessions.values(), s => this.closeSession(s)));
    await Promise.all(this.writes.values());
  }
}

export function registerMcp(app: FastifyInstance, service: TaskService, clock: () => Date, artifactDir: string) {
  const connections = new McpConnections(service, clock, artifactDir);
  app.addHook('onReady', async () => connections.start());
  app.addHook('preClose', async () => connections.close());
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/api/v1/mcp', bodyLimit: nativeMcpBodyLimit,
    handler: (req, reply) => connections.handle(req, reply) });
  app.get('/api/v1/executors', async (req, reply) => {
    if (req.principal.role !== 'admin') throw forbidden();
    reply.header('Cache-Control', 'no-store').header('X-Beacon-Connector-Version', connector.version);
    return connections.list(req.principal.clientId);
  });
  return connections;
}
