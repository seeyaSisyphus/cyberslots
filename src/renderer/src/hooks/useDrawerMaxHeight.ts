/**
 * useDrawerMaxHeight — 底部抽屉（调试抽屉 / 下载抽屉）可用高度的物理上界。
 *
 * 背景（2026-09-23 实测定位「列表滚不到底」）：抽屉高度是 localStorage 偏好
 * （上限 600），而它插在网页面板底部、又在 DockReveal 的 `overflow-clip` 内。
 * flex 先压 flex-1 的网页区（可压到 0），仍放不下的部分被外层**裁掉** —— 抽屉根被切，
 * 内部 `overflow-y-auto` 却仍按抽屉自身高度滚动，落在可视区之外的那段列表永远滚不出来。
 * 真实 Chromium 探针实测：面板 420 高时被裁 312px、面板 688 高时被裁 44px。
 *
 * 收敛：算「面板高 − 固定兄弟行 − 网页区保底」作为上界并夹紧渲染高度，让列表滚动区
 * 整个落在可视范围内。上界只由**不随抽屉高度变化的量**推导，否则会与 flex-1 网页面
 * 形成自我引用的收缩死循环。
 *
 * 两个抽屉共用本 hook（同一份数学，禁止各写一份）。
 */

import { useEffect, useState, type RefObject } from 'react';

/** 抽屉可用高上界推导时留给网页区（flex-1 兄弟）的保底高：抽屉不得把网页挤到不可见。 */
export const DRAWER_MIN_PAGE_H = 120;

export interface SiblingBox {
  /** 兄弟行占位高（px）。 */
  height: number;
  /** 是否为 flex-grow > 0 的自适应兄弟（网页面板占位：会吸收余量，不按固定占用计）。 */
  grow: boolean;
}

/**
 * 纯数学：给定面板高与全部兄弟行，算抽屉可用高度的上界。
 * flex-grow > 0 的兄弟按 DRAWER_MIN_PAGE_H 保底计入（它吸收余量，不能用它的实际高）。
 */
export function computeDrawerMaxHeight(panelH: number, siblings: readonly SiblingBox[]): number {
  let fixed = 0;
  let hasGrower = false;
  for (const s of siblings) {
    if (s.grow) hasGrower = true;
    else fixed += s.height;
  }
  return Math.max(0, Math.round(panelH - fixed - (hasGrower ? DRAWER_MIN_PAGE_H : 0)));
}

/**
 * 量测抽屉可用高上界：观察父级尺寸与兄弟行增减（兄弟变更不改父级尺寸，RO 接不住，
 * 故叠加 MutationObserver 重挂观察列表）。返回 null = 尚未量到（调用方按偏好值渲染）。
 */
export function useDrawerMaxHeight(rootRef: RefObject<HTMLElement | null>): number | null {
  const [maxH, setMaxH] = useState<number | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    const parent = el?.parentElement;
    if (!el || !parent || typeof ResizeObserver !== 'function') return;
    const update = (): void => {
      const panelH = parent.getBoundingClientRect().height;
      // 面板未布局 / 已隐藏时不做夹紧（否则会把抽屉压成 0 高）。
      if (panelH <= 0) return;
      const siblings: SiblingBox[] = Array.from(parent.children)
        .filter((c) => c !== el)
        .map((c) => ({
          height: (c as HTMLElement).offsetHeight,
          grow: getComputedStyle(c).flexGrow !== '0',
        }));
      setMaxH(computeDrawerMaxHeight(panelH, siblings));
    };
    const ro = new ResizeObserver(update);
    const observeAll = (): void => {
      ro.disconnect();
      ro.observe(parent);
      for (const child of Array.from(parent.children)) ro.observe(child);
    };
    update();
    observeAll();
    const mo = new MutationObserver(() => {
      observeAll();
      update();
    });
    mo.observe(parent, { childList: true });
    window.addEventListener('resize', update);
    return () => {
      mo.disconnect();
      window.removeEventListener('resize', update);
      ro.disconnect();
    };
  }, [rootRef]);

  return maxH;
}
