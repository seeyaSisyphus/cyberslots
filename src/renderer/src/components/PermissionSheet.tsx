/**
 * PermissionSheet — bottom sheet for pending authorization / ask-user
 * requests (slides up above the composer, codex style). The chat stream
 * keeps only a compact historical record; actions live here.
 * 授权卡可「稍后决定」收起（不答复引擎，回合保持等待），底部待批复条点击恢复。
 * ask_user 提问卡到达默认展开；头部「收起」按钮可手动收起（同样不答复引擎，
 * 回合保持等待），底部待批复条点击恢复展开作答。
 *
 * ask_user 卡片仿 ChatGPT "Asking questions" 风格：卡片外一行灰色小字
 * 标签；卡内为问题标题 + 分页器 + 关闭按钮，选项是带序号圆圈的纵向
 * 列表（单选整行点击作答；多选题出复选框，底部「确认」按数组作答），
 * 底部是补充说明输入行与 Skip 按钮。reject 类选项（kimi 桥接自带的
 * Skip）不进列表，映射为右下角 Skip 按钮。
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  KeyRound,
  MessageCircleQuestion,
  Paperclip,
  SendHorizonal,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { resolveChatColumnLayout, type ChatColumnMode } from './chatColumnLayout';
import { useConversationSurfaceState } from './stream/ConversationColumnShell';
import { SURFACE_PROFILES, type PermissionSheetHostMode } from './stream/conversationSurface';

import type { ScriptExplanation, UnifiedMessage } from '@shared/types';
import { ASK_BACK_OPTION_ID, isSidecarBlobRef } from '@shared/types';
import type { MessageBodyPayload } from '@shared/messagePage';
import { Tip } from './Tip';
import PopoverSurface from './PopoverSurface';
import { BrandSpinner } from './brand';
import {
  classifyApprovalButtonRole,
  isRejectKind,
  splitPermissionSheetOptions,
} from '@shared/approvalOptions';
import {
  SHEET_APPROVAL_BUTTON_CLASS,
  SHEET_APPROVAL_KEYCAP_CLASS,
} from './approvalButtonStyles';
import {
  buildAnnotationList,
  clampedQuote,
  isPlanReviewSurface,
} from '@shared/planAnnotation';
import { useDesktopPlanAnnotation } from '../hooks/usePlanAnnotation';
import { isPlanWorktreeIsolateBusy, usePlanWorktreeIsolate } from '../hooks/usePlanWorktreeIsolate';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import { engineSupportsAskUserFreeText } from '@shared/engineCapabilities';
import { stripIpcError } from '@shared/ipcError';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { showToast, useToastStore } from '../store/toastStore';
import { useT } from '../i18n';
import { IconButton } from './IconButton';

type Decision = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

/**
 * 从会话消息中倒序查找未实施的关联 planDoc 文本消息 id：
 * 1. m.planExitRequestId === requestId；
 * 2. Boolean(body) && m.text === body（与 PlanDocPanel 同口径）；
 * 3. 最新一条未实施的 planDoc 文本消息；找不到返回 undefined。
 */
export function resolvePlanDocMessageId(
  messages: readonly UnifiedMessage[] | undefined,
  requestId: string,
  body?: string,
): string | undefined {
  if (!messages || messages.length === 0) return undefined;
  let byBody: string | undefined;
  let latest: string | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.kind !== 'text' || !m.planDoc || m.planImplemented) continue;
    if (requestId && m.planExitRequestId === requestId) return m.id;
    if (byBody === undefined && Boolean(body) && m.text === body) {
      byBody = m.id;
    }
    if (latest === undefined) {
      latest = m.id;
    }
  }
  return byBody ?? latest;
}

export type { PermissionSheetHostMode };

/** 模块级请求缓存，防止切卡或稍后决定收起恢复时重复调用模型分析。 */
const explanationCache = new Map<string, ScriptExplanation>();
const EMPTY_DECISIONS: Decision[] = [];
const pendingDecisionsCache = new Map<string, Decision[]>();

function collectPendingDecisions(messages: readonly UnifiedMessage[] | undefined): Decision[] {
  if (!messages || messages.length === 0) return EMPTY_DECISIONS;
  const next: Decision[] = [];
  for (const m of messages) {
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
      next.push(m);
    }
  }
  return next.length === 0 ? EMPTY_DECISIONS : next;
}

/** 稳定化待审批/提问列表引用：纯流式 text.delta/tool_call 不改变待答复集合，直接复用旧引用实现零重渲染。 */
function selectPendingDecisions(
  messages: readonly UnifiedMessage[] | undefined,
  sessionId: string,
): Decision[] {
  const next = collectPendingDecisions(messages);
  if (next.length === 0) {
    pendingDecisionsCache.delete(sessionId);
    return EMPTY_DECISIONS;
  }
  const prev = pendingDecisionsCache.get(sessionId);
  if (prev && prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
    return prev;
  }
  if (pendingDecisionsCache.size >= 64 && !pendingDecisionsCache.has(sessionId)) {
    const oldest = pendingDecisionsCache.keys().next().value;
    if (oldest !== undefined) pendingDecisionsCache.delete(oldest);
  }
  pendingDecisionsCache.set(sessionId, next);
  return next;
}

