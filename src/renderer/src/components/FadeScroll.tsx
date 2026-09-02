import type { ReactNode } from 'react';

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
  children,
}: {
  axis?: EdgeFadeAxis;
  from?: keyof typeof FROM_CLASS;
  className?: string;
  scrollClassName?: string;
  children: ReactNode;
}): JSX.Element {
  const fade = useEdgeFade<HTMLDivElement>(axis);
  return (
    <div className={`relative min-h-0 min-w-0 ${className}`}>
      <div ref={fade.ref} className={`min-h-0 min-w-0 overflow-auto ${scrollClassName}`}>
        {children}
      </div>
      <EdgeFade axis={axis} from={from} start={fade.start} end={fade.end} />
    </div>
  );
}
