/**
 * webPermissionStore — 网页权限统一自绘确认闸。
 *
 * 主进程拦截网页权限请求（geolocation/notifications/media/pointerLock/fullscreen/
 * openExternal 及未来未知类型）后推送 webPermissionAsk → 本 store 挂起 pending，
 * WebPermissionDialog（App 根部挂载）按权限类型展示「允许 / 本对话一律允许 /
 * 拒绝 / 本对话一律拒绝」，答复经 webPermissionAnswer 回主进程兑现权限回调。
 * 「一律」按 本对话×权限类型（openExternal 为 本对话×协议）记忆在主进程
 * WebGroup 上（纯内存），渲染层不持有。主进程了结（答复/顶替/TTL/组销毁）会推
 * null 收弹窗。
 *
 * 独立成 store 的原因同 webPasswordStore：App 根部对话框与 WebBrowserPanel
 * 都要消费，避免与 chatStore 产生循环依赖。
 */

import { create } from 'zustand';

import type { WebPermissionAsk, WebPermissionDecision } from '@shared/webBrowser';

interface WebPermissionStore {
  pending: WebPermissionAsk | null;
  /** 答复（允许/拒绝/本对话一律×）：清 pending 并回主进程。 */
  answer(decision: WebPermissionDecision): void;
  /** chatStore.init 订阅主进程推送时设入（null = 主进程已了结，收弹窗）。 */
  setPending(ask: WebPermissionAsk | null): void;
}

export const useWebPermissionStore = create<WebPermissionStore>((set, get) => ({
  pending: null,
  answer(decision) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    void window.cyberslots.webPermissionAnswer(p.requestId, decision).catch(() => undefined);
  },
  setPending(ask) {
    set({ pending: ask });
  },
}));
