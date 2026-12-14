/**
 * QuestionPin — 滚动时把「当前提问」钉在消息区顶部（截图同款交互）：
 * 当某条提问气泡完全滚出视口上缘后，顶部浮出一颗右对齐的提问胶囊
 * （与用户气泡同色系，单行摘要），点击平滑回跳到该提问；下一条提问
 * 滚近顶缘时按 sticky 分组头手感把胶囊顶出去，越过顶缘后接棒换字，
 * 两者永不重叠。纯只读浮层——不改消息流布局与数据，
 * offsetTop 测量方式与 TurnRail 一致（scroller 为 relative 定位父）。
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { formatPinnedQuestionDocuments, formatPinnedQuestionSelections, isPinnableQuestion } from '@shared/questionPin';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { UnifiedMessage } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { CHAT_CONTENT_COLUMN, CHAT_SCROLL_OVERLAY_GUTTER } from './chatColumnLayout';
import { uploadedDocumentNames } from './UserDocumentChips';

const RESIZE_THROTTLE_MS = 200;

function escapeAttrValue(id: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(id)
    : id.replace(/["\\]/g, '\\$&');
}

function QuestionPin({
  sessionId,
  scrollRef,
  messages: messagesProp,
  onBeforeJump,
}: {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  /** 可选显式消息源（供 SideChatPanel 传入跳过 forkSeedCount 且含 pending 的可见切片）。 */
  messages?: readonly UnifiedMessage[];
  /** 跳转前回调：置粘性打断，防止落点被在途推流（drip + ResizeObserver）拽回底部。 */
  onBeforeJump?: () => void;
}): JSX.Element | null {
  const t = useT();
  const storeMessages = useChatStore((s) => (messagesProp ? undefined : s.ui[sessionId]?.messages));
  const messages = messagesProp ?? storeMessages;
  const [pinned, setPinned] = useState<{ id: string; text: string } | null>(null);
  // 下一条提问逼近顶缘时把胶囊往上推出去的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  // 滚动条占宽 — 浮层盖在含滚动条的全宽上，而消息列在客户区内居中；
  // 右缘扣掉它才能和气泡同轴。
  const [sbw, setSbw] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);

  // 判据（含「纯图片提问也算一问」「赛马结果不算提问」）唯一真源是 @shared/questionPin；
  // 仅当可钉住用户提问的 (id, text) 列表真正变化时才换数组引用，避免流式 assistant delta
  // 每 16ms 触发 useEffect 同步 querySelector + offsetTop 强制回流。
  const prevUserMsgsRef = useRef<Array<Extract<UnifiedMessage, { kind: 'user' }>>>([]);
  const userMsgs = useMemo(() => {
    const next = (messages ?? []).filter(
      (m): m is Extract<UnifiedMessage, { kind: 'user' }> => isPinnableQuestion(m),
    );
    const prev = prevUserMsgsRef.current;
    if (
      prev.length === next.length &&
      prev.every(
        (p, idx) =>
          p.id === next[idx]!.id &&
          p.text === next[idx]!.text &&
          p.attachments === next[idx]!.attachments &&
          p.selections === next[idx]!.selections &&
          p.sessionLinks === next[idx]!.sessionLinks,
      )
    ) {
      return prev;
    }
    prevUserMsgsRef.current = next;
    return next;
  }, [messages]);

  // 当前钉住的提问 = 底缘已越过视口上缘的最后一条 user 消息；
  // 同时盯住下一条提问：它的顶缘进入胶囊区域时计算上推位移，避免重叠。
  const update = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const line = scroller.scrollTop + 8;
    let cur: { id: string; text: string } | null = null;
    let nextTop: number | undefined; // 下一条提问顶缘相对视口的 y
    for (const m of userMsgs) {
      const node = scroller.querySelector(`[data-msg-id="${escapeAttrValue(m.id)}"]`);
      if (!(node instanceof HTMLElement)) continue;
      if (node.offsetTop + node.offsetHeight < line) {
        const label = formatSessionLinkPlainText(m.text, m.sessionLinks).replace(/\s+/g, ' ').trim();
        const docLabel = formatPinnedQuestionDocuments(
          uploadedDocumentNames(m.attachments),
          undefined,
          t('pinnedQuestionDocument'),
        );
        cur = {
          id: m.id,
          text: label || formatPinnedQuestionSelections(m.selections) || docLabel || t('pinnedQuestionImage'),
        };
      } else {
        nextTop = node.offsetTop - scroller.scrollTop;
        break;
      }
    }
    setPinned((prev) => (prev?.id === cur?.id && prev?.text === cur?.text ? prev : cur));
    // 胶囊占据顶部 8px(mt-2) + 自身高度；下一条提问顶缘侵入该区域（含 6px
    // 间隙）时按侵入量上推，直到它越过顶缘接棒。
    const pinH = pinRef.current?.offsetHeight ?? 32;
    setPush(cur && nextTop != null ? Math.min(0, nextTop - (8 + pinH + 6)) : 0);
    setSbw(scroller.offsetWidth - scroller.clientWidth);
  }, [userMsgs, scrollRef, t]);

  const updateRef = useRef(update);
  updateRef.current = update;

  // 滚动（rAF 节流）+ 内容高度变化（200ms 节流，避免流式期每 16ms 撞 scrollTop 写入触发强制同步回流）。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const runRaf = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => updateRef.current());
    };
    const runResize = (): void => {
      if (resizeTimer !== undefined) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined;
        runRaf();
      }, RESIZE_THROTTLE_MS);
    };
    runRaf();
    scroller.addEventListener('scroll', runRaf, { passive: true });
    const content = scroller.firstElementChild;
    const ro = new ResizeObserver(runResize);
    if (content) ro.observe(content);
    return () => {
      scroller.removeEventListener('scroll', runRaf);
      ro.disconnect();
      cancelAnimationFrame(raf);
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    };
  }, [scrollRef]);

  // 消息增删（新提问/回退截断）立即重算，不等下一次滚动。
  useEffect(() => {
    updateRef.current();
  }, [userMsgs]);

  if (!pinned) return null;

  const jump = (): void => {
    const scroller = scrollRef.current;
    const node = scroller?.querySelector(`[data-msg-id="${escapeAttrValue(pinned.id)}"]`);
    if (scroller && node instanceof HTMLElement) {
      // 先打断跟随再跳：回看本轮提问是「用户明确要看历史」的意图，落点不得被拽回。
      onBeforeJump?.();
      scroller.scrollTo({ top: Math.max(0, node.offsetTop - 14), behavior: 'smooth' });
    }
  };

  return (
    // 与消息列同轴：外层 pl-6 pr-5 + right: sbw 与 scrollRef 客户区包络完全同构，
    // 内层 max-w-3xl px-6 与 contentRef 完全同构，宽/窄列下胶囊右缘均严格对齐用户气泡右缘。
    // overflow-hidden 裁掉上推时露出顶缘的部分（推出 = 滑出视口）。
    <div style={{ right: sbw }} className={`pointer-events-none absolute left-0 top-0 z-10 flex justify-center overflow-hidden ${CHAT_SCROLL_OVERLAY_GUTTER}`}>
      {/* push===0（常态钉住）不输出 transform——常驻 transform 会让胶囊进合成层、
          文字丢 LCD 亚像素抗锯齿发虚（dpr=1）；上推接棒是瞬态，保留 transform 并取整
          （scrollTop/offsetTop 本即整数，round 仅防平滑滚动中途的分数位移残影）。 */}
      <div
        className={`flex justify-end ${CHAT_CONTENT_COLUMN}`}
        style={push ? { transform: `translateY(${Math.round(push)}px)` } : undefined}
      >
        <button
          key={pinned.id}
          ref={pinRef}
          onClick={jump}
          title={t('pinnedQuestionJump')}
          // 被上推时关掉入场动画（question-pin）——接棒时 key 变化会重播
          // 「从上滑入」，与正在进行的推出位移叠加会闪跳。
          className={`${push === 0 ? 'question-pin ' : ''}pointer-events-auto mt-2 max-w-[80%] truncate rounded-full border border-line bg-bg-active px-4 py-1.5 text-left text-[12.5px] text-ink-soft shadow-md transition-colors hover:text-ink`}
        >
          {pinned.text}
        </button>
      </div>
    </div>
  );
}

export default memo(QuestionPin);
