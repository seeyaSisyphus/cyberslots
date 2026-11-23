import { normalizeEngineId } from '@shared/types';
import {
  canSessionTriggerXAgent,
  XAGENT_DISPATCH_SPEC_VERSION,
  type XAgentSessionTriggerInput,
} from '@shared/xagentDispatch';
import type { PublicSettings, SessionSummary } from '../../rpc/protocol';

export function canMobileSessionTriggerXAgent(
  session: SessionSummary | undefined,
  settings: PublicSettings | null | undefined,
  archived = false,
): boolean {
  if (!session || !settings || (settings.xagentDispatchVersion ?? 0) < XAGENT_DISPATCH_SPEC_VERSION) return false;
  const input: XAgentSessionTriggerInput = {
    ...session,
    engine: normalizeEngineId(session.engine),
    archived: archived || session.archivedAt !== undefined,
    xagentEnabled: settings.xagent?.enabled,
    hostDispatchVersion: settings.xagentDispatchVersion ?? 0,
  };
  return canSessionTriggerXAgent(input);
}
