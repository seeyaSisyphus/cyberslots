/**
 * QueuePanel — 「等待发送 N」行条（输入框上方 TopRails 的一个行条）。
 *
 * 首次收到消息后默认展开，展开后可拖拽排序、编辑回填、删除、steer。
 * 从 `Composer.tsx` 抽出（那个文件已顶到 arch-budget 上限，且行条本就该独立成文件）：
 * 主行几何全部由 `railRow.tsx` 的 `RailHeaderRow` 具名插槽承载（契约 542），
 * 本文件不再手写任何行条壳类名。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Clock, GripVertical, Paperclip, Pencil, Trash2, X } from 'lucide-react';

import type { ChatSelection } from '@shared/types';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { formatWebDebugCardQueuePreview } from '@shared/webDebugCard';
import { formatXAgentDelegationLabel, sanitizeXAgentDispatch } from '@shared/xagentDispatch';
import { useChatStore, type QueuedMessage } from '../store/chatStore';
import { useT, type MsgKey } from '../i18n';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import { engineLabel } from './EngineIcon';
import { isAnnotationSelection, isRaceArtifactSelection } from '../selections';
import { RailHeaderRow, RailHint, RailLeadIcon, railRowClass } from './railRow';
import { Tip } from './Tip';
import { QueueFlagBadge } from './QueueFlagBadge';
import { useRailExpanded } from '../hooks/useRailExpanded';

const EMPTY_QUEUE: QueuedMessage[] = [];
const QUEUE_LIST_MAX_HEIGHT = 'min(184px, 32vh)';
const QUEUE_COMPACT_LIST_MAX_HEIGHT = 'min(128px, 24vh)';

/** 队列行展示标题：调试数据优先按魔法贴摘要展示；正文为空时按选区/批注摘要或附件计数兜底。 */
function queueItemLabel(
  item: QueuedMessage,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): string {
  if (item.webDebugCard) {
    return formatWebDebugCardQueuePreview(item.webDebugCard, t);
  }
  const labelText = formatSessionLinkPlainText(item.displayText ?? item.text, item.sessionLinks);
  if (labelText.trim()) return labelText;
  const sels = item.selections ?? [];
  const anns = sels.filter(isAnnotationSelection);
  if (anns.length > 1) {
    return `🔖 ${t('webAnnSummaryMulti', { n: anns.length, first: anns[0]!.instruction })}`;
  }
  if (anns.length === 1) {
    return `🔖 ${t('annChipLabel', { text: anns[0]!.instruction })}`;
  }
  const first = sels[0];
  if (first) {
    return isRaceArtifactSelection(first) ? first.title : isAnnotationSelection(first) ? first.instruction : first.fileName;
  }
  if (item.attachments?.length) {
    return `${item.attachments.length} ${t('attachments')}`;
  }
  return '';
}

/** Pending-send outbox above the input (qoder-style "等待发送 N" 行条)。
 *  首次收到消息后默认展开，展开后可拖拽排序、编辑回填、删除、steer。 */
