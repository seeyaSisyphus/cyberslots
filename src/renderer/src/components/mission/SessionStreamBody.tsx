import { useCallback, useMemo, useRef, type ReactNode } from 'react';

import { sliceRecentTurns, type TurnSliceResult } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { useT } from '../../i18n';
import { BackToBottom } from '../BackToBottom';
import MessageList from '../MessageList';
import PermissionSheet, { type PermissionSheetHostMode } from '../PermissionSheet';
import QuestionPin from '../QuestionPin';
import { StreamNavigateContext } from '../stream/StreamFoldContext';

export interface SessionStreamBodyProps {
  sessionId: string;
  messages: UnifiedMessage[];
  maxTurns?: number;
  fetchTurnCosts?: boolean;
  disableTranscriptHost?: boolean;
  showPermissionSheet?: boolean;
  permissionHostMode?: PermissionSheetHostMode;
  showQuestionPin?: boolean;
  containOverscroll?: boolean;
  onNavigateToSession?: (sessionId: string) => void;
  onOpenQuickZoom?: () => void;
  emptyText?: string;
  emptyAction?: ReactNode;
  omittedTurnsOverride?: number | null;
  hasEarlierOverride?: boolean;
  footerOverlay?: ReactNode;
  className?: string;
}

/**
 * SessionStreamBody — 总控台实况卡片与 Quick Zoom 弹窗共用的流式消息壳。
 *
 * 复用桌面唯一 `useStickToBottom` 与 `MessageList`：
 * - 按闭合 `turn_end` 边界切片（`sliceRecentTurns`）并用 `useMemo` 保持引用稳定；
 * - 滚动容器刻意不挂 `data-chat-scroll`，隔离全局 ChatView 的 Esc 焦点乒乓；
 * - 注入 `StreamNavigateContext`，使流内文件/变更/链接在点击预览前先切回完整会话。
 */
export function SessionStreamBody({
  sessionId,
  messages,
  maxTurns,
  fetchTurnCosts = true,
  disableTranscriptHost = true,
  showPermissionSheet = false,
  permissionHostMode = 'chat',
  showQuestionPin = false,
  containOverscroll = true,
  onNavigateToSession,
  onOpenQuickZoom,
  emptyText,
  emptyAction,
  omittedTurnsOverride,
  hasEarlierOverride,
  footerOverlay,
  className,
}: SessionStreamBodyProps): JSX.Element {
  const t = useT();

  const sliced = useMemo<TurnSliceResult>(
    () =>
      maxTurns != null
        ? sliceRecentTurns(messages, maxTurns)
        : { messages, omittedCount: 0, omittedTurns: 0 },
    [messages, maxTurns],
  );

  const stickKey = maxTurns != null ? `${sessionId}:${maxTurns}` : sessionId;
  const stick = useStickToBottom(sliced.messages, stickKey);
  const stickInterruptRef = useRef(stick.interrupt);
  stickInterruptRef.current = stick.interrupt;
  const onBeforeJump = useCallback(() => stickInterruptRef.current(), []);

  const effectiveOmittedTurns =
    omittedTurnsOverride === undefined
      ? sliced.omittedTurns
      : omittedTurnsOverride === null
        ? null
        : omittedTurnsOverride + sliced.omittedTurns;
  const showEarlierHint =
    (effectiveOmittedTurns != null && effectiveOmittedTurns > 0) ||
    Boolean(hasEarlierOverride) ||
    sliced.omittedTurns > 0;
  const earlierHintLabel =
    effectiveOmittedTurns != null && effectiveOmittedTurns > 0
      ? t('mcOmittedTurnsHint', { n: effectiveOmittedTurns })
      : t('mcOmittedEarlierHint');

  return (
    <StreamNavigateContext.Provider value={onNavigateToSession}>
      <div className={`flex min-h-0 flex-1 flex-col ${className ?? ''}`.trim()}>
        <div
          className={`relative min-h-0 flex-1 ${
            showPermissionSheet && permissionHostMode === 'mission-card' ? 'min-h-[72px]' : ''
          }`.trim()}
        >
          <div
            ref={stick.scrollRef}
            onScroll={stick.onScroll}
            className={`scroll-quiet relative h-full overflow-x-hidden overflow-y-auto px-3.5 py-2.5 ${
              containOverscroll ? 'overscroll-contain' : ''
            }`.trim()}
          >
            <div ref={stick.contentRef} className="isolate flex min-h-full min-w-0 flex-col gap-3">
              {showEarlierHint && (
                <div className="flex justify-center">
                  {onOpenQuickZoom ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenQuickZoom();
                      }}
                      className="inline-flex items-center gap-1 rounded-full border border-line/70 bg-bg-canvas/80 px-2.5 py-1 text-[11px] text-ink-faint transition hover:border-line hover:bg-bg-hover hover:text-ink"
                    >
                      {earlierHintLabel}
                    </button>
                  ) : (
                    <span className="inline-flex items-center rounded-full border border-line/70 bg-bg-canvas/80 px-2.5 py-1 text-[11px] text-ink-faint">
                      {earlierHintLabel}
                    </span>
                  )}
                </div>
              )}

              {sliced.messages.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center text-[12px] text-ink-faint">
                  <span>{emptyText ?? t('mcEmptyLiveStream')}</span>
                  {emptyAction}
                </div>
              ) : (
                <MessageList
                  sessionId={sessionId}
                  messages={sliced.messages}
                  fetchTurnCosts={fetchTurnCosts}
                  disableTranscriptHost={disableTranscriptHost}
                />
              )}
            </div>
          </div>

          {showQuestionPin && (
            <QuestionPin sessionId={sessionId} scrollRef={stick.scrollRef} onBeforeJump={onBeforeJump} />
          )}
          <BackToBottom
            show={sliced.messages.length > 0 && !stick.atBottom}
            onClick={stick.scrollToBottom}
          />
          {footerOverlay}
        </div>

        {showPermissionSheet && (
          <PermissionSheet
            sessionId={sessionId}
            hostMode={permissionHostMode}
            fallbackMessages={messages}
          />
        )}
      </div>
    </StreamNavigateContext.Provider>
  );
}

export default SessionStreamBody;
