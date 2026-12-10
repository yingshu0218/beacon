import type { BeaconModule } from './registry.ts';

export function renderScreeningScript(template: string, workspace: string, op: unknown, scriptsDirectory?: string): string;
export function createScreeningModule(options?: { config?: { workspace?: string; timeoutMs?: number }; command?: string }): BeaconModule;
export const screeningWorkflow: { id: string; label: string; description: string }[];
export const defaultScreeningWorkspace: () => string;
