import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, GitBranch, History, Image, Info, Lightbulb, Play, Copy, Check, RotateCcw, Terminal, Trash2, X, RefreshCw } from 'lucide-react';

import type { RemoteMessage, RemoteRaceResult, SessionLinkDraftItem } from '../rpc/protocol';
import { filterStandaloneSessionLinks, formatSessionLinkPlainText, makeSessionLinkMarker } from '@shared/sessionLinkChips';
import {
  extractFallbackSessionLinkReturn,
  parseSessionLinkReturnEnvelope,
} from '@shared/sessionLinkReturn';
import { canJumpToMobileLinkedSessionId, openMobileLinkedSession } from './sessionLink/mobileSessionLinkJump';
import { SessionLinkAuditBubble } from './SessionLinkAuditBubble';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';
import { BrandSpinner } from './BrandSpinner';
import { Lightbox } from './Lightbox';
import { PromptActionMenu } from './PromptActionMenu';
import { ACTIVITY_RAIL_AXIS_CLASS, RowIconSlot } from './RowIconSlot';
import { Collapsible, ThinkingBlock } from './activityLeaves';
import { useLongPress } from '../hooks/useLongPress';
import { useI18nStore, useT, type MobileMsgKey } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { bgNoticeRender, bgNoticeSeparator } from '@shared/bgNotice';
import { FileRefChip, Md } from './MdBody';
import { haptics } from '../services/haptics';
import { sanitizeGoalSystemMessage } from '@shared/goal';
import { fileChipMarker, fileChipName, splitTextByMarkers } from '@shared/fileChips';
import FileIcon from './workspace/fileIcons';
import AttachmentChip from './AttachmentChip';
import { RaceHorse } from './RaceHorse';
import type { RemoteSelectionRef } from '../rpc/protocol';
import { isCompactionNotice, isCompactionTitle } from '@shared/compaction';
import { CompactionCard } from './CompactionCard';
import { ConfirmDialog } from './ConfirmDialog';
import { parseEngineSwitchDivider, parseSystemNoteView } from '@shared/engineSwitch';
import { formatRaceAnnouncePrompt, parseRaceStartedDivider, type RaceStartedDividerView } from '@shared/raceAnnounce';
import { errorCardView, retryCountdownSeconds } from '@shared/errorDetail';
import { buildAnnotationList, clampedQuote, retryWhileBusy } from '@shared/planAnnotation';
import { appendDraftText } from '@shared/text';
import type { RaceAuditStatus, RaceDeliveryKind } from '@shared/raceFlow';
import {
  parseRaceResultDeliveryBadges,
  resolveRaceResultCardBadges,
} from '@shared/raceResultReport';
import type { RaceResultHandoffDisplayState } from '@shared/domain/session';
import { usePlanAnnotation } from './usePlanAnnotation';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { useSessionId } from './sessionScope';
import { resolveUserBubbleLayout } from '@shared/userBubbleLayout';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import { useStreamRenderCtx } from './streamContext';
import { UserMessageFlagBadge } from './UserMessageFlagBadge';
import { WebDebugMagicCard } from './WebDebugMagicCard';

const STATUS_LABEL_KEY: Record<string, MobileMsgKey> = {
  pending: 'statusPending',
  in_progress: 'statusInProgress',
  completed: 'statusCompleted',
  failed: 'statusFailed',
  canceled: 'statusCanceled',
  proposed: 'statusProposed',
};

/** MessageBubble — RemoteMessage 全类型渲染（规格 §5.4）：
 *  tool_call 只渲染标题+状态+耗时（不渲染 content/diff/patch）；
 *  历史 permission/ask_user 锁卡；markdown 走 react-markdown（默认转义 HTML）；
 *  user 消息可带本机预览图（乐观气泡）或等高骨架占位（历史投影只回传张数，回包后原位替换）；
 *  图片（附件预览 / 正文 markdown 图）点击全屏放大查看。 */
