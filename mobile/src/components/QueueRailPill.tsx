/**
 * QueueRailPill — 移动端等待发送队列行条组件（从 SessionPage 拆出，契约 443 / 492）。
 */

import type { MutableRefObject, TouchEvent } from 'react';
import { Clock } from 'lucide-react';
import { useT } from '../i18n';
import { SessionQueueRows } from '../pages/session/SessionQueueRows';
import type { QueuedMessage } from '../store/remoteStore';
import { RAIL_TOP_LINE, RailChevron, RailIconSlot, RailRow, RailRowButton } from './RailRow';

export interface QueueRailPillProps {
  separator?: boolean;
  leaving: boolean;
  queueBump: number;
  queueExpanded: boolean;
  onToggleExpand: () => void;
  shownQueue: readonly QueuedMessage[];
  displayQueue: readonly QueuedMessage[];
  leavingIds: ReadonlySet<string>;
  curQueueIds: ReadonlySet<string>;
  dispatchedIdsRef: MutableRefObject<Set<string>>;
  steeringId: string | null;
  cancellingId: string | null;
  steerCancelCapable: boolean;
  dragIndex: number | null;
  dragDy: number;
  rowRefs: MutableRefObject<(HTMLDivElement | null)[]>;
  onGripTouchStart: (e: TouchEvent<HTMLButtonElement>, index: number) => void;
  onQueueTouchMove: (e: TouchEvent<HTMLDivElement>) => void;
  onQueueTouchEnd: () => void;
  onQueueTouchCancel: () => void;
  onCancelQueuedItem: (q: QueuedMessage) => void;
  onSteerQueuedItem: (q: QueuedMessage) => void;
  onEditQueuedItem: (q: QueuedMessage) => void;
  onDeleteQueuedItem: (q: QueuedMessage) => void;
}

export function QueueRailPill({
  separator = false,
  leaving,
  queueBump,
  queueExpanded,
  onToggleExpand,
  shownQueue,
  displayQueue,
  leavingIds,
  curQueueIds,
  dispatchedIdsRef,
  steeringId,
  cancellingId,
  steerCancelCapable,
  dragIndex,
  dragDy,
  rowRefs,
  onGripTouchStart,
  onQueueTouchMove,
  onQueueTouchEnd,
  onQueueTouchCancel,
  onCancelQueuedItem,
  onSteerQueuedItem,
  onEditQueuedItem,
  onDeleteQueuedItem,
}: QueueRailPillProps): JSX.Element {
  const t = useT();
  return (
    <div
      className={leaving ? 'rail-row-out' : ''}
      style={{
        borderTop: separator ? RAIL_TOP_LINE : undefined,
        pointerEvents: leaving ? 'none' : undefined,
      }}
    >
      <RailRow key={queueBump} className="queue-bump">
        <RailRowButton
          variant="bare"
          expanded={queueExpanded}
          onClick={onToggleExpand}
        >
          <RailIconSlot className="text-ink-soft">
            <Clock size={12} />
          </RailIconSlot>
          <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
            {t('waitingToSend', { n: shownQueue.length })}
          </span>
          {!queueExpanded && shownQueue[0] && (
            <span className="min-w-0 max-w-[50%] truncate text-ink-soft">{shownQueue[0].text}</span>
          )}
          <span className="min-w-0 flex-1" />
          <RailChevron expanded={queueExpanded} />
        </RailRowButton>
      </RailRow>
      <div className={`collapsible ${queueExpanded ? 'open' : ''}`}>
        <div>
          <SessionQueueRows
            displayQueue={displayQueue}
            leavingIds={leavingIds}
            curQueueIds={curQueueIds}
            dispatchedIdsRef={dispatchedIdsRef}
            steeringId={steeringId}
            cancellingId={cancellingId}
            steerCancelCapable={steerCancelCapable}
            dragIndex={dragIndex}
            dragDy={dragDy}
            rowRefs={rowRefs}
            onGripTouchStart={onGripTouchStart}
            onQueueTouchMove={onQueueTouchMove}
            onQueueTouchEnd={onQueueTouchEnd}
            onQueueTouchCancel={onQueueTouchCancel}
            onCancelQueuedItem={onCancelQueuedItem}
            onSteerQueuedItem={onSteerQueuedItem}
            onEditQueuedItem={onEditQueuedItem}
            onDeleteQueuedItem={onDeleteQueuedItem}
          />
        </div>
      </div>
    </div>
  );
}
