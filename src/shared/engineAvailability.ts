import type { EngineConfigsSnapshot, EngineId } from './types';

export function engineAvailabilityFromSnapshot(snap: EngineConfigsSnapshot): Record<EngineId, boolean> {
  return {
    kimi: snap.kimi?.exists ?? false,
    codex: snap.codex?.exists ?? false,
    opencode: snap.opencode?.installed ?? false,
    'omp': snap['omp']?.installed ?? false,
    antigravity: snap.antigravity?.installed ?? false,
    claude: snap.claude?.installed ?? false,
    dsh: snap.dsh?.installed ?? false,
    pi: snap.pi?.installed ?? false,
    qoder: snap.qoder?.installed ?? false,
  };
}
