import type { MutableRefObject, TouchEvent } from 'react';
import { ArrowUp, FileText, GripVertical, Paperclip, Pencil, Trash2, X } from 'lucide-react';
import { formatSelectionQueuePreview } from '@shared/selectionChips';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { formatWebDebugCardQueuePreview, type WebDebugCardLabelT } from '@shared/webDebugCard';
import type { QueuedMessage } from '../../store/remoteStore';
import { useT } from '../../i18n';
import { BrandSpinner } from '../../components/BrandSpinner';
import { RaceHorse } from '../../components/RaceHorse';
import { QueueFlagBadge } from '../../components/QueueFlagBadge';

/** 移动端队列行与折叠摘要共用的标题格式化：调试卡走摘要、选区/批注走胶囊可读预览。 */
export function formatMobileQueueRowLabel(
  q: Pick<QueuedMessage, 'text' | 'selections' | 'sessionLinks' | 'webDebugCard'>,
  t: WebDebugCardLabelT,
): string {
  return q.webDebugCard
    ? formatWebDebugCardQueuePreview(q.webDebugCard, t)
    : formatSelectionQueuePreview(formatSessionLinkPlainText(q.text, q.sessionLinks), q.selections);
}

export interface SessionQueueRowsProps {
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

export function SessionQueueRows({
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
}: SessionQueueRowsProps): JSX.Element {
  const t = useT();
  return (
    <div
      className="no-scrollbar max-h-40 overflow-y-auto px-3 pb-0.5"
      onTouchMove={onQueueTouchMove}
      onTouchEnd={onQueueTouchEnd}
      onTouchCancel={onQueueTouchCancel}
    >
      {displayQueue.map((q, i) => {
        const isLeaving = leavingIds.has(q.id) || !curQueueIds.has(q.id);
        const isDispatched = dispatchedIdsRef.current.has(q.id);
        const animClass = isLeaving ? (isDispatched ? 'queue-row-dispatch' : 'queue-row-out') : 'queue-row-in';
        const steering = q.steering || steeringId === q.id;
        return (
          <div
            key={q.id}
            ref={(el) => {
              rowRefs.current[i] = el;
            }}
            className={`${animClass} flex items-center gap-1.5 py-0.5 text-[11.5px] overflow-hidden`}
            style={{
              pointerEvents: isLeaving ? 'none' : undefined,
              transform: dragIndex === i ? `translateY(${dragDy}px)` : undefined,
              opacity: isLeaving ? undefined : dragIndex === i ? 0.6 : 1,
            }}
          >
            <button
              onTouchStart={(e) => onGripTouchStart(e, i)}
              className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint cursor-grab active:opacity-60"
              style={{ touchAction: 'none' }}
              aria-label={t('dragToReorder')}
            >
              <GripVertical size={13} />
            </button>
            <span className="min-w-0 flex-1 truncate leading-[20px]" style={{ color: 'var(--ink)' }}>
              {formatMobileQueueRowLabel(q, t)}
            </span>
            {q.selections?.some((s) => s.kind === 'race_artifact') && (
              <span className="flex shrink-0 items-center gap-0.5 self-center rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-panel)', color: 'var(--accent)' }}>
                <RaceHorse size={10} />
                {q.selections.filter((s) => s.kind === 'race_artifact').length > 1 ? q.selections.filter((s) => s.kind === 'race_artifact').length : null}
              </span>
            )}
            <QueueFlagBadge goal={q.goal} xagentDispatch={q.xagentDispatch} />
            {!!q.imageCount && (
              <span className="flex shrink-0 items-center gap-1 self-center rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}>
                <Paperclip size={10} className="translate-y-[0.5px]" />
                {q.imageCount}
              </span>
            )}
            {!!q.documentCount && (
              <span className="flex shrink-0 items-center gap-1 self-center rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}>
                <FileText size={10} className="translate-y-[0.5px]" />
                {q.documentCount}
              </span>
            )}
            {steering && (
              <span className="flex shrink-0 items-center gap-1 self-center text-[11px]" style={{ color: 'var(--accent)' }}>
                <BrandSpinner size={11} color="var(--accent)" />
                {t('steering')}
              </span>
            )}
            {q.steering && steerCancelCapable ? (
              steeringId === q.id || q.steerAcked === false || cancellingId === q.id ? (
                <button
                  disabled
                  className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint disabled:opacity-40"
                  aria-label={t('steeringAria')}
                >
                  <BrandSpinner size={12} color="var(--accent)" />
                </button>
              ) : (
                <button
                  disabled={cancellingId !== null}
                  onClick={() => onCancelQueuedItem(q)}
                  className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint active:opacity-60 disabled:opacity-40"
                  aria-label={t('withdrawSteering')}
                >
                  <X size={12} />
                </button>
              )
            ) : (
              <button
                disabled={steeringId !== null || q.steering}
                onClick={() => onSteerQueuedItem(q)}
                className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint active:opacity-60 disabled:opacity-40"
                aria-label={t('steer')}
              >
                <ArrowUp size={12} className="rotate-45" />
              </button>
            )}
            {/* 引导中的行隐藏编辑/删除；含 webDebugCard 的调试卡不允许拆回纯文本输入框（防剥元数据）。 */}
            {!steering && (
              <>
                {!q.webDebugCard && (
                  <button
                    onClick={() => onEditQueuedItem(q)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint active:opacity-60"
                    aria-label={t('goalEdit')}
                  >
                    <Pencil size={12} />
                  </button>
                )}
                <button
                  onClick={() => onDeleteQueuedItem(q)}
                  className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint active:opacity-60"
                  aria-label={t('delete')}
                >
                  <Trash2 size={12} />
                </button>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
