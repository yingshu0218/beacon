import type { AnySchema } from 'ajv';
import { monotonicFactory } from 'ulid';
import type { NativeObservation, ObservedActionId, ObservedActionState } from './native-observation.d.ts';

export const statuses = ['pending', 'running', 'waiting_human', 'succeeded', 'failed', 'canceled'] as const;
export type Status = typeof statuses[number];
export type Actor = 'system' | 'worker' | 'entry' | 'human';
export type ArtifactKind = 'log' | 'file' | 'screenshot';
export const dispatchModes = ['immediate', 'enqueue'] as const;
export type DispatchMode = typeof dispatchModes[number];
export type ClaimMode = 'automatic' | 'manual';
export const nativeTaskType = 'liepin_access_check';
export const stepStatuses = ['running', 'completed', 'waiting_human', 'failed'] as const;
export type StepStatus = typeof stepStatuses[number];
export const queueResourceUri = 'beacon://queue';
export const nativeMcpClientName = 'beacon-dsh-native';
export const scriptPlatforms = ['any', 'darwin', 'win32', 'linux'] as const;
export type ScriptPlatform = typeof scriptPlatforms[number];
export const scriptApi = 1;
export const timing = { pollSeconds: 10, heartbeatSeconds: 30, leaseMs: 120_000, scanMs: 30_000,
  maxAttempts: 3, retryMs: 300_000, maxRunMs: 21_600_000 } as const;

const next = monotonicFactory();
export const id = (prefix: 'task' | 'evt' | 'art' | 'exe' | 'prj' | 'dev' | 'jd' | 'jdv' | 'doc' | 'cnt' | 'dpl' | 'scr' | 'acc') => prefix + '_' + next();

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
  name?: string; default_params?: Record<string, unknown>; workflow?: WorkflowStep[];
  executor_configured?: true; completion_unit?: string; goal?: { default_count: number; fixed?: true }; draft?: true;
}
export interface ExecutionGoal { target_count: number; due_at?: string }
export interface WorkflowStep { id: string; label: string; description: string }
export interface Orchestration {
  schema_version: 1;
  steps: (WorkflowStep & { action: string })[];
}
export interface StepWait { step_id: string; min_ms: number; jitter_ms: number }
export interface StepUpdate { step_id: string; status: StepStatus; summary?: string; workflow?: WorkflowStep[] }
export interface StepProgress {
  step_id: string; status: StepStatus | 'canceled'; started_at: string; finished_at: string | null;
  start_summary: string | null; summary: string | null; artifact_ids: string[];
}
export interface WorkflowRun {
  claim_id: string; attempt: number; executor_id: string; executor_name: string; status: Status;
  started_at: string; finished_at: string | null; steps: StepProgress[];
  completed_count?: number; workflow?: WorkflowStep[]; session_id?: string;
}
export interface Site {
  id: string; max_concurrency_per_account: number; max_tasks_per_hour: number; min_interval_seconds: number; notes: string;
}
export interface Account {
  id: string; client_id: string; site_id: string; label: string; executor_id: string;
  status: 'active' | 'login_expired' | 'disabled';
}
export interface SupportedTaskType { id: string; version: number; ready: boolean; workflow_actions?: string[] }
export interface ScriptRef {
  name: string; version: number; platform: ScriptPlatform; entry: string; sha256: string; api_version: number;
}
export interface ScriptPackageRow extends ScriptRef {
  id: string; client_id: string; source: string; created_at: string; updated_at: string;
}
export interface PutScript {
  name: string; version: number; platform: ScriptPlatform; entry: string; api_version: number; source: string;
}
export interface ScriptPackageView extends ScriptRef { id: string; created_at: string }
export interface BindScript {
  task_type_version: number; script_name: string; api_version: number; pinned_version?: number | null;
}
export interface TaskTypeScriptRow {
  client_id: string; task_type_id: string; task_type_version: number;
  script_name: string; api_version: number; pinned_version: number | null; created_at: string; updated_at: string;
}
export interface NativeRegistration {
  plugin_version: string; supported_task_types: SupportedTaskType[];
  plugin_id?: 'beacon.dsh'; protocol_version?: 1; max_concurrency?: number | null; account_ids?: string[];
  step_waits?: true;
  /** The executor's own OS, so the center can hand it the matching script artifact. */
  platform?: ScriptPlatform; arch?: string; script_api?: number;
}
export interface NativeAvailability { available_account_ids: string[]; allow_unbound: boolean }
export const observedActionIds = ['goto', 'customer.pick', 'title.fill', 'category.pick', 'city.pick', 'salary.pick', 'years.pick',
  'edu.pick', 'desc.fill', 'agreement.check', 'screenshot.pre', 'submit', 'screenshot.post'] as const satisfies readonly ObservedActionId[];
export const observedActionStates = ['running', 'completed', 'failed', 'stopped'] as const satisfies readonly ObservedActionState[];
export const updateStates = ['disabled', 'checking', 'unpublished', 'current', 'newer', 'available', 'drain',
  'install', 'installing', 'reloading', 'restart_required', 'failed'] as const;
