/**
 * useLayerTransition — layer 宿主的开合过渡（useOverlayTransition 的补丁层）。
 *
 * `useOverlayTransition` 在 open=false 的首个 render 里 `mounted` 已经变 false：
 * 宿主的 `if (!mounted) return null` 会先把 `LayerSurface` 整体卸载，离场 cleanup
 * 释放 activeCount / airspace reason / surface 台账；随后 layout effect 才把
 * stage 翻成 'leaving' 重新挂载并分配新 seq。这会造成：
 * - 原生 WebContentsView 闪回一帧；
 * - ChatView 顶栏 pointer-events 短暂恢复；
 * - 离场层拿到更大 seq，可能压住原本在它上面的层。
 *
 * 这里不改各宿主的 `!mounted` gating（它们都按「mounted=DOM 存活」写），
 * 而是把「上一拍是打开的」并进 mounted：关闭首帧继续渲染，timer 结束后
 * 自然卸载。active 仍由宿主传 `open`，所以 Esc 在关闭瞬间立即出栈。
 *
 * 只给挂 `LayerSurface` 的宿主使用；普通 overlay 继续用 useOverlayTransition。
 */

import { useLayoutEffect, useRef } from 'react';

import {
  useOverlayTransition,
  type OverlayTransitionState,
} from '../hooks/useOverlayTransition';
import type { MotionDuration } from '../lib/motionTokens';

export function useLayerTransition(
  open: boolean,
  duration?: MotionDuration,
): OverlayTransitionState {
  const transition = useOverlayTransition(open, duration);
  const prevOpen = useRef(open);
  // 本 render 的 prevOpen 仍是上一拍的值：关闭首帧因此得到 wasOpen=true。
  const wasOpen = prevOpen.current;

  useLayoutEffect(() => {
    prevOpen.current = open;
  }, [open]);

  return {
    mounted: transition.mounted || wasOpen,
    stage: transition.stage,
  };
}
