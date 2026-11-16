import type { EngineId } from '@shared/types';

import { enginePlugin, type EffortProviderHosts, type EffortView } from './plugins';

export async function engineEffortsFor(
  engine: EngineId,
  modelId: string,
  hosts: EffortProviderHosts,
): Promise<EffortView | undefined> {
  if (!modelId) return undefined;
  try {
    return await enginePlugin(engine)?.effortsFor?.(modelId, hosts);
  } catch {
    return undefined;
  }
}
