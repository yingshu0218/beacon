import type { Completion } from '../../task-center/model.ts';

export class CenterError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('Beacon 请求失败');
    this.status = status;
  }
}

function statusOf(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 0;
}

/** The claim itself is gone: another holder advanced it, or this one expired. */
export function lostLease(error: unknown) {
  const status = statusOf(error);
  return status === 404 || status === 409;
}

/** The device token was rejected; replaying the same call cannot succeed. */
export function authFailure(error: unknown) {
  const status = statusOf(error);
  return status === 401 || status === 403;
}

export const executorFailure = (message: string): Completion =>
  ({ outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message, retryable: true } });
