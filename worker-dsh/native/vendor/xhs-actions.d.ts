/* xhs-actions.js 的最小类型契约，给 TS 侧的模块和测试用。
 * 动作参数是 JSON 可序列化对象；返回值由动作自己描述，调用方按 ok/code 分支。 */

export interface XhsReplyLocators {
  comment: string;
  icon: { kind: 'css'; value: string };
  count: { kind: 'css'; value: string };
  bar: string;
  editor: string;
  submit: string;
  cancel: string;
}

export type XhsAction = (
  page: unknown,
  params: Record<string, unknown>,
  ctx: unknown,
) => Promise<Record<string, unknown>>;

export const ACTIONS: Record<string, XhsAction>;

export function buildReplyLocators(commentId: string): XhsReplyLocators;

export function replyTargetMatches(label: string, quoted: string, nickname: string, text: string): boolean;

export function classifyRisk(input?: Record<string, unknown>): string | null;

export function riskCode(risk: string | null): string | null;
export interface XhsBudgetResult {
  ok: boolean;
  code?: string;
  reason?: string;
}

export function budgetGate(input?: Record<string, unknown>): XhsBudgetResult;

export function budgetSnapshot(input?: Record<string, unknown>): Record<string, number | null>;
