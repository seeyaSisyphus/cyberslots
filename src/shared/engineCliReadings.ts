import type { EngineConfigsSnapshot, EngineId } from './types';

export interface EngineCliPlanReading {
  version?: string;
  installed?: boolean;
}

type ReadingGetter = (snap: EngineConfigsSnapshot) => EngineCliPlanReading;

const READING_GETTERS: Record<EngineId, ReadingGetter> = {
  kimi: (snap) => ({
    version: snap.kimi.version,
    installed: snap.kimi.version !== undefined || snap.kimi.kap?.installed === true ? true : undefined,
  }),
  codex: (snap) => ({
    version: snap.codex.version,
    installed: snap.codex.version !== undefined ? true : undefined,
  }),
  opencode: (snap) => ({ version: snap.opencode.version, installed: snap.opencode.installed }),
  omp: (snap) => ({
    version: snap['omp'].version,
    installed: snap['omp'].installed ? true : undefined,
  }),
  antigravity: (snap) => ({ version: snap.antigravity.version, installed: snap.antigravity.installed }),
  claude: (snap) => ({
    version: snap.claude.version,
    installed: snap.claude.installed ? true : undefined,
  }),
  dsh: (snap) => ({ version: snap.dsh?.version, installed: snap.dsh?.installed }),
  pi: (snap) => ({ version: snap.pi.version, installed: snap.pi.installed }),
  qoder: (snap) => ({ version: snap.qoder.version, installed: snap.qoder.installed }),
};

export function engineCliReadingFromSnapshot(
  snap: EngineConfigsSnapshot,
  engine: EngineId,
): EngineCliPlanReading {
  return READING_GETTERS[engine](snap);
}

export function engineCliReadingsFromSnapshot(
  snap: EngineConfigsSnapshot,
): Record<EngineId, EngineCliPlanReading> {
  const out = {} as Record<EngineId, EngineCliPlanReading>;
  for (const engine of Object.keys(READING_GETTERS) as EngineId[]) {
    out[engine] = READING_GETTERS[engine](snap);
  }
  return out;
}
