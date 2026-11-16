import { mapEngineManifests } from './engines';
import type { EngineConfigsSnapshot, EngineMap } from './types';

export function engineAvailabilityFromSnapshot(snap: EngineConfigsSnapshot): EngineMap<boolean> {
  return mapEngineManifests((m) => m.availableInSnapshot(snap));
}
