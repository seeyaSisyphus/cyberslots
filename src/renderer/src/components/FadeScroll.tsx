import { useCallback, type ReactNode } from 'react';

import { useEdgeFade, type EdgeFadeAxis } from '../hooks/useEdgeFade';

const FADE_CLASS = 'pointer-events-none absolute z-10';

const EDGE_CLASS: Record<EdgeFadeAxis, { start: string; end: string }> = {
  y: {
    start: 'inset-x-0 top-0 h-7 bg-gradient-to-b',
    end: 'inset-x-0 bottom-0 h-7 bg-gradient-to-t',
  },
  x: {
    start: 'inset-y-1 left-0 w-4 bg-gradient-to-r',
    end: 'inset-y-1 right-0 w-4 bg-gradient-to-l',
  },
};

const FROM_CLASS = {
  canvas: 'from-bg-canvas',
  panel: 'from-bg-panel',
  main: 'from-bg',
} as const;

/**
 * EdgeFade — 覆盖式渐变遮罩（非 mask-image）。背景色与滚动容器的宿主
 * 一致，深浅主题自动跟随。pointer-events-none 不挡内容点击。
 */
export function EdgeFade({
  axis = 'y',
  from = 'canvas',
  start,
  end,
}: {
  axis?: EdgeFadeAxis;
  from?: keyof typeof FROM_CLASS;
  start: boolean;
  end: boolean;
}): JSX.Element {
  const fromClass = FROM_CLASS[from];
  return (
    <>
      {start && <div className={`${FADE_CLASS} ${EDGE_CLASS[axis].start} ${fromClass} to-transparent`} />}
      {end && <div className={`${FADE_CLASS} ${EDGE_CLASS[axis].end} ${fromClass} to-transparent`} />}
    </>
  );
}

/**
 * FadeScroll — 自带边缘渐隐的滚动容器。内部滚动元素挂 ref 并由
 * useEdgeFade 跟踪，两端按需叠渐变遮罩。适合新滚动容器直接接入；
 * 已有复杂 absolute 布局（Sidebar 会话列表）可单独组合 useEdgeFade + EdgeFade。
 */
export default function FadeScroll({
  axis = 'y',
  from = 'canvas',
  className = '',
  scrollClassName = '',
  scrollRef,
  onScroll,
  children,
}: {
  axis?: EdgeFadeAxis;
  from?: keyof typeof FROM_CLASS;
  className?: string;
  scrollClassName?: string;
  /**
   * 可选：把内部滚动容器暴露给调用方。用途是 soft keep-alive —— 调用方在
   * 滚动时实时记 `scrollTop`、重挂后按 ref 恢复（见 `SettingsView`）。
   */
  scrollRef?: React.MutableRefObject<HTMLDivElement | null>;
  /** 可选：滚动回调。与内部 `useEdgeFade` 的原生 scroll 监听并行，互不干扰。 */
  onScroll?: React.UIEventHandler<HTMLDivElement>;
  children: ReactNode;
}): JSX.Element {
  const fade = useEdgeFade<HTMLDivElement>(axis);
  // 合并回调 ref：内部渐隐要 `fade.ref`，调用方另要 `scrollRef`，两者都不能丢。
  // useCallback 保持身份稳定 —— 否则每次渲染都会 detach/attach 一次（React 会
  // 先以 null 调旧 ref 再以元素调新 ref）。
  const setScroller = useCallback(
    (el: HTMLDivElement | null) => {
      fade.ref.current = el;
      if (scrollRef) scrollRef.current = el;
    },
    [fade.ref, scrollRef],
  );
  return (
    <div className={`relative min-h-0 min-w-0 ${className}`}>
      <div ref={setScroller} onScroll={onScroll} className={`min-h-0 min-w-0 overflow-auto ${scrollClassName}`}>
        {children}
      </div>
      <EdgeFade axis={axis} from={from} start={fade.start} end={fade.end} />
    </div>
  );
}