export interface Maintenance {
  update: typeof updateStates[number];
  paused: boolean;
  target?: string;
  sync: 'unknown' | 'syncing' | 'ok' | 'partial' | 'failed';
  latency_ms?: number;
}
export interface NativePresence {
  maintenance?: Maintenance;
  browser: 'ready' | 'offline' | 'unconfigured'; ordinary_running: number; observed_session?: NativeObservation;
}
export interface ProjectMaterials {
  keywords: string[];
  references: { name: string; text: string }[];
  talk_tracks: string[];
}
export interface ProjectFields { materials?: ProjectMaterials | null; name: string; objective: string; account_id?: string | null; allow_parallel?: boolean }
export interface ProjectCreate extends ProjectFields { task_type_id: string; source_key?: string; idempotency_key: string }
export interface ProjectRow extends Required<Omit<ProjectFields, 'materials'>> {
  materials: string | null;
  id: string; client_id: string; task_type_id: string; source_key: string | null;
  created_at: string; updated_at: string;
}
export interface ResumeSource { task_id: string; claim_id: string }
export interface Executor { id: string; name: string; kinds: string; token_hash: string; native_registration: string | null }
export interface TaskRow {
  id: string; client_id: string; task_type_id: string; task_type_version: number; status: Status;
  params: string; priority: number; executor_kind: string; account_id: string | null;
  idempotency_key: string; source: string; attempt: number; max_attempts: number; scheduled_at: string;
  planned_at: string | null; orchestration: string | null; step_waits?: string | null;
  executor_id: string | null; claim_id: string | null; lease_expires_at: string | null;
  started_at: string | null; finished_at: string | null; result: string | null; error: string | null;
  wait_reason: string | null; flow_run_id: string | null; flow_step: string | null; created_at: string; updated_at: string;
  dispatch_mode: DispatchMode; workflow_runs: string; task_name: string | null; target_executor_id: string | null;
  project_id: string | null; role_name: string | null; resume_session_id: string | null;
  /** JSON-encoded ScriptRef locked when this task was created. Null means the executor's bundled script. */
  script: string | null;
}
export interface EventRow {
  id: string; client_id: string; task_id: string; from_status: Status; to_status: Status; actor_type: Actor;
  actor_id: string; claim_id: string | null; note: string | null; request_id?: string; created_at: string; updated_at: string;
}
export interface ArtifactRow {
  id: string; client_id: string; task_id: string; kind: ArtifactKind; path: string; claim_id: string | null;
  upload_key: string | null; created_at: string; updated_at: string;
}
export type CreateTask = { client_id: string; task_type_id: string; idempotency_key: string } & (
  | { task_name: string; target_executor_id: string; goal?: ExecutionGoal; project_id?: string; role_name?: string; resume_from?: ResumeSource;
      planned_at?: string; start_jitter_seconds?: number; orchestration?: Orchestration; step_waits?: StepWait[] }
  | { params: unknown; account_id?: string | null; dispatch_mode?: DispatchMode }
);
export type DailyAssignment = Omit<Extract<CreateTask, { target_executor_id: string }>,
  'client_id' | 'idempotency_key' | 'planned_at' | 'start_jitter_seconds' | 'resume_from' | 'goal'> & { goal?: Pick<ExecutionGoal, 'target_count'> };
export type DailyPlanCreate = DailyAssignment & {
  idempotency_key: string; local_time: string; time_zone: string; jitter_seconds: number;
};
export interface DailyPlanRow {
  id: string; client_id: string; idempotency_key: string; enabled: boolean;
  local_time: string; time_zone: string; jitter_seconds: number; assignment: string;
  created_at: string; updated_at: string;
}
export const goalSchema = { type: 'object', additionalProperties: false, required: ['target_count'], properties: {
  target_count: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  due_at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$' },
} };
export interface Claim {
  id: string; claim_id: string; client_id: string; task_type_id: string; task_type_version: number; attempt: number;
  params: unknown; definition: Definition; account: { id: string; label: string } | null; site: { id: string; notes: string };
  lease_expires_at: string;
  /** The exact script artifact this claim must run; absent means the module's bundled script. */
  script?: ScriptRef;
  task_name?: string;
  project_id?: string;
  resume_session_id?: string;
  orchestration?: Orchestration;
  step_waits?: StepWait[];
}
export interface ExecutionError { code: string; message: string; retryable: boolean }
export type Completion =
  | { outcome: 'succeeded'; result: unknown }
  | { outcome: 'failed'; error: ExecutionError }
  | { outcome: 'waiting_human'; wait_reason: string };

export function taskOrchestration(value: string | null): Orchestration | null {
  return value == null ? null : JSON.parse(value) as Orchestration;
}

export function canRunOrchestration(type: string, version: number, plan: Orchestration, registration?: Partial<NativeRegistration>) {
  if (registration?.protocol_version !== 1) return false;
  const actions = registration.supported_task_types?.find(row => row.ready && row.id === type && row.version === version)?.workflow_actions;
  return Boolean(actions && plan.steps.every(step => actions.includes(step.action)));
}

export function taskStepWaits(value?: string | null): StepWait[] {
  return value == null ? [] : JSON.parse(value) as StepWait[];
}

export function publicTask({ workflow_runs: _runs, orchestration, step_waits, ...row }: TaskRow) {
  return { ...row, params: JSON.parse(row.params), source: JSON.parse(row.source),
    result: row.result === null ? null : JSON.parse(row.result), error: row.error === null ? null : JSON.parse(row.error),
    script: row.script === null ? null : JSON.parse(row.script) as ScriptRef,
    orchestration: taskOrchestration(orchestration), ...(step_waits ? { step_waits: taskStepWaits(step_waits) } : {}) };
}
