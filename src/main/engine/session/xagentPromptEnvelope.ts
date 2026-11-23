import type { ChatSelection, SessionMeta } from '@shared/types';
import {
  canSessionTriggerXAgent,
  formatXAgentDispatchEnvelope,
  sanitizeXAgentDispatch,
  XAgentDispatchUnavailableError,
  type XAgentDispatchSpec,
} from '@shared/xagentDispatch';

export interface XAgentEnvelopeExtras {
  displayText?: string;
  xagentDispatch?: XAgentDispatchSpec;
}

export interface ApplyXAgentDispatchEnvelopeInput<T extends XAgentEnvelopeExtras> {
  meta: Pick<SessionMeta, 'engine' | 'archived' | 'sidechat' | 'raceId' | 'derivedKind'>;
  xagentEnabled?: boolean;
  text: string;
  attachments?: string[];
  selections?: ChatSelection[];
  extras?: T;
  newId: () => string;
}

export function applyXAgentDispatchEnvelope<T extends XAgentEnvelopeExtras>({
  meta,
  xagentEnabled,
  text,
  attachments,
  selections,
  extras,
  newId,
}: ApplyXAgentDispatchEnvelopeInput<T>): { text: string; extras?: T & XAgentEnvelopeExtras } {
  if (extras?.xagentDispatch === undefined) return { text, extras };
  if (!canSessionTriggerXAgent({ ...meta, xagentEnabled })) {
    throw new XAgentDispatchUnavailableError('session_capability');
  }
  if (!(extras.displayText ?? text).trim() && !attachments?.length && !selections?.length) {
    throw new XAgentDispatchUnavailableError('empty_prompt');
  }
  const spec = sanitizeXAgentDispatch(extras.xagentDispatch);
  if (!spec) throw new XAgentDispatchUnavailableError('invalid_spec');
  const normalized: XAgentDispatchSpec = {
    ...spec,
    dispatchId: spec.dispatchId ?? newId(),
  };
  const envelope = formatXAgentDispatchEnvelope(normalized);
  return {
    text: `${envelope}\n\n${text}`,
    extras: {
      ...extras,
      displayText: extras.displayText ?? text,
      xagentDispatch: normalized,
    } as T,
  };
}
