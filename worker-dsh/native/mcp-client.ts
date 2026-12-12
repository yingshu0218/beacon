import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Claim, ClaimMode, Completion, NativeAvailability, NativePresence, NativeRegistration, StepUpdate } from '../../task-center/model.ts';
import { CenterError } from './errors.ts';
import { log } from './log.ts';
import type { NativeCenter } from './runner.ts';

const uri = 'beacon://queue';
const owner = (task: Claim) => ({ task_id: task.id, claim_id: task.claim_id });
const timeout = 12_000;
export const pluginVersion = '1.31.0';
/** Bounded retry budget for one call: rides out a short link loss instead of dropping the write. */
export const retryPolicy = { attempts: 4, baseDelayMs: 400, factor: 3, maxDelayMs: 3_000 } as const;
export interface RetryOption { attempts?: number; baseDelayMs?: number }

async function call<T>(client: Client, name: string, args: Record<string, unknown>, signal: AbortSignal) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { signal, timeout });
  if (reply.isError) {
    const content = reply.structuredContent as { error?: { status?: number } } | undefined;
    throw new CenterError(content?.error?.status ?? 500);
  }
  if (!reply.structuredContent) throw new CenterError(502);
  return reply.structuredContent as T;
}

export class BeaconMcpClient implements NativeCenter {
  private readonly lifetime = new AbortController();
  private readonly endpoint: URL;
  private readonly token: () => Promise<string | undefined>;
  private readonly updated: () => void;
  private readonly registration: Omit<NativeRegistration, 'plugin_version'>;
  private readonly maintenanceSupport = new WeakSet<Client>();
  private readonly waitSupport = new WeakSet<Client>();
  private readonly retry: { attempts: number; baseDelayMs: number };
  private connection?: Promise<Client>;

  constructor(endpoint: URL, token: () => Promise<string | undefined>, updated: () => void,
    registration: Omit<NativeRegistration, 'plugin_version'>, retry: RetryOption = {}) {
    this.endpoint = endpoint; this.token = token; this.updated = updated; this.registration = registration;
    this.retry = {
      attempts: Math.max(1, Math.trunc(retry.attempts ?? retryPolicy.attempts)),
      baseDelayMs: Math.max(0, Math.trunc(retry.baseDelayMs ?? retryPolicy.baseDelayMs)),
    };
  }

  async refreshCapabilities(types: NativeRegistration['supported_task_types'], signal: AbortSignal) {
    await this.request(signal, (client, stop) => this.register(client, types, stop));
    this.registration.supported_task_types = types;
  }

  private register(client: Client, types: NativeRegistration['supported_task_types'], signal: AbortSignal) {
    const { step_waits, ...registration } = this.registration;
    return call(client, 'beacon_register', { ...registration, plugin_version: pluginVersion, supported_task_types: types,
      ...(step_waits && this.waitSupport.has(client) ? { step_waits } : {}) }, signal);
  }

