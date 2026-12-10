import type { JdQuery } from './jd.ts';
import { Ajv } from 'ajv';
import type { FastifyInstance } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { ApiError, forbidden, invalid, type CreateTask, type ProjectCreate } from './model.ts';
import { assignmentFields, projectInput, projectRequired } from './contracts.ts';
import { toolValue } from './native-tools.ts';
import type { TaskService } from './service.ts';

const text = { type: 'string', minLength: 1, maxLength: 200 };
const template = { task_type_id: text };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
const tools = {
  beacon_upload_jd: { description: '上传一份 JD，传 text 或 docx_base64 二选一。按规则返回待核对草稿，区分公开描述与内部寻访信息，保存原件和草稿。指定 jd_id 追加版本。',
    inputSchema: object({ text: { type: 'string', minLength: 1, maxLength: 100000 },
      docx_base64: { type: 'string', minLength: 1, maxLength: 4194304 }, jd_id: text }, []) },
  beacon_list_jds: { description: '分页查询工作台的职位 JD 摘要。', inputSchema: object({
    limit: { type: 'integer', minimum: 1, maximum: 100 }, before: text }, []) },
  beacon_get_jd: { description: '读取指定 JD 草稿，默认最新版本。需要原件时传 include_source。',
    inputSchema: object({ jd_id: text, version: { type: 'integer', minimum: 1 }, include_source: { type: 'boolean' } }, ['jd_id']) },
  beacon_put_content: { description: '下发一份运营数据给本工作台的执行器（聊天话术、职位映射、上架队列）。version 必须递增。',
    inputSchema: object({ name: { enum: ['chat.jobs', 'chat.reply-templates', 'screening.job-companies', 'posting.queue'] },
      version: { type: 'integer', minimum: 1 }, payload: { type: 'string', minLength: 2, maxLength: 512 * 1024 } },
    ['name', 'version', 'payload']) },
  beacon_list_contents: { description: '列出本工作台已下发的运营数据及版本。', inputSchema: object({}, []) },
  beacon_list_templates: { description: '列出 Beacon 任务模板、业务目标和计量单位。可选择包含占位模板。',
    inputSchema: object({ include_drafts: { type: 'boolean' } }, []) },
  beacon_list_projects: { description: '查询当前工作台内的项目，可按任务模板筛选。', inputSchema: object(template, []) },
  beacon_import_project: { description: '用确认过的项目元数据和来源摘要创建或更新一个项目。',
    inputSchema: object(projectInput, [...projectRequired, 'source_key']) },
  beacon_list_agents: { description: '列出模板和可选项目的就绪执行器。执行器可能离线。',
    inputSchema: object({ ...template, project_id: text }, ['task_type_id']) },
  beacon_create_execution: { description: '按已有模板创建待发起执行单。goal 只含业务数量和可选 UTC 截止时间。',
    inputSchema: object({ ...template, ...assignmentFields, idempotency_key: text },
      ['task_type_id', 'task_name', 'target_executor_id', 'idempotency_key']) },
  beacon_dispatch_execution: { description: '把指定的待发起执行单交给已指派的执行器。重复调用复用同一执行单。',
    inputSchema: object({ task_id: text }) },
};
type Tool = keyof typeof tools;
const ajv = new Ajv();
const checks = Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, ajv.compile(tool.inputSchema)]));

export function registerEntryMcp(app: FastifyInstance, service: TaskService, notify: (client: string, executor: string) => Promise<void>) {
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/api/v1/entry/mcp', bodyLimit: 4194304 + 8192, async handler(req, reply) {
    if (req.principal.role !== 'admin' || !req.headers.authorization) throw forbidden();
    if (req.headers.origin) {
      const origin = URL.parse(req.headers.origin);
      if (!origin || !['https:', 'http:'].includes(origin.protocol) || origin.host !== req.headers.host) throw forbidden();
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();
    const client = req.principal.clientId;
    const server = new Server({ name: 'beacon-entry', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (Object.keys(tools) as Tool[])
      .map(name => ({ name, ...tools[name], annotations: { readOnlyHint: name.startsWith('beacon_list_') || name.startsWith('beacon_get_') } })) }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (!Object.hasOwn(tools, params.name)) throw new McpError(ErrorCode.MethodNotFound, '未知 Beacon 入口工具');
      try {
        const args = params.arguments ?? {};
        if (!checks[params.name]!(args)) throw invalid('Beacon 入口工具参数不合法');
        switch (params.name as Tool) {
          case 'beacon_upload_jd':
            return toolValue(await service.uploadJd(client, args));
          case 'beacon_list_jds':
            return toolValue(await service.listJds(client, args));
          case 'beacon_get_jd':
            return toolValue(await service.getJd(client, args as unknown as JdQuery));
          case 'beacon_put_content':
            return toolValue(await service.putContent(client, args as { name: never; version: number; payload: string }));
          case 'beacon_list_contents':
            return toolValue(await service.listContents(client));
          case 'beacon_list_templates': {
            const { task_types } = await service.catalog(client);
            return toolValue({ templates: task_types.filter(row => row.draft ? args.include_drafts === true : row.executor_configured)
              .map(({ id, version, name, instructions, completion_unit, goal, draft }) => ({ id, version, name, instructions, completion_unit, goal, draft })) });
          }
          case 'beacon_list_projects':
            return toolValue(await service.projects(client, args.task_type_id as string | undefined));
          case 'beacon_import_project':
            return toolValue(await service.saveProject(client, args as unknown as ProjectCreate));
          case 'beacon_list_agents':
            return toolValue({ agents: await service.readyAgents(client, args.task_type_id as string, args.project_id as string | undefined) });
          case 'beacon_create_execution': {
            const input = args as Omit<Extract<CreateTask, { target_executor_id: string }>, 'client_id'>;
            const { created: _created, ...task } = await service.create(client, { client_id: client, ...input }, 'mcp');
            return toolValue(task);
          }
          case 'beacon_dispatch_execution': {
            const { target, changed, ...task } = await service.dispatch(client, args.task_id as string);
            if (changed) void notify(client, target);
            return toolValue(task);
          }
        }
      } catch (error) {
        return toolValue({ error: error instanceof ApiError
          ? { status: error.statusCode, code: error.code, message: error.message }
          : { status: 500, code: 'INTERNAL_ERROR', message: '任务中心处理请求失败' } }, true);
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    reply.hijack();
    try { await transport.handleRequest(req.raw, reply.raw, req.body); }
    finally { await server.close(); }
  } });
}
