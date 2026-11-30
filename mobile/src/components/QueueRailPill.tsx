/**
 * QueueRailPill — 移动端等待发送队列行条组件（从 SessionPage 拆出，契约 443 / 492）。
 */

import type { MutableRefObject, TouchEvent } from 'react';
import { Clock } from 'lucide-react';
import { useT } from '../i18n';
import { formatMobileQueueRowLabel, SessionQueueRows } from '../pages/session/SessionQueueRows';
import type { QueuedMessage } from '../store/remoteStore';
import { RailHeaderRow, RailShell } from './RailRow';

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
    <RailShell
      separator={separator}
      className={leaving ? 'rail-row-out' : ''}
      style={{ pointerEvents: leaving ? 'none' : undefined }}
    >
      <div key={queueBump} className="queue-bump">
        <RailHeaderRow
          icon={<Clock size={12} />}
          iconClassName="text-ink-soft"
          title={t('waitingToSend', { n: shownQueue.length })}
          summary={!queueExpanded && shownQueue[0] ? formatMobileQueueRowLabel(shownQueue[0], t) : undefined}
          summaryClassName="min-w-0 max-w-[50%] truncate text-ink-soft"
          expanded={queueExpanded}
          onClick={onToggleExpand}
        />
      </div>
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
    </RailShell>
  );
}
