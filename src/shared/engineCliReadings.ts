import { engineManifest, mapEngineManifests } from './engines';
import type { EngineConfigsSnapshot, EngineId, EngineMap } from './types';

export interface EngineCliPlanReading {
  version?: string;
  installed?: boolean;
}

export function engineCliReadingFromSnapshot(
  snap: EngineConfigsSnapshot,
  engine: EngineId,
): EngineCliPlanReading {
  return engineManifest(engine)?.cliPlanReading(snap) ?? {};
}

export function engineCliReadingsFromSnapshot(
  snap: EngineConfigsSnapshot,
): EngineMap<EngineCliPlanReading> {
  return mapEngineManifests((m) => m.cliPlanReading(snap));
}
