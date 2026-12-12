import { useCallback, type Dispatch, type SetStateAction } from 'react';

import { railFeatureKey, readRailOpen } from '@shared/interactionState';
import type { TopRailId } from '@shared/topRailsRegistry';
import { useMobileInteractionStateStore } from '../store/interactionStateStore';
import { useRemoteStore } from '../store/remoteStore';

export interface MobileRailExpandedOptions {
  sessionId: string;
  railId: TopRailId;
  section?: string;
  instanceKey?: string;
  defaultExpanded?: boolean;
  canExpand?: boolean;
  /** 隐藏离场等临时抑制，不写用户偏好。 */
  suppressed?: boolean;
  /** 测试/特殊宿主显式指定；缺省跟随 remoteStore 当前 hostId。 */
  hostId?: string;
}

export interface MobileRailExpandedResult {
  open: boolean;
  toggle: () => void;
  setExpanded: Dispatch<SetStateAction<boolean>>;
}

export function useRailExpanded({
  sessionId,
  railId,
  section,
  instanceKey,
  defaultExpanded = false,
  canExpand = true,
  suppressed = false,
  hostId: explicitHostId,
}: MobileRailExpandedOptions): MobileRailExpandedResult {
  const remoteHostId = useRemoteStore((s) => s.hostId);
  const hostId = explicitHostId ?? remoteHostId;
  const feature = railFeatureKey(railId, section);
  const stored = useMobileInteractionStateStore((s) => readRailOpen(s.railSnapshot, hostId || 'unpaired', sessionId, feature, instanceKey));
  const setStored = useMobileInteractionStateStore((s) => s.setRailExpanded);
  const open = canExpand && !suppressed && (stored ?? defaultExpanded);

  const setExpanded = useCallback<Dispatch<SetStateAction<boolean>>>(
    (action) => {
      if (!canExpand || suppressed) return;
      const next = typeof action === 'function' ? action(open) : action;
      if (next === open) return;
      setStored(hostId, sessionId, feature, next, instanceKey);
    },
    [canExpand, suppressed, open, setStored, hostId, sessionId, feature, instanceKey],
  );
  const toggle = useCallback(() => setExpanded((current) => !current), [setExpanded]);
  return { open, toggle, setExpanded };
}
