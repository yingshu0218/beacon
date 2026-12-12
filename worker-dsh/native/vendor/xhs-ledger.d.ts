/* xhs-ledger.js 的最小类型契约（ego 侧普通 JS，不参与 tsc 编译）。 */

export const DAY_MS: number;

export const DEFAULT_LIMITS: {
  repliesPerDay: number;
  repliesPerNote: number;
  sameUserDays: number;
  searchesPerDay: number;
  noteOpensPerDay: number;
};

export interface XhsLedger {
  version: number;
  updatedAt: string | null;
  accounts: Record<string, {
    replies: Record<string, { userId: string; noteId: string; text: string; at: string; status: string }>;
    users: Record<string, { lastAt: string; noteId: string; commentId: string }>;
    daily: Record<string, { searches: number; noteOpens: number; replies: number }>;
  }>;
}

export interface XhsLedgerGate {
  ok: boolean;
  code?: string;
  day?: string;
  detail?: Record<string, unknown>;
}

export function newLedger(): XhsLedger;
export function dayKey(now: number): string;
export function replyGate(ledger: XhsLedger, input?: Record<string, unknown>): XhsLedgerGate;
export function recordReply(ledger: XhsLedger, input?: Record<string, unknown>): Record<string, unknown>;
export function usageGate(ledger: XhsLedger, input?: Record<string, unknown>): XhsLedgerGate;
export function bumpUsage(ledger: XhsLedger, input?: Record<string, unknown>): Record<string, unknown>;