function PermissionSheet({
  sessionId,
  hostMode: hostModeProp,
  columnLayout: columnLayoutProp,
  fallbackMessages,
  hidden = false,
}: {
  sessionId: string;
  hostMode?: PermissionSheetHostMode;
  columnLayout?: ChatColumnMode;
  fallbackMessages?: readonly UnifiedMessage[];
  /** Quick Zoom 离场动画期间保持挂载以保留输入草稿，但立即 hidden + inert 让出视觉与焦点。 */
  hidden?: boolean;
}): JSX.Element | null {
  const t = useT();
  const { surface, isPortalReset } = useConversationSurfaceState();
  if (isPortalReset && (!hostModeProp || !columnLayoutProp)) {
    throw new Error(
      'PermissionSheet cannot read an inherited surface across a portal boundary; wrap this portal subtree in <ConversationColumnShell>',
    );
  }
  const hostMode: PermissionSheetHostMode =
    hostModeProp ?? (surface ? SURFACE_PROFILES[surface].permissionHostMode : 'chat');
  const columnLayout: ChatColumnMode =
    columnLayoutProp ??
    (surface
      ? SURFACE_PROFILES[surface].columnMode
      : hostMode === 'mission-card'
        ? 'mission-card'
        : 'chat');
  const isCard = hostMode === 'mission-card';
  const uiPending = useChatStore((s) => selectPendingDecisions(s.ui[sessionId]?.messages, sessionId));
  const uiHydrated = useChatStore((s) => s.ui[sessionId]?.hydrated === true);
  const uiPendingRequest = useChatStore((s) => s.ui[sessionId]?.pendingRequest ?? null);
  const fallbackPending = useMemo(
    () => collectPendingDecisions(fallbackMessages),
    [fallbackMessages],
  );
  const fallbackHasAnsweredRequest = useMemo(() => {
    if (uiHydrated || !uiPendingRequest || !fallbackMessages || fallbackMessages.length === 0) return false;
    return fallbackMessages.some(
      (m) =>
        (m.kind === 'permission' || m.kind === 'ask_user') &&
        m.requestId === uiPendingRequest.requestId &&
        m.answeredOptionId !== undefined,
    );
  }, [uiHydrated, uiPendingRequest, fallbackMessages]);
  const pendingAll = useMemo(() => {
    if (uiPending.length > 0) return uiPending;
    if (fallbackPending.length > 0) return fallbackPending;
    if (
      !uiHydrated &&
      !fallbackHasAnsweredRequest &&
      uiPendingRequest &&
      uiPendingRequest.answeredOptionId === undefined
    ) {
      return [uiPendingRequest];
    }
    return EMPTY_DECISIONS;
  }, [uiPending, fallbackPending, uiHydrated, fallbackHasAnsweredRequest, uiPendingRequest]);
  // 必须用自己的 sessionId 应答 — store.answerPermission 只看
  // activeSessionId，在 sidechat 面板里会把答复发给主会话，导致分支
  // 授权永远无响应（e2e 实测死锁根因）。
  const answer = (requestId: string, optionId?: string | string[], note?: string): void => {
    if (isPlanWorktreeIsolateBusy(sessionId)) return;
    void window.cyberslots
      .sessionAnswerPermission({ sessionId, requestId, optionId, note })
      ?.catch?.((err) => {
        const detail = stripIpcError(err);
        showToast({ message: detail || t('askAnswerFailed'), kind: 'warn' });
      });
  };
  // 「稍后决定」收起的卡不进弹层（不答复引擎，回合保持等待）；
  // 全部收起时留一条待批复条，点击恢复。
  const snoozed = useChatStore((s) => s.snoozedDecisions[sessionId]);
  const snoozedSet = useMemo(() => new Set(snoozed ?? []), [snoozed]);
  const pending = useMemo(() => pendingAll.filter((m) => !snoozedSet.has(m.requestId)), [pendingAll, snoozedSet]);
  const snoozedPending = useMemo(() => pendingAll.filter((m) => snoozedSet.has(m.requestId)), [pendingAll, snoozedSet]);
  const hasRenderedSheet = pending.length > 0 || snoozedPending.length > 0;
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (hidden) {
      el.setAttribute('inert', '');
      const active = document.activeElement;
      if (active instanceof HTMLElement && el.contains(active)) {
        active.blur();
      }
    } else {
      el.removeAttribute('inert');
    }
  }, [hidden, hasRenderedSheet]);

  const [index, setIndex] = useState(0);
  const clamped = pending.length > 0 ? Math.min(index, pending.length - 1) : 0;
  const rawCurrent = pending.length > 0 ? pending[clamped]! : null;

  // 若分页传输因超预算把待答 ask_user/permission 转为 bodyRef 延迟占位，先经 sessionMessageBodyGet 自动无损水合；
  // 水合到位前严禁开放选项点击/关闭/跳过/自由文本提交，防止用户未见完整选项就误答引擎请求。
  const deferredBodyRef = rawCurrent && isSidecarBlobRef(rawCurrent.bodyRef) ? rawCurrent.bodyRef : undefined;
  const hydrateKey =
    rawCurrent && deferredBodyRef ? `${sessionId}\0${rawCurrent.id}\0${deferredBodyRef.ref}` : '';
  const [hydratedDecision, setHydratedDecision] = useState<{
    key: string;
    msgRef: Decision;
    body: MessageBodyPayload;
  } | null>(null);
  const [hydrateError, setHydrateError] = useState<string | null>(null);
  const [hydrateAttempt, setHydrateAttempt] = useState(0);

  useEffect(() => {
    if (!rawCurrent || !deferredBodyRef) {
      setHydrateError(null);
      return;
    }
    const fetchFn = window.cyberslots?.sessionMessageBodyGet;
    if (typeof fetchFn !== 'function') {
      setHydrateError(hydrateKey);
      return;
    }
    let alive = true;
    const targetKey = hydrateKey;
    const targetMsg = rawCurrent;
    setHydrateError(null);
    void fetchFn(sessionId, targetMsg.id)
      .then((res) => {
        if (!alive) return;
        if (!res?.body || typeof res.body !== 'object') {
          setHydrateError(targetKey);
          return;
        }
        const body = res.body;
        const merged: Decision =
          targetMsg.kind === 'ask_user'
            ? {
                ...targetMsg,
                ...(body.text !== undefined ? { body: body.text } : {}),
                ...(body.question !== undefined ? { question: body.question } : {}),
                ...(body.options ? { options: body.options } : {}),
                bodyRef: undefined,
              }
            : {
                ...targetMsg,
                ...(body.text !== undefined ? { body: body.text } : {}),
                ...(body.previewImage && targetMsg.browserAction
                  ? { browserAction: { ...targetMsg.browserAction, previewImage: body.previewImage } }
                  : {}),
                ...(body.previewImage && targetMsg.computerAction
                  ? { computerAction: { ...targetMsg.computerAction, previewImage: body.previewImage } }
                  : {}),
                bodyRef: undefined,
              };
        // 将权威水合后的待答消息写回 chatStore（仅当槽位仍为同一旧引用时替换，绝不覆盖后续更新），
        // 保证快捷键数字审批（shortcuts.ts）与卡片按钮读取同一份就绪态。
        useChatStore.setState((s) => {
          const ui = s.ui[sessionId];
          if (!ui) return s;
          const idx = ui.messages.indexOf(targetMsg);
          if (idx < 0 && ui.pendingRequest !== targetMsg) return s;
          const nextMsgs = idx >= 0 ? ui.messages.map((m, i) => (i === idx ? merged : m)) : ui.messages;
          return {
            ui: {
              ...s.ui,
              [sessionId]: {
                ...ui,
                messages: nextMsgs,
                ...(ui.pendingRequest === targetMsg ? { pendingRequest: merged } : {}),
              },
            },
          };
        });
        setHydratedDecision({ key: targetKey, msgRef: targetMsg, body });
      })
      .catch(() => {
        if (!alive) return;
        setHydrateError(targetKey);
      });
    return () => {
      alive = false;
    };
  }, [deferredBodyRef, hydrateAttempt, hydrateKey, rawCurrent, sessionId]);

  const currentNeedsHydration = Boolean(
    rawCurrent &&
      deferredBodyRef &&
      (hydratedDecision?.key !== hydrateKey || hydratedDecision.msgRef !== rawCurrent),
  );
  const current: Decision | null = useMemo(() => {
    if (!rawCurrent) return null;
    if (!deferredBodyRef || hydratedDecision?.key !== hydrateKey || hydratedDecision.msgRef !== rawCurrent) {
      return rawCurrent;
    }
    const body = hydratedDecision.body;
    if (rawCurrent.kind === 'ask_user') {
      return {
        ...rawCurrent,
        ...(body.text !== undefined ? { body: body.text } : {}),
        ...(body.question !== undefined ? { question: body.question } : {}),
        ...(body.options ? { options: body.options } : {}),
        bodyRef: undefined,
      };
    }
    return {
      ...rawCurrent,
      ...(body.text !== undefined ? { body: body.text } : {}),
      ...(body.previewImage && rawCurrent.browserAction
        ? { browserAction: { ...rawCurrent.browserAction, previewImage: body.previewImage } }
        : {}),
      ...(body.previewImage && rawCurrent.computerAction
        ? { computerAction: { ...rawCurrent.computerAction, previewImage: body.previewImage } }
        : {}),
      bodyRef: undefined,
    };
  }, [deferredBodyRef, hydratedDecision, hydrateKey, rawCurrent]);

  // 待批复条：只要有被收起的待处理卡就常驻显示（即使上方还有展开卡），
  // 点击恢复展开作答。
  // length>0 时才访问，故此处可安全断言非空。
  const firstSnoozed = snoozedPending[0]!;
  const pendingBar =
    snoozedPending.length > 0 ? (
      <div
        className={`flex items-center border ${
          isCard
            ? 'gap-2 rounded-[10px] border-line/80 bg-bg-input px-2.5 py-1.5 shadow-sm'
            : 'gap-2.5 rounded-xl border-line bg-bg-panel px-3.5 py-2 shadow-lg'
        }`}
      >
        {firstSnoozed.kind === 'ask_user' ? (
          <MessageCircleQuestion size={13} className="shrink-0 self-center text-warn" />
        ) : (
          <KeyRound size={13} className="shrink-0 self-center text-warn" />
        )}
        <button
          onClick={() => useChatStore.getState().resumeDecisions(sessionId)}
          className={`min-w-0 flex-1 truncate text-left leading-[20px] text-ink-soft transition hover:text-ink ${
            isCard ? 'text-[12px]' : 'text-ui'
          }`}
        >
          {firstSnoozed.kind === 'permission' ? firstSnoozed.title : firstSnoozed.question}
          {snoozedPending.length > 1 ? ` · +${snoozedPending.length - 1}` : ''}
        </button>
        <button
          onClick={() => useChatStore.getState().resumeDecisions(sessionId)}
          className={`shrink-0 self-center rounded-full border border-line font-medium leading-[14px] text-ink-soft transition hover:bg-bg-hover hover:text-ink ${
            isCard ? 'px-2.5 py-0.5 text-[11.5px]' : 'px-3 py-0.5 text-[12px]'
          }`}
        >
          {snoozedPending.length === 1 && firstSnoozed.kind === 'ask_user' ? t('resumeQuestion') : t('resumeApproval')}
        </button>
      </div>
    ) : null;
  if (pending.length === 0 && !pendingBar) return null;

  // 多条待处理时的分页器（嵌在两类卡片的标题行右侧）。
  const pager =
    pending.length > 1 ? (
      <div className="flex shrink-0 items-center gap-0.5 text-ink-faint">
        <IconButton
          onClick={() => setIndex((i) => (i - 1 + pending.length) % pending.length)}
          className="rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
          bare
          label={t('prevItem')}
        >
          <ChevronLeft size={14} />
        </IconButton>
        <span className="min-w-[36px] text-center text-[11px] tabular-nums">
          {clamped + 1} / {pending.length}
        </span>
        <IconButton
          onClick={() => setIndex((i) => (i + 1) % pending.length)}
          className="rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
          bare
          label={t('nextItem')}
        >
          <ChevronRight size={14} />
        </IconButton>
      </div>
    ) : null;

  const layout = resolveChatColumnLayout(isCard ? 'mission-card' : columnLayout);
  const outerShellClass = isCard
    ? `max-h-[256px] min-h-0 shrink overflow-y-auto scroll-quiet ${layout.outerGutter} pb-1.5 pt-1`
    : `shrink-0 ${layout.outerGutter} pb-2`;
  const innerColumnClass = isCard
    ? `${layout.contentColumn} space-y-1.5`
    : `${layout.contentColumn} space-y-2`;

  return (
    <div
      ref={rootRef}
      data-permission-sheet={hostMode}
      hidden={hidden || undefined}
      aria-hidden={hidden || undefined}
      className={hidden ? `${outerShellClass} hidden` : outerShellClass}
    >
      {/* 契约 80 / 契约 111 同构：chat 模式复用单一真源列壳收敛至输入框上部直线端点；
          mission-card 模式走与 ComposerEmbeddedShell 同源的 px-1.5 + rounded-[10px] 紧凑同心几何 */}
      <div className={innerColumnClass}>
        {pendingBar}
        {current && currentNeedsHydration ? (
          <div
            data-permission-hydrating=""
            className={`sheet-in flex items-center justify-between gap-3 border ${
              isCard
                ? 'rounded-[10px] border-line/80 bg-bg-input px-3 py-2.5 shadow-sm'
                : 'rounded-2xl border-line bg-bg-panel px-4 py-3 shadow-lg'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-ink-soft">
              {hydrateError === hydrateKey ? (
                <span className="text-err">{t('readFailed')}</span>
              ) : (
                <>
                  <BrandSpinner size={13} className="shrink-0 text-accent" />
                  <span className="truncate">{t('loading')}</span>
                </>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {pager}
              {hydrateError === hydrateKey && (
                <button
                  type="button"
                  onClick={() => setHydrateAttempt((n) => n + 1)}
                  className="rounded-full border border-line px-2.5 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('retry')}
                </button>
              )}
              <IconButton
                onClick={() => useChatStore.getState().snoozeDecision(sessionId, current.requestId)}
                bare
                label={t('decideLaterHint')}
                className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronDown size={15} />
              </IconButton>
            </div>
          </div>
        ) : (
          current &&
          (current.kind === 'ask_user' ? (
            <QuestionCard
              key={current.requestId}
              sessionId={sessionId}
              msg={current}
              pager={pager}
              compact={isCard}
              hidden={hidden}
              allowFreeText={current.allowFreeText !== false}
              onAnswer={(optionId) => answer(current.requestId, optionId)}
              onDismiss={() => answer(current.requestId)}
              onSnooze={() => useChatStore.getState().snoozeDecision(sessionId, current.requestId)}
              onNote={async (text) => {
                if (isPlanWorktreeIsolateBusy(sessionId)) return false;
                if (current.allowFreeText === false) {
                  showToast({ message: t('askFreeTextUnsupported'), kind: 'warn' });
                  return false;
                }
                const isXAgent = current.requestId.startsWith('xagent:');
                const engine = useChatStore.getState().sessions.find((m) => m.id === sessionId)?.engine;
                if (isXAgent || engineSupportsAskUserFreeText(engine)) {
                  try {
                    await window.cyberslots.sessionAnswerPermission({
                      sessionId,
                      requestId: current.requestId,
                      note: text,
                    });
                    useChatStore.getState().noteAskUserAnswer(sessionId, current.requestId, text);
                    return true;
                  } catch (err) {
                    const detail = stripIpcError(err);
                    showToast({ message: detail || t('askAnswerFailed'), kind: 'warn' });
                    return false;
                  }
                }
                try {
                  const queuedId = crypto.randomUUID();
                  const prevToast = useToastStore.getState().active;
                  // 先等待权威入队受理（提问挂起期会话处于 awaiting，入队不会抢跑）；
                  // 失败时不关闭提问卡、不清空草稿/批注并显式提示。
                  const queued = await useChatStore
                    .getState()
                    .enqueueTo(sessionId, text, undefined, undefined, { id: queuedId });
                  if (!queued) {
                    if (useToastStore.getState().active === prevToast) {
                      showToast({ message: t('askAnswerFailed'), kind: 'warn' });
                    }
                    return false;
                  }
                  try {
                    await window.cyberslots.sessionAnswerPermission({
                      sessionId,
                      requestId: current.requestId,
                    });
                  } catch (answerErr) {
                    useChatStore.getState().removeQueued(sessionId, queuedId);
                    throw answerErr;
                  }
                  useChatStore.getState().noteAskUserAnswer(sessionId, current.requestId, text);
                  return true;
                } catch (err) {
                  const detail = stripIpcError(err);
                  showToast({ message: detail || t('askAnswerFailed'), kind: 'warn' });
                  return false;
                }
              }}
            />
          ) : (
            <ApprovalCard
              sessionId={sessionId}
              msg={current}
              pager={pager}
              compact={isCard}
              onAnswer={(optionId) => answer(current.requestId, optionId)}
              onSnooze={() => useChatStore.getState().snoozeDecision(sessionId, current.requestId)}
            />
          ))
        )}
      </div>
    </div>
  );
}

export default memo(PermissionSheet);

// ------------------------------------------------------------- ask_user

/** 将 body 中的 http/https 链接渲染为可点击按钮（经系统浏览器打开，拦截非法协议）。 */
function renderBodyWithLinks(body: string): ReactNode {
  const parts = body.split(/(https?:\/\/[^\s<>"')\]}]+)/gi);
  if (parts.length === 1) return body;
  return parts.map((part, idx) => {
    if (!/^https?:\/\//i.test(part)) return part;
    const match = /^(.*?)([.,;:!?]+)$/.exec(part);
    const candidate = match ? match[1]! : part;
    const trailing = match ? match[2]! : '';
    let safe = false;
    try {
      const parsed = new URL(candidate);
      safe = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      safe = false;
    }
    if (!safe) return part;
    return (
      <span key={`${idx}-${candidate}`}>
        <button
          type="button"
          onClick={() => {
            void window.cyberslots?.openIn?.('browser', candidate)?.catch?.(() => undefined);
          }}
          className="inline break-all text-left text-accent underline underline-offset-2 transition hover:opacity-80"
        >
          {candidate}
        </button>
        {trailing}
      </span>
    );
  });
}

/** ChatGPT "Asking questions" 风格的提问卡片。 */
function QuestionCard({
  sessionId,
  msg,
  pager,
  compact = false,
  hidden = false,
  allowFreeText,
  onAnswer,
  onDismiss,
  onSnooze,
  onNote,
}: {
  /** 批注缓存键与会话定位用（批注 UI 仅在计划评审面挂载）。 */
  sessionId: string;
  msg: Extract<UnifiedMessage, { kind: 'ask_user' }>;
  pager: ReactNode;
  compact?: boolean;
  hidden?: boolean;
  allowFreeText: boolean;
  onAnswer: (optionId: string | string[]) => void;
  onDismiss: () => void;
  onSnooze: () => void;
  onNote: (text: string) => Promise<boolean>;
}): JSX.Element {
  const t = useT();
  // 引擎扩展 UI 的原生形态：`editor` 的 prefill 作为初始值、`input` 的 placeholder
  // 作为占位提示（Pi `extension_ui_request`）；缺省 = 客户端默认文案/空。
  const [note, setNote] = useState(() => msg.prefill ?? '');
  const [submitting, setSubmitting] = useState(false);
  // `editor` 的预填正文可能是多行：单行 <input> 的 value 清洗会吞掉换行（prefill
  // 既不可见也无法原样提交），多行内容改用多行框承载。
  const multilinePrefill = (msg.prefill ?? '').includes('\n');
  // ── 计划批注（仅计划评审面：dsh 的 exit_plan_mode 提问卡）──
  // 与手机端 ApprovalCard / 桌面 PlanDocPanel 同源（@shared/planAnnotation）。
  // 判据走结构位（isPlanReviewSurface），**不做标题匹配**（标题是本地化产物且 kimi 撞名）。
  const isPlanReview = isPlanReviewSurface(msg);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const hasWorktree = useChatStore((s) => Boolean(s.sessions.find((m) => m.id === sessionId)?.worktree));
  const isRaceRole = useRaceStore((s) => s.raceRoleSessionIds.has(sessionId));
  const planDocMessageId = useChatStore((s) =>
    isPlanReview ? resolvePlanDocMessageId(s.ui[sessionId]?.messages, msg.requestId, msg.body) : undefined,
  );
  const planWt = usePlanWorktreeIsolate({
    sessionId,
    enabled: isPlanReview && !archived && !hasWorktree && !isRaceRole,
    planRequestId: msg.requestId,
    messageId: planDocMessageId,
  });
  const annCacheKey = `${sessionId}\0${msg.requestId}`;
  const {
    annotations,
    setAnnotations,
    popup: annPopup,
    setPopup: setAnnPopup,
    inputValue: annInput,
    setInputValue: setAnnInput,
    highlights: annHighlights,
    scrollBodyRef: annBodyRef,
    popupInputRef: annPopupInputRef,
    suppressNextSelect: annSuppressSelect,
    handleBodyMouseUp: handleAnnSelect,
    saveAnnotation: saveAnn,
  } = useDesktopPlanAnnotation({
    cacheKey: annCacheKey,
    body: msg.body,
    delaySelectionMs: 0,
    popupRightInset: compact ? 180 : 300,
  });
  const [annScrollTick, setAnnScrollTick] = useState(0);
  const annAnchorRect = useMemo(() => {
    void annScrollTick;
    const el = annBodyRef.current;
    if (!annPopup || !el) return null;
    const bRect = el.getBoundingClientRect();
    const topInView = bRect.top + annPopup.top - el.scrollTop;
    return {
      top: Math.max(bRect.top, Math.min(bRect.bottom, topInView - 6)),
      bottom: Math.max(bRect.top, Math.min(bRect.bottom, topInView)),
      left: bRect.left + annPopup.left,
      right: bRect.left + annPopup.left + 1,
    };
  }, [annPopup, annBodyRef, annScrollTick]);
  const choices = msg.options.filter((o) => !isRejectKind(o.kind));
  const skipOption = msg.options.find((o) => isRejectKind(o.kind));
  const skip = (): void => {
    if (planWt.busy) return;
    if (skipOption) onAnswer(skipOption.optionId);
    else onDismiss();
  };
  // 多选题（模型声明）：选项变复选，确认后按数组作答；单选维持点选即答。
  const multi = msg.multiSelect === true;
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(msg.defaultSelected ?? []));
  const toggle = (id: string): void =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const confirmMulti = (): void => {
    if (planWt.busy) return;
    // 按选项原始顺序回 id 集（与模型给的选项顺序对齐）。
    const ids = choices.filter((o) => selected.has(o.optionId)).map((o) => o.optionId);
    if (ids.length === 0) return;
    onAnswer(ids);
  };
  const submitNote = async (): Promise<void> => {
    // 必填校验用 trim 副本（纯空白不算回答）；**提交值用原文** —— 裁首尾空白会
    // 改写用户的自由文本（「原值提交」，Pi editor 的缩进/换行尤其明显）。
    if (submitting || planWt.busy || !allowFreeText || !note.trim()) return;
    const text = note;
    setSubmitting(true);
    try {
      const ok = await onNote(text);
      if (ok) setNote('');
    } finally {
      setSubmitting(false);
    }
  };
  const onAnnKeyDown = useSendKeyHandler<HTMLTextAreaElement>({ onSend: saveAnn });
  const onNoteKeyDown = useSendKeyHandler<HTMLTextAreaElement>({ mode: 'ctrl-enter', onSend: submitNote });

  return (
    <div>
      {/* 卡片外灰色小字标签（对照截图的 "Asking questions"）；卡片内紧凑模式收进卡头图标 */}
      {!compact && (
        <div className="mb-1.5 flex items-center gap-1.5 px-1.5 text-[11.5px] text-ink-faint">
          <MessageCircleQuestion size={12.5} />
          {t('modelQuestion')}
        </div>
      )}
      <div
        className={`sheet-in border ${
          compact
            ? 'rounded-[10px] border-line/80 bg-bg-input shadow-sm'
            : 'rounded-2xl border-line bg-bg-panel shadow-lg'
        }`}
      >
        {/* 头部：问题标题 + 回上一题（多问流程）+ 分页器 + 收起 + 关闭（取消提问） */}
        <div className={`flex items-start gap-2 ${compact ? 'px-3 pb-1.5 pt-2.5' : 'px-4 pb-2 pt-3.5'}`}>
          {compact && <MessageCircleQuestion size={13} className="mt-[2.5px] shrink-0 text-ink-faint" />}
          <div
            className={`min-w-0 flex-1 font-semibold leading-snug break-words [overflow-wrap:anywhere] ${
              compact ? 'text-[13px]' : 'text-[14px]'
            }`}
          >
            {msg.question}
          </div>
          {msg.canBack === true && (
            <IconButton
              onClick={() => onAnswer(ASK_BACK_OPTION_ID)}
              disabled={planWt.busy}
              bare
              label={t('prevQuestion')}
              className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft size={15} />
            </IconButton>
          )}
          {pager}
          <IconButton
            onClick={onSnooze}
            bare
            label={t('decideLaterHint')}
            className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronDown size={15} />
          </IconButton>
          <IconButton
            onClick={onDismiss}
            disabled={planWt.busy}
            bare
            label={t('dismissQuestion')}
            className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X size={15} />
          </IconButton>
        </div>

        {/* 问题补充正文（KAP question 的 header/body）— 卡内滚动，不撑爆卡片。
            计划评审面（dsh）升格为可批注容器：选中文字 → 高亮 + 序号徽章 + 弹窗。 */}
        {msg.body && isPlanReview && (
          <div
            ref={annBodyRef}
            className={`relative mb-1.5 overflow-auto rounded-lg px-3 py-2 ${
              compact ? 'mx-3 max-h-32 bg-bg-panel' : 'mx-4 max-h-72 bg-bg'
            }`}
            onMouseUp={handleAnnSelect}
            onScroll={() => {
              if (annPopup) setAnnScrollTick((n) => n + 1);
            }}
          >
            {annHighlights.flatMap((h) =>
              h.rects.map((r, i) => (
                <div
                  key={`${h.id}-${i}`}
                  className="pointer-events-none absolute rounded-sm"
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
            {annHighlights.map((h, idx) => (
              <button
                key={`ann-${h.id}`}
                type="button"
                className="absolute z-10 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold leading-none text-white shadow transition hover:scale-110"
                style={{ top: h.iconTop, right: h.iconRight }}
                onMouseUp={(e) => e.stopPropagation()}
                onClick={() => {
                  const a = annotations.find((x) => x.id === h.id);
                  if (!a) return;
                  setAnnPopup({ top: h.iconTop + 24, left: Math.max(8, h.rects[0]?.left ?? 8), selectedText: a.selectedText, editingId: h.id });
                  setAnnInput(a.comment);
                  annSuppressSelect.current = true;
                }}
              >
                {idx + 1}
              </button>
            ))}
            <pre className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[12px] leading-5 text-ink-soft">
              {msg.body}
            </pre>
            <PopoverSurface
              open={Boolean(!hidden && annPopup && annAnchorRect)}
              anchorRef={annBodyRef}
              anchorRect={annAnchorRect}
              align="bottom-start"
              gap={0}
              z="z-50"
              fitViewport
              animated={false}
              source="permission.annotation"
              className="w-[280px] max-w-[calc(100vw-24px)] rounded-lg border border-line bg-bg-input shadow-lg"
            >
              {annPopup && (
                <div data-annotation-popup className="flex flex-col gap-2 p-2.5">
                  {annPopup.selectedText && (
                    <div className="line-clamp-2 text-[11px] text-ink-soft">{t('punctQuoteOpen')}{clampedQuote(annPopup.selectedText)}{t('punctQuoteClose')}</div>
                  )}
                  <textarea
                    ref={annPopupInputRef}
                    value={annInput}
                    onChange={(e) => setAnnInput(e.target.value)}
                    onKeyDown={onAnnKeyDown}
                    placeholder={t('planAnnotatePlaceholder')}
                    rows={2}
                    className="min-h-[48px] resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
                  />
                  <div className="flex items-center gap-1.5">
                    <span className="flex-1" />
                    <button type="button" onClick={() => setAnnPopup(null)} className="rounded-md px-2.5 py-1 text-[11px] text-ink-faint hover:bg-bg-hover hover:text-ink">
                      {t('cancel')}
                    </button>
                    <button type="button" onClick={saveAnn} disabled={!annInput.trim()} className="rounded-md bg-accent px-2.5 py-1 text-[11px] text-white disabled:opacity-40">
                      {t('planConfirm')}
                    </button>
                  </div>
                </div>
              )}
            </PopoverSurface>
          </div>
        )}
        {msg.body && !isPlanReview && (
          <pre
            className={`mb-1.5 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg px-3 py-2 text-[12px] leading-5 text-ink-soft ${
              compact ? 'mx-3 max-h-28 bg-bg-panel' : 'mx-4 max-h-44 bg-bg'
            }`}
          >
            {renderBodyWithLinks(msg.body)}
          </pre>
        )}

        {/* 选项列表：序号圆圈 + 名称；单选整行点击作答，多选复选后确认 */}
        <div className={compact ? 'space-y-0.5 px-1.5' : 'space-y-1 px-2.5'}>
          {choices.map((o, i) => {
            const checked = multi && selected.has(o.optionId);
            const isDefault = !multi && msg.defaultSelected?.includes(o.optionId) === true;
            return (
              <button
                key={o.optionId}
                disabled={planWt.busy}
                onClick={() => (multi ? toggle(o.optionId) : onAnswer(o.optionId))}
                className={`group flex w-full items-center text-left transition hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40 ${
                  compact ? 'gap-2 rounded-md px-2 py-1.5' : 'gap-3 rounded-xl px-2.5 py-2'
                } ${checked ? 'bg-bg-hover' : isDefault ? 'bg-accent/10 ring-1 ring-accent/30' : ''}`}
              >
                <span
                  className={`flex shrink-0 items-center justify-center rounded-full border transition ${
                    compact ? 'h-5 w-5 text-[10.5px]' : 'h-[22px] w-[22px] text-[11px]'
                  } ${
                    checked
                      ? 'border-accent bg-accent text-white'
                      : isDefault
                        ? 'border-accent text-accent'
                        : 'border-line text-ink-faint group-hover:border-ink-faint group-hover:text-ink-soft'
                  }`}
                >
                  {checked ? <Check size={12} /> : i + 1}
                </span>
                <span className={`min-w-0 flex-1 truncate font-medium ${compact ? 'text-[12.5px]' : 'text-ui'}`}>
                  {o.name}
                </span>
                {!multi && <ChevronRight size={14} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />}
              </button>
            );
          })}
        </div>

        {isPlanReview && planWt.eligible && (
          <div className={compact ? 'px-3 pt-1.5' : 'px-4 pt-2'}>
            <button
              type="button"
              disabled={planWt.busy}
              onClick={() => void planWt.implementInWorktree()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3.5 py-1.5 text-ui font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
            >
              {planWt.busy ? <BrandSpinner size={12} className="shrink-0" /> : <GitBranch size={13} className="shrink-0" />}
              {planWt.busy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}
            </button>
          </div>
        )}

        {/* 计划评审：批注清单 + 「根据批注重审方案」（锚定批注优先于自由附言） */}
        {isPlanReview && annotations.length > 0 && (
          <div className={`mb-1.5 flex flex-wrap gap-1 ${compact ? 'mx-3' : 'mx-4'}`}>
            {annotations.map((a, i) => (
              <span key={a.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-bg-panel py-0.5 pl-1 pr-1 text-[10.5px] text-ink-soft">
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-accent text-[9px] font-bold text-white">{i + 1}</span>
                <span className="min-w-0 truncate">{a.selectedText ? `${t('punctQuoteOpen')}${clampedQuote(a.selectedText, 12)}${t('punctQuoteClose')}— ` : ''}{a.comment}</span>
                <button type="button" onClick={() => setAnnotations((prev) => prev.filter((x) => x.id !== a.id))} className="shrink-0 text-ink-faint hover:text-err">
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
        {isPlanReview && annotations.length > 0 && (
          <div className={`mb-1.5 ${compact ? 'mx-3' : 'mx-4'}`}>
            <button
              type="button"
              disabled={submitting || planWt.busy}
              onClick={async () => {
                if (submitting || planWt.busy) return;
                const lang = useChatStore.getState().settings?.language === 'en' ? 'en' : 'zh';
                const prompt = t('planReviewPrompt', { annotations: buildAnnotationList(annotations, lang) });
                setSubmitting(true);
                try {
                  const ok = await onNote(prompt);
                  if (ok) setAnnotations([]);
                } finally {
                  setSubmitting(false);
                }
              }}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-accent bg-accent/10 py-1.5 text-[12px] font-medium text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t('planReviewAnnotations')} ({annotations.length})
            </button>
          </div>
        )}
        {/* 底部：回形针 + 补充说明输入（回车提交） + Skip */}
        {(allowFreeText || skipOption || multi) && (
          <div
            className={`flex items-center border-t border-line/60 ${
              compact ? 'mt-1 gap-2 px-3 py-2' : 'mt-1.5 gap-2.5 px-4 py-2.5'
            }`}
          >
            {allowFreeText ? (
              <>
                <Paperclip size={compact ? 13 : 14} className="shrink-0 text-ink-faint" />
                {multilinePrefill ? (
                  <textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    onKeyDown={onNoteKeyDown}
                    disabled={planWt.busy}
                    placeholder={msg.placeholder ?? t('askNotePlaceholder')}
                    rows={compact ? 2 : 3}
                    className={`min-w-0 flex-1 resize-none bg-transparent outline-none placeholder:text-ink-faint disabled:opacity-50 ${
                      compact ? 'text-[12.5px]' : 'text-ui'
                    }`}
                  />
                ) : (
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void submitNote();
                    }}
                    disabled={planWt.busy}
                    placeholder={msg.placeholder ?? t('askNotePlaceholder')}
                    className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-faint disabled:opacity-50 ${
                      compact ? 'text-[12.5px]' : 'text-ui'
                    }`}
                  />
                )}
              </>
            ) : (
              <div className="flex-1" />
            )}
            {allowFreeText && note.trim() ? (
              <button
                disabled={submitting || planWt.busy}
                onClick={() => void submitNote()}
                className={`flex shrink-0 items-center gap-1 rounded-full bg-accent font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 ${
                  compact ? 'px-2.5 py-0.5 text-[11.5px]' : 'px-3 py-1 text-[12px]'
                }`}
              >
                <SendHorizonal size={12} />
                {t('send')}
              </button>
            ) : (
              <span className="flex shrink-0 items-center gap-2">
                {/* 引擎给了 reject 类选项时，Skip 按钮就是它（不再另造一个）。
                    文案取**引擎自己的选项名**（不再硬写 "Skip"）—— 计划评审卡的
                    reject 项叫「Keep planning」，硬写 "Skip" 会把它误标成「跳过」。 */}
                {skipOption && (
                  <button
                    disabled={planWt.busy}
                    onClick={skip}
                    className={`shrink-0 rounded-full border border-line text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${
                      compact ? 'px-2.5 py-0.5 text-[11.5px]' : 'px-3.5 py-1 text-[12px]'
                    }`}
                  >
                    {skipOption.name || t('skip')}
                  </button>
                )}
                {multi && (
                  <button
                    onClick={confirmMulti}
                    disabled={selected.size === 0 || planWt.busy}
                    className={`shrink-0 rounded-full bg-accent font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 ${
                      compact ? 'px-2.5 py-0.5 text-[11.5px]' : 'px-3.5 py-1 text-[12px]'
                    }`}
                  >
                    {t('confirmSelection')}
                  </button>
                )}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ----------------------------------------------------------- permission

/** 授权卡片保持原样式，仅在标题行右侧加分页器（替代原“N 项等待”徽章）。 */
function ApprovalCard({
  sessionId,
  msg,
  pager,
  compact = false,
  onAnswer,
  onSnooze,
}: {
  sessionId: string;
  msg: Extract<UnifiedMessage, { kind: 'permission' }>;
  pager: ReactNode;
  compact?: boolean;
  onAnswer: (optionId: string) => void;
  /** 收起不答复（引擎保持等待），从底部待批复条恢复。 */
  onSnooze: () => void;
}): JSX.Element {
  const t = useT();
  const isAiMode = useChatStore((s) => s.settings?.titleGen?.mode === 'ai');
  const isPlanReview = isPlanReviewSurface(msg);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const hasWorktree = useChatStore((s) => Boolean(s.sessions.find((m) => m.id === sessionId)?.worktree));
  const isRaceRole = useRaceStore((s) => s.raceRoleSessionIds.has(sessionId));
  const planDocMessageId = useChatStore((s) =>
    isPlanReview ? resolvePlanDocMessageId(s.ui[sessionId]?.messages, msg.requestId, msg.body) : undefined,
  );
  const planWt = usePlanWorktreeIsolate({
    sessionId,
    enabled: isPlanReview && !archived && !hasWorktree && !isRaceRole,
    planRequestId: msg.requestId,
    messageId: planDocMessageId,
  });
  const [loading, setLoading] = useState(false);
  const [explanation, setExplanation] = useState<ScriptExplanation | null>(() =>
    explanationCache.get(msg.requestId) ?? null,
  );

  useEffect(() => {
    const cached = explanationCache.get(msg.requestId);
    if (cached) {
      setExplanation(cached);
      setLoading(false);
      return;
    }
    const isScript =
      Boolean(msg.body?.trim()) &&
      !isPlanReview &&
      msg.origin !== 'browser' &&
      msg.origin !== 'computer';

    if (!isAiMode || !isScript || !msg.body) {
      setExplanation(null);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);

    void window.cyberslots
      .scriptExplain({ script: msg.body, title: msg.title })
      .then((res) => {
        if (!active) return;
        if (res) {
          explanationCache.set(msg.requestId, res);
          setExplanation(res);
        } else {
          setExplanation(null);
        }
      })
      .catch(() => {
        if (active) setExplanation(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [msg.requestId, msg.body, msg.title, isPlanReview, msg.origin, isAiMode]);

  return (
    <div
      className={`sheet-in border ${
        compact
          ? 'rounded-[10px] border-line/80 bg-bg-input shadow-sm'
          : 'rounded-2xl border-line bg-bg-input shadow-lg'
      }`}
    >
      <div className={`flex items-center ${compact ? 'gap-2 px-3 pb-1 pt-2.5' : 'gap-2.5 px-4 pb-1 pt-3'}`}>
        <span
          className={`flex shrink-0 items-center justify-center rounded-full bg-warn/15 text-warn ${
            compact ? 'h-6 w-6' : 'h-7 w-7'
          }`}
        >
          <KeyRound size={compact ? 13 : 15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{t('requestAuth')}</div>
          <div className={`truncate font-medium ${compact ? 'text-[13px]' : 'text-sm'}`}>{msg.title}</div>
        </div>
        {pager}
        {/* 稍后决定：收起不答复（区别于拒绝 — 不通知引擎，回合保持等待），与提问卡同置卡头右上角 */}
        <Tip content={t('decideLaterHint')} side="bottom" align="end">
          <button
            type="button"
            onClick={onSnooze}
            data-approval-snooze=""
            className={`flex shrink-0 items-center gap-1 whitespace-nowrap text-ink-faint transition hover:bg-bg-hover hover:text-ink ${
              compact ? 'h-6 rounded-md px-1.5 text-[11.5px]' : 'h-7 rounded-lg px-2 text-[12px]'
            }`}
          >
            <ChevronDown size={compact ? 13 : 14} />
            {t('decideLater')}
          </button>
        </Tip>
      </div>
      {/* 方案 B：轻量辅助模型自动异步解读脚本用途与风险 */}
      {loading && (
        <div
          className={`mt-1.5 flex items-center gap-2 rounded-xl border border-line/60 bg-bg px-3.5 py-2 text-[12px] ${
            compact ? 'mx-3' : 'mx-4'
          }`}
        >
          <BrandSpinner size={13} color="var(--accent)" />
          <span className="activity-text text-ink-faint" data-text={t('scriptExplaining')}>
            {t('scriptExplaining')}
          </span>
        </div>
      )}
      {!loading && explanation && (
        <div
          className={`mt-1.5 space-y-1.5 rounded-xl border border-line/70 bg-bg px-3.5 py-2.5 ${
            compact ? 'mx-3' : 'mx-4'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
              <Sparkles size={13} className="shrink-0 text-accent" />
              <span>{t('scriptIntent')}</span>
            </div>
            <span
              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${
                explanation.riskLevel === 'high'
                  ? 'border-err/40 bg-err/10 text-err'
                  : explanation.riskLevel === 'medium'
                    ? 'border-warn/40 bg-warn/10 text-warn'
                    : 'border-ok/40 bg-ok/10 text-ok'
              }`}
            >
              {explanation.riskLevel === 'high'
                ? t('scriptRiskHigh')
                : explanation.riskLevel === 'medium'
                  ? t('scriptRiskMedium')
                  : t('scriptRiskLow')}
            </span>
          </div>
          <p className="text-[12.5px] leading-relaxed text-ink-soft">{explanation.summary}</p>
          {explanation.risks && explanation.risks.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {explanation.risks.map((r, idx) => (
                <span
                  key={idx}
                  className="rounded border border-line/60 bg-bg-panel px-1.5 py-0.5 text-[11px] text-ink-faint"
                >
                  {r}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      {/* 富确认正文（计划全文 / Goal objective / 长命令）— 卡内滚动 */}
      {msg.body && (
        <pre
          className={`mt-1 overflow-auto whitespace-pre-wrap rounded-lg bg-bg px-3 py-2 text-[12px] leading-5 text-ink-soft ${
            compact ? 'mx-3 max-h-28' : 'mx-4 max-h-56'
          }`}
        >
          {msg.body}
        </pre>
      )}
      {/* browser use 动作审批增强：回放截图 / 选择器·坐标 / 敏感字段警示 / 外发知悉 */}
      {msg.origin === 'browser' && msg.browserAction && (
        <div
          className={`mt-1 space-y-1.5 rounded-lg border border-line bg-bg px-3 py-2 ${
            compact ? 'mx-3' : 'mx-4'
          }`}
        >
          {msg.browserAction.previewImage && (
            <img
              src={msg.browserAction.previewImage}
              alt=""
              className={`rounded-md border border-line object-contain ${compact ? 'max-h-24' : 'max-h-40'}`}
            />
          )}
          {(msg.browserAction.selector || msg.browserAction.x !== undefined) && (
            <div className="font-mono text-[11px] leading-4 text-ink-soft">
              {msg.browserAction.selector && <span className="break-all">{msg.browserAction.selector}</span>}
              {msg.browserAction.x !== undefined && (
                <span>
                  {' '}({msg.browserAction.x}, {msg.browserAction.y ?? 0})
                </span>
              )}
            </div>
          )}
          {msg.browserAction.sensitive && (
            <div className="rounded-md bg-warn/10 px-2 py-1 text-[11.5px] text-warn">{t('browserPermSensitive')}</div>
          )}
            {msg.browserAction.dataAccess && (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                    {msg.browserAction.dataAccess.category}
                  </span>
                    {msg.browserAction.dataAccess.includeBody && (
                      <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">{t('browserDataAccessIncludeBody')}</span>
                    )}
                  <span className="min-w-0 truncate text-[11px] text-ink-soft">
                    {msg.browserAction.dataAccess.title}
                  </span>
                </div>
                <div className="truncate font-mono text-[10.5px] text-ink-faint">{msg.browserAction.dataAccess.url}</div>
                {msg.browserAction.dataAccess.count !== undefined && (
                  <div className="text-[11px] text-ink-faint">{t('browserDataAccessCount', { n: msg.browserAction.dataAccess.count })}</div>
                )}
                {msg.browserAction.dataAccess.keys && msg.browserAction.dataAccess.keys.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {msg.browserAction.dataAccess.keys.map((key) => (
                      <span key={key} className="max-w-44 truncate rounded bg-bg-panel px-1.5 py-0.5 font-mono text-[10px] text-ink-soft">{key}</span>
                    ))}
                    {msg.browserAction.dataAccess.count !== undefined && msg.browserAction.dataAccess.count > msg.browserAction.dataAccess.keys.length && (
                      <span className="text-[10px] text-ink-faint">+{msg.browserAction.dataAccess.count - msg.browserAction.dataAccess.keys.length}</span>
                    )}
                  </div>
                )}
                  {msg.browserAction.dataAccess.crossOriginHosts && msg.browserAction.dataAccess.crossOriginHosts.length > 0 && (
                  <div className="rounded-md bg-warn/10 px-2 py-1 text-[11px] leading-4 text-warn">
                    {t('browserDataAccessCrossOrigin', { hosts: msg.browserAction.dataAccess.crossOriginHosts.join(', ') })}
                  </div>
                )}
                  {msg.browserAction.dataAccess.category !== 'console' &&
                  msg.browserAction.dataAccess.category !== 'network' &&
                  msg.browserAction.dataAccess.values === true && (
                  <div className="rounded-md bg-warn/10 px-2 py-1 text-[11px] leading-4 text-warn">{t('browserDataAccessStorageWarning')}</div>
                )}
              </div>
            )}
          {msg.browserAction.outbound && (
            <div className="text-[11px] leading-4 text-ink-faint">
              {t('browserPermOutbound', { captures: msg.browserAction.outbound.captures, endpoint: msg.browserAction.outbound.endpoint })}
            </div>
          )}
        </div>
      )}
      {/* computer use 动作审批增强：回放屏幕截图 / 目标应用·坐标 / 外发知悉 */}
      {msg.origin === 'computer' && msg.computerAction && (
        <div
          className={`mt-1 space-y-1.5 rounded-lg border border-line bg-bg px-3 py-2 ${
            compact ? 'mx-3' : 'mx-4'
          }`}
        >
          {msg.computerAction.previewImage && (
            <img
              src={msg.computerAction.previewImage}
              alt=""
              className={`rounded-md border border-line object-contain ${compact ? 'max-h-24' : 'max-h-40'}`}
            />
          )}
          {(msg.computerAction.targetApp || msg.computerAction.x !== undefined) && (
            <div className="font-mono text-[11px] leading-4 text-ink-soft">
              {msg.computerAction.targetApp && <span className="break-all">{msg.computerAction.targetApp}</span>}
              {msg.computerAction.x !== undefined && (
                <span>
                  {' '}({msg.computerAction.x}, {msg.computerAction.y ?? 0})
                </span>
              )}
            </div>
          )}
          {msg.computerAction.outbound && (
            <div className="text-[11px] leading-4 text-ink-faint">
              {t('computerPermOutbound', { captures: msg.computerAction.outbound.captures, endpoint: msg.computerAction.outbound.endpoint })}
            </div>
          )}
        </div>
      )}
      {(() => {
        const { primary, elevated } = splitPermissionSheetOptions(msg.options);
        const nonRejectPrimary = primary.filter(
          ({ option: o }) => classifyApprovalButtonRole(o) !== 'reject',
        );
        const rejectPrimary = primary.filter(
          ({ option: o }) => classifyApprovalButtonRole(o) === 'reject',
        );
        const renderPrimaryButton = ({
          option: o,
          shortcutKey,
        }: (typeof primary)[number]): JSX.Element => {
          const role = classifyApprovalButtonRole(o);
          const rejecting = role === 'reject';
          const desc = o.description?.trim() ?? '';
          const inlineDescribed = isPlanReview && desc.length > 0;
          const widthClass = inlineDescribed
            ? 'w-full items-start'
            : role === 'allow_session'
              ? 'min-w-0 max-w-full items-center'
              : 'shrink-0 items-center whitespace-nowrap';
          const button = (
            <button
              key={o.optionId}
              disabled={planWt.busy}
              onClick={() => onAnswer(o.optionId)}
              className={`flex gap-1.5 transition disabled:cursor-not-allowed disabled:opacity-40 ${
                compact ? 'rounded-md px-2.5 py-1 text-[12px]' : 'rounded-lg px-3.5 py-1.5 text-ui'
              } ${widthClass} ${SHEET_APPROVAL_BUTTON_CLASS[role]}`}
            >
              {/* 快捷键角标：仅非卡片模式展示（与 shortcuts.ts answerByIndex 过滤口径 1:1 对齐） */}
              {!compact && shortcutKey !== undefined && (
                <kbd
                  className={`shrink-0 rounded px-1 font-mono text-[10px] leading-4 ${SHEET_APPROVAL_KEYCAP_CLASS[role]}`}
                >
                  {shortcutKey}
                </kbd>
              )}
              <span className="min-w-0 text-left">
                <span className={`block ${inlineDescribed || role === 'allow_session' ? 'break-words' : ''}`}>
                  {o.name}
                </span>
                {inlineDescribed && (
                  <span
                    className={`mt-0.5 block text-[11px] font-normal leading-4 ${
                      role === 'allow_once' ? 'text-white/80' : rejecting ? 'text-ink-faint' : 'text-ink-soft'
                    }`}
                  >
                    {desc}
                  </span>
                )}
              </span>
            </button>
          );
          if (inlineDescribed || !desc) return button;
          return (
            <Tip key={o.optionId} content={desc} side="top">
              {button}
            </Tip>
          );
        };
        return (
          <div
            data-approval-actions=""
            className={`flex flex-wrap items-center ${compact ? 'gap-1.5 px-3 pb-2.5 pt-1.5' : 'gap-2 px-4 pb-3.5 pt-2'}`}
          >
            {/* 顺序与总控台/赛马泳道统一：常规允许 → Worktree → 本会话允许全部（弱红+盾牌，无数字键）→ 拒绝恒置末 */}
            {nonRejectPrimary.map(renderPrimaryButton)}
            {isPlanReview && planWt.eligible && (
              <button
                type="button"
                disabled={planWt.busy}
                onClick={() => void planWt.implementInWorktree()}
                className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap bg-ink/5 font-medium text-ink-soft transition hover:bg-ink/10 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${
                  compact ? 'rounded-md px-2.5 py-1 text-[12px]' : 'rounded-lg px-3.5 py-1.5 text-ui'
                }`}
              >
                {planWt.busy ? <BrandSpinner size={12} className="shrink-0" /> : <GitBranch size={13} className="shrink-0" />}
                {planWt.busy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}
              </button>
            )}
            {elevated.map((o) => {
              const desc = o.description?.trim();
              return (
                <Tip key={o.optionId} content={desc} side="top" disabled={!desc}>
                  <button
                    type="button"
                    disabled={planWt.busy}
                    onClick={() => onAnswer(o.optionId)}
                    className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      compact ? 'rounded-md px-2.5 py-1 text-[12px]' : 'rounded-lg px-3.5 py-1.5 text-ui'
                    } ${SHEET_APPROVAL_BUTTON_CLASS.allow_all}`}
                  >
                    <ShieldAlert size={compact ? 12 : 13} className="shrink-0" />
                    <span>{o.name}</span>
                  </button>
                </Tip>
              );
            })}
            {rejectPrimary.map(renderPrimaryButton)}
          </div>
        );
      })()}
    </div>
  );
}
