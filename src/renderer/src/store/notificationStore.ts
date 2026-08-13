/**
 * Notification store — renderer-side app notification center slice.
 * Runs the single `onNotificationCenter` subscription; the main process
 * pushes the full list on every change (record / mark read / clear), so the
 * list here is always authoritative.
 *
 * `banner` — 最近一条「窗口聚焦期产生」的新通知：主进程那片在聚焦时不弹
 * OS toast，改由渲染层直接浮出气泡（几秒后自动消失），不打扰又不丢。
 */

import { create } from 'zustand';

import type { NotificationCenterItem } from '@shared/types';

interface NotificationState {
  items: NotificationCenterItem[];
  /** 待读角标数（所有未读条目，含聚焦期产生的 —— 气泡提示过的也保留可追溯）。 */
  unread: number;
  /** 聚焦期新通知浮出气泡（null = 无）。 */
  banner: NotificationCenterItem | null;
  init(): Promise<void>;
  dismissBanner(): void;
  markRead(id: string): Promise<void>;
  markAllRead(): Promise<void>;
  clearRead(): Promise<void>;
}

export function unreadOf(items: NotificationCenterItem[]): number {
  return items.reduce((acc, it) => acc + (it.read ? 0 : 1), 0);
}

let unsubscribe: (() => void) | undefined;
/** 已见过的 id（初始化拉取过的 + 历史推送的），用于识别「新增」是否聚焦期产生。 */
let seenIds = new Set<string>();

export const useNotificationStore = create<NotificationState>((set) => ({
  items: [],
  unread: 0,
  banner: null,

  async init() {
    const items = await window.cyberslots.notificationList();
    seenIds = new Set(items.map((it) => it.id));
    set({ items, unread: unreadOf(items), banner: null });
    unsubscribe?.();
    unsubscribe = window.cyberslots.onNotificationCenter((next) => {
      const freshFocused = next.find((it) => it.focusedAtCreate && !seenIds.has(it.id));
      seenIds = new Set(next.map((it) => it.id));
      set({ items: next, unread: unreadOf(next), ...(freshFocused ? { banner: freshFocused } : {}) });
    });
  },

  dismissBanner() {
    set({ banner: null });
  },

  async markRead(id) {
    const items = await window.cyberslots.notificationMarkRead(id);
    set({ items, unread: unreadOf(items) });
  },

  async markAllRead() {
    const items = await window.cyberslots.notificationMarkAllRead();
    set({ items, unread: unreadOf(items) });
  },

  async clearRead() {
    const items = await window.cyberslots.notificationClearRead();
    set({ items, unread: unreadOf(items) });
  },
}));
