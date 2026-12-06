/**
 * topOverlayStore — 顶部通知位单槽仲裁。
 *
 * 背景：**程序内**的瞬态通知（Toast / 回退进度卡 / 设置生效提示 / 新通知气泡）
 * 与网页通知全部收敛到窗口顶部居中（唯一同时避开右侧 WebContentsView 与底部
 * Composer 的安全区）。但它们各自有独立 store 与生命周期，同刻都渲染会
 * **在 top-12 重叠**。
 *
 * 本 store 提供「同刻只放行一条」的仲裁：各组件在 early return **之前**调用
 * `useTopOverlaySlot(id, active)`（遵守 Hooks 顺序红线，防 React #310），
 * 只有优先级最高的**活跃**者拿到槽位（返回 true）才渲染。
 *
 * 优先级：Toast（用户操作反馈，最短最急）> undo（进行中/失败）> settingEffect
 * （配置生效）> banner（新通知）> webNotify（网页通知）> appUpdate（应用新版本公告卡，
 * 最低：它最不紧急，任何用户正在看的通知都先出）。
 * 低优先级者**排队等待**（不丢弃）：高优先级者退场后它自然拿到槽位。
 *
 * 注：失焦时那个**屏幕右下角**的品牌化小窗是主进程独立窗口（NotifyPopupWindow），
 * 不在此列、也不受本仲裁约束。
 */

import { useEffect } from 'react';
import { create } from 'zustand';

export type TopOverlayId = 'toast' | 'undo' | 'settingEffect' | 'banner' | 'webNotify' | 'appUpdate';

/** 数值越小优先级越高（同刻只有最小的那个活跃者拿到槽位）。 */
export const TOP_OVERLAY_PRIORITY: Record<TopOverlayId, number> = {
  toast: 0,
  undo: 1,
  settingEffect: 2,
  banner: 3,
  webNotify: 4,
  appUpdate: 5,
};

interface TopOverlayState {
  /** 当前处于「活跃」状态（有内容要展示）的 id 集合。 */
  active: Record<TopOverlayId, boolean>;
  setActive(id: TopOverlayId, on: boolean): void;
}

export const useTopOverlayStore = create<TopOverlayState>((set) => ({
  active: { toast: false, undo: false, settingEffect: false, banner: false, webNotify: false, appUpdate: false },
  setActive(id, on) {
    set((s) => (s.active[id] === on ? s : { active: { ...s.active, [id]: on } }));
  },
}));

/** 是否由 id 持有槽位（纯函数：活跃者中优先级最高者）。 */
export function slotHolder(active: Record<TopOverlayId, boolean>): TopOverlayId | null {
  let best: TopOverlayId | null = null;
  let bestP = Infinity;
  for (const id of Object.keys(active) as TopOverlayId[]) {
    if (!active[id]) continue;
    const p = TOP_OVERLAY_PRIORITY[id];
    if (p < bestP) { bestP = p; best = id; }
  }
  return best;
}

/**
 * 组件接入点：声明「我在活跃态」并返回是否持有槽位。
 *
 * @param id 本组件的槽位 id
 * @param active 本组件是否有内容要展示（其自身 store 非空）
 * @returns 是否应渲染（持有槽位）
 */
export function useTopOverlaySlot(id: TopOverlayId, active: boolean): boolean {
  const setActive = useTopOverlayStore((s) => s.setActive);
  const holder = useTopOverlayStore((s) => slotHolder(s.active));

  // 活跃态翻转同步进 store（卸载时清位，避免占槽不放）。
  useEffect(() => {
    setActive(id, active);
    return () => setActive(id, false);
  }, [id, active, setActive]);

  return active && holder === id;
}