export function MessageBubble({
  msg,
  previews,
  onCopyUserPrompt,
  onRequestUndo,
  canUndo = true,
  hideUndo = false,
  onBusyUndoClick,
  onImplementPlan,
  onImplementPlanInWorktree,
  planWorktreeBusy,
  planActionBusy,
  onOpenFileRef,
  onOpenSelection,
  /** 是否允许批注重审（仅主会话 true；赛马泳道/子代理转录 false
   *  —— 那些面 session.send 会被 4004 拒，批注只会进不可达草稿）。 */
  canReviewPlan = false,
  busy = false,
  historicalPreSwitch = false,
}: {
  msg: RemoteMessage;
  previews?: string[];
  onCopyUserPrompt?: (text: string) => void;
  onRequestUndo?: (msgId: string, text: string) => void;
  canUndo?: boolean;
  /** 场景没有回退能力（如 SideChat 分支）时直接隐藏菜单项，不渲染禁用按钮。 */
  hideUndo?: boolean;
  onBusyUndoClick?: () => void;
  onImplementPlan?: (msgId: string) => void;
  onImplementPlanInWorktree?: (msgId: string, planExitRequestId?: string) => void;
  planWorktreeBusy?: boolean;
  planActionBusy?: boolean;
  canReviewPlan?: boolean;
  /** 文件引用点击打开预览（用户气泡魔法贴 + AI 正文行内 FileChip 共用通道）。 */
  onOpenFileRef?: (path: string) => void;
  /** 选区/批注魔法贴点击打开快照查看。 */
  onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void;
  busy?: boolean;
  historicalPreSwitch?: boolean;
}): JSX.Element | null {
  // 图片灯箱：本气泡内任意图（附件预览/markdown 图）共用一个全屏查看器。
  const [zoom, setZoom] = useState<string | null>(null);
  // 系统公告需要按本机 locale 渲染（见下方 system 分支）。
  const locale = useI18nStore((s) => s.locale);
  const t = useT();
  const streamCtx = useStreamRenderCtx();
  const effectiveImplementInWorktree = onImplementPlanInWorktree ?? streamCtx?.onImplementPlanInWorktree;
  const effectiveWorktreeBusy = planWorktreeBusy ?? Boolean(streamCtx?.planWorktreeBusy);
  const effectivePlanActionBusy = planActionBusy ?? streamCtx?.planActionBusy ?? busy;
  const streamOpenLightbox = streamCtx?.onOpenLightbox;
  const openSingleImage = useCallback(
    (src: string) => {
      if (streamOpenLightbox) streamOpenLightbox([src], 0);
      else setZoom(src);
    },
    [streamOpenLightbox],
  );
  const localSingleLightbox = streamOpenLightbox ? null : (
    <Lightbox srcs={zoom ? [zoom] : []} index={zoom ? 0 : null} onIndexChange={() => {}} onClose={() => setZoom(null)} />
  );
  switch (msg.kind) {
    case 'user': {
      if (msg.raceResult || isRaceResultText(msg.text)) {
        return <RaceResultDivider result={msg.raceResult} rawText={msg.text} />;
      }
      const strictReturn = parseSessionLinkReturnEnvelope(msg.text);
      const parsedReturn = strictReturn ?? extractFallbackSessionLinkReturn(msg.text);
      if (parsedReturn) {
        const isFallback = !strictReturn;
        return (
          <>
            {parsedReturn.items.map((item, idx) => (
              <SessionLinkAuditBubble
                key={`${item.linkId}_${idx}`}
                notice={{
                  type: 'sessionLink',
                  linkId: item.linkId,
                  action: 'returned',
                  targetSessionId: item.fromSessionId,
                  targetTitle: item.fromTitle,
                  ...(item.body && item.body !== '(empty)' ? { summary: item.body } : {}),
                  ...(isFallback ? { summaryTruncated: true } : {}),
                }}
                fallbackText={item.body}
                onImage={openSingleImage}
                onOpenSession={(targetId) => {
                  openMobileLinkedSession(targetId);
                }}
              />
            ))}
            {localSingleLightbox}
          </>
        );
      }
      return (
        <UserMessageBubble
          msg={msg}
          previews={previews}
          onCopy={onCopyUserPrompt}
          onUndo={onRequestUndo}
          canUndo={canUndo}
          hideUndo={hideUndo}
          onBusyClick={onBusyUndoClick}
          onOpenFileRef={onOpenFileRef}
          onOpenSelection={onOpenSelection}
          onOpenLightbox={streamOpenLightbox}
        />
      );
    }
    case 'text':
      if (msg.planDoc) {
        return (
          <>
            <PlanDocCard
              msg={msg}
              onImage={openSingleImage}
              onOpenFileRef={onOpenFileRef}
              onImplement={onImplementPlan}
              onImplementInWorktree={effectiveImplementInWorktree}
              canReview={canReviewPlan}
              busy={busy}
              worktreeBusy={effectiveWorktreeBusy}
              planActionBusy={effectivePlanActionBusy}
            />
            {localSingleLightbox}
          </>
        );
      }
      if (isCompactionNotice(msg.text)) {
        return <CompactionCard text={msg.text} />;
      }
      return (
        <>
          <Md text={msg.text} onImage={openSingleImage} streaming={msg.streaming} onOpenFileRef={onOpenFileRef} />
          {localSingleLightbox}
        </>
      );
    case 'thinking':
      return <ThinkingBlock msg={msg} />;
    case 'tool_call': {
      // 兜底分支：正常路径由 StreamItems / SideChatOverlay 把 tool_call 交给
      // ToolStandalone（呈现分类唯一真源 @shared/toolPresentation），此处不可达。
      // 仅防漏网，**禁止**在这里扩展新的分类或卡片分派。
      if (msg.toolKind === 'compact' || isCompactionTitle(msg.title)) {
        return <CompactionCard title={msg.title} status={msg.status} fallbackSettled={msg.bgFallbackSettled} />;
      }
      const color =
        msg.status === 'completed' ? 'var(--ok)' : msg.status === 'failed' || msg.status === 'canceled' ? 'var(--err)' : 'var(--warn)';
      return (
        <div className="flex items-baseline gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px]" style={{ borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)' }}>
          <span style={{ color }}>●</span>
          <span className="min-w-0 flex-1 truncate">{msg.title || msg.toolName || msg.toolKind}</span>
          <span style={{ color: 'var(--ink-faint)' }}>{STATUS_LABEL_KEY[msg.status] ? t(STATUS_LABEL_KEY[msg.status]!) : msg.status}</span>
          {msg.durationMs != null && (
            <span style={{ color: 'var(--ink-faint)' }}>{msg.durationMs >= 1000 ? `${(msg.durationMs / 1000).toFixed(1)}s` : `${msg.durationMs}ms`}</span>
          )}
        </div>
      );
    }
    case 'plan':
      return <TodoCard entries={msg.entries} />;
    case 'error':
      return <ErrorBubble msg={msg} historicalPreSwitch={historicalPreSwitch} />;
    case 'race_result':
      return (
        <RaceResultDivider
          result={msg.raceResult}
          rawText={msg.text}
          handoffDisplayState={msg.raceResult.handoffDisplayState}
        />
      );
    case 'system':
      if (msg.notice?.type === 'sessionLink') {
        return (
          <>
            <SessionLinkAuditBubble
              notice={msg.notice}
              fallbackText={msg.text}
              onImage={openSingleImage}
              onOpenSession={(targetId) => {
                openMobileLinkedSession(targetId);
              }}
            />
            {localSingleLightbox}
          </>
        );
      }
      // 引擎切换分割线：居中横线样式 —— 视觉连续的“原地换引擎”标记。
      if (msg.text.startsWith('⇄')) {
        return <EngineSwitchDivider msg={msg} />;
      }
      const raceStarted = parseRaceStartedDivider(msg);
      if (raceStarted) {
        return <RaceStartedDivider view={raceStarted} />;
      }
      return <SystemNoteBubble msg={msg} locale={locale} />;

    default:
      // turn_end 由 TurnStats 渲染（SessionPage 管线分流），不经过本组件。
      return null;
  }
}
function useMobileRetryCountdown(nextAt?: number, remainingMs?: number): number {
  const targetAt = useMemo(
    () => (typeof remainingMs === 'number' ? Date.now() + Math.max(0, remainingMs) : nextAt),
    [nextAt, remainingMs],
  );
  const [left, setLeft] = useState(() => retryCountdownSeconds(targetAt));
  useEffect(() => {
    if (!targetAt) return;
    const tick = (): void => setLeft(retryCountdownSeconds(targetAt));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [targetAt]);
  return left;
}

/** 报错卡 — 与桌面 `MessageItem.ErrorCard` **同构**（信息分层：卡面 message +
 *  来源徽标/错误码/HTTP 状态，可选就地展开脱敏原文 + 重试状态操作行）。
 *
 *  与桌面的**刻意不对称**（勿当 bug 修掉）：移动端窄屏 + 弱网，原文展开区
 *  高度上限更紧（`max-h-40`），且不给「复制原文」按钮（长按选择已够用，
 *  多一个按钮在 360px 视口下挤压正文）。信息本身两端完全一致。 */
function MobileErrorMetaAndRaw({
  view,
  rawOpen,
  onToggleRaw,
  neutralSurface = false,
}: {
  view: ReturnType<typeof errorCardView>;
  rawOpen: boolean;
  onToggleRaw: () => void;
  neutralSurface?: boolean;
}): JSX.Element {
  const t = useT();
  return (
    <>
      {view.hasMeta && (
        <div
          data-testid="error-meta"
          className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-ink-faint"
        >
          {view.badgeKey && (
            <span className="rounded border border-line px-1.5 py-px leading-4">{t(view.badgeKey)}</span>
          )}
          {view.code && <span className="font-mono [overflow-wrap:anywhere]">{view.code}</span>}
          {view.status !== undefined && <span className="font-mono">HTTP {view.status}</span>}
        </div>
      )}
      {/* 原文入口：有内容才给（与桌面同判据 —— 无 raw 不渲染，杜绝空展开）。 */}
      {view.rawText && (
        <>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-ink-faint">
            <button
              type="button"
              onClick={onToggleRaw}
              className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-px leading-4"
            >
              <ChevronRight size={11} className={'transition-transform ' + (rawOpen ? 'rotate-90' : '')} />
              {rawOpen ? t('errRawHide') : t('errRawShow')}
            </button>
            {view.rawTruncated && <span>{t('errRawTruncated', { n: String(view.rawChars) })}</span>}
          </div>
          {rawOpen && (
            <pre
              className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg px-2.5 py-2 font-mono text-[11px] leading-5"
              style={{ background: neutralSurface ? 'var(--bg-panel)' : 'var(--bg)', color: 'var(--ink-soft)' }}
            >
              {view.rawText}
            </pre>
          )}
        </>
      )}
    </>
  );
}

function ErrorBubble({
  msg,
  historicalPreSwitch = false,
}: {
  msg: RemoteMessage & { kind: 'error' };
  historicalPreSwitch?: boolean;
}): JSX.Element {
  const t = useT();
  const [historicalOpen, setHistoricalOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const streamCtx = useStreamRenderCtx();
  const liveRetry = streamCtx?.activeRetry && streamCtx.activeRetryCardId === msg.id ? streamCtx.activeRetry : undefined;
  const retry = liveRetry
    ? {
        attempt: liveRetry.attempt,
        maxAttempts: liveRetry.maxAttempts,
        nextAt: liveRetry.nextAt,
        remainingMs: liveRetry.remainingMs,
        exhausted: liveRetry.phase === 'exhausted',
        recovered: false,
        cancelled: false,
        reason: liveRetry.reason,
        canRetryNow: liveRetry.canRetryNow,
      }
    : msg.retry
      ? { ...msg.retry, remainingMs: undefined }
      : undefined;
  const countdown = useMobileRetryCountdown(retry?.nextAt, retry?.remainingMs);
  const attempt = retry?.attempt;
  const maxAttempts = retry?.maxAttempts ?? attempt ?? 0;
  const isRateLimit = retry?.reason === 'rate-limit';
  const waiting =
    !!retry &&
    !retry.exhausted &&
    !retry.recovered &&
    !retry.cancelled &&
    (retry.nextAt !== undefined || retry.remainingMs !== undefined) &&
    attempt !== undefined;
  const running =
    !!retry &&
    !retry.exhausted &&
    !retry.recovered &&
    !retry.cancelled &&
    retry.nextAt === undefined &&
    retry.remainingMs === undefined &&
    attempt !== undefined;
  // 展示判定走 `@shared/errorDetail.errorCardView`（契约 24 单一真源）：桌面
  // `ErrorCard` 消费同一函数，两端对同一份 detail 必然得出相同结论 —— 此前两端
  // 各写一遍判据属禁止的分叉形态（一端微调就会造成同一故障两端信息量不一致）。
  const view = errorCardView(msg.detail);
  const resolvedMessage = view.messageKey
    ? t(view.messageKey as Parameters<typeof t>[0], view.messageParams)
    : msg.message;
  if (historicalPreSwitch) {
    const previewText = resolvedMessage.replace(/\s+/g, ' ').trim();
    return (
      <div
        data-historical-error=""
        className="min-w-0 max-w-full text-[12px]"
        style={{
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
        }}
      >
        <div
          className="min-w-0 [overflow-wrap:anywhere] break-words"
          style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
        >
          <button
            type="button"
            aria-expanded={historicalOpen}
            onClick={() => {
              haptics.impact('light');
              setHistoricalOpen((v) => !v);
            }}
            className="flex w-fit max-w-full min-w-0 items-baseline gap-2 py-0.5 text-left"
          >
            <RowIconSlot>
              <History size={13} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />
            </RowIconSlot>
            <span
              className="shrink-0 whitespace-nowrap font-medium leading-[20px]"
              style={{ color: 'var(--ink-soft)' }}
            >
              {t('preSwitchHistoricalError')}
            </span>
            {!historicalOpen && previewText && (
              <span className="min-w-0 truncate leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
                <span aria-hidden className="mr-2 select-none opacity-60">
                  ·
                </span>
                {previewText}
              </span>
            )}
            <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
              {historicalOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
          </button>
          <Collapsible open={historicalOpen}>
            <div
              className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1.5 text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] break-words`}
              style={{
                borderColor: 'var(--line)',
                color: 'var(--ink-soft)',
                overflowWrap: 'anywhere',
                wordBreak: 'break-word',
              }}
            >
              <span>{resolvedMessage}</span>
              <MobileErrorMetaAndRaw
                view={view}
                rawOpen={rawOpen}
                onToggleRaw={() => setRawOpen((v) => !v)}
                neutralSurface
              />
            </div>
          </Collapsible>
        </div>
      </div>
    );
  }
  return (
    <div
      className="flex items-start gap-1.5 min-w-0 max-w-full rounded-xl px-3 py-2 text-[12px] leading-relaxed"
      style={{
        background: 'color-mix(in srgb, var(--err) 10%, transparent)',
        color: 'var(--err)',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      }}
    >
      <span className="shrink-0 select-none leading-relaxed">✗</span>
      {/* 防溢出样式挂在**这一层**（而非内层正文）：本容器是卡片内首个 div，
          长路径/堆栈/原文摘录全部落在此换行上下文里。MessageBubble.overflow
          测试按 `errorCard.querySelector('div')` 取它 —— 换层会让该防溢出
          断言失锚（实测踩到），故正文退化为 span 以保持层级契约。 */}
      <div
        className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] break-words leading-relaxed"
        style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
      >
        <span>{resolvedMessage}</span>
        <MobileErrorMetaAndRaw
          view={view}
          rawOpen={rawOpen}
          onToggleRaw={() => setRawOpen((v) => !v)}
        />
        {retry?.exhausted ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <span>{t('errorRetryExhausted', { n: String(attempt ?? maxAttempts) })}</span>
            {streamCtx?.onContinueErrorTurn && (
              <button
                type="button"
                onClick={() => streamCtx.onContinueErrorTurn?.()}
                className="inline-flex items-center gap-1 rounded-lg border border-err/30 px-2.5 py-1 text-err active:opacity-80"
              >
                <RotateCcw size={12} />
                {t('errorRetryCurrent')}
              </button>
            )}
          </div>
        ) : waiting ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <span>
              {t(isRateLimit ? 'errorRetryRateLimitAttempt' : 'errorRetryAttempt', {
                attempt: String(attempt),
                max: String(maxAttempts),
                seconds: String(countdown),
              })}
            </span>
            {retry?.canRetryNow === true && streamCtx?.onRetryNow && (
              <button
                type="button"
                onClick={() => streamCtx.onRetryNow?.()}
                className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft active:bg-bg-hover"
              >
                {t('errorRetryNow')}
              </button>
            )}
            {streamCtx?.onCancelRetry && (
              <button
                type="button"
                onClick={() => streamCtx.onCancelRetry?.()}
                className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft active:bg-bg-hover"
              >
                {t('errorRetryCancel')}
              </button>
            )}
          </div>
        ) : running ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-soft">
            <span>
              {t(isRateLimit ? 'errorRetryRateLimitRunning' : 'errorRetryRunning', {
                attempt: String(attempt),
                max: String(maxAttempts),
              })}
            </span>
            {streamCtx?.onCancelRetry && (
              <button
                type="button"
                onClick={() => streamCtx.onCancelRetry?.()}
                className="rounded-lg border border-line px-2.5 py-0.5 text-ink-soft active:bg-bg-hover"
              >
                {t('errorRetryCancel')}
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 引擎切换分割线 — 单行居中防溢出，带 ⓘ 弹层展示交接明细。 */
function EngineSwitchDivider({ msg }: { msg: RemoteMessage & { kind: 'system' } }): JSX.Element {
  const [detailOpen, setDetailOpen] = useState(false);
  const t = useT();
  const switchView = parseEngineSwitchDivider(msg);

  return (
    <>
      <div
        className="flex items-center gap-2.5 py-1 text-[11px] text-ink-faint min-w-0 max-w-full px-2"
        style={{ color: 'var(--ink-faint)', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
      >
        <span className="h-px flex-1 min-w-[8px] bg-line" />
        <div className="inline-flex items-center gap-1 shrink-0 max-w-[calc(100%-24px)] min-w-0">
          <span className="truncate">{switchView.title}</span>
          {switchView.detail && (
            <button
              type="button"
              data-action="handover-detail"
              onClick={() => setDetailOpen(true)}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink transition"
              aria-label={t('engineSwitchDetail')}
            >
              <Info size={12} />
            </button>
          )}
        </div>
        <span className="h-px flex-1 min-w-[8px] bg-line" />
      </div>
      {switchView.detail && detailOpen && (
        <ConfirmDialog
          open={detailOpen}
          title={t('engineSwitchDetail')}
          message={switchView.detail}
          cancelLabel={t('close')}
          portal
          onClose={() => setDetailOpen(false)}
        />
      )}
    </>
  );
}

/** 发起赛马分割线 — 与切引擎分割线同族居中单行，去冗余尾注并自愈历史多行公告。 */
function RaceStartedDivider({ view }: { view: RaceStartedDividerView }): JSX.Element {
  const [detailOpen, setDetailOpen] = useState(false);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const t = useT();
  const dialogMessage = view.detail ?? view.title;

  const handleTitleClick = (): void => {
    if (!dialogMessage) return;
    if (!view.detail) {
      const el = titleRef.current;
      if (!el || el.scrollWidth <= el.clientWidth) return;
    }
    haptics.impact('light');
    setDetailOpen(true);
  };

  return (
    <>
      <div
        data-race-started-divider=""
        className="flex min-w-0 max-w-full items-center gap-2.5 px-2 py-1 text-[11px] text-ink-faint"
        style={{ color: 'var(--ink-faint)' }}
      >
        <span className="h-px min-w-[12px] flex-1 bg-line" />
        <div
          className={`inline-flex min-w-0 shrink items-center gap-1 whitespace-nowrap${
            view.detail ? ' cursor-pointer' : ''
          }`}
          onClick={dialogMessage ? handleTitleClick : undefined}
        >
          <RaceHorse size={16} className="shrink-0" />
          <span className="shrink-0">{view.label}</span>
          {view.title && (
            <>
              <span className="shrink-0" aria-hidden="true">·</span>
              <span ref={titleRef} className="min-w-0 truncate">
                {view.title}
              </span>
            </>
          )}
          {view.detail && (
            <button
              type="button"
              data-action="race-started-detail"
              onClick={(e) => {
                e.stopPropagation();
                haptics.impact('light');
                setDetailOpen(true);
              }}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink transition"
              aria-label={view.label}
            >
              <Info size={12} />
            </button>
          )}
        </div>
        <span className="h-px min-w-[12px] flex-1 bg-line" />
      </div>
      {dialogMessage && detailOpen && (
        <ConfirmDialog
          open={detailOpen}
          title={view.label}
          message={dialogMessage}
          cancelLabel={t('close')}
          portal
          onClose={() => setDetailOpen(false)}
        />
      )}
    </>
  );
}

/** 普通左对齐系统公告（契约 193 / 契约 310 同族）：紧凑正文 + 可选 ⓘ 弹层展示详情。 */
function SystemNoteBubble({
  msg,
  locale,
}: {
  msg: RemoteMessage & { kind: 'system' };
  locale: 'zh' | 'en';
}): JSX.Element {
  const [detailOpen, setDetailOpen] = useState(false);
  const t = useT();
  const rawText =
    msg.notice?.type === 'bgDone'
      ? ((): string => {
          const r = bgNoticeRender(msg.notice, bgNoticeSeparator(locale));
          return t(r.key as MobileMsgKey, r.params);
        })()
      : sanitizeGoalSystemMessage(msg.text);
  const noteView = parseSystemNoteView({ text: rawText, detail: msg.detail });

  return (
    <>
      <div
        className="whitespace-pre-wrap text-[11.5px] leading-5 text-ink-faint min-w-0 max-w-full [overflow-wrap:anywhere] break-words"
        style={{ color: 'var(--ink-faint)', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
      >
        <span>{noteView.text}</span>
        {noteView.detail && (
          <button
            type="button"
            data-action="system-note-detail"
            onClick={() => {
              haptics.impact('light');
              setDetailOpen(true);
            }}
            className="ml-1 inline-flex h-4 w-4 shrink-0 align-text-bottom items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink transition"
            aria-label={t('systemNoteDetail')}
          >
            <Info size={12} />
          </button>
        )}
      </div>
      {noteView.detail && detailOpen && (
        <ConfirmDialog
          open={detailOpen}
          title={t('systemNoteDetail')}
          message={noteView.detail}
          cancelLabel={t('close')}
          portal
          onClose={() => setDetailOpen(false)}
        />
      )}
    </>
  );
}

/** 计划卡片 — 桌面 PlanDocCard 移动端同构：包含 💡 头部、复制、Markdown 正文及底部「按此计划实施」执行入口。 */
function PlanDocCard({
  msg,
  onImage,
  onOpenFileRef,
  onImplement,
  onImplementInWorktree,
  canReview = false,
  busy = false,
  worktreeBusy = false,
  planActionBusy = busy,
}: {
  msg: Extract<RemoteMessage, { kind: 'text' }>;
  onImage: (src: string) => void;
  onOpenFileRef?: (path: string) => void;
  onImplement?: (msgId: string) => void;
  onImplementInWorktree?: (msgId: string, planExitRequestId?: string) => void;
  /** 是否允许批注重审；false（泳道/子代理转录）则整块批注 UI 不渲染。 */
  canReview?: boolean;
  busy?: boolean;
  worktreeBusy?: boolean;
  planActionBusy?: boolean;
}): JSX.Element {
  const t = useT();
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const sessionId = useSessionId();
  const showToast = useRemoteStore((s) => s.showToast);
  const streamCtx = useStreamRenderCtx();
  const allowWriteOps = streamCtx?.allowWriteControlOps !== false;
  const effectiveImplement = allowWriteOps ? onImplement : undefined;
  const effectiveImplementInWorktree = allowWriteOps ? onImplementInWorktree : undefined;
  // 批注能力门控：仅当宿主显式注入 onReview（主会话）且非只读分支才启用 —— 泳道/子代理/只读分支
  // session.send 会被拒或属写控制面动作，故整块不渲染。
  const canAnnotate = canReview && !msg.streaming && allowWriteOps;
  // 批注缓存键含消息 id：同会话两张同文卡天然隔离（文本作键会串）。
  const ann = usePlanAnnotation(canAnnotate ? `${sessionId}\0${msg.id}` : '\0disabled', msg.text);
  const {
    annotations, setAnnotations, popup, setPopup, inputValue, setInputValue,
    footInput, setFootInput, highlights, scrollBodyRef, popupInputRef,
    handleBodySelect, saveAnnotation, removeAnnotation, openEditPopup,
  } = ann;
  const [sending, setSending] = useState(false);

  const copy = (): void => {
    void copyText(msg.text);
  };

  /** 「根据批注重审方案」：计划正文卡无挂起审批卡可否决 —— 退化为发一条批注消息
   *  （与桌面 PlanDocPanel 对 codex 的既有语义一致：没有可结束的卡，就直发）。
   *  忙拒（4009）退避重投；失败把批注还回输入框并如实告知，绝不静默丢弃。 */
  const reviewWithAnnotations = useCallback(async (): Promise<void> => {
    if (sending || worktreeBusy) return;
    const pendingText = footInput.trim();
    const all = pendingText
      ? [...annotations, { id: '__draft__', selectedText: '', comment: pendingText }]
      : annotations;
    if (all.length === 0) return;
    const locale = useI18nStore.getState().locale;
    const prompt = t('planReviewPrompt', { annotations: buildAnnotationList(all, locale) });
    setSending(true);
    try {
      await retryWhileBusy(
        () => client.call('session.send', { sessionId, text: prompt, nonce: crypto.randomUUID() }, 60_000),
        (err) => err instanceof RpcError && err.code === 4009,
      );
      setAnnotations([]);
      setFootInput('');
      showToast(t('planReviewSent'));
    } catch (err) {
      const restored = pendingText || buildAnnotationList(all, locale);
      const store = useRemoteStore.getState();
      store.setDraft(sessionId, appendDraftText(store.drafts[sessionId] ?? '', restored));
      setFootInput((prev) => (prev.trim() === pendingText ? restored : appendDraftText(prev, restored)));
      showToast(err instanceof RpcError && err.code === 4009 ? t('planReviewBusy') : t('planReviewFailed'));
    } finally {
      setSending(false);
    }
  }, [sending, worktreeBusy, footInput, annotations, t, sessionId, setAnnotations, setFootInput, showToast]);

  return (
    <div className="overflow-hidden rounded-[22px] border border-line/70 bg-bg-panel shadow-sm">
      {/* 头部：💡 Plan + 复制按钮 */}
      <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          {msg.streaming ? (
            <BrandSpinner size={13} color="var(--accent)" />
          ) : (
            <Lightbulb size={14} className="text-accent" />
          )}
          <span className="text-[12.5px] font-semibold tracking-wide text-ink-soft">
            {msg.streaming ? t('planStreaming') : t('permModePlan')}
          </span>
        </div>
        {!msg.streaming && (
          <button
            type="button"
            onClick={copy}
            className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            {isCopied() ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
            <span>{isCopied() ? t('copied') : t('planCopy')}</span>
          </button>
        )}
      </div>

      {/* 正文 Markdown（可批注：选中文字 → 高亮 + 序号徽章 + 弹窗） */}
      <div
        ref={canAnnotate ? scrollBodyRef : undefined}
        className="relative p-3.5"
        onMouseUp={canAnnotate ? handleBodySelect : undefined}
        onTouchEnd={canAnnotate ? handleBodySelect : undefined}
      >
        {canAnnotate && highlights.flatMap((h) =>
          h.rects.map((r, i) => (
            <div
              key={`${h.id}-${i}`}
              className="pointer-events-none absolute z-[2] rounded-sm"
              style={{
                top: r.top,
                left: r.left,
                width: r.width,
                height: r.height,
                background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                boxShadow: 'inset 0 -2px 0 color-mix(in srgb, var(--accent) 25%, transparent)',
              }}
            />
          )),
        )}
        {canAnnotate && highlights.map((h, idx) => (
          <button
            key={`ann-${h.id}`}
            type="button"
            className="absolute z-10 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold leading-none text-white shadow transition active:scale-110"
            style={{ top: h.iconTop, right: h.iconRight }}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={() => openEditPopup(h.id)}
          >
            {idx + 1}
          </button>
        ))}
        <Md text={msg.text} onImage={onImage} streaming={msg.streaming} onOpenFileRef={onOpenFileRef} />
        {canAnnotate && popup && (
          <div
            data-annotation-popup
            className="absolute z-30 w-[280px] rounded-lg border border-line bg-bg-input shadow-lg"
            style={{ top: popup.top, left: popup.left }}
          >
            <div className="flex flex-col gap-2 p-2.5">
              {popup.selectedText && (
                <div className="line-clamp-2 text-[11px] text-ink-soft">{t('punctQuoteOpen')}{clampedQuote(popup.selectedText)}{t('punctQuoteClose')}</div>
              )}
              <textarea
                ref={popupInputRef}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                placeholder={t('planAnnotatePlaceholder')}
                rows={2}
                className="min-h-[48px] resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
              />
              <div className="flex items-center gap-1.5">
                {popup.editingId && (
                  <button type="button" onClick={() => removeAnnotation(popup.editingId!)} className="rounded-md p-1 text-ink-faint hover:text-err">
                    <Trash2 size={12} />
                  </button>
                )}
                <span className="flex-1" />
                <button type="button" onClick={() => setPopup(null)} className="rounded-md px-2.5 py-1 text-[11px] text-ink-faint hover:bg-bg-hover hover:text-ink">
                  {t('cancel')}
                </button>
                <button type="button" onClick={saveAnnotation} disabled={!inputValue.trim()} className="rounded-md bg-accent px-2.5 py-1 text-[11px] text-white disabled:opacity-40">
                  {t('planConfirm')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 卡片底部操作：批注重审（仅主会话）+ 按此计划实施 */}
      {!msg.streaming && (canAnnotate || effectiveImplement || (effectiveImplementInWorktree && !msg.planImplemented)) && (
        <div className="border-t border-line bg-bg/50 px-3.5 py-2.5">
          {canAnnotate && annotations.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1">
              {annotations.map((a, i) => (
                <span key={a.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-bg-panel py-0.5 pl-1 pr-1 text-[10.5px] text-ink-soft">
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-accent text-[9px] font-bold text-white">{i + 1}</span>
                  <span className="min-w-0 truncate">{a.selectedText ? `${t('punctQuoteOpen')}${clampedQuote(a.selectedText, 12)}${t('punctQuoteClose')}— ` : ''}{a.comment}</span>
                  <button type="button" onClick={() => removeAnnotation(a.id)} className="shrink-0 text-ink-faint hover:text-err">
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {canAnnotate && (
          <textarea
            value={footInput}
            onChange={(e) => setFootInput(e.target.value)}
            placeholder={t('planAnnotatePlaceholder')}
            rows={2}
            className="w-full resize-none rounded-md border border-line bg-bg px-3 py-2 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
          />
          )}
          {canAnnotate && (annotations.length > 0 || footInput.trim()) && (
            <button
              type="button"
              disabled={sending || worktreeBusy}
              onClick={() => void reviewWithAnnotations()}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-full border border-accent bg-accent/10 py-1.5 text-[12px] font-medium text-accent transition active:scale-[0.99] disabled:opacity-40"
            >
              <RefreshCw size={12} />
              <span>{t('planReviewAnnotations')}{annotations.length > 0 ? ` (${annotations.length + (footInput.trim() ? 1 : 0)})` : ''}</span>
            </button>
          )}
          {(streamCtx?.onCritiquePlan || effectiveImplement || (effectiveImplementInWorktree && !msg.planImplemented)) && (
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            {allowWriteOps && !msg.planImplemented && streamCtx?.onCritiquePlan && (
              <button
                type="button"
                data-plan-critique-race=""
                onClick={() => streamCtx.onCritiquePlan?.(msg.id, msg.text)}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[12px] font-medium text-ink-soft transition active:scale-[0.98] active:bg-bg-hover"
              >
                <RaceHorse size={13} className="shrink-0" />
                <span>{t('planCritiqueRace')}</span>
              </button>
            )}
            {effectiveImplementInWorktree && !msg.planImplemented && (
              <button
                type="button"
                disabled={planActionBusy || worktreeBusy}
                onClick={() => effectiveImplementInWorktree(msg.id, msg.planExitRequestId)}
                className={`inline-flex items-center gap-1.5 rounded-full border border-line bg-bg px-3.5 py-1.5 text-[12px] font-medium shadow-xs transition ${
                  planActionBusy || worktreeBusy
                    ? 'cursor-not-allowed opacity-40 text-ink-soft'
                    : 'text-ink-soft hover:border-accent hover:text-ink active:scale-[0.98]'
                }`}
              >
                {worktreeBusy ? <BrandSpinner size={12} /> : <GitBranch size={12} className="text-accent" />}
                <span>{worktreeBusy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}</span>
              </button>
            )}
            {effectiveImplement && (
              <button
                disabled={busy || worktreeBusy || msg.planImplemented}
                onClick={() => effectiveImplement(msg.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border border-line bg-bg px-3.5 py-1.5 text-[12px] font-medium shadow-xs transition ${
                  msg.planImplemented
                    ? 'cursor-not-allowed opacity-50 text-ink-faint'
                    : busy || worktreeBusy
                      ? 'cursor-not-allowed opacity-40 text-ink-soft'
                      : 'text-ink-soft hover:border-accent hover:text-ink active:scale-[0.98]'
                }`}
              >
                {msg.planImplemented ? (
                  <Check size={12} className="text-ok" />
                ) : (
                  <Play size={12} fill="currentColor" className="text-accent" />
                )}
                <span>{msg.planImplemented ? t('planImplementedState') : t('planImplement')}</span>
              </button>
            )}
          </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 解析消息文本是否为赛马结果汇报（兼容中/英文旧格式与审修/审计结果卡）。 */
function isRaceResultText(text: string): boolean {
  const hasBodyHeader =
    text.includes('【最终方案') ||
    text.includes('【审修结果】') ||
    text.includes('【审计结果】') ||
    text.includes('[Final Plan') ||
    text.includes('[Audit Summary]') ||
    text.includes('[Audit & Repair Summary]');
  const isZh =
    hasBodyHeader &&
    (text.startsWith('以下是刚完成的方案赛马结果') ||
      text.startsWith('以下是刚完成的审计结果') ||
      text.includes('【任务】') ||
      text.includes('【执行结果】'));
  const isEn =
    hasBodyHeader &&
    (text.startsWith('The following is the result of a just-completed plan race') ||
      text.startsWith('The following is the result of a just-completed audit') ||
      text.includes('[Task]') ||
      text.includes('[Execution Result]'));
  return isZh || isEn;
}

function parseRaceResultText(text: string): {
  prompt: string;
  finalPlan: string;
  version: number;
  auditPassed: boolean;
  overridden: boolean;
  delivered: boolean;
  reopened: boolean;
  auditStatus?: RaceAuditStatus;
  deliveryKind?: RaceDeliveryKind;
} {
  const vMatch = text.match(/【最终方案\s*v?(\d+)】|\[Final Plan\s*v?(\d+)\]/i);
  const version = vMatch ? parseInt(vMatch[1] ?? vMatch[2] ?? '0', 10) : 0;

  let prompt = '';
  const taskMatch = text.match(
    /(?:【任务】|\[Task\])\s*([\s\S]*?)(?=【最终方案|\[Final Plan|【审修结果】|【审计结果】|\[Audit Summary\]|\[Audit & Repair Summary\]|$)/i,
  );
  if (taskMatch && taskMatch[1]) {
    prompt = taskMatch[1].trim();
  }

  let finalPlan = '';
  const planMatch = text.match(/(?:【最终方案\s*v?\d*】|\[Final Plan\s*v?\d*\])\s*([\s\S]*?)(?=【执行结果】|\[Execution Result\]|$)/i);
  if (planMatch && planMatch[1]) {
    finalPlan = planMatch[1].trim();
  } else {
    finalPlan = text;
  }

  const { auditPassed, overridden, delivered, reopened, auditStatus, deliveryKind } = parseRaceResultDeliveryBadges(text);

  return {
    prompt,
    finalPlan,
    version,
    auditPassed,
    overridden,
    delivered,
    reopened,
    ...(auditStatus ? { auditStatus } : {}),
    ...(deliveryKind ? { deliveryKind } : {}),
  };
}

const MOBILE_DELIVERY_BADGE_META: Record<
  ReturnType<typeof resolveRaceResultCardBadges>['deliveryBadgeKind'],
  { key: MobileMsgKey; cls: string }
> = {
  plan_finalized: { key: 'raceResultPlanFinalized', cls: 'bg-ok/10 text-ok' },
  plan_not_finalized: { key: 'raceResultPlanNotFinalized', cls: 'bg-err/10 text-err' },
  overridden: { key: 'raceResultDeliveredOverride', cls: 'bg-warn/10 text-warn' },
  delivered: { key: 'raceResultDelivered', cls: 'bg-ok/10 text-ok' },
  reopened: { key: 'raceResultReopened', cls: 'bg-warn/10 text-warn' },
  not_delivered: { key: 'raceResultNotDelivered', cls: 'bg-err/10 text-err' },
};

/** 赛马结果里程碑卡片 — 移动端与桌面端同构，徽标判定统一委托 resolveRaceResultCardBadges。 */
function RaceResultDivider({
  result,
  rawText,
  handoffDisplayState,
}: {
  result?: RemoteRaceResult;
  rawText: string;
  handoffDisplayState?: RaceResultHandoffDisplayState;
}): JSX.Element {
  const t = useT();
  const parsed = useMemo(() => (!result ? parseRaceResultText(rawText) : null), [result, rawText]);

  const input = result ?? {
    finalPlan: parsed?.version ? parsed.finalPlan : undefined,
    version: parsed?.version ?? 0,
    auditPassed: parsed?.auditPassed ?? true,
    overridden: parsed?.overridden ?? false,
    delivered: parsed?.delivered ?? true,
    reopened: parsed?.reopened ?? false,
    auditStatus: parsed?.auditStatus,
    deliveryKind: parsed?.deliveryKind,
  };
  const badges = resolveRaceResultCardBadges(input);
  const deliveryMeta = MOBILE_DELIVERY_BADGE_META[badges.deliveryBadgeKind];
  const effectiveRaceId = result?.raceId;
  const repairRound = result?.repairRound ?? 0;
  const titleText =
    badges.titleKind === 'plan_only'
      ? t('raceResultPlanOnly')
      : badges.titleKind === 'audit'
        ? t('raceResultAuditSummaryTitle')
        : t('raceResultTitle');
  const handoffLabel =
    handoffDisplayState === 'pending'
      ? t('raceResultHandoffPending')
      : handoffDisplayState === 'inline-consumed'
        ? t('raceResultHandoffInline')
        : handoffDisplayState === 'consumed'
          ? t('raceResultHandoffConsumed')
          : null;

  const rawPrompt = result?.prompt ?? parsed?.prompt ?? '';
  const promptTitle = useMemo(() => (rawPrompt ? formatRaceAnnouncePrompt(rawPrompt) : ''), [rawPrompt]);
  const showTitleText = !(promptTitle && badges.titleKind === 'audit' && badges.auditBadgeKind !== 'none');

  return (
    <div
      data-race-result-card=""
      data-race-handoff-state={handoffDisplayState}
      className="my-2 flex w-full flex-col items-center gap-1 rounded-2xl border border-line/40 bg-bg-hover/65 px-3 py-2 text-[11px] text-ink-faint select-none"
    >
      {promptTitle && (
        <div
          data-race-result-prompt=""
          className="flex h-5 max-w-full min-w-0 items-center justify-center gap-1.5"
        >
          <RaceHorse size={16} className="shrink-0 text-ink" />
          <span className="min-w-0 truncate font-medium leading-none text-ink">{promptTitle}</span>
        </div>
      )}
      <div
        data-race-result-meta=""
        className="flex w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1"
      >
        {!promptTitle && (
          <span className="inline-flex h-5 shrink-0 items-center text-ink">
            <RaceHorse size={16} />
          </span>
        )}
        {showTitleText && (
          <span
            className={`inline-flex h-5 shrink-0 items-center font-medium leading-none ${
              promptTitle ? 'text-ink-soft' : 'text-ink'
            }`}
          >
            {titleText}
          </span>
        )}
        {badges.showVersion && (
          <span className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-active/70 px-1.5 font-mono text-[10px] leading-none text-ink-faint">
            v{input.version}
          </span>
        )}
        {badges.auditBadgeKind !== 'none' && (
          <span
            className={`inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-[10px] font-medium leading-none ${
              badges.auditBadgeKind === 'passed' ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'
            }`}
          >
            {badges.auditBadgeKind === 'passed' ? t('raceResultAuditPassed') : t('raceResultAuditFailed')}
          </span>
        )}
        <span className={`inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-[10px] font-medium leading-none ${deliveryMeta.cls}`}>
          {t(deliveryMeta.key)}
        </span>
        {repairRound > 0 && (
          <span className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-input px-1.5 text-[10px] leading-none text-ink-faint">
            {t('raceResultRepairRound', { n: repairRound })}
          </span>
        )}
        {handoffLabel && (
          <span className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-input px-1.5 text-[10px] leading-none text-ink-faint">
            {handoffLabel}
          </span>
        )}
        {effectiveRaceId && (
          <>
            <button
              type="button"
              data-testid="mobile-race-result-battle-report-btn"
              onClick={() => useRaceBattleReportStore.getState().open(effectiveRaceId)}
              className="ml-0.5 inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-[10.5px] font-medium leading-none text-accent transition active:bg-bg-active/50"
            >
              <span>{t('raceBattleReportResultBtn')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.hash = `#race/${effectiveRaceId}`;
              }}
              className="inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 text-[10.5px] leading-none text-ink-soft transition active:bg-bg-active/50 active:text-accent"
            >
              <span>{t('raceResultViewFull')}</span>
              <ArrowUpRight size={10} className="shrink-0" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** 用户气泡折叠阈值：text-[13.5px] 约 10 行。 */
const USER_TEXT_CLAMP_PX = 220;
/** 展开/收起钮行占位（mt-1 4px + 按钮 h-[22px]）：限高态把它算进总高，
 *  使「未实测 → 实测溢出」的状态切换对列表高度零影响。
 *  前提：root 字号 16px（Tailwind 默认，本仓库未覆写）→ `mt-1` = 4px。 */
const USER_TEXT_CLAMP_BTN_PX = 26;

/** 文件引用胶囊 / 行内代码分流 / markdown 正文块统一在 MdBody（唯一实现）——
 *  子代理卡的结果摘要段也要用同一条管线，就地复用会与 TurnParts 成环。 */

/** 选区/批注魔法贴胶囊（用户气泡）：代码选区 = 文件图标 + 名 + #L 行号副标签；
 *  终端选区 = Terminal 图标 + 名 + N 行副标签；批注 = 🔖 + 批注文案。
 *  点击经 onOpen 打开快照查看抽屉（onOpen 缺省 = 纯展示）。 */
function SelRefChip({ selRef, onOpen }: { selRef: RemoteSelectionRef; onOpen?: (ref: RemoteSelectionRef) => void }): JSX.Element {
  const icon =
    selRef.kind === 'terminal' ? (
      <Terminal size={11} className="shrink-0" />
    ) : selRef.kind === 'annotation' ? (
      <span className="shrink-0 text-[10px] leading-none">🔖</span>
    ) : selRef.kind === 'race_artifact' ? (
      <RaceHorse size={12} className="shrink-0 text-accent" />
    ) : (
      <FileIcon name={selRef.name} size={12} className="shrink-0" />
    );
  const inner = (
    <>
      <span className="inline-flex shrink-0 -translate-y-px self-center">{icon}</span>
      <span className="truncate">{selRef.name}</span>
      {selRef.rangeLabel && (
        <span className="shrink-0 font-mono text-[0.85em]" style={{ color: 'var(--ink-faint)' }}>
          {selRef.rangeLabel.trim()}
        </span>
      )}
    </>
  );
  const cls = 'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline text-[0.9em] text-ink-soft';
  if (!onOpen) return <span className={cls}>{inner}</span>;
  return (
    <button type="button" onClick={() => onOpen(selRef)} className={`${cls} transition active:bg-bg-hover active:text-ink`}>
      {inner}
    </button>
  );
}

function MobileSessionLinkChip({ link }: { link: SessionLinkDraftItem }): JSX.Element {
  const t = useT();
  const jumpable = useRemoteStore((s) => canJumpToMobileLinkedSessionId(s, link.targetSessionId));
  const title = link.targetTitle || link.targetSessionId;
  const toneClass =
    link.mode === 'dispatch'
      ? 'border-accent/45 bg-accent/12 text-ink'
      : 'border-info/35 bg-info/10 text-ink';
  const inner = (
    <>
      <SessionLinkModeIcon mode={link.mode} size={12} />
      <span className="truncate">{title}</span>
    </>
  );
  if (!jumpable) {
    return (
      <span
        aria-label={`${title} · ${t('sessionLinkAuditTargetDeleted')}`}
        className={`inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-px align-baseline text-[0.9em] opacity-75 ${toneClass}`}
      >
        {inner}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        openMobileLinkedSession(link.targetSessionId);
      }}
      className={`inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-px align-baseline text-[0.9em] transition active:opacity-70 ${toneClass}`}
    >
      {inner}
    </button>
  );
}

function UserMessageBubble({
  msg,
  previews,
  onCopy,
  onUndo,
  canUndo = true,
  hideUndo = false,
  onBusyClick,
  onOpenFileRef,
  onOpenSelection,
  onOpenLightbox,
}: {
  msg: Extract<RemoteMessage, { kind: 'user' }>;
  previews?: string[];
  onCopy?: (text: string) => void;
  onUndo?: (msgId: string, text: string) => void;
  canUndo?: boolean;
  hideUndo?: boolean;
  onBusyClick?: () => void;
  /** 文件魔法贴点击打开预览（缺省 = 无文件预览通道，胶囊纯展示）。 */
  onOpenFileRef?: (path: string) => void;
  /** 选区/批注魔法贴点击打开快照查看（缺省 = 胶囊纯展示）。 */
  onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void;
  /** 提升至会话流外层的灯箱打开回调（缺省时回落气泡内置 Lightbox）。 */
  onOpenLightbox?: (srcs: readonly string[], index: number) => void;
}): JSX.Element {
  const t = useT();
  const [zoomIndex, setZoomIndex] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [targetRect, setTargetRect] = useState<DOMRect | null>(null);
  // 魔法贴切分：文件附件（fileAttachments）与选区/批注（selections，marker 由桌面
  // 主进程预计算）合成候选标记，把正文里的标记原位切回胶囊（共享 fileChips 单实现，
  // 与桌面气泡同口径；无命中 → null 原样纯文本渲染）。
  const chipSegs = useMemo(() => {
    type Seg =
      | { type: 'file'; name: string; path: string }
      | { type: 'sel'; ref: RemoteSelectionRef }
      | { type: 'sessionLink'; link: SessionLinkDraftItem };
    const markers: { marker: string; seg: Seg }[] = [];
    for (const p of msg.fileAttachments ?? []) {
      markers.push({ marker: fileChipMarker(p), seg: { type: 'file', name: fileChipName(p), path: p } });
    }
    for (const s of msg.selections ?? []) {
      markers.push({ marker: s.marker, seg: { type: 'sel', ref: s } });
    }
    for (const link of msg.sessionLinks ?? []) {
      markers.push({ marker: makeSessionLinkMarker(link.id), seg: { type: 'sessionLink', link } });
    }
    return splitTextByMarkers(msg.text, markers);
  }, [msg.text, msg.fileAttachments, msg.selections, msg.sessionLinks]);
  const standaloneLinks = useMemo(
    () => filterStandaloneSessionLinks(msg.sessionLinks, msg.text),
    [msg.sessionLinks, msg.text],
  );
  // 直接发送的浏览器批注在 msg.text 为空或正文未嵌入 marker 时，独立展示批注胶囊并启用实体块排版。
  const standaloneAnnRefs = useMemo(
    () => (msg.selections ?? []).filter((s) => s.kind === 'annotation' && (!msg.text || !msg.text.includes(s.marker))),
    [msg.selections, msg.text],
  );
  // 超长提问折叠（桌面端同款）：默认限高约 10 行，确实溢出才显展开/收起。
  // 三态：unknown = 尚未实测（按「会溢出」限高渲染，且不显展开钮）。
  // 初值必须就是限高态：若先按全文撑开、等 effect 再收口，这条长提问所在的窗口
  // 被「整段补历史」前插进 DOM 的那一帧会先排成全文高度（动辄上千 px），下一帧才
  // 回缩 —— 离底时这一缩会把 scrollTop 顶过新的 maxScroll，被浏览器钳到会话末尾
  // （用户实拍：点吸顶提问胶囊回跳后数秒，视口自己滑到本轮回答末尾）。
  const [textExpanded, setTextExpanded] = useState(false);
  const [textFit, setTextFit] = useState<'unknown' | 'overflow' | 'fit'>('unknown');
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    // 实测仍在 layout 期完成（paint 前）：长文首帧即终态；短文切到 fit 只是解除
    // 一个本来就未生效的 maxHeight，零高度变化。
    if (el) setTextFit(el.scrollHeight > USER_TEXT_CLAMP_PX + 2 ? 'overflow' : 'fit');
  }, [msg.text]);
  const overflowing = textFit === 'overflow';
  const clamped = textFit !== 'fit';
  // 限高总高恒定：已实测溢出时正文让出按钮那一行（正文 194 + 按钮 26 = 未实测时的 220），
  // 于是状态切换只改气泡内部排版、不改列表高度 —— 提交之后不产生任何高度变化。
  const clampPx = overflowing ? USER_TEXT_CLAMP_PX - USER_TEXT_CLAMP_BTN_PX : USER_TEXT_CLAMP_PX;

  const longPress = useLongPress({
    threshold: 350,
    moveThreshold: 8,
    onLongPress: (_el, rect) => {
      setTargetRect(rect);
      setMenuOpen(true);
    },
  });

  // 文档胶囊：历史投影给 documentNames（去 uuid 展示名）；队列桥接气泡只有
  // documentCount（消息尚未落账，拿不到文件名）。后者按张数补通用占位，
  // 否则纯文档排队项在空窗期是一个完全空白的气泡。
  const documentNames = msg.documentNames ?? [];
  const documentPlaceholders = Math.max(0, (msg.documentCount ?? 0) - documentNames.length);
  const hasDocumentBlock = documentNames.length > 0 || documentPlaceholders > 0;
  const debugCard = useMemo(() => sanitizeWebDebugCard(msg.webDebugCard), [msg.webDebugCard]);

  const layout = resolveUserBubbleLayout({
    text: debugCard ? '' : msg.text,
    previews,
    imageCount: msg.imageCount,
    documentNames,
    // 只有张数时也必须走「实体块」排版（等宽环带 + 8px 下边缘），
    // 否则纯文档占位会落到纯文本内边距上（契约 239/165 单一真源）。
    hasDocuments: hasDocumentBlock,
    webDebugCard: debugCard,
    hasAnnotationCards: standaloneAnnRefs.length > 0,
    hasSessionLinks: standaloneLinks.length > 0,
  });

  return (
    <div className="flex flex-col items-end pt-3 pb-1">
      <div className="min-w-0 max-w-[85%]">
        <div
          {...longPress}
          className={`min-w-0 select-none rounded-[22px] ${layout.bubblePaddingClass} text-[13.5px] leading-relaxed shadow-sm`}
          style={{
            background: 'var(--bg-hover)',
            border: '1px solid color-mix(in srgb, var(--line) 75%, transparent)',
            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.03)',
            color: 'var(--ink)',
            touchAction: 'pan-y',
            WebkitTouchCallout: 'none',
            WebkitUserSelect: 'none',
            userSelect: 'none',
          }}
        >
          {msg.steer && <div className="mb-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>steer</div>}
        {previews && previews.length > 0 && (
          <div className={`flex flex-wrap gap-1.5${layout.imageMarginBottomClass ? ` ${layout.imageMarginBottomClass}` : ''}`}>
            {previews.map((u, i) => (
              <img
                key={u}
                src={u}
                alt=""
                onClick={(e) => {
                  e.stopPropagation();
                  if (onOpenLightbox && previews) {
                    onOpenLightbox(previews, i);
                  } else {
                    setZoomIndex(i);
                  }
                }}
                className="h-16 w-16 cursor-zoom-in rounded-xl object-cover active:opacity-70"
              />
            ))}
          </div>
        )}
        {!previews?.length && !!msg.imageCount && (
          // 等高骨架格：与缩略图网格同容器同格尺寸（h-16 w-16），
          // 图片回包后原位替换，列表高度不变、滚动零位移；桌面读不到图时定格为静态占位。
          <div className={`flex flex-wrap gap-1.5${layout.imageMarginBottomClass ? ` ${layout.imageMarginBottomClass}` : ''}`}>
            {Array.from({ length: msg.imageCount }, (_, i) => (
              <div key={i} className="img-ph h-16 w-16 rounded-xl">
                <Image size={18} strokeWidth={1.5} />
              </div>
            ))}
          </div>
        )}
        {hasDocumentBlock && (
          // 手机上传的非图片附件（PDF / Office / 文本 / 代码）：主进程投影只回传
          // 去 uuid 前缀的展示名（落盘路径手机不可读，故不做点击打开）。
          // 与 fileAttachments 魔法贴切分完全独立 —— 这里只做只读展示。
          // 下边缘呼吸间距走 @shared/userBubbleLayout 单一真源（纯文档/末位归零）。
          // 桥接气泡只有张数：补 `attachmentFile` 通用占位，不假装知道文件名。
          <div className={`flex flex-wrap gap-1.5${layout.documentMarginBottomClass ? ` ${layout.documentMarginBottomClass}` : ''}`}>
            {documentNames.map((name, i) => (
              <AttachmentChip key={`${name}#${i}`} name={name} compact tone="muted" />
            ))}
            {Array.from({ length: documentPlaceholders }, (_, i) => (
              <AttachmentChip key={`doc-ph-${i}`} name={t('attachmentFile')} compact tone="muted" />
            ))}
          </div>
        )}
        {standaloneAnnRefs.length > 0 && (
          <div className={`flex flex-wrap gap-1.5 ${standaloneLinks.length > 0 || debugCard || msg.text.trim() ? 'mb-2' : ''}`}>
            {standaloneAnnRefs.map((selRef) => (
              <SelRefChip
                key={selRef.id}
                selRef={selRef}
                onOpen={onOpenSelection ? (r) => onOpenSelection(msg.id, r) : undefined}
              />
            ))}
          </div>
        )}
        {standaloneLinks.length > 0 && (
          <div className={`flex flex-wrap gap-1 ${debugCard || msg.text.trim() ? 'mb-1.5' : ''}`}>
            {standaloneLinks.map((link) => (
              <MobileSessionLinkChip key={link.id} link={link} />
            ))}
          </div>
        )}
        {debugCard && <WebDebugMagicCard card={debugCard} rawText={msg.text} />}
        {!debugCard && !!msg.text && (
        <>
        <div className="relative">
          <div
            ref={textRef}
            className="whitespace-pre-wrap overflow-hidden [overflow-wrap:anywhere] break-words"
            style={{
              maxHeight: textExpanded || !clamped ? undefined : clampPx,
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
            }}
          >
            {chipSegs
              ? chipSegs.map((seg, i) =>
                  seg.type === 'text' ? (
                    <span key={i}>{seg.text}</span>
                  ) : seg.type === 'file' ? (
                    <FileRefChip key={`${seg.path}#${i}`} path={seg.path} onOpen={onOpenFileRef} />
                  ) : seg.type === 'sessionLink' ? (
                    <MobileSessionLinkChip key={`${seg.link.id}#${i}`} link={seg.link} />
                  ) : (
                    <SelRefChip key={`${seg.ref.id}#${i}`} selRef={seg.ref} onOpen={onOpenSelection ? (r) => onOpenSelection(msg.id, r) : undefined} />
                  ),
                )
              : msg.text}
          </div>
          {overflowing && !textExpanded && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-12"
              style={{ background: 'linear-gradient(to top, var(--bg-hover), transparent)' }}
            />
          )}
        </div>
        {overflowing && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setTextExpanded((v) => !v);
            }}
            className="mt-1 flex h-[22px] items-center gap-1 rounded-full px-2 text-[11.5px] transition active:opacity-70"
            style={{ color: 'var(--ink-faint)' }}
          >
            {textExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {textExpanded ? t('collapse') : t('expand')}
          </button>
        )}
        </>
        )}
        </div>
      </div>
      <UserMessageFlagBadge sentAsGoal={msg.sentAsGoal} xagentDispatch={msg.xagentDispatch} sessionLink={msg.sessionLink} />
      {!onOpenLightbox && (
        <Lightbox
          srcs={previews ?? []}
          index={zoomIndex}
          onIndexChange={setZoomIndex}
          onClose={() => setZoomIndex(null)}
        />
      )}
      <PromptActionMenu
        open={menuOpen}
        targetRect={targetRect}
        onClose={() => setMenuOpen(false)}
        onCopy={() => onCopy?.(formatSessionLinkPlainText(msg.text, msg.sessionLinks) || standaloneAnnRefs.map((r) => r.name).join('\n'))}
        onUndo={() => onUndo?.(msg.id, formatSessionLinkPlainText(msg.text, msg.sessionLinks) || msg.text)}
        canUndo={canUndo}
        hideUndo={hideUndo}
        onBusyClick={onBusyClick}
      />
    </div>
  );
}

/** 待办卡片 — 桌面 TodoCard / PlanWidget 像素移植：折叠箭头 + 待办标题 + 进度计数 Header。 */
function TodoCard({ entries }: { entries: Extract<RemoteMessage, { kind: 'plan' }>['entries'] }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(true);
  if (!entries || entries.length === 0) return null;
  const done = entries.filter((e) => e.status === 'completed').length;
  const total = entries.length;

  return (
    <div className="overflow-hidden rounded-xl border text-[13px] transition" style={{ borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)', background: 'var(--bg-panel)' }}>
      <button
        onClick={() => {
          haptics.impact('light');
          setOpen(!open);
        }}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <ChevronRight
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          style={{ color: 'var(--ink-faint)' }}
        />
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          {t('todoLabel')}
        </span>
        <span className="flex-1" />
        <span className="shrink-0 font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {done}/{total}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 border-t px-3 py-2.5" style={{ borderColor: 'var(--line)' }}>
          {entries.map((e, i) => (
            <div key={i} className="flex items-baseline gap-2 text-[13px]">
              <RowIconSlot>
                {e.status === 'completed' ? (
                  <CircleCheckIcon size={13} style={{ color: 'var(--ink-faint)' }} />
                ) : e.status === 'in_progress' ? (
                  <BrandSpinner size={13} color="var(--accent)" />
                ) : (
                  <CircleIcon size={13} style={{ color: 'var(--ink-faint)' }} />
                )}
              </RowIconSlot>
              <span
                className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]"
                style={{
                  color: e.status === 'completed' ? 'var(--ink-soft)' : e.status === 'in_progress' ? 'var(--ink)' : 'var(--ink)',
                  fontWeight: e.status === 'in_progress' ? 500 : undefined,
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-word',
                }}
              >
                {e.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 待办圆圈 — 桌面 lucide Circle 同路径。 */
function CircleIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}

/** 完成圆圈勾 — 桌面 lucide CircleCheck 同路径。 */
function CircleCheckIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** markdown 正文块：见 MdBody（StableMdPre / MdCodeChip / FileRefChip 同处一模块）。 */

