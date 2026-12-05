import { conflict, type Actor, type Status, type TaskRow, timing } from './model.ts';

const edges: Record<Status, Partial<Record<Status, Actor[]>>> = {
  pending: { running: ['worker'], canceled: ['entry', 'human'] },
  running: { succeeded: ['worker'], pending: ['worker', 'system'], failed: ['worker', 'system'],
    waiting_human: ['worker'], canceled: ['entry', 'human'] },
  waiting_human: { pending: ['human'], canceled: ['human'] },
  failed: { pending: ['human'] }, succeeded: {}, canceled: {},
};
export function allowedTransition(from: Status, to: Status, actor: Actor) {
  return edges[from][to]?.includes(actor) ?? false;
}
export function expiration(task: TaskRow, now: Date) {
  if (task.status !== 'running') return undefined;
  const hard = Date.parse(task.started_at!) + timing.maxRunMs;
  const lease = Date.parse(task.lease_expires_at!);
  if (hard <= lease && hard <= now.getTime()) return 'TIMEOUT';
  if (lease <= now.getTime()) return 'LEASE_EXPIRED';
  return undefined;
}
export function assertHeld(task: TaskRow, executor: string, claim: string, now: Date) {
  if (task.status !== 'running' || task.executor_id !== executor || task.claim_id !== claim || expiration(task, now)) {
    throw conflict('此执行器已失去本次任务锁');
  }
}
