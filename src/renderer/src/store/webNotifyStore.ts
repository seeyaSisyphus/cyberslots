/**
 * webNotifyStore — 网页通知（页面 `new Notification()` 经主世界注入层回传）的
 * 渲染层队列。**独立通道**：不进 `notificationStore`（铃铛列表 / 未读角标 /
 * notifications.json 全不参与）—— 站点通知的噪音量级与任务通知不是一个数量级，
 * 混入会挤掉真实应用通知并污染「源头消费即已读」语义。
 *
 * 队列语义（非单槽）：站点可能连发多条，丢弃会漏消息。容量上限防刷屏。
 */

import { create } from 'zustand';

import type { WebNotifyEvent } from '@shared/webBrowser';

/** 队列容量：超出丢最旧（与通知中心 NOTIFY_CAP 同思路，但小得多 —— 瞬态展示）。 */
export const WEB_NOTIFY_CAP = 3;

export interface WebNotifyItem extends WebNotifyEvent {
  /** 渲染 key（同一 tab 同 tag 的重复通知按 tag 去重）。 */
  id: number;
}

interface WebNotifyState {
  items: WebNotifyItem[];
  push(evt: WebNotifyEvent): void;
  dismiss(id: number): void;
  dismissAll(): void;
}

let seq = 0;

export const useWebNotifyStore = create<WebNotifyState>((set) => ({
  items: [],
  push(evt) {
    set((s) => {
      // 同 tab + 同 tag（非空）视为同一通知的更新：替换旧的，不叠加。
      const dedup = evt.tag
        ? s.items.filter((it) => !(it.tabId === evt.tabId && it.tag === evt.tag))
        : s.items;
      const item: WebNotifyItem = { ...evt, id: ++seq };
      const next = [...dedup, item];
      return { items: next.length > WEB_NOTIFY_CAP ? next.slice(next.length - WEB_NOTIFY_CAP) : next };
    });
  },
  dismiss(id) {
    set((s) => ({ items: s.items.filter((it) => it.id !== id) }));
  },
  dismissAll() {
    set({ items: [] });
  },
}));
