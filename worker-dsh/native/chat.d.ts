/* chat.js / screening.js 是随包发布的普通 JS 模块（由工作区脚本生成后再合并进来），
 * 这里只给 TS 一个最小契约，避免为了引它们把整个工程切到 allowJs。 */
import type { BeaconModule } from './registry.ts';

export function renderChatScript(template: string, workspace: string, op: unknown, scriptsDirectory?: string, stateDirectory?: string): string;
export function createChatModule(options?: { config?: { workspace?: string; timeoutMs?: number; stateDirectory?: string }; command?: string }): BeaconModule;
export const chatWorkflow: { id: string; label: string; description: string }[];
export const defaultChatWorkspace: () => string;
