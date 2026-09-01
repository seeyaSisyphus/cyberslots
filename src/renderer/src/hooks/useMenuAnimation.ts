import { useLayoutEffect, useEffect, useRef, useState } from 'react';

import { MOTION_MENU, resolveMotionMs, type MotionDuration } from '../lib/motionTokens';

/** 弹出层开合动画默认时长（ms） 与 index.css 的 pop-in / pop-out 同步。 */
export const MENU_SWAP_MS = 160;

/**
 * useMenuAnimation  弹出层（下拉菜单/浮层）的开合动画状态机。
 * open 变 true：立即上屏并播放 pop-in；open 变 false：保留渲染播放 pop-out
 * （离场动画），播完才卸载  收起与弹出都有过渡，而不是一把硬切。
 * 返回 menuOpen 门控是否渲染，leaving 标记当前正在播离场动画（给调用方挂
 * pointer-events-none / overlay-out）。
 *
 * duration 可传显式毫秒；默认从 CSS `--motion-menu` 实时读取，因此 CSS
 * token 被主题/动效包覆盖时，JS 的卸载定时器与动画保持同拍。
 */
export function useMenuAnimation(
  open: boolean,
  duration: MotionDuration = MOTION_MENU,
): { menuOpen: boolean; leaving: boolean } {
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const prevOpen = useRef(open);
  const ms = resolveMotionMs(duration, MENU_SWAP_MS);
  // 用 useLayoutEffect（而非 useEffect）：leaving 的翻转必须与 open 的
  // 翻转同帧完成，否则 openfalse 时 menuOpen(=open||leaving) 会先变成
  // false 卸载浮层（硬切一帧），effect 再置 leaving=true 重新挂载
  // 表现为浮层闪一下、且离场动画根本没播。layout effect 在绘制前同步
  // 跑，二次渲染合并进同一帧，闪烁与硬切一并消除。
  useLayoutEffect(() => {
    if (open) {
      if (timer.current) clearTimeout(timer.current);
      setLeaving(false);
    } else if (prevOpen.current) {
      // 由开转关：留场播离场动画，播完再卸。
      if (timer.current) clearTimeout(timer.current);
      setLeaving(true);
      timer.current = setTimeout(() => setLeaving(false), ms);
    }
    prevOpen.current = open;
  }, [open, ms]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return { menuOpen: open || leaving, leaving };
}