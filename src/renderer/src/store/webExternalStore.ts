/**
 * webExternalStore — 「打开外部应用？」自绘确认闸。
 *
 * 主进程拦截 openExternal 权限请求（页面尝试拉起 zoommtg:// 等外部协议）后
 * 推送 webExternalOpenAsk → 本 store 挂起 pending，WebExternalOpenDialog
 * （App 根部挂载）展示「打开 / 本对话一律打开 / 拒绝 / 本对话一律拒绝」，
 * 答复经 webExternalOpenAnswer 回主进程兑现权限回调。「一律」按 本对话×协议
 * 记忆在主进程 WebGroup 上（纯内存），渲染层不持有。
 * 主进程了结（答复/顶替/TTL/组销毁）会推 null 收弹窗。
 *
 * 独立成 store 的原因同 webPasswordStore：App 根部对话框与 WebBrowserPanel
 * 都要消费，避免与 chatStore 产生循环依赖。
 */

import { create } from 'zustand';

import type { WebExternalOpenAsk, WebExternalOpenDecision } from '@shared/webBrowser';

interface WebExternalStore {
  pending: WebExternalOpenAsk | null;
  /** 答复（打开/拒绝/本对话一律×）：清 pending 并回主进程。 */
  answer(decision: WebExternalOpenDecision): void;
  /** chatStore.init 订阅主进程推送时设入（null = 主进程已了结，收弹窗）。 */
  setPending(ask: WebExternalOpenAsk | null): void;
}

export const useWebExternalStore = create<WebExternalStore>((set, get) => ({
  pending: null,
  answer(decision) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    void window.cyberslots.webExternalOpenAnswer(p.requestId, decision).catch(() => undefined);
  },
  setPending(ask) {
    set({ pending: ask });
  },
}));
