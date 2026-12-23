export function harnessEnabled(): boolean {
  return false;
}

export function configureHarnessIsolation(): void {}
export function validateHarnessRuntimeLayout(): void {}
export function assertHarnessIpcAllowed(): void {}
export function assertHarnessRpcAllowed(): void {}
export function trackHarnessIpcResult(): void {}
export function trackHarnessRpcResult(): void {}

export class HarnessIsolationError extends Error {
  readonly code = 'CS_HARNESS_DENIED';

  constructor() {
    super();
    this.name = 'HarnessIsolationError';
  }
}
export function beginHarnessIpc(): void {}
export function endHarnessIpc(): void {}
export function setHarnessBoundarySink(): void {}
export function recordHarnessBoundary(): void {}

export function setHarnessRunLease(runId: string): { runId: string; generation: number } {
  return { runId, generation: 0 };
}

export function harnessRunLease(): { runId: string; generation: number; inFlight: number } {
  return { runId: 'boot', generation: 0, inFlight: 0 };
}

export function harnessOwnershipSnapshot(): Record<string, never> {
  return {};
}

export function harnessPathsOverlap(): boolean {
  return false;
}

export function resolveHarnessRemotePort(_kind: string, fallback: number): number {
  return fallback;
}

export function harnessEngineEnv(_engine: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...source };
}

export function createScriptedHarnessAdapter(): never {
  throw new Error('Dev Harness is unavailable in production');
}

export async function startDevHarnessServer(): Promise<undefined> {
  return undefined;
}

export function harnessProfileDirOf(): string {
  return '';
}

export function harnessSandboxDirOf(): string {
  return '';
}

export function harnessWithRemoteFlag(): boolean {
  return false;
}

export function harnessRemoteAllowed(): boolean {
  return true;
}

export function harnessOffline(): boolean {
  return false;
}

export function harnessStrictIsolationEnv(): string {
  return '';
}

export function harnessProductionDataDirsEnv(): string {
  return '';
}

export function harnessControlEnv(): NodeJS.ProcessEnv {
  return {};
}

export function seedHarnessOwnedSessions(): void {}
export function setHarnessOwnershipListener(): void {}
export function harnessOwnedSessionIds(): string[] {
  return [];
}
