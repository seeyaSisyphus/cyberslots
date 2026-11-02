/**
 * QuestionPin — 滚动时把「当前提问」钉在消息区顶部（截图同款交互）：
 * 当某条提问气泡完全滚出视口上缘后，顶部浮出一颗右对齐的提问胶囊
 * （与用户气泡同色系，单行摘要），点击平滑回跳到该提问；下一条提问
 * 滚近顶缘时按 sticky 分组头手感把胶囊顶出去，越过顶缘后接棒换字，
 * 两者永不重叠。纯只读浮层——不改消息流布局与数据，
 * offsetTop 测量方式与 TurnRail 一致（scroller 为 relative 定位父）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isPinnableQuestion } from '@shared/questionPin';
import type { UnifiedMessage } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { CHAT_CONTENT_COLUMN, CHAT_SCROLL_OVERLAY_GUTTER } from './chatColumnLayout';

export default function QuestionPin({
  sessionId,
  scrollRef,
  onBeforeJump,
}: {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  /** 跳转前回调：置粘性打断，防止落点被在途推流（drip + ResizeObserver）拽回底部。 */
  onBeforeJump?: () => void;
}): JSX.Element | null {
  const t = useT();
  const messages = useChatStore((s) => s.ui[sessionId]?.messages);
  const [pinned, setPinned] = useState<{ id: string; text: string } | null>(null);
  // 下一条提问逼近顶缘时把胶囊往上推出去的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  // 滚动条占宽 — 浮层盖在含滚动条的全宽上，而消息列在客户区内居中；
  // 右缘扣掉它才能和气泡同轴。
  const [sbw, setSbw] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);

  // 判据（含「纯图片提问也算一问」「赛马结果不算提问」）唯一真源是 @shared/questionPin；
  // 此前本端只按 kind 过滤，会钉住空文本提问（摘要空白）与赛马结果消息（跳错位置）。
  const userMsgs = useMemo(
    () =>
      (messages ?? []).filter(
        (m): m is Extract<UnifiedMessage, { kind: 'user' }> => isPinnableQuestion(m),
      ),
    [messages],
  );

  // 当前钉住的提问 = 底缘已越过视口上缘的最后一条 user 消息；
  // 同时盯住下一条提问：它的顶缘进入胶囊区域时计算上推位移，避免重叠。
  const update = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const line = scroller.scrollTop + 8;
    let cur: { id: string; text: string } | null = null;
    let nextTop: number | undefined; // 下一条提问顶缘相对视口的 y
    for (const m of userMsgs) {
      const node = scroller.querySelector(`[data-msg-id="${m.id}"]`);
      if (!(node instanceof HTMLElement)) continue;
      if (node.offsetTop + node.offsetHeight < line) {
        const label = m.text.replace(/\s+/g, ' ').trim();
        cur = { id: m.id, text: label || t('pinnedQuestionImage') };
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

  // 滚动（rAF 节流）+ 内容高度变化（流式/折叠）都重算钉住状态。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    const run = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => updateRef.current());
    };
    run();
    scroller.addEventListener('scroll', run, { passive: true });
    const content = scroller.firstElementChild;
    const ro = new ResizeObserver(run);
    if (content) ro.observe(content);
    return () => {
      scroller.removeEventListener('scroll', run);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [scrollRef]);

  // 消息增删（新提问/回退截断）立即重算，不等下一次滚动。
  useEffect(() => {
    updateRef.current();
  }, [userMsgs]);

  if (!pinned) return null;

  const jump = (): void => {
    const scroller = scrollRef.current;
    const node = scroller?.querySelector(`[data-msg-id="${pinned.id}"]`);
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