  private async connect() {
    const signal = this.lifetime.signal;
    const token = await this.token();
    signal.throwIfAborted();
    if (!token) throw new CenterError(401);
    const client = new Client({ name: 'beacon-dsh-native', version: pluginVersion });
    const transport = new StreamableHTTPClientTransport(this.endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
      fetch: (url, init) => {
        const sources = [signal];
        if (init?.signal) sources.push(init.signal);
        if (init?.method !== 'GET') sources.push(AbortSignal.timeout(timeout));
        return fetch(url, { ...init, signal: AbortSignal.any(sources) });
      },
    });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, async message => {
      if (message.params.uri === uri) this.updated();
    });
    try {
      await client.connect(transport, { signal, timeout });
      if (this.registration.step_waits) {
        const catalog = await client.listTools(undefined, { signal, timeout }).catch(error => {
          if (!(error instanceof McpError && error.code === ErrorCode.MethodNotFound)) throw error;
        });
        if (catalog?.tools.some(tool => tool.name === 'beacon_sync_status')) this.maintenanceSupport.add(client);
        const schema = catalog?.tools.find(tool => tool.name === 'beacon_register')?.inputSchema;
        if (schema?.properties?.step_waits) this.waitSupport.add(client);
      }
      await this.register(client, this.registration.supported_task_types, signal).catch(error => {
        if (!(error instanceof McpError && error.code === ErrorCode.MethodNotFound)) throw error;
      });
      await client.subscribeResource({ uri }, { signal, timeout });
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async request<T>(signal: AbortSignal, operation: (client: Client, signal: AbortSignal) => Promise<T>): Promise<T> {
    const stop = AbortSignal.any([signal, this.lifetime.signal]);
    for (let attempt = 1; ; attempt++) {
      stop.throwIfAborted();
      const current = this.connection ??= this.connect();
      let client: Client | undefined;
      try {
        client = await current;
        stop.throwIfAborted();
        return await operation(client, stop);
      } catch (error) {
        if (client && error instanceof CenterError && error.status < 500) throw error;
        if (this.connection === current) {
          this.connection = undefined;
          await client?.close();
        }
        const terminal = stop.aborted || attempt >= this.retry.attempts || error instanceof CenterError && error.status < 500;
        if (terminal) {
          log('giveup', { attempt, status: error instanceof CenterError ? error.status : 0 });
          throw error;
        }
        const wait = Math.min(this.retry.baseDelayMs * retryPolicy.factor ** (attempt - 1), retryPolicy.maxDelayMs);
        log('retry', { attempt, wait, status: error instanceof CenterError ? error.status : 0 });
        await delay(wait, undefined, { signal: stop });
      }
    }
  }

  private call<T>(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    return this.request(signal, (client, stop) => call<T>(client, name, args, stop));
  }

  status(signal: AbortSignal) {
    return this.call<{ executor_id: string; status: string }>('beacon_status', {}, signal);
  }
  syncStatus(signal: AbortSignal) {
    return this.call<{ templates: { id: string; version: number | null; compatible: boolean;
      script: 'available' | 'bundled' | 'unavailable' }[] }>('beacon_sync_status', {}, signal);
  }
  async queueReady(signal: AbortSignal) {
    return this.request(signal, async (client, stop) => {
      const content = (await client.readResource({ uri }, { signal: stop, timeout })).contents[0];
      if (!content || !('text' in content)) throw new CenterError(502);
      const { available } = JSON.parse(content.text);
      if (typeof available !== 'boolean') throw new CenterError(502);
      return available;
    });
  }
  async claim(mode: ClaimMode, request_id: string, signal: AbortSignal, availability?: NativeAvailability) {
    return (await this.call<{ task: Claim | null }>('beacon_claim', { mode, request_id, ...availability }, signal)).task;
  }
  async presence(value: NativePresence, signal: AbortSignal) {
    const { maintenance, ...base } = value;
    await this.request(signal, (client, stop) => call(client, 'beacon_presence',
      maintenance && this.maintenanceSupport.has(client) ? { ...base, maintenance } : base, stop));
  }
  async session(task: Claim, session_id: string, signal: AbortSignal) {
    await this.call('beacon_session', { ...owner(task), session_id }, signal);
  }
  heartbeat(task: Claim, signal: AbortSignal) {
    return this.call<{ lease_expires_at: string; cancel_requested: boolean }>('beacon_heartbeat', owner(task), signal);
  }
  async step(task: Claim, step: StepUpdate, signal: AbortSignal) { await this.call('beacon_step', { ...owner(task), ...step }, signal); }
  async progress(task: Claim, completed_count: number, signal: AbortSignal) {
    await this.call('beacon_progress', { ...owner(task), completed_count }, signal);
  }
  async artifact(task: Claim, step_id: string, bytes: Buffer, signal: AbortSignal) {
    return (await this.call<{ artifact_id: string }>('beacon_artifact', {
      ...owner(task), step_id, upload_key: randomUUID(), png_base64: bytes.toString('base64'),
    }, signal)).artifact_id;
  }
  script(task: Claim, signal: AbortSignal) {
    return this.call<{ source: string; sha256: string }>('beacon_script_get', owner(task), signal);
  }
  /* 运营数据下发：与任务无关，按 client 取 */
  assignedAccounts(signal: AbortSignal) {
    return this.call<{ accounts: { id: string; label: string; status: string }[] }>('beacon_account_list', {}, signal);
  }
  contentList(signal: AbortSignal) {
    return this.call<{ contents: { name: string; version: number; sha256: string; updated_at?: string }[] }>(
      'beacon_content_list', {}, signal);
  }
  contentGet(name: string, signal: AbortSignal) {
    return this.call<{ name: string; version: number; sha256: string; payload: unknown }>(
      'beacon_content_get', { name }, signal);
  }
  async complete(task: Claim, result: Completion, signal: AbortSignal) {
    await this.call('beacon_complete', { ...owner(task), ...result }, signal);
  }
  async close() {
    this.lifetime.abort();
    const client = await this.connection?.catch(() => undefined);
    await client?.close().catch(() => { /* The transport is already gone. */ });
  }
}
