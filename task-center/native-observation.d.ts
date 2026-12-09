export type ObservedActionId = 'goto' | 'customer.pick' | 'title.fill' | 'category.pick' | 'city.pick' | 'salary.pick' | 'years.pick'
  | 'edu.pick' | 'desc.fill' | 'agreement.check' | 'screenshot.pre' | 'submit' | 'screenshot.post';
export type ObservedActionState = 'running' | 'completed' | 'failed' | 'stopped';

export interface ObservedActionRun {
  run_id: string; status: ObservedActionState;
  steps: Partial<Record<ObservedActionId, { status: ObservedActionState; duration_ms?: number }>>;
}
export type PostingClockNode = 'prepare' | 'browser' | 'posted' | 'risk' | 'next' | 'done';
export interface PostingInterval { node: PostingClockNode; started_at: string; finished_at?: string; after?: 'posted' }
export interface PostingTiming { node: PostingClockNode; duration_ms: number; running_since?: string; after?: 'posted' }
export interface PostingProgress {
  phase: 'prepare' | 'browser' | 'posted';
  state: 'running' | 'waiting_human' | 'failed' | 'stopped' | 'completed';
  job?: { position: number; completed: number; total?: number };
  decision?: 'done' | 'next';
  timeline?: readonly PostingInterval[];
  timings?: readonly PostingTiming[];
}
export interface NativeObservation {
  title: string; status: 'running' | 'idle';
  historical_steps?: true;
  steps: { summary: string; status: 'pending' | 'in_progress' | 'completed' }[];
  action_runs?: ObservedActionRun[];
  posting?: PostingProgress;
  posting_history?: PostingProgress[];
}
