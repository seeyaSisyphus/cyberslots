/**
 * RowIconSlot — 单行左侧对齐图标插槽（跨端唯一实现）。
 *
 * 14px 定宽定高 + 居中：让 13px 图标、12px/13px/14px spinner 与 3px 竖刻度
 * 在同一垂线上对齐。桌面 `MessageItem.tsx` 与移动 `TurnParts.tsx` 的旧定义逐字
 * 同构，现由本文件唯一持有；两端只在旧位置保留
 * `export { RowIconSlot } from './RowIconSlot'` 维持公开面，60 处调用零 churn。
 */

import type { CSSProperties, ReactNode } from 'react';

/** 单行左侧对齐图标插槽（14px 定宽定高 + 居中对齐，让 13px 图标、12px/14px spinner 与 3px 竖刻度在同一垂线上中心对齐）。 */
export function RowIconSlot({
  children,
  className = '',
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}): JSX.Element {
  return (
    <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center ${className}`} style={style}>
      {children}
    </span>
  );
}
