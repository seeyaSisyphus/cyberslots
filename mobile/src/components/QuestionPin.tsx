/**
 * QuestionPin — 移动端吸顶提问胶囊：
 * 当某条提问气泡完全滚出视口顶边缘后，顶部浮出一颗居中提问胶囊
 * （高通透毛玻璃、单行截断），点击胶囊只上报目标 id，滚动定位由 SessionPage 的定位事务统一负责；
 * 下一条提问滚近顶边缘时按 sticky 分组头手感把胶囊向上顶出，越过
 * 顶边缘后接棒换字，两者无缝衔接。
 * 纯只读浮动层 —— 不改消息流布局与数据。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteMessage } from '../rpc/protocol';
import { isPinnableQuestion } from '@shared/questionPin';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';

export interface QuestionPinProps {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  messages: RemoteMessage[];
  hidden?: boolean;
  /** 定位事务飞行中（SessionPage 下发的一次性展示态）。**只读展示开关**：
   *  true 期间不播入场动画、冻结上推位移，避免定位过程中胶囊因目标切换重挂重播
   *  造成的闪动。不写 scrollTop、不接管事务，也不影响上报的目标 id。 */
  jumping?: boolean;
  onJump: (msgId: string) => void;
}

export function QuestionPin({
  sessionId,
  scrollRef,
  messages,
  hidden,
  jumping,
  onJump,
}: QuestionPinProps): JSX.Element | null {
  const t = useT();
  const [pinned, setPinned] = useState<{ id: string; text: string } | null>(null);
  // 下一条提问逼近顶边缘时把胶囊向上推出的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);

  // 判据唯一真源 @shared/questionPin（含「纯图片提问也算一问」「赛马结果不算提问」）；
  // 类型收窄留在本端（两端消息类型不同）。
  const userMsgs = useMemo(
    () =>
      (messages ?? []).filter(
        (m): m is Extract<RemoteMessage, { kind: 'user' }> => isPinnableQuestion(m),
      ),
    [messages],
  );

  // 当前钉住的提问 = 底缘已越过视口顶边缘的最后一条 user 消息；
  // 同时盯住下一条提问：它的顶缘进入胶囊区域时计算上推位移，避免重叠。
  const update = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || hidden) {
      setPinned(null);
      setPush(0);
      return;
    }
    const line = scroller.scrollTop + 4;
    let cur: { id: string; text: string } | null = null;
    let nextTop: number | undefined; // 下一条提问顶缘相对视口的 y (px)

    for (const m of userMsgs) {
      const node = scroller.querySelector(`[data-msg-id="${m.id}"]`);
      if (!(node instanceof HTMLElement)) continue;
      if (node.offsetTop + node.offsetHeight < line) {
        const label = (typeof m.text === 'string' ? m.text : '').replace(/\s+/g, ' ').trim();
        cur = { id: m.id, text: label || t('pinnedQuestionImage') };
      } else {
        nextTop = node.offsetTop - scroller.scrollTop;
        break;
      }
    }

    setPinned((prev) => (prev?.id === cur?.id && prev?.text === cur?.text ? prev : cur));
    const pinH = pinRef.current?.offsetHeight ?? 30;
    // 胶囊占据顶部 8px(pt-2) + 自身高度；下一条提问顶缘侵入该区域（含 6px 间隙）时按侵入量上推
    setPush(cur && nextTop != null ? Math.min(0, nextTop - (8 + pinH + 6)) : 0);
  }, [userMsgs, scrollRef, hidden, t]);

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
    // 滚动驱动：scroll 不冒泡，但在容器自身直接监听即可拿到每次滚动；passive 不阻塞惯性滚动。
    scroller.addEventListener('scroll', run, { passive: true });
    const content = scroller.firstElementChild;
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && content) {
      ro = new ResizeObserver(run);
      ro.observe(content);
    }
    return () => {
      scroller.removeEventListener('scroll', run);
      ro?.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [scrollRef, sessionId]);

  // 消息增删或隐藏状态翻转时立即重算
  useEffect(() => {
    updateRef.current();
  }, [userMsgs, hidden]);

  const jump = useCallback((): void => {
    if (!pinned) return;
    haptics.impact('light');
    onJump(pinned.id);
  }, [pinned, onJump]);

  // 飞行期冻结上推位移：进入 jumping 那一刻的取值，飞行期间不再随阈值抖动。
  // pinned 与目标 push 照常持续计算（下一段 effect 保证不陈旧），只是**不显示**中间态；
  // 释放后 shownPush 立刻回到最新 push（一次更新到位），ref 同步跟上供下次冻结取用。
  const frozenPushRef = useRef(0);
  useEffect(() => {
    if (!jumping) frozenPushRef.current = push;
  }, [jumping, push]);
  const shownPush = jumping ? frozenPushRef.current : push;

  if (!pinned || hidden) return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-end overflow-hidden pt-2 px-4">
      <div
        className="flex max-w-full justify-end"
        style={shownPush ? { transform: `translateY(${Math.round(shownPush)}px)` } : undefined}
      >
        <button
          key={pinned.id}
          ref={pinRef}
          type="button"
          onClick={jump}
          aria-label={t('pinnedQuestionJump')}
          title={t('pinnedQuestionJump')}
          // 飞行期不走入场动画路径：`key={pinned.id}` 会随目标切换重挂并重播
          // question-pin-in（胶囊自己在闪，与滚动无关的第二个闪动源）。
          className={`${!jumping && shownPush === 0 ? 'question-pin ' : ''}pointer-events-auto max-w-[80vw] truncate rounded-full px-3.5 py-1.5 text-left text-[12px] shadow-sm transition active:scale-95`}
          style={{
            background: 'color-mix(in srgb, var(--bg-hover) 90%, transparent)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            color: 'var(--ink-soft)',
          }}
        >
          {pinned.text}
        </button>
      </div>
    </div>
  );
}
