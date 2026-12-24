/**
 * airspaceStore — 桌面浮层「airspace」登记单一真源（airspace 统一契约）。
 *
 * 背景：dock「网页」tab 的真实页面是主进程 WebContentsView，恒在所有 HTML 之上。
 * 任何会伸进该区域的浮层（全屏模态、锚定菜单、整页视图）都必须先让原生 view
 * 归零隐藏，否则浮层被盖住、看不到也点不到。历史上这条隐藏链是 WebBrowserPanel
 * 里逐信号手写的 12 项 OR（settingsOpen/sendGateOpen/menuShown/...），每新增一个
 * 浮层就要回去改一次面板——漏一处就是「弹窗被网页盖住」。
 *
 * 本 store 把「谁需要让位」收敛为引用计数：
 * - overlay：全屏模态/灯箱（OverlaySurface window 模式自动登记），会渲染右下角
 *   「网页已暂时隐藏」提示；
 * - popover：锚定菜单，只在自身矩形与 dock 占位真实相交时登记（PopoverSurface）；
 * - view：整页视图/设置页（SettingsView 等），不渲染提示。
 *
 * 任一 reason 存在 → useAirspaceHidden() 为真。引用计数天然支持嵌套：
 * 两个浮层叠开时卸载其中一个不会提前放行。
 *
 * **严禁**用 WebViewState.visible 做判据：隐藏 view 会把 visible 置 false，
 * 形成「隐藏 → 判无 dock → 改挂载目标 → 再隐藏」的反馈环。useNativeDockPresent
 * 只读 activeSessionId / rightPanels / activeTab / webViews.status / popped。
 */

import { useLayoutEffect } from 'react';
import { create } from 'zustand';

import { useChatStore } from './chatStore';
import { useRaceStore } from './raceStore';

export type AirspaceKind = 'overlay' | 'popover' | 'view';

export interface AirspaceReason {
  id: string;
  kind: AirspaceKind;
  /** 稳定、可读的来源标识，用于审计/日志，例如 'view.settings'。 */
  source: string;
}

interface AirspaceState {
  /** id → reason。每次变更都换新 Map，保证 zustand 选择器重跑。 */
  reasons: ReadonlyMap<string, AirspaceReason>;
  register(reason: { kind: AirspaceKind; source: string }): () => void;
  /** 仅测试/HMR 用。生产组件通过 effect cleanup 注销。 */
  clear(): void;
}

let counter = 0;

export const useAirspaceStore = create<AirspaceState>((set) => ({
  reasons: new Map(),
  register({ kind, source }) {
    const id = `air-${++counter}`;
    set((s) => {
      const next = new Map(s.reasons);
      next.set(id, { id, kind, source });
      return { reasons: next };
    });
    let released = false;
    return () => {
      // 幂等：重复注销（StrictMode 双跑 / 调用方兜底）不得误删别人的 reason。
      if (released) return;
      released = true;
      if (!useAirspaceStore.getState().reasons.has(id)) return;
      set((s) => {
        const next = new Map(s.reasons);
        next.delete(id);
        return { reasons: next };
      });
    };
  },
  clear() {
    set({ reasons: new Map() });
  },
}));

/** 引用计数：任一 reason（overlay | popover | view）存在即为真。 */
export function useAirspaceHidden(): boolean {
  return useAirspaceStore((s) => s.reasons.size > 0);
}

/** 任一 overlay 类 reason 存在（提示/诊断用；隐藏判据本身走 useAirspaceHidden）。 */
export function useAirspaceOverlayActive(): boolean {
  return useAirspaceStore((s) => {
    for (const reason of s.reasons.values()) {
      if (reason.kind === 'overlay') return true;
    }
    return false;
  });
}

/**
 * 在 `active` 为真期间登记一条 reason；false/卸载时注销。
 *
 * 用 useLayoutEffect（而非 useEffect）：浮层必须在浏览器绘制前就让原生 view
 * 进入隐藏流程，否则第一帧浮层会被 WebContentsView 盖住。
 */
export function useAirspaceLayer(active: boolean, kind: AirspaceKind, source: string): void {
  useLayoutEffect(() => {
    if (!active) return;
    const unregister = useAirspaceStore.getState().register({ kind, source });
    return unregister;
  }, [active, kind, source]);
}

/**
 * 原生 dock 网页是否真的在屏幕上（决定窗口态浮层是否渲染「网页已隐藏」提示）。
 *
 * 刻意不读 WebViewState.visible：隐藏 view 会把 visible 置 false，用它会让
 * 「已隐藏」反过来否定 dock 存在，形成反馈环。crashed/unresponsive/error 三种
 * 状态由 HTML 占位顶替、主进程 bounds 归零，原生 view 确实不在屏上，故排除。
 */
export function useNativeDockPresent(): boolean {
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  return useChatStore((s) => {
    if (activeRaceId || s.shellView !== null) return false;
    const id = s.activeSessionId;
    if (!id) return false;
    const panel = s.rightPanels[id];
    if (!panel?.open || panel.activeTab !== 'web') return false;
    const view = s.webViews[id];
    if (!view || view.popped) return false;
    return (
      view.status !== 'off' &&
      view.status !== 'crashed' &&
      view.status !== 'unresponsive' &&
      view.status !== 'error'
    );
  });
}
