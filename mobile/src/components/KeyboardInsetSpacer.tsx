/**
 * KeyboardInsetSpacer — 移动端会话页输入区底部的系统输入法避让垫高。
 *
 * 全局根容器（html/body/#root）已锁死 `height:100%; overflow:hidden`（04-133），
 * iOS Safari 不能再靠文档滚动把聚焦输入框带出键盘遮挡区；Android 无论 viewport
 * 交互声明是否生效、innerHeight 是否跟随视觉视口缩小，都由 useKeyboardInset
 * 对比布局视口与可视视口给出剩余遮挡高度。这里用 `useKeyboardInset()` 的结果，
 * 作为根 flex 列末尾的 `shrink-0` 垫高元素，把输入区与消息区一起抬到键盘上方。
 * resizes-content 生效时差值恒 0、零补偿；否则垫高到键盘上方。
 *
 * 方向感知缓动：弹出 ease-out 减速入位、收起 ease-in 加速下落（速查见 index.css
 * 的 .keyboard-inset-in/out）。
 */
import { useLayoutEffect, useRef } from 'react';

import { useKeyboardInset } from '../hooks/useKeyboardInset';

export function KeyboardInsetSpacer(): JSX.Element {
  const inset = useKeyboardInset();
  const prevInsetRef = useRef(0);
  // 用上一帧已提交的 inset 判方向：本次更小 = 收起。ref 在布局阶段落账，
  // 不在渲染期写 ref，StrictMode 双渲染也不会把方向判反。
  const closing = inset < prevInsetRef.current;
  useLayoutEffect(() => {
    prevInsetRef.current = inset;
  }, [inset]);

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none shrink-0 ${closing ? 'keyboard-inset-out' : 'keyboard-inset-in'}`}
      style={{ height: inset }}
    />
  );
}
