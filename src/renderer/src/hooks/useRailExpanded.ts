import { useCallback, type Dispatch, type SetStateAction } from 'react';

import {
  DESKTOP_INTERACTION_HOST,
  railFeatureKey,
  readRailOpen,
} from '@shared/interactionState';
import type { TopRailId } from '@shared/topRailsRegistry';
import { useInteractionStateStore } from '../store/interactionStateStore';

export interface RailExpandedOptions {
  sessionId: string;
  railId: TopRailId;
  /** 仅用于内联折叠子区，例如 changes.committed / race.artifacts；不得用于 Sheet/Modal。 */
  section?: string;
  /** raceId 等实例守卫；不匹配时按 undefined（功能默认值）处理。 */
  instanceKey?: string;
  defaultExpanded?: boolean;
  /** 业务不可展开只影响有效值，绝不清除用户偏好。 */
  canExpand?: boolean;
  /** 隐藏离场等临时抑制；与 canExpand 一样不落 false。 */
  suppressed?: boolean;
}

export interface RailExpandedResult {
  open: boolean;
  toggle: () => void;
  setExpanded: Dispatch<SetStateAction<boolean>>;
}

/** 唯一有效值来源：canExpand/suppressed &&（用户覆盖 ?? 功能默认）。 */
export function useRailExpanded({
  sessionId,
  railId,
  section,
  instanceKey,
  defaultExpanded = false,
  canExpand = true,
  suppressed = false,
}: RailExpandedOptions): RailExpandedResult {
  const feature = railFeatureKey(railId, section);
  const stored = useInteractionStateStore((s) =>
    readRailOpen(s.railSnapshot, DESKTOP_INTERACTION_HOST, sessionId, feature, instanceKey),
  );
  const setStored = useInteractionStateStore((s) => s.setRailExpanded);
  const open = canExpand && !suppressed && (stored ?? defaultExpanded);

  const setExpanded = useCallback<Dispatch<SetStateAction<boolean>>>(
    (action) => {
      if (!canExpand || suppressed) return;
      const next = typeof action === 'function' ? action(open) : action;
      if (next === open) return;
      setStored(sessionId, feature, next, instanceKey);
    },
    [canExpand, suppressed, open, setStored, sessionId, feature, instanceKey],
  );
  const toggle = useCallback(() => setExpanded((current) => !current), [setExpanded]);
  return { open, toggle, setExpanded };
}
