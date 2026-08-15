/**
 * webPasswordStore — 密码管理器「保存密码？」确认闸（V2）。
 *
 * 主进程捕获到页面登录且需要用户决策时推送 webPasswordSaveAsk → 本 store
 * 挂起 pending，WebPasswordSaveDialog（App 根部挂载）展示「保存/永不保存
 * 此站/取消」，答复经 webPasswordSaveAnswer 回主进程落库。
 *
 * 安全红线：pending 只有 origin/username——密码本体只活在主进程挂起槽里，
 * 不进渲染层、不进日志、永不经任何 agent 消息通道。
 *
 * 独立成 store 的原因同 webSendGateStore：App 根部对话框与 WebBrowserPanel
 * （airspace 隐藏链）都要消费，避免与 chatStore 产生循环依赖。
 */

import { create } from 'zustand';

import type { WebPasswordSaveAsk, WebPasswordSaveDecision } from '@shared/webBrowser';

interface WebPasswordStore {
  pending: WebPasswordSaveAsk | null;
  /** 答复（保存/永不保存/取消）：清 pending 并回主进程。 */
  answer(decision: WebPasswordSaveDecision): void;
  /** chatStore.init 订阅主进程推送时设入（新请求顶替旧的——同主进程 pending 语义）。 */
  setPending(ask: WebPasswordSaveAsk | null): void;
}

export const useWebPasswordStore = create<WebPasswordStore>((set, get) => ({
  pending: null,
  answer(decision) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    void window.cyberslots.webPasswordSaveAnswer(p.requestId, decision).catch(() => undefined);
  },
  setPending(ask) {
    set({ pending: ask });
  },
}));
