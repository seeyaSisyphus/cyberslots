/**
 * toastStore — 桌面端应用内轻量 Toast / Message 提示状态中心。
 *
 * 适用场景：操作结果、非阻塞警告、找不到文件、剪贴板等瞬态反馈；
 * 替代错误使用 `announceSystem` 往会话历史消息流持久化落盘，也替代
 * 过于沉重的模态确认框 `notifyAction`。
 */

import { create } from 'zustand';

import { isCompactTooSmallMessage } from '@shared/compaction';
import { stripIpcError } from '@shared/ipcError';

export type ToastKind = 'info' | 'warn' | 'error' | 'success' | 'loading';

export interface ToastOptions {
  /** 提示消息正文。 */
  message: string;
  /** 语义类型，默认 'info'。 */
  kind?: ToastKind;
  /** 停留时间（毫秒），默认 3000ms（loading 默认 0）。传 0 或负数表示不自动消失。 */
  duration?: number;
}

export interface ToastItem extends ToastOptions {
  id: number;
}

interface ToastState {
  active: ToastItem | null;
  show: (options: ToastOptions) => void;
  dismiss: () => void;
}

let toastSeq = 0;

export const useToastStore = create<ToastState>((set) => ({
  active: null,
  show(options) {
    const kind = options.kind ?? 'info';
    const item: ToastItem = {
      id: ++toastSeq,
      kind,
      duration: options.duration ?? (kind === 'loading' ? 0 : 3000),
      ...options,
    };
    set({ active: item });
  },
  dismiss() {
    set({ active: null });
  },
}));

/**
 * 命令式弹出全局轻量 Toast / Message 提示。
 *
 * @example
 * showToast('在工作区内找不到文件');
 * showToast({ message: '操作失败', kind: 'error' });
 */
export function showToast(messageOrOptions: string | ToastOptions): void {
  const opts = typeof messageOrOptions === 'string' ? { message: messageOrOptions } : messageOrOptions;
  useToastStore.getState().show(opts);
}

/** compactSession IPC 失败 → 用户反馈：小会话 noop 用 info（不冒认成功），其余 warn。
 *  前缀用**单码位** `⚠ `（不带 VS16）：VS16 形态 `⚠️ ` 是会话消息加载期剥离判据的
 *  通配前缀，只属于历史残留与瞬态回执；新文案一律单码位，见 test/vs16Census.test.ts。 */
export function showCompactSessionError(err: unknown): void {
  const detail = stripIpcError(err);
  const noop = isCompactTooSmallMessage(detail);
  showToast({ message: noop ? detail : `⚠ ${detail}`, kind: noop ? 'info' : 'warn' });
}
