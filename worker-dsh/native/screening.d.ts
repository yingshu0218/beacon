import type { BeaconModule } from './registry.ts';

export function renderScreeningScript(template: string, workspace: string, op: unknown, scriptsDirectory?: string, stateDirectory?: string): string;
export function createScreeningModule(options?: { config?: { workspace?: string; timeoutMs?: number; stateDirectory?: string }; command?: string }): BeaconModule;
export const screeningWorkflow: { id: string; label: string; description: string }[];
export const defaultScreeningWorkspace: () => string;
