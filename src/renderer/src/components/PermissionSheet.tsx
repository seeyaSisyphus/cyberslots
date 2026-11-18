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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  KeyRound,
  MessageCircleQuestion,
  Paperclip,
  SendHorizonal,
  Sparkles,
  X,
} from 'lucide-react';
import { CHAT_CONTENT_COLUMN, CHAT_OUTER_GUTTER } from './chatColumnLayout';

import type { ScriptExplanation, UnifiedMessage } from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { Tip } from './Tip';
import { BrandSpinner } from './brand';
import { isRejectKind } from '@shared/approvalOptions';
import {
  annotationCache,
  buildAnnotationList,
  clampedQuote,
  findTextRange,
  isPlanReviewSurface,
  type PlanAnnotation,
  type PlanAnnotationHighlight,
  type PlanAnnotationPopup,
} from '@shared/planAnnotation';
import { engineSupportsAskUserFreeText } from '@shared/engineCapabilities';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import { useT } from '../i18n';
import { IconButton } from './IconButton';

type Decision = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

/** 模块级请求缓存，防止切卡或稍后决定收起恢复时重复调用模型分析。 */
const explanationCache = new Map<string, ScriptExplanation>();

export default function PermissionSheet({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  // Select the stable messages reference; derive with useMemo. Returning a
  // fresh array from the selector would loop useSyncExternalStore forever.
  const messages = useChatStore((s) => s.ui[sessionId]?.messages);
  // 必须用自己的 sessionId 应答 — store.answerPermission 只看
  // activeSessionId，在 sidechat 面板里会把答复发给主会话，导致分支
  // 授权永远无响应（e2e 实测死锁根因）。
  const answer = (requestId: string, optionId?: string | string[], note?: string): void => {
    void window.cyberslots.sessionAnswerPermission({ sessionId, requestId, optionId, note });
  };
  const pendingAll = useMemo(
    () =>
      (messages ?? []).filter(
        (m): m is Decision => (m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined,
      ),
    [messages],
  );
  // 「稍后决定」收起的卡不进弹层（不答复引擎，回合保持等待）；
  // 全部收起时留一条待批复条，点击恢复。
  const snoozed = useChatStore((s) => s.snoozedDecisions[sessionId]);
  const snoozedSet = useMemo(() => new Set(snoozed ?? []), [snoozed]);
  const pending = useMemo(() => pendingAll.filter((m) => !snoozedSet.has(m.requestId)), [pendingAll, snoozedSet]);
  const snoozedPending = useMemo(() => pendingAll.filter((m) => snoozedSet.has(m.requestId)), [pendingAll, snoozedSet]);
  const [index, setIndex] = useState(0);
  // 待批复条：只要有被收起的待处理卡就常驻显示（即使上方还有展开卡），
  // 点击恢复展开作答。
  // length>0 时才访问，故此处可安全断言非空。
  const firstSnoozed = snoozedPending[0]!;
  const pendingBar =
    snoozedPending.length > 0 ? (
      <div className="flex items-center gap-2.5 rounded-xl border border-line bg-bg-panel px-3.5 py-2 shadow-lg">
        {firstSnoozed.kind === 'ask_user' ? (
          <MessageCircleQuestion size={13} className="shrink-0 self-center text-warn" />
        ) : (
          <KeyRound size={13} className="shrink-0 self-center text-warn" />
        )}
        <button
          onClick={() => useChatStore.getState().resumeDecisions(sessionId)}
          className="min-w-0 flex-1 truncate text-left text-ui leading-[20px] text-ink-soft transition hover:text-ink"
        >
          {firstSnoozed.kind === 'permission' ? firstSnoozed.title : firstSnoozed.question}
          {snoozedPending.length > 1 ? ` · +${snoozedPending.length - 1}` : ''}
        </button>
        <button
          onClick={() => useChatStore.getState().resumeDecisions(sessionId)}
          className="shrink-0 self-center rounded-full border border-line px-3 py-0.5 text-[12px] font-medium leading-[14px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          {snoozedPending.length === 1 && firstSnoozed.kind === 'ask_user' ? t('resumeQuestion') : t('resumeApproval')}
        </button>
      </div>
    ) : null;
  if (pending.length === 0) {
    if (!pendingBar) return null;
    return (
      <div className={`shrink-0 ${CHAT_OUTER_GUTTER} pb-2`}>
        {/* 契约 80 / 契约 111 同构：复用单一真源列壳收敛至输入框上部直线端点 */}
        <div className={CHAT_CONTENT_COLUMN}>{pendingBar}</div>
      </div>
    );
  }

  const clamped = Math.min(index, pending.length - 1);
  const current = pending[clamped]!;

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

  return (
    <div className={`shrink-0 ${CHAT_OUTER_GUTTER} pb-2`}>
      {/* 契约 80 / 契约 111 同构：复用单一真源列壳收敛至输入框上部直线端点 */}
      <div className={`${CHAT_CONTENT_COLUMN} space-y-2`}>
        {pendingBar}
        {current.kind === 'ask_user' ? (
          <QuestionCard
            key={current.requestId}
            sessionId={sessionId}
            msg={current}
            pager={pager}
            onAnswer={(optionId) => answer(current.requestId, optionId)}
            onDismiss={() => answer(current.requestId)}
            onSnooze={() => useChatStore.getState().snoozeDecision(sessionId, current.requestId)}
            onNote={(text) => {
              // 原文先以 Other: … 留档到消息记录（渲染层乐观留档；主进程落库由
              // 随后的 answerPermission 承载，见 noteAskUserAnswer 注释）。
              //
              // 走原生通道还是降级，**查能力真源**（`askUserFreeText` 面，单一
              // 真源 = `@shared/engineCapabilities`）：原生 = 原文直接作答喂回
              // 模型；不支持 = 维持降级 —— 取消当前提问（模型收到 dismiss），原文
              // 排入本会话队列、回合结束后由 store 自动派发。
              //
              // ⚠ 此前这里是一串就地硬编码的 `engine === '…'`，dsh 接入时漏项，
              // 用户在 dsh 会话敲自定义回答被静默降级成「已跳过」而 dsh 其实完整
              // 支持（2026-10-01 实测事故）。改为查表后，**再加引擎不会再漏**：
              // 漏填能力表是 typecheck 红（`Record` 穷举），填了 unsupported 才降级。
              useChatStore.getState().noteAskUserAnswer(sessionId, current.requestId, text);
              const isXAgent = current.requestId.startsWith('xagent:');
              const engine = useChatStore.getState().sessions.find((m) => m.id === sessionId)?.engine;
              if (isXAgent || engineSupportsAskUserFreeText(engine)) {
                answer(current.requestId, undefined, text);
              } else {
                answer(current.requestId);
                useChatStore.getState().enqueueTo(sessionId, text);
              }
            }}
          />
        ) : (
          <ApprovalCard
            msg={current}
            pager={pager}
            onAnswer={(optionId) => answer(current.requestId, optionId)}
            onSnooze={() => useChatStore.getState().snoozeDecision(sessionId, current.requestId)}
          />
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------- ask_user

/** ChatGPT "Asking questions" 风格的提问卡片。 */
function QuestionCard({
  sessionId,
  msg,
  pager,
  onAnswer,
  onDismiss,
  onSnooze,
  onNote,
}: {
  /** 批注缓存键与会话定位用（批注 UI 仅在计划评审面挂载）。 */
  sessionId: string;
  msg: Extract<UnifiedMessage, { kind: 'ask_user' }>;
  pager: ReactNode;
  onAnswer: (optionId: string | string[]) => void;
  onDismiss: () => void;
  onSnooze: () => void;
  onNote: (text: string) => void;
}): JSX.Element {
  const t = useT();
  // 引擎扩展 UI 的原生形态：`editor` 的 prefill 作为初始值、`input` 的 placeholder
  // 作为占位提示（Pi `extension_ui_request`）；缺省 = 客户端默认文案/空。
  const [note, setNote] = useState(() => msg.prefill ?? '');
  // `editor` 的预填正文可能是多行：单行 <input> 的 value 清洗会吞掉换行（prefill
  // 既不可见也无法原样提交），多行内容改用多行框承载。
  const multilinePrefill = (msg.prefill ?? '').includes('\n');
  // ── 计划批注（仅计划评审面：dsh 的 exit_plan_mode 提问卡）──
  // 与手机端 ApprovalCard / 桌面 PlanDocPanel 同源（@shared/planAnnotation）。
  // 判据走结构位（isPlanReviewSurface），**不做标题匹配**（标题是本地化产物且 kimi 撞名）。
  const isPlanReview = isPlanReviewSurface(msg);
  const annCacheKey = `${sessionId}\0${msg.requestId}`;
  const [annotations, setAnnotations] = useState<PlanAnnotation[]>(() => annotationCache.get(annCacheKey) ?? []);
  const [annPopup, setAnnPopup] = useState<PlanAnnotationPopup | null>(null);
  const [annInput, setAnnInput] = useState('');
  const [annHighlights, setAnnHighlights] = useState<PlanAnnotationHighlight[]>([]);
  const [annResizeTick, setAnnResizeTick] = useState(0);
  const annBodyRef = useRef<HTMLDivElement>(null);
  const annPopupInputRef = useRef<HTMLTextAreaElement>(null);
  const annSuppressSelect = useRef(false);
  const lastAnnKeyRef = useRef(annCacheKey);
  // key 变化：先读新键（顺序反了会把旧批注写进新键 —— PlanDocPanel 同款事故）。
  useEffect(() => {
    if (lastAnnKeyRef.current !== annCacheKey) {
      lastAnnKeyRef.current = annCacheKey;
      setAnnotations(annotationCache.get(annCacheKey) ?? []);
      setAnnPopup(null);
      return;
    }
    annotationCache.set(annCacheKey, annotations);
  }, [annCacheKey, annotations]);
  useEffect(() => {
    const el = annBodyRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => setAnnResizeTick((c) => c + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotations.length > 0]);
  useLayoutEffect(() => {
    const container = annBodyRef.current;
    if (!container || annotations.length === 0) {
      setAnnHighlights((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const cRect = container.getBoundingClientRect();
    const results: PlanAnnotationHighlight[] = [];
    for (const a of annotations) {
      if (!a.selectedText) continue;
      const range = findTextRange(container, a.selectedText);
      if (!range) continue;
      const rects: PlanAnnotationHighlight['rects'] = [];
      const clientRects = range.getClientRects();
      for (let i = 0; i < clientRects.length; i++) {
        const r = clientRects[i]!;
        rects.push({ top: r.top - cRect.top + container.scrollTop, left: r.left - cRect.left, width: r.width, height: r.height });
      }
      if (rects.length === 0) continue;
      const first = rects[0]!;
      results.push({ id: a.id, rects, iconTop: first.top + (first.height - 20) / 2, iconRight: 6 });
    }
    setAnnHighlights(results);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotations, msg.body, annResizeTick]);
  // 点击弹窗外部关闭 + Escape（与 PlanDocPanel / 手机 hook 同款能力面，防漂移）。
  useEffect(() => {
    if (!annPopup) return;
    const handler = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.('[data-annotation-popup]')) return;
      setAnnPopup(null);
    };
    const id = setTimeout(() => document.addEventListener('mousedown', handler), 80);
    return () => { clearTimeout(id); document.removeEventListener('mousedown', handler); };
  }, [annPopup]);
  useEffect(() => {
    if (!annPopup) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') setAnnPopup(null); };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [annPopup]);
  const handleAnnSelect = useCallback((): void => {
    if (annSuppressSelect.current) { annSuppressSelect.current = false; return; }
    window.setTimeout(() => {
      if (annPopup) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const selectedText = sel.toString().trim();
      const container = annBodyRef.current;
      if (!selectedText || !container) return;
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) return;
      const rect = range.getBoundingClientRect();
      const cRect = container.getBoundingClientRect();
      setAnnPopup({
        top: rect.bottom - cRect.top + container.scrollTop + 6,
        left: Math.max(8, Math.min(rect.left - cRect.left, Math.max(8, cRect.width - 300))),
        selectedText,
      });
      setAnnInput('');
    }, 0);
  }, [annPopup]);
  const saveAnn = useCallback((): void => {
    if (!annPopup || !annInput.trim()) return;
    const comment = annInput.trim();
    setAnnotations((prev) => annPopup.editingId
      ? prev.map((a) => (a.id === annPopup.editingId ? { ...a, comment } : a))
      : [...prev, { id: crypto.randomUUID(), selectedText: annPopup.selectedText, comment }]);
    setAnnPopup(null);
    setAnnInput('');
    window.getSelection()?.removeAllRanges();
  }, [annPopup, annInput]);
  const choices = msg.options.filter((o) => !isRejectKind(o.kind));
  const skipOption = msg.options.find((o) => isRejectKind(o.kind));
  const skip = (): void => (skipOption ? onAnswer(skipOption.optionId) : onDismiss());
  // 多选题（模型声明）：选项变复选，确认后按数组作答；单选维持点选即答。
  const multi = msg.multiSelect === true;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string): void =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const confirmMulti = (): void => {
    // 按选项原始顺序回 id 集（与模型给的选项顺序对齐）。
    const ids = choices.filter((o) => selected.has(o.optionId)).map((o) => o.optionId);
    if (ids.length === 0) return;
    onAnswer(ids);
  };
  const submitNote = (): void => {
    // 必填校验用 trim 副本（纯空白不算回答）；**提交值用原文** —— 裁首尾空白会
    // 改写用户的自由文本（「原值提交」，Pi editor 的缩进/换行尤其明显）。
    if (!note.trim()) return;
    const text = note;
    setNote('');
    onNote(text);
  };

  return (
    <div>
      {/* 卡片外灰色小字标签（对照截图的 "Asking questions"） */}
      <div className="mb-1.5 flex items-center gap-1.5 px-1.5 text-[11.5px] text-ink-faint">
        <MessageCircleQuestion size={12.5} />
        {t('modelQuestion')}
      </div>
      <div className="sheet-in rounded-2xl border border-line bg-bg-panel shadow-lg">
        {/* 头部：问题标题 + 回上一题（多问流程）+ 分页器 + 收起 + 关闭（取消提问） */}
        <div className="flex items-start gap-2 px-4 pb-2 pt-3.5">
          <div className="min-w-0 flex-1 text-[14px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">{msg.question}</div>
          {msg.canBack === true && (
            <IconButton
              onClick={() => onAnswer(ASK_BACK_OPTION_ID)}
              bare
              label={t('prevQuestion')}
              className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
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
            bare
            label={t('dismissQuestion')}
            className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={15} />
          </IconButton>
        </div>

        {/* 问题补充正文（KAP question 的 header/body）— 卡内滚动，不撑爆卡片。
            计划评审面（dsh）升格为可批注容器：选中文字 → 高亮 + 序号徽章 + 弹窗。 */}
        {msg.body && isPlanReview && (
          <div
            ref={annBodyRef}
            className="relative mx-4 mb-1.5 max-h-72 overflow-auto rounded-lg bg-bg px-3 py-2"
            onMouseUp={handleAnnSelect}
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
            {annPopup && (
              <div
                data-annotation-popup
                className="absolute z-30 w-[280px] rounded-lg border border-line bg-bg-input shadow-lg"
                style={{ top: annPopup.top, left: annPopup.left }}
              >
                <div className="flex flex-col gap-2 p-2.5">
                  {annPopup.selectedText && (
                    <div className="line-clamp-2 text-[11px] text-ink-soft">{t('punctQuoteOpen')}{clampedQuote(annPopup.selectedText)}{t('punctQuoteClose')}</div>
                  )}
                  <textarea
                    ref={annPopupInputRef}
                    value={annInput}
                    onChange={(e) => setAnnInput(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveAnn(); } }}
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
              </div>
            )}
          </div>
        )}
        {msg.body && !isPlanReview && (
          <pre className="mx-4 mb-1.5 max-h-44 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg bg-bg px-3 py-2 text-[12px] leading-5 text-ink-soft">
            {msg.body}
          </pre>
        )}

        {/* 选项列表：序号圆圈 + 名称；单选整行点击作答，多选复选后确认 */}
        <div className="space-y-1 px-2.5">
          {choices.map((o, i) => {
            const checked = multi && selected.has(o.optionId);
            return (
              <button
                key={o.optionId}
                onClick={() => (multi ? toggle(o.optionId) : onAnswer(o.optionId))}
                className={`group flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition hover:bg-bg-hover ${checked ? 'bg-bg-hover' : ''}`}
              >
                <span
                  className={`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border text-[11px] transition ${
                    checked ? 'border-accent bg-accent text-white' : 'border-line text-ink-faint group-hover:border-ink-faint group-hover:text-ink-soft'
                  }`}
                >
                  {checked ? <Check size={12} /> : i + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-ui font-medium">{o.name}</span>
                {!multi && <ChevronRight size={14} className="shrink-0 text-ink-faint opacity-0 transition group-hover:opacity-100" />}
              </button>
            );
          })}
        </div>

        {/* 计划评审：批注清单 + 「根据批注重审方案」（锚定批注优先于自由附言） */}
        {isPlanReview && annotations.length > 0 && (
          <div className="mx-4 mb-1.5 flex flex-wrap gap-1">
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
          <div className="mx-4 mb-1.5">
            <button
              type="button"
              onClick={() => {
                const prompt = t('planReviewPrompt', { annotations: buildAnnotationList(annotations) });
                setAnnotations([]);
                onNote(prompt);
              }}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-accent bg-accent/10 py-1.5 text-[12px] font-medium text-accent transition hover:bg-accent/20"
            >
              {t('planReviewAnnotations')} ({annotations.length})
            </button>
          </div>
        )}
        {/* 底部：回形针 + 补充说明输入（回车提交） + Skip */}
        <div className="mt-1.5 flex items-center gap-2.5 border-t border-line/60 px-4 py-2.5">
          <Paperclip size={14} className="shrink-0 text-ink-faint" />
          {multilinePrefill ? (
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                // 多行框里 Enter 保留换行（editor 正文可继续编辑）；⌘/Ctrl+Enter 提交。
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitNote();
              }}
              placeholder={msg.placeholder ?? t('askNotePlaceholder')}
              rows={3}
              className="min-w-0 flex-1 resize-none bg-transparent text-ui outline-none placeholder:text-ink-faint"
            />
          ) : (
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitNote();
              }}
              placeholder={msg.placeholder ?? t('askNotePlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-ink-faint"
            />
          )}
          {note.trim() ? (
            <button
              onClick={submitNote}
              className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-white transition hover:opacity-90"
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
                  onClick={skip}
                  className="shrink-0 rounded-full border border-line px-3.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {skipOption.name || t('skip')}
                </button>
              )}
              {multi && (
                <button
                  onClick={confirmMulti}
                  disabled={selected.size === 0}
                  className="shrink-0 rounded-full bg-accent px-3.5 py-1 text-[12px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {t('confirmSelection')}
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

// ----------------------------------------------------------- permission

/** 授权卡片保持原样式，仅在标题行右侧加分页器（替代原“N 项等待”徽章）。 */
function ApprovalCard({
  msg,
  pager,
  onAnswer,
  onSnooze,
}: {
  msg: Extract<UnifiedMessage, { kind: 'permission' }>;
  pager: ReactNode;
  onAnswer: (optionId: string) => void;
  /** 收起不答复（引擎保持等待），从底部待批复条恢复。 */
  onSnooze: () => void;
}): JSX.Element {
  const t = useT();
  const isAiMode = useChatStore((s) => s.settings?.titleGen?.mode === 'ai');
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
      !msg.planReview &&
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
  }, [msg.requestId, msg.body, msg.title, msg.planReview, msg.origin, isAiMode]);

  return (
    <div className="sheet-in rounded-2xl border border-line bg-bg-input shadow-lg">
      <div className="flex items-center gap-2.5 px-4 pb-1 pt-3">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-warn/15 text-warn">
          <KeyRound size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{t('requestAuth')}</div>
          <div className="truncate text-sm font-medium">{msg.title}</div>
        </div>
        {pager}
      </div>
      {/* 方案 B：轻量辅助模型自动异步解读脚本用途与风险 */}
      {loading && (
        <div className="mx-4 mt-1.5 flex items-center gap-2 rounded-xl border border-line/60 bg-bg px-3.5 py-2 text-[12px]">
          <BrandSpinner size={13} color="var(--accent)" />
          <span className="activity-text text-ink-faint" data-text={t('scriptExplaining')}>
            {t('scriptExplaining')}
          </span>
        </div>
      )}
      {!loading && explanation && (
        <div className="mx-4 mt-1.5 space-y-1.5 rounded-xl border border-line/70 bg-bg px-3.5 py-2.5">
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
        <pre className="mx-4 mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-bg px-3 py-2 text-[12px] leading-5 text-ink-soft">
          {msg.body}
        </pre>
      )}
      {/* browser use 动作审批增强：回放截图 / 选择器·坐标 / 敏感字段警示 / 外发知悉 */}
      {msg.origin === 'browser' && msg.browserAction && (
        <div className="mx-4 mt-1 space-y-1.5 rounded-lg border border-line bg-bg px-3 py-2">
          {msg.browserAction.previewImage && (
            <img src={msg.browserAction.previewImage} alt="" className="max-h-40 rounded-md border border-line object-contain" />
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
                      <span key={key} className="max-w-44 truncate rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-ink-soft">{key}</span>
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
        <div className="mx-4 mt-1 space-y-1.5 rounded-lg border border-line bg-bg px-3 py-2">
          {msg.computerAction.previewImage && (
            <img src={msg.computerAction.previewImage} alt="" className="max-h-40 rounded-md border border-line object-contain" />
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
      <div className="flex flex-wrap gap-2 px-4 pb-3.5 pt-2">
        {msg.options.map((o, i) => {
          const rejecting = isRejectKind(o.kind);
          const described = o.description !== undefined;
          return (
            <button
              key={o.optionId}
              onClick={() => onAnswer(o.optionId)}
              className={`flex gap-1.5 rounded-lg border px-3.5 py-1.5 text-ui font-medium transition ${described ? 'w-full items-start' : 'items-baseline'} ${rejecting
                  ? 'border-line text-ink-soft hover:border-err/60 hover:text-err'
                  : 'border-accent/50 bg-accent text-white hover:opacity-90'
                }`}
            >
              {/* 快捷键角标：焦点在非编辑区时按数字直接作答（shortcuts.ts） */}
              {i < 9 && (
                <kbd
                  className={`self-center rounded border px-1 font-mono text-[10px] leading-4 ${rejecting
                      ? 'border-line text-ink-faint'
                      : 'border-white/40 text-white/90'
                    }`}
                >
                  {i + 1}
                </kbd>
              )}
              <span className="min-w-0 text-left">
                <span className="block">{o.name}</span>
                {described && o.description!.trim() && (
                  <span className={`mt-0.5 block text-[11px] font-normal leading-4 ${rejecting ? 'text-ink-faint' : 'text-white/80'}`}>
                    {o.description}
                  </span>
                )}
              </span>
            </button>
          );
        })}
        {/* 稍后决定：收起不答复（区别于拒绝 — 不通知引擎，回合保持等待） */}
          <Tip content={t('decideLaterHint')} side="top">
            <button
              onClick={onSnooze}
              className="ml-auto flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <ChevronDown size={14} />
              {t('decideLater')}
            </button>
          </Tip>
        </div>
    </div>
  );
}
