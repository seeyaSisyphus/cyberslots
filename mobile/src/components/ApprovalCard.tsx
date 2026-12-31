import { useState } from 'react';
import { Copy, Check, GitBranch, Lightbulb, Play, ChevronRight, ChevronLeft, ChevronDown, SendHorizonal, RefreshCw, Trash2, X } from 'lucide-react';

import type { PendingApproval } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { Lightbox } from './Lightbox';
import { useT, useI18nStore } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { haptics } from '../services/haptics';
import { KIND_MAIN, isRejectKind, isRejectOption } from '@shared/approvalOptions';
import { appendDraftText } from '@shared/text';
import { cardSupportsAskUserFreeText } from '@shared/engineCapabilities';
import {
  buildAnnotationList,
  clampedQuote,
  isPlanReviewSurface,
  planReviewCarriesNote,
  planReviewUsesNoteOnlySubmit,
  retryWhileBusy,
  type PlanAnnotation,
} from '@shared/planAnnotation';
import { MdShell } from './MdBody';
import { usePlanAnnotation } from './usePlanAnnotation';
import type { OpenLocalFile } from './MobileMdLink';
/** ApprovalCard — 审批/提问卡（规格 §5.4） */
export function ApprovalCard({
  card,
  onDone,
  onClose,
  onSnooze,
  showSession = true,
  dock = false,
  onOpenFile,
  onImplementInWorktree,
  worktreeBusy = false,
}: {
  card: PendingApproval;
  onDone: () => void;
  /**
   * **取消该提问**（与桌面提问卡右上角 ✕「关闭（取消该提问）」同义）：真发应答，
   * 引擎收到「用户取消」。仅提问卡有取消入口 —— 审批卡不设（桌面同规：审批必须
   * 明确「允许/拒绝」，不替用户做沉默的拒绝决定），故传了也不渲染。
   */
  onClose?: () => void;
  /**
   * **收起**（与桌面 ▼「稍后决定」同义）：不答复引擎、引擎保持等待，
   * 从流内 Waiting 行重开。**两种卡都有**。
   */
  onSnooze?: () => void;
  showSession?: boolean;
  dock?: boolean;
  /** 计划正文里的本地文件链接出口（打开会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
  /** Plan 评审大抽屉「在 Worktree 中实施」动作（仅符合条件的普通 work 会话传入）。 */
  onImplementInWorktree?: (requestId: string) => void;
  worktreeBusy?: boolean;
}): JSX.Element {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<string[]>(() => card.defaultSelected ?? []);
  // 引擎扩展 UI 的原生形态：`editor` 的 prefill 作为初始值、`input` 的 placeholder
  // 作为占位提示（Pi `extension_ui_request`）；缺省 = 空 / 客户端默认文案。
  // 与桌面 PermissionSheet.QuestionCard 同口径（旧卡缺字段 → 行为不变）。
  // 卡片由调用方以 requestId 作 key 挂载，切卡即重建，不会把上一张的 prefill 带过来。
  const [note, setNote] = useState(() => card.prefill ?? '');
  // `editor` 的预填正文可能是多行：单行 <input> 的 value 清洗会吞掉换行（prefill
  // 既不可见也无法原样提交），多行内容改用多行框承载（与桌面同规则）。
  const multilinePrefill = (card.prefill ?? '').includes('\n');
  // 必填校验只看「有没有正文」；**提交值一律用原文**（不裁首尾空白）。
  const noteHasText = note.trim().length > 0;
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy } = useCopyFeedback();
  const [answered, setAnswered] = useState<string | null>(null);
  const host = useRemoteStore((s) => s.sessions.find((x) => x.id === card.sessionId));
  const showToast = useRemoteStore((s) => s.showToast);
  const isZh = useI18nStore.getState().locale === 'zh';
  const foundSkip = card.isQuestion ? card.options.find(isRejectOption) : undefined;
  const skipOption = foundSkip && card.options.length > 1 ? foundSkip : undefined;
  const choices = card.isQuestion ? (skipOption ? card.options.filter((o) => o !== skipOption) : card.options) : card.options;
  const actionOptions = [...card.options].sort((a, b) => {
    const rank = (kind: string): number => (kind === 'allow_once' ? 2 : kind === 'allow_always' ? 1 : 0);
    return rank(a.kind) - rank(b.kind);
  });
  // 统一按字宽预算分派网格列数与跨列：避免 3 等分塞进长标签（如「本会话允许该域 network 正文」）
  // 时被迫折成 4 行，再被 flex stretch + rounded-full 一起撑成三个正圆球；
  // DOM 顺序不变（仍按 allow_once > allow_always > 其余稳定排序）。
  const actionLayout = resolveActionLayout(actionOptions);
  const isPlan = isPlanReviewSurface(card);
  const canFreeText = cardSupportsAskUserFreeText({
    engine: host?.engine,
    requestId: card.requestId,
    allowFreeText: card.allowFreeText,
    options: card.options,
  });

  // ── 计划批注（唯一实现 = usePlanAnnotation；桌面 PlanDocPanel 同源）──
  // cacheKey 含 requestId：同会话同文的不同卡天然隔离（body 文本作键会串）。
  const ann = usePlanAnnotation(`${card.sessionId}\0${card.requestId}`, card.body ?? '');
  const {
    annotations, setAnnotations, popup, setPopup, inputValue, setInputValue,
    footInput, setFootInput, highlights, scrollBodyRef, popupInputRef,
    handleBodySelect, saveAnnotation, removeAnnotation, openEditPopup,
  } = ann;

  // ── Actions ──────────────────────────────────────────────────
  /** 提交应答；返回 false = 失败（卡片保持可重试）。
   *  批注重审链路依赖该返回值：失败时必须把批注原文还回草稿，绝不静默丢弃。 */
  const respond = async (
    optionId: string | string[] | null,
    withNote?: string,
    opts?: { silentError?: boolean },
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      await client.call('approval.respond', {
        sessionId: card.sessionId,
        requestId: card.requestId,
        optionId,
        note: withNote,
      });
      useRemoteStore.setState((state) => ({
        approvals: state.approvals.filter((a) => !(a.sessionId === card.sessionId && a.requestId === card.requestId)),
      }));
      setAnswered(Array.isArray(optionId) ? optionId.join(', ') : optionId ?? withNote ?? t('confirm'));
      if (typeof optionId === 'string' && (optionId.includes('deny') || optionId.includes('reject') || optionId.includes('cancel'))) {
        haptics.notification('warning');
      } else {
        haptics.notification('success');
      }
      onDone();
      return true;
    } catch (err) {
      /* 失败保持卡片与草稿可重试 */
      if (!opts?.silentError) {
        const isUnsupported = err instanceof RpcError && err.message.includes('free_text_not_supported');
        showToast(t(isUnsupported ? 'askFreeTextUnsupported' : 'askAnswerFailed'));
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (answered !== null) {
    return (
      <div className="rounded-2xl border border-line bg-bg-panel p-3 opacity-60 shadow-sm">
        <div className="text-[12px] text-ink-faint">
          {t('answered')} {answered}
        </div>
      </div>
    );
  }

  /** 根据批注重审方案（与桌面 PlanDocPanel 同构）：
   *  - claude / kimi / dsh / opencode 等：批注原文随「拒绝」一次喂回模型（deny message /
   *    KAP 原生 feedback / 提问卡 custom），回合内直接修订，无需二次投递；
   *  - 其余（无 feedback 通道的引擎）：先答掉挂起卡结束旧回合，再补发批注 prompt。
   *    补发走 **session.send 的忙拒退避重投**（旧回合收尾是异步的，直接发必撞 4009），
   *    失败不静默：恢复输入内容 + Toast 如实告知，绝不把用户批注丢掉。
   *  kimi 引擎侧实测（@moonshot-ai/kimi-code）：approvals 的 `feedback` 字段会作为
   *  「User rejected the plan. Feedback: …」喂回同一回合继续修订（无 feedback 才 stopTurn）。
   *  dsh 的 plan-review 是提问卡（optionId 即引擎 label），note 走 custom 字段。 */
  const reviewWithAnnotations = async (): Promise<void> => {
    if (busy) return;
    const pendingText = footInput.trim();
    const all: PlanAnnotation[] = pendingText ? [...annotations, { id: '__draft__', selectedText: '', comment: pendingText }] : annotations;
    if (all.length === 0) return;
    const locale = useI18nStore.getState().locale;
    const prompt = t('planReviewPrompt', { annotations: buildAnnotationList(all, locale) });
    const rejectOpt = card.options.find((o) => isRejectKind(o.kind));
    const engine = host?.engine;
    // 一次投递即完成的引擎：批注随「拒绝」原文进模型（note 通道），不做二次发送。
    //   claude   → deny message（control_response.behavior=deny, message=note）
    //   kimi     → approvals 的 feedback 字段（同回合修订）
    //   dsh      → 提问卡 custom（plan-review 提问）
    //   opencode → 提问/审批卡的 reject 附 message
    // 一次投递即完成的引擎（note 原文随「拒绝/继续规划」进模型）。
    // dsh 的形态不同：它的计划评审是**提问卡**，引擎侧按 `custom` 判定反馈
    // （plan-mode 的 plan-review 分支：`custom !== undefined` 即 keep-planning + feedback），
    // 故必须发 note-only（optionId=null）——带 label 会同时提交 selected，语义不纯。
    const isNoteOnlyPlanReview = planReviewUsesNoteOnlySubmit(engine);
    // note 载体集合走 @shared/planAnnotation 单一真源（{claude,kimi,dsh,opencode} 并集）；
    // note-only（optionId=null）形态由 manifest.planReviewNoteStrategy 宣告。
    if (planReviewCarriesNote(engine)) {
      // note-only：纯 custom（null optionId）；其余载体引擎：reject + note。
      const ok = await respond(
        isNoteOnlyPlanReview ? null : (rejectOpt?.optionId ?? (card.isQuestion ? null : 'reject')),
        prompt,
        { silentError: true },
      );
      if (!ok) {
        // 应答失败（卡片仍在）：批注原样留在输入框/清单里，用户可直接重试。
        // 服务端对超限 note 是显式 -32602（不再静默截断），此处按长度给出可操作文案。
        showToast(t(prompt.length > 8000 ? 'planReviewTooLong' : 'planReviewFailed'));
        return;
      }
      setAnnotations([]);
      setFootInput('');
      return;
    }
    // 其余引擎：先结束挂起卡（不带 note），再补发批注 prompt。
    // 补发用忙拒退避（4009）：部分引擎的 Refine plan 是「同回合继续」，answerPermission
    // 同步把 status 置回 running，紧随其后的 send 必被 busy 拒 —— 但引擎随后会因
    // 用户拒绝而收尾（或 cancel 已转发中断），退避重投即可送达。
    if (card.isQuestion) {
      // 提问卡：note-only 即「自定义回答」，天然一次送达（dsh 等已在上方 planReviewCarriesNote 分支）。
      const ok = await respond(null, prompt, { silentError: true });
      if (!ok) {
        showToast(t('planReviewFailed'));
        return;
      }
      setAnnotations([]);
      setFootInput('');
      return;
    }
    // planDocument 卡（仅「按此计划实施」一个动作）没有拒绝语义：批注重审不适用，
    // 不得回落字面量 'reject'（不在该卡 options 里，RPC 会 -32602 拒收且批注白丢）。
    const rejectId = rejectOpt?.optionId ?? null;
    if (rejectId === null) {
      showToast(t('planReviewFailed'));
      return;
    }
    const rejectOk = await respond(rejectId, undefined, { silentError: true });
    if (!rejectOk) {
      showToast(t('planReviewFailed'));
      return;
    }
    setAnnotations([]);
    setFootInput('');
    try {
      await retryWhileBusy(
        () => client.call('session.send', { sessionId: card.sessionId, text: prompt, nonce: crypto.randomUUID() }, 60_000),
        (err) => err instanceof RpcError && err.code === 4009,
      );
    } catch (err) {
      // 不静默：批注原文落回会话草稿（卡片可能已随应答卸载，故写全局草稿而非组件
      // 局部 state），用户回输入框可直接重发；并如实告知失败原因。
      const restored = pendingText || buildAnnotationList(all, locale);
      const store = useRemoteStore.getState();
      store.setDraft(card.sessionId, appendDraftText(store.drafts[card.sessionId] ?? '', restored));
      setFootInput((prev) => appendDraftText(prev, restored));
      showToast(
        err instanceof RpcError && err.code === 4009
          ? t('planReviewBusy')
          : t('planReviewFailed'),
      );
    }
  };

  if (isPlan) {
    const planActionBusy = busy || worktreeBusy;
    const allowAlwaysOpt = card.options.find((o) => o.kind === 'allow_always' || o.optionId.includes('always'));
    const rejectOpt = card.options.find((o) => isRejectKind(o.kind));
    const primaryApproveOpt =
      card.options.find(
        (o) => (KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true') && o !== allowAlwaysOpt,
      ) ?? card.options.find((o) => KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true');
    const otherSecondaryOptions = card.options.filter(
      (o) => o !== primaryApproveOpt && o !== allowAlwaysOpt && o !== rejectOpt,
    );
    const alternatePlanOptions = card.planReview === true ? otherSecondaryOptions.filter((o) => o.optionId.startsWith('plan:')) : [];
    const secondaryOptions = otherSecondaryOptions.filter((o) => !o.optionId.startsWith('plan:'));

    const primaryBtnText =
      primaryApproveOpt && (primaryApproveOpt.name === '允许' || primaryApproveOpt.name === 'Allow')
        ? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'))
        : primaryApproveOpt?.name ?? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'));

    return (
      <div
        className={`flex flex-col transition ${
          dock ? 'h-full min-h-0' : 'max-h-[85vh] rounded-2xl border p-3.5 shadow-sm'
        }`}
        style={{
          borderColor: card.dangerous ? 'var(--err)' : 'var(--line)',
          background: 'var(--bg)',
        }}
      >
        {/* 计划评审专属 Header：去底层方法名噪音，左侧标题+会话徽标，右侧复制+关闭 */}
        <div className="flex shrink-0 items-center justify-between px-4 pt-3.5 pb-2">
          <div className="min-w-0 flex-1 pr-2">
            <div className="flex items-center gap-1.5">
              <Lightbulb size={15} className="shrink-0 text-accent" />
              <span className="truncate text-[14px] font-semibold text-ink">
                {t('planReviewTitle') || (isZh ? '计划评审' : 'Plan Review')}
              </span>
            </div>
            {showSession && host && (
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-faint">
                <span className="flex shrink-0 self-center text-accent">
                  <EngineIcon engine={host.engine ?? ''} size={11} />
                </span>
                <span className="truncate max-w-[220px]">{host.title ?? `Session ${card.sessionId.slice(0, 8)}`}</span>
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {card.body && (
              <button
                type="button"
                onClick={() => void copy(card.body ?? '')}
                className="flex items-center gap-1 rounded-full border border-line bg-bg-panel px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
              >
                {isCopied() ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                <span>{isCopied() ? t('copied') : t('planCopy')}</span>
              </button>
            )}
            {onSnooze && (
              <button
                type="button"
                disabled={planActionBusy}
                onClick={onSnooze}
                aria-label={t('decideLaterHint')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
              >
                <ChevronDown size={15} />
              </button>
            )}
            {/* ✕ 取消：与桌面同规 —— `planDocument`（opencode plan_exit）**不设**取消
                （桌面该卡只有「按此计划实施」一个动作），`planReview` 才有。 */}
            {!card.planDocument && onClose && (
              <button
                type="button"
                disabled={planActionBusy}
                onClick={onClose}
                aria-label={t('dismissQuestion')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
              >
                <X size={15} />
              </button>
            )}
          </div>
        </div>

        {/* 方案正文区：撑满剩余高度、去嵌套框、无硬线，流畅自然滚动。
            走唯一渲染壳 MdShell（归一在壳内，喂给 MdFenceScope 的必须是归一后文本）。
            与桌面同构：选中文字 → 选区旁弹出批注输入框；批注画高亮 + 序号徽章。 */}
        {card.body ? (
          <div
            ref={scrollBodyRef}
            className="relative flex-1 min-h-0 overflow-y-auto px-4 py-2 overscroll-contain"
            onTouchEnd={handleBodySelect}
            onMouseUp={handleBodySelect}
          >
            {/* 高亮层（pointer-events-none 保持文字可选中） */}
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
            {/* 序号徽章（z-10，可点编辑） */}
            {highlights.map((h, idx) => (
              <button
                key={`icon-${h.id}`}
                type="button"
                className="absolute z-10 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold leading-none text-white shadow transition active:scale-110"
                style={{ top: h.iconTop, right: h.iconRight }}
                onTouchEnd={(e) => e.stopPropagation()}
                onClick={() => openEditPopup(h.id)}
              >
                {idx + 1}
              </button>
            ))}
            <MdShell
              text={card.body}
              className={`md-body text-[12.5px] leading-relaxed select-text ${highlights.length > 0 ? 'pr-6' : ''}`}
              onOpenFile={onOpenFile}
              onOpenFileRef={onOpenFile}
            />
            {/* 选区/编辑批注弹窗（绝对定位在滚动容器内） */}
            {popup && (
              <div
                data-annotation-popup
                className="absolute z-30 rounded-lg border border-line bg-bg-input shadow-lg"
                style={{ top: popup.top, left: popup.left, maxWidth: 'calc(100% - 16px)', minWidth: 220 }}
              >
                <div className="flex flex-col gap-2 p-2.5">
                  {popup.selectedText && (
                    <div className="line-clamp-2 text-[11px] text-ink-soft">
                      {t('punctQuoteOpen')}{clampedQuote(popup.selectedText)}{t('punctQuoteClose')}
                    </div>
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
                      <button
                        type="button"
                        onClick={() => removeAnnotation(popup.editingId!)}
                        className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => setPopup(null)}
                      className="rounded-md px-2.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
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
          </div>
        ) : (
          <div className="flex flex-1 min-h-0 items-center justify-center px-4 py-6 text-center text-[12px] text-ink-faint">
            {card.title}
          </div>
        )}

        {/* 底部操作区：主次分层，主操作突出全宽，次操作横向双列收纳。
            批注输入框默认展开（与桌面同构）；具体选区批注另走上方弹窗。 */}
        <div className="shrink-0 p-4 pt-2 space-y-2">
          <textarea
            value={footInput}
            onChange={(e) => setFootInput(e.target.value)}
            placeholder={t('planAnnotatePlaceholder')}
            rows={2}
            className="w-full resize-none rounded-md border border-line bg-bg px-3 py-2 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
          />
          {(annotations.length > 0 || footInput.trim()) && (
            <button
              type="button"
              disabled={planActionBusy}
              onClick={() => void reviewWithAnnotations()}
              className="flex w-full items-center justify-center gap-2 rounded-full border border-accent bg-accent/10 py-2 text-[12px] font-medium text-accent transition hover:bg-accent/20 active:scale-[0.99] disabled:opacity-40"
            >
              <RefreshCw size={12} />
              <span>{t('planReviewAnnotations')}{annotations.length > 0 ? ` (${annotations.length + (footInput.trim() ? 1 : 0)})` : ''}</span>
            </button>
          )}
          {annotations.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {annotations.map((a, i) => (
                <span key={a.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-bg-panel py-0.5 pl-1 pr-1 text-[10.5px] text-ink-soft">
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-accent text-[9px] font-bold text-white">{i + 1}</span>
                  <span className="min-w-0 truncate">{a.selectedText ? `${t('punctQuoteOpen')}${clampedQuote(a.selectedText, 12)}${t('punctQuoteClose')}— ` : ''}{a.comment}</span>
                  <button type="button" onClick={() => removeAnnotation(a.id)} className="shrink-0 text-ink-faint transition hover:text-err">
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {card.planDocument ? (
            <button
              disabled={planActionBusy}
              onClick={() => void respond('Yes')}
              className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
              style={{ background: 'var(--accent)', opacity: planActionBusy ? 0.5 : 1 }}
            >
              <Play size={14} fill="currentColor" />
              <span>{t('planImplement')}</span>
            </button>
          ) : primaryApproveOpt ? (
            <button
              disabled={planActionBusy}
              onClick={() => void respond(primaryApproveOpt.optionId)}
              className={`flex w-full items-center justify-center gap-2 py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99] ${card.planReview === true && primaryApproveOpt.optionId.startsWith('plan:') ? 'rounded-2xl px-4' : 'rounded-full'}`}
              style={{ background: 'var(--accent)', opacity: planActionBusy ? 0.5 : 1 }}
            >
              <Play size={14} fill="currentColor" />
              <span className="min-w-0 text-left">
                <span className="block">{primaryBtnText}</span>
                {primaryApproveOpt.description?.trim() && (
                  <span className="mt-0.5 block text-[11px] font-normal leading-4 text-white/80">{primaryApproveOpt.description}</span>
                )}
              </span>
            </button>
          ) : null}
          {onImplementInWorktree && (
            <button
              type="button"
              disabled={planActionBusy}
              onClick={() => onImplementInWorktree(card.requestId)}
              className="flex w-full items-center justify-center gap-2 rounded-full border border-line bg-bg-panel py-2 text-[12.5px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99] disabled:opacity-40"
            >
              {worktreeBusy ? <BrandSpinner size={13} /> : <GitBranch size={13} className="text-accent" />}
              <span>{worktreeBusy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}</span>
            </button>
          )}
          {!card.planDocument && (
            <>
              {alternatePlanOptions.map((o) => (
                <button
                  key={o.optionId}
                  disabled={planActionBusy}
                  onClick={() => void respond(o.optionId)}
                  className="w-full rounded-xl border border-line bg-bg-panel px-3 py-2 text-left text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                  style={{ opacity: planActionBusy ? 0.5 : 1 }}
                >
                  <span className="block">{o.name}</span>
                  {o.description?.trim() && <span className="mt-0.5 block text-[11px] font-normal leading-4 text-ink-faint">{o.description}</span>}
                </button>
              ))}
              {(rejectOpt || allowAlwaysOpt || secondaryOptions.length > 0) && (
                <div className="flex gap-2">
                  {rejectOpt && (
                    <button
                      disabled={planActionBusy}
                      onClick={() => void respond(rejectOpt.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: planActionBusy ? 0.5 : 1 }}
                    >
                      {rejectOpt.name}
                    </button>
                  )}
                  {allowAlwaysOpt && (
                    <button
                      disabled={planActionBusy}
                      onClick={() => void respond(allowAlwaysOpt.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: planActionBusy ? 0.5 : 1 }}
                    >
                      {allowAlwaysOpt.name}
                    </button>
                  )}
                  {secondaryOptions.map((o) => (
                    <button
                      key={o.optionId}
                      disabled={planActionBusy}
                      onClick={() => void respond(o.optionId)}
                      className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                      style={{ opacity: planActionBusy ? 0.5 : 1 }}
                    >
                      {o.name}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }


  return (
    <div
      className="flex max-h-[75vh] flex-col rounded-2xl border p-3.5 shadow-sm transition"
      style={{
        borderColor: card.dangerous ? 'var(--err)' : 'var(--line)',
        background: 'var(--bg)',
      }}
    >
      {/* 顶部 Header：会话信息 / 类型标识（左）+ 状态与关闭（右） */}
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        {showSession ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="flex shrink-0 self-center text-accent">
              <EngineIcon engine={host?.engine ?? ''} size={12} />
            </span>
            <span className="min-w-0 truncate text-[11px] font-medium text-ink-soft" title={card.sessionId}>
              {host?.title ?? `Session ${card.sessionId.slice(0, 8)}`}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-ink-faint">
            {card.dangerous && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-err" />}
            <span className="font-medium text-ink-soft">
              {card.isQuestion ? (isZh ? '模型提问' : 'Question') : (isZh ? '请求授权' : 'Authorization')}
            </span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          {card.isQuestion && card.canBack && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              title={isZh ? '上一题' : 'Back'}
            >
              <ChevronLeft size={13} />
              <span>{isZh ? '上一题' : 'Back'}</span>
            </button>
          )}
          <span className="shrink-0 text-[10px] uppercase text-ink-faint">
            {card.origin ?? 'engine'}
          </span>
          {/* ▼ 收起：两种卡都有（与桌面 ▼「稍后决定」同义）—— 不答复引擎、保持等待。 */}
          {onSnooze && (
            <button
              type="button"
              disabled={busy}
              onClick={onSnooze}
              aria-label={t('decideLaterHint')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            >
              <ChevronDown size={14} />
            </button>
          )}
          {/* ✕ 取消：**仅提问卡**（与桌面提问卡 ✕「关闭（取消该提问）」同义）。
              审批卡不设 —— 审批必须明确「允许/拒绝」，不替用户做沉默的拒绝决定。 */}
          {card.isQuestion && onClose && (
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              aria-label={t('dismissQuestion')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* 标题行：独占全宽并支持长 URL / 长单词安全折行，防止溢出或遮挡右上角操作 */}
      <div className="scroll-quiet flex max-h-40 shrink-0 items-start gap-1.5 overflow-y-auto">
        {card.dangerous && <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-err" />}
        <span className="min-w-0 flex-1 whitespace-pre-wrap text-[13.5px] font-semibold leading-snug text-ink break-words [overflow-wrap:anywhere]">
          {card.title}
        </span>
      </div>

      {card.isQuestion ? (
        <div className="mt-1 flex min-h-0 flex-1 flex-col">
          {card.body && (
            <div className="scroll-quiet mt-1.5 max-h-36 shrink-0 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl border border-line/60 bg-bg-panel/40 px-3 py-2 text-[12px] leading-relaxed text-ink-soft">
              {card.body}
            </div>
          )}

          {/* 选项列表：每一个选项占用一行，带序号圆圈/复选勾选，与桌面端 QuestionCard 布局结构类似 */}
          <div className="scroll-quiet mt-2.5 min-h-0 flex-1 max-h-[48vh] space-y-1.5 overflow-y-auto pr-0.5">
            {choices.map((o, i) => {
              const isChecked = Boolean(card.multiSelect && checked.includes(o.optionId));
              const isDefault = Boolean(!card.multiSelect && card.defaultSelected?.includes(o.optionId));
              const highlighted = isChecked || isDefault;
              return (
                <button
                  key={o.optionId}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (card.multiSelect) {
                      setChecked((prev) =>
                        prev.includes(o.optionId)
                          ? prev.filter((x) => x !== o.optionId)
                          : [...prev, o.optionId]
                      );
                    } else {
                      void respond(o.optionId);
                    }
                  }}
                  className={`flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition active:scale-[0.99] ${
                    highlighted
                      ? 'border-accent/60 bg-accent/10 text-ink shadow-sm'
                      : 'border-line/70 bg-bg-panel/60 text-ink hover:bg-bg-hover active:bg-bg-hover'
                  }`}
                >
                  {card.multiSelect ? (
                    <span
                      className={`mt-[1px] flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition ${
                        isChecked
                          ? 'border-accent bg-accent text-white'
                          : 'border-line bg-bg'
                      }`}
                    >
                      {isChecked && <Check size={11} strokeWidth={3} />}
                    </span>
                  ) : (
                    <span
                      className={`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border text-[11.5px] font-medium ${
                        isDefault
                          ? 'border-accent bg-accent/10 text-accent'
                          : 'border-line bg-bg text-ink-soft'
                      }`}
                    >
                      {i + 1}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 text-[13px] font-medium leading-snug text-ink break-words [overflow-wrap:anywhere]">
                    {o.name}
                  </span>
                  {!card.multiSelect && (
                    <ChevronRight size={14} className="mt-0.5 shrink-0 text-ink-faint opacity-60" />
                  )}
                </button>
              );
            })}
          </div>
          {card.multiSelect && (
            <button
              type="button"
              disabled={busy || checked.length === 0}
              onClick={() => {
                const ids = choices.filter((o) => checked.includes(o.optionId)).map((o) => o.optionId);
                void respond(ids);
              }}
              className="mt-2.5 flex w-full shrink-0 items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              <Check size={14} />
              <span>{t('confirm')}</span>
            </button>
          )}

          {/* 底部输入框与操作按钮（发送 / 跳过 / 多选确认） */}
          {(canFreeText || skipOption) && (
            <div className="mt-2.5 flex shrink-0 items-center gap-2">
              {canFreeText ? (
                <>
                  {multilinePrefill ? (
                    <textarea
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={(e) => {
                        // 多行框里 Enter 保留换行（editor 正文可继续编辑）；⌘/Ctrl+Enter 提交。
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && noteHasText) {
                          void respond(null, note);
                        }
                      }}
                      placeholder={card.placeholder ?? (isZh ? '或输入自定义回答…' : 'Or type custom reply…')}
                      rows={3}
                      className="min-w-0 flex-1 resize-none rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none shadow-sm placeholder:text-ink-faint focus:border-accent"
                    />
                  ) : (
                    <input
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={(e) => {
                        // 原值提交：非空判定用 trim 副本，**上送的是原文**（不裁首尾空白）。
                        if (e.key === 'Enter' && noteHasText) {
                          void respond(null, note);
                        }
                      }}
                      placeholder={card.placeholder ?? (isZh ? '或输入自定义回答…' : 'Or type custom reply…')}
                      className="min-w-0 flex-1 rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none shadow-sm placeholder:text-ink-faint focus:border-accent"
                    />
                  )}
                  {noteHasText ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void respond(null, note)}
                      className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3.5 py-2 text-[12px] font-medium text-white shadow-sm transition hover:opacity-90 active:scale-95"
                    >
                      <SendHorizonal size={12} />
                      <span>{t('send')}</span>
                    </button>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {skipOption && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void respond(skipOption.optionId)}
                          className="shrink-0 rounded-full border border-line bg-bg-panel px-3.5 py-2 text-[12px] font-medium text-ink-soft shadow-sm transition hover:bg-bg-hover hover:text-ink active:scale-95"
                        >
                          {skipOption.name || (isZh ? '跳过' : 'Skip')}
                        </button>
                      )}
                      {!skipOption && !card.multiSelect && (
                        <button
                          type="button"
                          disabled
                          className="shrink-0 rounded-full border border-line bg-bg px-3.5 py-2 text-[12px] text-ink opacity-40"
                        >
                          {t('send')}
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="flex w-full justify-end">
                  {skipOption && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void respond(skipOption.optionId)}
                      className="shrink-0 rounded-full border border-line bg-bg-panel px-3.5 py-2 text-[12px] font-medium text-ink-soft shadow-sm transition hover:bg-bg-hover hover:text-ink active:scale-95"
                    >
                      {skipOption.name || (isZh ? '跳过' : 'Skip')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {(card.browserAction || card.computerAction) && (
            <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto">
              <ActionPreview card={card} />
            </div>
          )}

          {card.body && !card.browserAction && !card.computerAction && (
            <div className="scroll-quiet mt-1.5 max-h-40 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl border border-line/60 bg-bg-panel/40 px-3 py-2 text-[11.5px] leading-relaxed text-ink-soft">
              {card.body}
            </div>
          )}

          <div className={`mt-2.5 shrink-0 ${actionLayout.containerClass}`}>
            {actionOptions.map((o) => {
              const isAllowOnce = Boolean(KIND_MAIN[o.kind]) && o.kind !== 'allow_always';
              const isAllowSessionAll = o.optionId === 'allow_session_all';
              const isAllowAlways = o.kind === 'allow_always' && !isAllowSessionAll;
              const spanFull = actionLayout.spanFullIds.has(o.optionId);
              const orderFirst = actionLayout.orderFirstIds.has(o.optionId);
              return (
                <button
                  key={o.optionId}
                  disabled={busy}
                  onClick={() => void respond(o.optionId)}
                  className={`flex min-h-[38px] items-center justify-center rounded-xl border px-3 py-2 text-center text-[12.5px] font-medium leading-snug transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 ${
                    spanFull ? 'col-span-2' : ''
                  } ${orderFirst ? 'order-first' : ''} ${
                    isAllowOnce
                      ? 'border-transparent text-white shadow-sm'
                      : isAllowSessionAll
                        ? 'border-err/45 bg-err/10 text-err hover:bg-err/15'
                        : isAllowAlways
                          ? 'border-accent/35 bg-accent/10 text-accent hover:bg-accent/15'
                          : 'border-line bg-bg-panel text-ink-soft hover:bg-bg-hover'
                  }`}
                  style={isAllowOnce ? { background: 'var(--accent)', opacity: busy ? 0.5 : 1 } : undefined}
                >
                  {o.name}
                </button>
              );
            })}
          </div>

          {card.canBack && (
            <button
              disabled={busy}
              onClick={() => void respond('__back__')}
              className="mt-1.5 w-full shrink-0 rounded-full py-1 text-[11.5px] text-ink-faint hover:text-ink-soft"
            >
              ← {isZh ? '上一题' : 'Back'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ActionPreview({ card }: { card: PendingApproval }): JSX.Element {
  const a = card.browserAction;
  const c = card.computerAction;
  const [zoom, setZoom] = useState<string | null>(null);
  return (
    <div className="mt-1.5 space-y-1 text-ink-soft">
      {a && (
        <div className="rounded-lg border border-line bg-bg-panel p-2 text-[11.5px]">
          <div className="flex items-center gap-1 font-semibold text-ink">
            <span className="uppercase">{a.tool}</span>
            {a.selector && <span className="truncate font-mono text-[10.5px] text-ink-faint">{a.selector}</span>}
            {a.x != null && a.y != null && (
              <span className="font-mono text-[10.5px] text-ink-faint">({a.x}, {a.y})</span>
            )}
          </div>
          {a.summary && <div className="line-clamp-2 text-[11px]">{a.summary}</div>}
          {a.previewImage && (
            <img
              src={a.previewImage}
              alt="preview"
              onClick={() => setZoom(a.previewImage!)}
              className="mt-1.5 max-h-36 cursor-pointer rounded border border-line object-contain"
            />
          )}
        </div>
      )}
      {c && (
        <div className="rounded-lg border border-line bg-bg-panel p-2 text-[11.5px]">
          <div className="flex items-center gap-1 font-semibold text-ink">
            <span className="uppercase">{c.tool}</span>
            {c.x != null && c.y != null && (
              <span className="font-mono text-[10.5px] text-ink-faint">({c.x}, {c.y})</span>
            )}
          </div>
          {c.summary && <div className="line-clamp-2 text-[11px]">{c.summary}</div>}
          {c.previewImage && (
            <img
              src={c.previewImage}
              alt="preview"
              onClick={() => setZoom(c.previewImage!)}
              className="mt-1.5 max-h-36 cursor-pointer rounded border border-line object-contain"
            />
          )}
        </div>
      )}
      <Lightbox srcs={zoom ? [zoom] : []} index={zoom ? 0 : null} onIndexChange={() => {}} onClose={() => setZoom(null)} />
    </div>
  );
}

/** 估算标签在手机窄宽下的视觉字符宽度（全角=1，半角=0.55）。 */
function visualLabelUnits(label: string): number {
  let units = 0;
  for (const ch of label) {
    units += ch.charCodeAt(0) <= 0x7f ? 0.55 : 1;
  }
  return units;
}

/** 为审批动作区计算网格列数及跨列/置顶项，防止长标签在等分列下撑高兄弟按钮。 */
function resolveActionLayout(options: PendingApproval['options']): {
  containerClass: string;
  spanFullIds: Set<string>;
  orderFirstIds: Set<string>;
} {
  const ROW_LABEL_LIMIT = 5.5;
  const HALF_LABEL_LIMIT = 9.5;
  const spanFullIds = new Set<string>();
  const orderFirstIds = new Set<string>();
  const count = options.length;

  if (count <= 1) {
    return { containerClass: 'grid grid-cols-1 gap-1.5', spanFullIds, orderFirstIds };
  }

  if (count > 3) {
    for (const o of options) {
      if (visualLabelUnits(o.name) > HALF_LABEL_LIMIT) spanFullIds.add(o.optionId);
    }
    return { containerClass: 'grid grid-cols-2 gap-1.5', spanFullIds, orderFirstIds };
  }

  if (count === 2) {
    if (options.some((o) => visualLabelUnits(o.name) > HALF_LABEL_LIMIT)) {
      for (const o of options) spanFullIds.add(o.optionId);
    }
    return { containerClass: 'grid grid-cols-2 gap-1.5', spanFullIds, orderFirstIds };
  }

  // count === 3：全部短文案走三等分单行；存在长标签时切 2 列并将扩展授权项置顶通栏，保留底行对称二元操作。
  const hasLongRowLabel = options.some((o) => visualLabelUnits(o.name) > ROW_LABEL_LIMIT);
  if (!hasLongRowLabel) {
    return { containerClass: 'grid grid-cols-3 gap-1.5', spanFullIds, orderFirstIds };
  }

  const overHalf = options.filter((o) => visualLabelUnits(o.name) > HALF_LABEL_LIMIT);
  if (overHalf.length >= 2) {
    for (const o of options) spanFullIds.add(o.optionId);
    return { containerClass: 'grid grid-cols-2 gap-1.5', spanFullIds, orderFirstIds };
  }

  const featured =
    overHalf[0] ??
    [...options]
      .sort((a, b) => {
        const alwaysScore = (o: PendingApproval['options'][number]) => (o.kind === 'allow_always' ? 1 : 0);
        return alwaysScore(b) - alwaysScore(a) || visualLabelUnits(b.name) - visualLabelUnits(a.name);
      })[0];

  if (featured) {
    spanFullIds.add(featured.optionId);
    if (featured.kind !== 'allow_once') {
      orderFirstIds.add(featured.optionId);
    }
  }

  return { containerClass: 'grid grid-cols-2 gap-1.5', spanFullIds, orderFirstIds };
}
