import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * CollapsibleGroup — 侧栏分组折叠/展开动画容器。
 * 利用 CSS grid-template-rows 0fr↔1fr 过渡实现高度平滑动画，
 * 无需固定 max-height，内容高度任意变化均可自适应。
 *
 * expanded=true 时展开（1fr），false 时折叠（0fr + overflow:hidden 隐藏）。
 * 首次渲染 expanded=true 时跳过动画（避免页面加载时全部分组一起滑出）。
 */
export function CollapsibleGroup({
  expanded,
  children,
  className = '',
}: {
  expanded: boolean;
  children: ReactNode;
  className?: string;
}): JSX.Element {
  // 首次渲染如果 expanded=true，跳过入场动画（直接展开态）。
  const initialRef = useRef(true);
  const [skipAnim, setSkipAnim] = useState(expanded);

  useEffect(() => {
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    // 首次切换后开启动画
    setSkipAnim(false);
  }, [expanded]);

  return (
    <div
      className={`group-collapse${expanded ? ' expanded' : ''}${className ? ` ${className}` : ''}`}
      style={skipAnim ? { transition: 'none' } : undefined}
    >
      <div className="group-collapse-inner">
        {children}
      </div>
    </div>
  );
}
