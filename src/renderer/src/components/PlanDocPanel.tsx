/**
 * PlanDocPanel — right-side markdown preview for plan-mode output:
 * full rendered plan with copy / download / implement.
 *
 * 批注功能：
 *  1. 选中文字 → 自动弹出批注输入框
 *  2. 确认后被批注文字添加高亮背景色 + 右侧小图标
 *  3. 点击图标可编辑 / 删除批注
 *  4. 积累批注后点「根据批注重审方案」发给 AI 重新规划
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Copy, Download, GitBranch, NotebookText, Play, RefreshCw, Trash2, X } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import {
  isPlanImplementing,
  isSessionPromptInFlight,
  runPlanImplementSingleFlight,
  subscribePlanImplement,
} from '../store/promptDelivery';
import { useRaceStore } from '../store/raceStore';
import { showToast } from '../store/toastStore';
import { useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useDesktopPlanAnnotation } from '../hooks/usePlanAnnotation';
import { isPlanWorktreeIsolateBusy, usePlanWorktreeIsolate } from '../hooks/usePlanWorktreeIsolate';
import { downloadMarkdown, extractPlanTitle } from '../planDoc';
import { BrandSpinner } from './brand';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { Tip } from './Tip';
import {
  buildAnnotationList,
  clampedQuote,
  planReviewCarriesNote,
  retryWhileBusy,
} from '@shared/planAnnotation';

// ── Component ──────────────────────────────────────────────────

export default function PlanDocPanel({
  sessionId,
  text,
  width,
  onClose,
}: {
  sessionId: string;
  text: string;
  width: number;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const setPlanMode = useChatStore((s) => s.setPlanMode);
  // 会话在途（含在途发送与主进程投递期）时禁用「按此计划实施」，防止重复点击反复投喂同一 prompt。
  // 例外：opencode plan_exit 挂起导致的 awaiting —— 本按钮正是该状态唯一的解铃途径
  // （plan_exit 不出普通审批卡，靠它答 Yes 才能进 build），若因 awaiting 禁用会永久
  // 死锁（按钮永远悬浮「执行中」）。判据：awaiting 且没有任何未答 permission/ask_user
  // 卡时放行；running / 在途投递 / 仍有别的待答卡时保持禁用。（与 MessageItem
  // PlanDocCard 同款判定，两处必须同步。）
  // 归档只读会话：主进程 promptInner 的归档闸会拒（SessionManager 归档拦截），
  // 批注重审/实施都不该出现入口（与手机端 canReviewPlan: !effectiveArchivedView 同口径）。
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const hasWorktree = useChatStore((s) => Boolean(s.sessions.find((m) => m.id === sessionId)?.worktree));
  const isRaceRole = useRaceStore((s) =>
    Object.values(s.races).some((g) => Object.values(g.sessions).includes(sessionId)),
  );
  const busy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    if (st === 'awaiting') {
      return (s.ui[sessionId]?.messages ?? []).some(
        (m) => (m.kind === 'permission' || m.kind === 'ask_user') && !m.answeredOptionId,
      );
    }
    return st === 'running' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  // 「在 Worktree 中实施」专门用于替代源会话的 awaiting 计划审批，仅在运行/启动/投递或隔离在途时禁用。
  const isolateActionBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'starting' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  // plan tab 预览的是 planPreview 指向的消息（SSOT）— 读出一次性实施标记。
  const previewMsgId = useChatStore((s) => s.planPreview[sessionId]);
  // 拆成两个原始值选择器：zustand 默认用 Object.is 比较 selector 结果，
  // 返回对象字面量会在每次 getSnapshot 时都拿到新引用，React 18 的
  // useSyncExternalStore 会判定 snapshot 一直变化并触发 Maximum update depth。
  const implemented = useChatStore((s) => {
    const m = s.ui[sessionId]?.messages.find((mm) => mm.id === previewMsgId);
    return m?.kind === 'text' && m.planImplemented === true;
  });
  const planExitRequestId = useChatStore((s) => {
    const m = s.ui[sessionId]?.messages.find((mm) => mm.id === previewMsgId);
    return m?.kind === 'text' ? m.planExitRequestId : undefined;
  });
  const planWt = usePlanWorktreeIsolate({
    sessionId,
    enabled: !archived && !implemented && !hasWorktree && !isRaceRole,
    messageId: previewMsgId,
    planRequestId: planExitRequestId,
  });
  const [reviewing, setReviewing] = useState(false);
  const reviewingRef = useRef(false);
  const implementing = useSyncExternalStore(
    subscribePlanImplement,
    () => isPlanImplementing(sessionId),
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const implementBusy = busy || planWt.busy || implementing;
  const isolateBusy = isolateActionBusy || planWt.busy || implementing;
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const title = extractPlanTitle(text) ?? t('planDocTitle');

  // ── Annotations (per-session persistent, @shared-ui/usePlanAnnotationState via desktop wrapper) ──
  const cacheKey = `${sessionId}\0${text}`;
  const {
    annotations,
    setAnnotations,
    popup,
    setPopup,
    inputValue,
    setInputValue,
    footInput,
    setFootInput,
    highlights,
    scrollBodyRef: scrollRef,
    outerContainerRef: panelRef,
    popupInputRef: inputRef,
    handleBodyMouseUp: handleContentMouseUp,
    saveAnnotation,
    removeAnnotation,
    openEditPopup,
  } = useDesktopPlanAnnotation({
    cacheKey,
    body: text,
    panelWidth: width,
    useOuterContainer: true,
    popupRightInset: 280,
  });

  // ── Actions ──────────────────────────────────────────────────
  const copy = (): void => {
    void copyText(text);
  };

  const implement = (): void => {
    if (isPlanWorktreeIsolateBusy(sessionId) || isPlanImplementing(sessionId)) return;
    void runPlanImplementSingleFlight(sessionId, async () => {
      try {
        if (planExitRequestId) {
          // opencode plan_exit 原生通道：等待应答成功后再落已实施标记并关闭面板，失败保留可重试。
          await useChatStore.getState().answerPermissionTo(sessionId, planExitRequestId, 'Yes');
          if (previewMsgId) useChatStore.getState().markPlanImplemented(sessionId, previewMsgId);
          if (mountedRef.current) onClose();
          return;
        }
        // 旧路径（codex 等正文流提升的 planDoc）：手动退 plan + 统一投递/排队入口（防 300ms 窗口忙态撞车），
        // 仅在权威受理（sent / queued）后才落已实施标记并关闭面板，失败或阻塞保留按钮可重试。
        await setPlanMode(false, sessionId);
        await new Promise<void>((resolve) => setTimeout(resolve, 300));
        const outcome = await useChatStore.getState().deliverOrQueuePrompt(sessionId, {
          text: t('planImplementPrompt'),
        });
        if (outcome === 'sent' || outcome === 'queued') {
          if (previewMsgId) useChatStore.getState().markPlanImplemented(sessionId, previewMsgId);
          if (mountedRef.current) onClose();
        }
      } catch (err) {
        const detail = (err instanceof Error ? err.message : String(err ?? ''))
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          .trim();
        showToast({ message: detail || t('planReviewFailed'), kind: 'warn' });
      }
    });
  };

  const reviewWithAnnotations = async (): Promise<void> => {
    if (planWt.busy || isPlanWorktreeIsolateBusy(sessionId) || reviewingRef.current) return;
    const pending = footInput.trim();
    const all = pending ? [...annotations, { id: '__draft__', selectedText: '', comment: pending }] : annotations;
    if (all.length === 0) return;
    reviewingRef.current = true;
    setReviewing(true);
    const lang = useChatStore.getState().settings?.language === 'en' ? 'en' : 'zh';
    const list = buildAnnotationList(all, lang);
    const prompt = t('planReviewPrompt', { annotations: list });
    const store = useChatStore.getState();
    const engine = store.sessions.find((m) => m.id === sessionId)?.engine;
    // 一次投递即完成的引擎：批注原文随「拒绝」进模型（与手机端 ApprovalCard 同口径）。
    //   claude → deny message；kimi → KAP approvals 的 feedback（引擎侧实测：feedback
    //   非空则不 stopTurn，把「User rejected the plan. Feedback: …」喂回同一回合继续修订）；
    //   dsh/opencode → 提问卡 custom / reject message。
    const noteCarrier = planReviewCarriesNote(engine);
    // 批注重审 = 否决当前计划稿（留在 plan 模式）+ 发批注。挂着的计划审批卡
    // 必须随作答结束 —— 不作答会一直占着待批弹层首位，新一轮审批卡到了也
    // 先展旧计划。卡与本面板同源（permission.request 的 body 即面板全文），
    // 按 body 精确配对；reject 类选项即「拒绝/修改计划」语义。
    const pendingCard = (store.ui[sessionId]?.messages ?? []).find(
      (m) => m.kind === 'permission' && m.answeredOptionId === undefined && m.body === text,
    );
    const fail = (busyish: boolean): void => {
      // 不静默：批注清单与自由附言原样还给面板（**不含**合成草稿条目，
      // 免得 __draft__ 假 id 混进缓存），并如实告知失败原因。
      setAnnotations(annotations);
      setFootInput(pending);
      showToast({ message: busyish ? t('planReviewBusy') : t('planReviewFailed'), kind: 'warn' });
    };
    const isBusyError = (err: unknown): boolean => {
      const m = String(err instanceof Error ? err.message : err).toLowerCase();
      return m.includes('automated_prompt_blocked') || m.includes('busy') || m.includes('already processing');
    };
    try {
      if (pendingCard?.kind === 'permission') {
        const rejectId = pendingCard.options.find((o) => o.kind.startsWith('reject'))?.optionId;
        if (noteCarrier) {
          await store.answerPermissionTo(sessionId, pendingCard.requestId, rejectId, prompt);
          setAnnotations([]);
          setFootInput('');
          return;
        }
        await store.answerPermissionTo(sessionId, pendingCard.requestId, rejectId);
      }
      // 非 noteCarrier 引擎：answerPermissionTo 仅完成应答 IPC，回合收尾是异步的；
      // 复用与移动端同源的有界退避 retryWhileBusy 等会话回落空闲后再投递：
      // 空闲且队空时直发；空闲但已有排队项时走统一 deliverOrQueuePrompt（带 resumeHeldQueue 推进旧队首，保 FIFO）。
      await retryWhileBusy(
        async () => {
          const latest = useChatStore.getState();
          if (isSessionPromptInFlight(latest, sessionId)) {
            throw new Error('session busy');
          }
          if ((latest.queues[sessionId]?.length ?? 0) > 0) {
            const outcome = await latest.deliverOrQueuePrompt(sessionId, { text: prompt });
            if (outcome !== 'sent' && outcome !== 'queued') {
              throw new Error('plan review delivery failed');
            }
            return;
          }
          await latest.sendPromptTo(sessionId, prompt, undefined, undefined, undefined, undefined, 'user', 'dispatch');
        },
        isBusyError,
      );
      setAnnotations([]);
      setFootInput('');
    } catch (err) {
      fail(isBusyError(err));
    } finally {
      reviewingRef.current = false;
      setReviewing(false);
    }
  };
  // ── Render ───────────────────────────────────────────────────

  return (
    <aside ref={panelRef} className="panel-in relative flex min-h-0 shrink flex-col bg-bg" style={{ width }}>
      {/* ── Header ── */}
      <div className="flex shrink-0 items-center gap-2 px-3 pb-1.5 pt-2.5">
        <NotebookText size={14} className="shrink-0 text-accent" />
        <Tip content={title}>
        <span className="min-w-0 flex-1 truncate text-ui font-medium">
          {title}
        </span>
        </Tip>
        {annotations.length > 0 && (
          <span className="rounded-full bg-accent/15 px-1.5 py-px text-[10px] tabular-nums text-accent">
            {annotations.length}
          </span>
        )}
        <Tip content={t('planCopy')}>
        <button onClick={copy} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
          {isCopied() ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
        </button>
        </Tip>
        <Tip content={t('planDownload')}>
        <button onClick={() => downloadMarkdown(title, text)} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
          <Download size={13} />
        </button>
        </Tip>
        <button onClick={onClose} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
          <X size={14} />
        </button>
      </div>

      {/* ── Scrollable content with highlights ── */}
      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-y-auto"
        onMouseUp={handleContentMouseUp}
      >
        {/* 高亮层（z-[2]：在内容 z-[1] 之上，覆盖 inline-code 的不透明背景；
             pointer-events-none 保持文字可选中） */}
        {highlights.flatMap((h) =>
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

        {/* Markdown 内容（z-[1]：在高亮之上以保持可选中） */}
        <div className={`relative z-[1] md-body py-3 text-[13px] pl-4 ${highlights.length > 0 ? 'pr-8' : 'pr-4'}`}>
          {/* 计划正文走唯一渲染壳 MdRender（归一同源 @shared/mdFence）。 */}
          <MdRender text={text} className="md-body" a={MdLink} />
        </div>

        {/* 批注序号徽章（z-10：在内容之上，可点击） */}
        {highlights.map((h, idx) => (
            <Tip content={annotations.find((a) => a.id === h.id)?.comment}>
            <button
              key={`icon-${h.id}`}
              className="absolute z-10 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold leading-none text-white shadow transition hover:scale-110 hover:shadow-md"
              style={{ top: h.iconTop, right: h.iconRight }}
              onMouseUp={(e) => e.stopPropagation()}
              onClick={() => openEditPopup(h.id)}
            >
              {idx + 1}
            </button>
            </Tip>
          ))}
      </div>

      {/* ── Popup（绝对定位在 aside 内） ── */}
      {popup && (
        <div
          data-annotation-popup
          className="absolute z-30 rounded-lg border border-line bg-bg-input shadow-lg"
          style={{ top: popup.top, left: popup.left, maxWidth: Math.min(width - 16, 320), minWidth: 220 }}
        >
          <div className="flex flex-col gap-2 p-2.5">
            <div className="line-clamp-2 text-[11px] text-ink-soft">
              {t('punctQuoteOpen')}{clampedQuote(popup.selectedText)}{t('punctQuoteClose')}
            </div>
            <textarea
              ref={inputRef}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveAnnotation(); }
              }}
              placeholder={t('planAnnotatePlaceholder')}
              className="min-h-[48px] resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
              rows={2}
            />
            <div className="flex items-center gap-1.5">
              {popup.editingId && (
                <Tip content={t('close')}>
                <button
                  onClick={() => removeAnnotation(popup.editingId!)}
                  className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-warn"
                >
                  <Trash2 size={12} />
                </button>
                </Tip>
              )}
              <span className="flex-1" />
              <button
                onClick={() => setPopup(null)}
                className="rounded-md px-2.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {t('cancel')}
              </button>
              <button
                onClick={saveAnnotation}
                disabled={!inputValue.trim()}
                className="rounded-md bg-accent px-2.5 py-1 text-[11px] text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {t('planConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Footer ──（实施按钮为一次性：planImplemented 后不再渲染） */}
      <div className="flex shrink-0 flex-col gap-2 p-2.5">
        {/* 默认展开的自由批注输入框：选中文字批注走上方弹窗，这里直接写总体意见也行 */}
        <textarea
          value={footInput}
          onChange={(e) => setFootInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !planWt.busy && !reviewing && (annotations.length > 0 || footInput.trim())) {
              e.preventDefault();
              void reviewWithAnnotations();
            }
          }}
          placeholder={t('planAnnotatePlaceholder')}
          rows={2}
          className="w-full resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
        />
        {!archived && (annotations.length > 0 || footInput.trim()) && (
          <button
            disabled={planWt.busy || reviewing}
            onClick={() => void reviewWithAnnotations()}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-accent bg-accent/10 py-2 text-ui font-medium text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw size={13} className="shrink-0" /> {t('planReviewAnnotations')}
            {annotations.length > 0 ? ` (${annotations.length + (footInput.trim() ? 1 : 0)})` : ''}
          </button>
        )}
        {!archived && !implemented && (
          <div className={planWt.eligible ? 'flex flex-wrap gap-2' : undefined}>
            {planWt.eligible && (
              <button
                type="button"
                onClick={() => void planWt.implementInWorktree()}
                disabled={isolateBusy}
                className="flex min-w-[172px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-line px-3 py-2 text-ui font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                {planWt.busy ? <BrandSpinner size={13} className="shrink-0" /> : <GitBranch size={13} className="shrink-0" />}
                {planWt.busy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}
              </button>
            )}
            <Tip content={planWt.busy ? t('worktreeIsolatePlanBusy') : busy ? t('running') : undefined}>
            <button
              onClick={implement}
              disabled={implementBusy}
              className={`flex items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-line px-3 py-2 text-ui font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${
                planWt.eligible ? 'min-w-[172px] flex-1' : 'w-full'
              }`}
            >
              <Play size={13} className="shrink-0" /> {t('planImplement')}
            </button>
            </Tip>
          </div>
        )}
      </div>
    </aside>
  );
}
