/**
 * SidebarOverlayContext — 折叠态悬停浮出侧栏（`<Sidebar overlay />`）的共享宿主上下文。
 *
 * 解决两个耦合问题：
 * 1. 层叠顺序：浮出侧栏本身处于 `z-30`，而其内部弹层（GearMenu / EnginePick /
 *    DotMenu / SessionRow 右键遮罩）按常驻侧栏口径以 `z-20 / z-10` portal 到
 *    `document.body`，导致弹层与遮罩被浮出侧栏盖在下面完全看不见；
 * 2. 悬停收起竞态：`PopoverSurface` / 可交互 `Tip` 均 portal 到 `document.body`，
 *    浮出容器外移入菜单或遮罩挂载瞬间会触发 `onMouseLeave`，250ms 后侧栏滑走并把
 *    锚定弹层一并拖出屏外。通过引用计数锁在弹层存续期间保活 `peek`。
 */

import { createContext, useContext, useLayoutEffect, useRef } from 'react';

export interface SidebarOverlayApi {
  /** 覆盖态侧栏容器在根层叠上下文中的 z-index（当前为 30）。 */
  readonly hostZ: number;
  /** 申请锁住侧栏悬停预览态，返回幂等释放回调。 */
  acquirePeekLock: () => () => void;
}

export const SidebarOverlayContext = createContext<SidebarOverlayApi | null>(null);

/** 读取覆盖态侧栏宿主上下文；常规侧栏或侧栏外为 null。 */
export function useSidebarOverlay(): SidebarOverlayApi | null {
  return useContext(SidebarOverlayContext);
}

/**
 * 在 `active` 为 true 期间持有覆盖态侧栏 peek 锁；
 * 非覆盖态侧栏子树内为空操作。使用 `useLayoutEffect` 保证首帧同步上锁。
 */
export function useSidebarPeekLock(active: boolean): void {
  const overlay = useSidebarOverlay();
  const releaseRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (!active || !overlay) {
      releaseRef.current?.();
      releaseRef.current = null;
      return;
    }
    const release = overlay.acquirePeekLock();
    releaseRef.current = release;
    return () => {
      release();
      if (releaseRef.current === release) releaseRef.current = null;
    };
  }, [active, overlay]);
}
