/**
 * overlayHostStore — 会话列（ChatView 中间列）DOM 宿主登记。
 *
 * 背景（airspace）：dock「网页」tab 的真实页面是主进程 WebContentsView，
 * 恒在所有 HTML 之上——任何 fixed 全屏浮层伸进 dock 区都会被原生 view 盖住。
 * 把浮层 portal 进会话列（absolute inset-0）即可物理上不与其重叠：
 * dock/网页保持可见可交互，浮层只在会话列内居中与遮罩。
 *
 * ChatView 挂载时登记中间列元素、卸载时清空；无宿主（总控台/看板视图、
 * 测试环境）时 ColumnOverlay 退化为原来的 fixed 全屏——那些场景 dock
 * 未挂载、原生 view 已归零，不存在遮挡。
 */

import { create } from 'zustand';

interface OverlayHostStore {
  el: HTMLElement | null;
  activeCount: number;
  setHost(el: HTMLElement | null): void;
  incrementOverlay(): void;
  decrementOverlay(): void;
}

export const useOverlayHostStore = create<OverlayHostStore>((set) => ({
  el: null,
  activeCount: 0,
  setHost(el) {
    set({ el });
  },
  incrementOverlay() {
    set((s) => ({ activeCount: s.activeCount + 1 }));
  },
  decrementOverlay() {
    set((s) => ({ activeCount: Math.max(0, s.activeCount - 1) }));
  },
}));
