import { useLayoutEffect, useEffect, useRef, useState } from 'react';

import { MOTION_MODAL, MOTION_OVERLAY, resolveMotionMs, type MotionDuration } from '../lib/motionTokens';

/**
 * 全屏覆盖层 / 模态弹窗的开合动画状态机。
 *
 * open 变 true：立即渲染并播放进场动画（entering  visible）；
 * open 变 false：保持渲染播放离场动画（leaving），播完后才卸载。
 *
 * 返回值：
 * - mounted：控制是否渲染（open 或 leaving 期间均为 true）
 * - stage：'entering' | 'visible' | 'leaving'，供调用方选择 CSS 类
 *
 * duration 可传显式毫秒，也可传 motion token（默认 `MOTION_OVERLAY`）：
 * token 模式从 CSS `--motion-*` 实时读取，CSS 变量被主题/动效包覆盖时，
 * JS 的阶段切换定时器与动画保持同拍。
 *
 * 用法示例（全屏覆盖层）：
 * ```tsx
 * const { mounted, stage } = useOverlayTransition(open);
 * if (!mounted) return null;
 * return <div className={` ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
 * ```
 *
 * 用法示例（模态弹窗）：
 * ```tsx
 * const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
 * if (!mounted) return null;
 * // 背景遮罩
 * <div className={stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}>
 *   // 弹窗本体
 *   <div className={stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}>
 * ```
 */

/** 全屏覆盖层进/出场默认时长（ms） 与 index.css overlay-slide-in/out 同步。 */
export const OVERLAY_DURATION = 280;

/** 模态弹窗进/出场默认时长（ms） 与 index.css modal-scale-in/out 同步。 */
export const MODAL_DURATION = 200;

export type TransitionStage = 'entering' | 'visible' | 'leaving';

export interface OverlayTransitionState {
  mounted: boolean;
  stage: TransitionStage;
}

export function useOverlayTransition(
  open: boolean,
  duration: MotionDuration = MOTION_OVERLAY,
): OverlayTransitionState {
  // 首次渲染：open=true 表示组件随 open 初始化，直接进入 visible；
  // open=false 表示关闭态，stage='visible' 但 mounted=false 不渲染。
  const [stage, setStage] = useState<TransitionStage>('visible');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const prevOpen = useRef(open);
  const ms = resolveMotionMs(duration, duration === MOTION_MODAL ? MODAL_DURATION : OVERLAY_DURATION);

  // 用 useLayoutEffect（而非 useEffect）：stage 的翻转必须与 open 同帧，
  // 否则 openfalse 时 mounted(=open||stage==='leaving') 会先变 false
  // 卸载覆盖层（硬切一帧），effect 再置 stage='leaving' 重新挂载闪一下
  // 且离场动画没播。layout effect 绘制前同步跑，二次渲染合并进同一帧。
  useLayoutEffect(() => {
    if (open && !prevOpen.current) {
      // 关  开：进场动画
      clearTimeout(timer.current);
      setStage('entering');
      timer.current = setTimeout(() => setStage('visible'), ms);
    } else if (!open && prevOpen.current) {
      // 开  关：离场动画，播完后 stage 回 visible（mounted 由 open 决定卸载）
      clearTimeout(timer.current);
      setStage('leaving');
      timer.current = setTimeout(() => setStage('visible'), ms);
    }
    prevOpen.current = open;
  }, [open, ms]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const mounted = open || stage === 'leaving';
  return { mounted, stage: open ? stage : (stage === 'leaving' ? 'leaving' : 'visible') };
}