export function QueuePanel({
  sessionId,
  onEditItem,
  onViewSelection,
  compact = false,
}: {
  sessionId: string;
  onEditItem: (item: QueuedMessage) => void;
  onViewSelection?: (sels: ChatSelection[]) => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const queue = useChatStore((s) => s.queues[sessionId]) ?? EMPTY_QUEUE;
  const removeQueued = useChatStore((s) => s.removeQueued);
  const moveQueued = useChatStore((s) => s.moveQueued);
  const steerQueued = useChatStore((s) => s.steerQueued);
  const cancelSteer = useChatStore((s) => s.cancelSteer);
  // 「引导中可撤回」能力位：仅 claude / opencode / dsh 为 true（旧快照缺省 =
  // false）。false 的会话绝不渲染撤回图标 —— 不伪造一条必然失败的撤回入口。
  const steerCancelCapable = useChatStore(
    (s) => s.sessions.find((m) => m.id === sessionId)?.capabilities?.steerCancel === true,
  );
  // 展开偏好按会话持久化（railId=queue）；用户手动收起后新入队不自动重开。
  const { open, toggle } = useRailExpanded({ sessionId, railId: 'queue', defaultExpanded: true });
  const dragFrom = useRef<number | null>(null);
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const followQueueTailRef = useRef(false);
  const prevTailLen = useRef(queue.length);
  const tailSessionRef = useRef(sessionId);
  // Transient per-panel notice after a steer attempt falls back / re-routes /
  // is cancelled (or cannot be cancelled).
  const [steerNotice, setSteerNotice] = useState<{
    id: string;
    kind: 'moved' | 'head' | 'sent' | 'cancelled' | 'cancelConsumed' | 'cancelFailed';
  } | null>(null);
  /** 正在尝试引导的队列项（IPC 往返期间的行内进行中态）。 */
  const [steeringId, setSteeringId] = useState<string | null>(null);
  /** 正在撤回的队列项（撤回 IPC 往返期间按钮显示 spinner）。 */
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  useEffect(() => {
    if (!steerNotice) return;
    const timer = setTimeout(() => setSteerNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [steerNotice]);

  // 队列新增消息时，头部条闪一下 accent（默认展开由 useRailExpanded 的 defaultExpanded 提供）。
  const [bump, setBump] = useState(0);
  const prevLen = useRef(queue.length);
  useEffect(() => {
    const grew = queue.length > prevLen.current;
    if (grew) setBump((n) => n + 1);
    prevLen.current = queue.length;
  }, [queue.length]);

  useLayoutEffect(() => {
    const el = queueScrollRef.current;
    if (tailSessionRef.current !== sessionId) {
      tailSessionRef.current = sessionId;
      followQueueTailRef.current = false;
      if (el) el.scrollTop = 0;
    } else if (queue.length === 0) {
      followQueueTailRef.current = false;
    } else if (queue.length > prevTailLen.current && followQueueTailRef.current && el) {
      el.scrollTop = el.scrollHeight;
    }
    prevTailLen.current = queue.length;
  }, [queue.length, sessionId]);

  if (queue.length === 0) return null;

  return (
    <div className={`queue-rail-shell border-b border-line bg-bg-panel/60${compact ? ' flex min-h-0 shrink flex-col' : ''}`}>
      {/* 行条网格（设计 1）：行首 16px 类别图标 → 标题 36px → 内联箭头，左右对称 12px。 */}
      <RailHeaderRow
        icon={<Clock size={13} strokeWidth={2} />}
        iconTone="text-ink-soft"
        title={
          <span key={bump} className="queue-bump">
            {t('queueWaiting')} {queue.length}
          </span>
        }
        summary={!open && queue[0] ? queueItemLabel(queue[0], t) : undefined}
        onClick={toggle}
        expanded={open}
      />
      {/* 折叠容器与其余行条同源（CollapsibleGroup）：不再裸条件渲染硬切高度。 */}
      <CollapsibleGroup expanded={open} className={compact ? 'min-h-0 shrink' : undefined}>
        <div
          ref={queueScrollRef}
          data-queue-scroll=""
          role="region"
          aria-label={t('queueWaiting')}
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            followQueueTailRef.current =
              el.scrollHeight > el.clientHeight + 1 && el.scrollHeight - el.clientHeight - el.scrollTop <= 4;
          }}
          className={`overflow-x-hidden overflow-y-auto overscroll-contain scroll-quiet pb-1 [scrollbar-gutter:stable]${compact ? ' h-full min-h-0' : ''}`}
          style={{
            maxHeight: compact ? QUEUE_COMPACT_LIST_MAX_HEIGHT : QUEUE_LIST_MAX_HEIGHT,
            scrollbarGutter: 'stable',
          }}
        >
          {queue.map((item, i) => {
            const label = queueItemLabel(item, t);
            return (
            <div
              key={item.id}
              draggable
              onDragStart={() => (dragFrom.current = i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragFrom.current !== null && dragFrom.current !== i) moveQueued(sessionId, dragFrom.current, i);
                dragFrom.current = null;
              }}
              className={railRowClass('queue-row-in group py-1', { scrollGutter: true })}
            >
              <RailLeadIcon>
                <GripVertical size={13} className="cursor-grab text-ink-faint/60 group-hover:text-ink-faint" />
              </RailLeadIcon>
              <Tip content={label} side="bottom">
                <span className="min-w-0 flex-1 truncate text-[12px] leading-[20px] text-ink">
                  {label}
                </span>
              </Tip>
              {((sanitizeXAgentDispatch(item.xagentDispatch)?.targets.length ?? 0) > 0 || item.goal) && (
                <Tip
                  content={
                    sanitizeXAgentDispatch(item.xagentDispatch)?.targets.length
                      ? formatXAgentDelegationLabel(item.xagentDispatch, {
                          prefix: t('xagentRequested'),
                          engineLabel: (engine) => engineLabel(engine, { short: true }),
                        })
                      : t('queueGoalTip')
                  }
                  side="bottom"
                >
                  <span className="queue-meta inline-flex shrink-0 items-center self-center">
                    <QueueFlagBadge goal={item.goal} xagentDispatch={item.xagentDispatch} />
                  </span>
                </Tip>
              )}
              {item.source === 'cron' && (
                // 定时任务角标：会话忙碌时由主进程插入的排队消息，与用户手打
                // 排队区分；hover 提示任务名与「本轮结束后自动发送」。
                <Tip content={t('queueCronTitle', { name: item.cronTaskName ?? t('queueCronBadge') })} side="bottom">
                  <span
                    className="queue-meta flex shrink-0 items-center gap-1 self-center rounded bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent"
                  >
                    <Clock size={10} />
                    <span className="max-w-[140px] truncate">{item.cronTaskName ?? t('queueCronBadge')}</span>
                  </span>
                </Tip>
              )}
              {item.selections && item.selections.length > 0 && (
                <Tip content={item.selections.map((s) => (isAnnotationSelection(s) ? s.instruction : isRaceArtifactSelection(s) ? s.title : s.fileName)).join(', ')} side="bottom">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onViewSelection?.(item.selections!);
                    }}
                    className="queue-meta shrink-0 self-center rounded bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent"
                  >
                    +{item.selections.length} {t('selRefs')}
                  </button>
                </Tip>
              )}
              {item.attachments && item.attachments.length > 0 && (
                <Tip content={item.attachments.join('\n')} side="bottom">
                  <span
                    className="queue-meta flex shrink-0 items-center gap-1 self-center rounded bg-bg-panel px-1.5 py-0.5 text-[10px] text-ink-soft"
                  >
                    {/* translate-y-[0.5px] 光学校正：10px 小字行盒 15px，items-center
                        几何居中后回形针图标视心偏高 ~0.8px（实测 Δmass -0.77），
                        下移 0.5px 后与「N 附件」文字质量中心重合（Δmass≈-0.27）。 */}
                    <Paperclip size={10} className="translate-y-[0.5px] text-ink-faint" />
                    {item.attachments.length} {t('attachments')}
                  </span>
                </Tip>
              )}
              {(item.steering || steeringId === item.id) && (
                <span className="flex shrink-0 items-center gap-1 self-center text-[11px] text-accent">
                  <BrandSpinner size={11} color="var(--accent)" />
                  {t('queueItemSteering')}
                </span>
              )}
              {item.steering && steerCancelCapable ? (
                // 撤回入口：仅 steerCancel=true 的会话（claude / opencode / dsh）且
                // steer 已被引擎受理（item.steering && item.steerAcked !== false）
                // 后出现。steer IPC 仍在途（steeringId === item.id 或
                // item.steerAcked === false，后者覆盖 remote.steer 转发/面板重挂载
                // 等拿不到本地 steeringId 的路径）或撤回在途时只显示 spinner ——
                // 未受理的 steer 没有可撤回的引擎侧实体。
                steeringId === item.id || cancellingId === item.id || item.steerAcked === false ? (
                  <Tip content={t('queueSteerCancelling')}>
                    <button
                      type="button"
                      disabled
                      aria-label={t('queueSteerCancelling')}
                      className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint disabled:opacity-40"
                    >
                      <BrandSpinner size={12} color="var(--accent)" />
                    </button>
                  </Tip>
                ) : (
                  <Tip content={t('queueSteerCancel')}>
                    <button
                      type="button"
                      aria-label={t('queueSteerCancel')}
                      disabled={cancellingId !== null || steeringId !== null}
                      onClick={() => {
                        setCancellingId(item.id);
                        void cancelSteer(sessionId, item.id)
                          .then((r) => {
                            if (r === 'cancelled') setSteerNotice({ id: item.id, kind: 'cancelled' });
                            else if (r === 'consumed') setSteerNotice({ id: item.id, kind: 'cancelConsumed' });
                            else if (r !== 'none') setSteerNotice({ id: item.id, kind: 'cancelFailed' });
                          })
                          .catch(() => setSteerNotice({ id: item.id, kind: 'cancelFailed' }))
                          .finally(() => setCancellingId(null));
                      }}
                      className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
                    >
                      <X size={12} />
                    </button>
                  </Tip>
                )
              ) : (
                <Tip content={t('queueSteer')}>
                  <button
                    disabled={steeringId !== null || item.steering || cancellingId === item.id}
                    aria-label={t('queueSteer')}
                    onClick={() => {
                      setSteeringId(item.id);
                      void steerQueued(sessionId, item.id)
                        .then((r) => {
                          if (r === 'moved' || r === 'head' || r === 'sent') setSteerNotice({ id: item.id, kind: r });
                        })
                        .finally(() => setSteeringId(null))
                        .catch(() => undefined);
                    }}
                    className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-accent disabled:opacity-40"
                  >
                    <ArrowUp size={12} className="rotate-45" />
                  </button>
                </Tip>
              )}
              {!item.steering && steeringId !== item.id && (
                <>
                  {!item.webDebugCard && (
                    <Tip content={t('queueEdit')}>
                      <button
                        onClick={() => onEditItem(item)}
                        aria-label={t('queueEdit')}
                        className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <Pencil size={12} />
                      </button>
                    </Tip>
                  )}
                  <Tip content={t('remove')}>
                    <button
                      onClick={() => removeQueued(sessionId, item.id)}
                      aria-label={t('remove')}
                      className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    >
                      <Trash2 size={12} />
                    </button>
                  </Tip>
                </>
              )}
            </div>
          );
          })}
        </div>
        {steerNotice && (
          // 提示条走 <RailHint>（pl-9 pr-3 = 36/12）：左缘与队列行正文列严格同列，
          // 右缘对称 12px，不再手写 pl-[19px] 之类的第二套缩进。
          <RailHint className="pb-1 text-[11px] text-warn">
            {t(
              (
                {
                  moved: 'queueSteerMoved',
                  sent: 'queueSteerSent',
                  cancelled: 'queueSteerCancelled',
                  cancelConsumed: 'queueSteerCancelConsumed',
                  cancelFailed: 'queueSteerCancelFailed',
                } as const
              )[steerNotice.kind as 'moved'] ?? 'queueSteerHead',
            )}
          </RailHint>
        )}
      </CollapsibleGroup>
    </div>
  );
}
