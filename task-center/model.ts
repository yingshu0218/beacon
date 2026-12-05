import type { AnySchema } from 'ajv';
import { monotonicFactory } from 'ulid';

export const statuses = ['pending', 'running', 'waiting_human', 'succeeded', 'failed', 'canceled'] as const;
export type Status = typeof statuses[number];
export type Actor = 'system' | 'worker' | 'entry' | 'human';
export type ArtifactKind = 'log' | 'file' | 'screenshot';
export const timing = { pollSeconds: 10, heartbeatSeconds: 30, leaseMs: 120_000, scanMs: 30_000,
  maxAttempts: 3, retryMs: 300_000, maxRunMs: 1_800_000 } as const;

const next = monotonicFactory();
export const id = (prefix: 'task' | 'evt' | 'art' | 'exe') => prefix + '_' + next();

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.statusCode = status;
    this.code = code;
  }
}
export const missing = (object: string) => new ApiError(404, 'NOT_FOUND', object + '不存在');
export const conflict = (message: string) => new ApiError(409, 'CONFLICT', message);
export const forbidden = () => new ApiError(403, 'FORBIDDEN', '无权执行此操作');
export const invalid = (message: string) => new ApiError(422, 'INVALID_REQUEST', message);

export interface Definition {
  id: string; version: number; domain: string; site_id: string; executor_kind: string;
  instructions: string; input_schema: AnySchema; output_schema: AnySchema;
}
export interface Site {
  id: string; max_concurrency_per_account: number; max_tasks_per_hour: number; min_interval_seconds: number; notes: string;
}
export interface Account {
  id: string; client_id: string; site_id: string; label: string; executor_id: string;
  status: 'active' | 'login_expired' | 'disabled';
}
export interface Executor { id: string; name: string; kinds: string; token_hash: string }
export interface TaskRow {
  id: string; client_id: string; task_type_id: string; task_type_version: number; status: Status;
  params: string; priority: number; executor_kind: string; account_id: string | null;
  idempotency_key: string; source: string; attempt: number; max_attempts: number; scheduled_at: string;
  executor_id: string | null; claim_id: string | null; lease_expires_at: string | null;
  started_at: string | null; finished_at: string | null; result: string | null; error: string | null;
  wait_reason: string | null; flow_run_id: string | null; flow_step: string | null; created_at: string; updated_at: string;
}
export interface EventRow {
  id: string; client_id: string; task_id: string; from_status: Status; to_status: Status; actor_type: Actor;
  actor_id: string; claim_id: string | null; note: string | null; created_at: string; updated_at: string;
}
export interface CreateTask { client_id: string; task_type_id: string; params: unknown; account_id?: string | null; idempotency_key: string }
export interface Claim {
  id: string; claim_id: string; client_id: string; task_type_id: string; task_type_version: number; attempt: number;
  params: unknown; definition: Definition; account: { id: string; label: string } | null; site: { id: string; notes: string };
  lease_expires_at: string;
}
export interface ExecutionError { code: string; message: string; retryable: boolean }
export type Completion =
  | { outcome: 'succeeded'; result: unknown }
  | { outcome: 'failed'; error: ExecutionError }
  | { outcome: 'waiting_human'; wait_reason: string };

export function publicTask(row: TaskRow) {
  return { ...row, params: JSON.parse(row.params), source: JSON.parse(row.source),
    result: row.result === null ? null : JSON.parse(row.result), error: row.error === null ? null : JSON.parse(row.error) };
}
