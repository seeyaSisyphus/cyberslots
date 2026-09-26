/**
 * confirmStore — 应用内确认框的命令式入口（替代 `window.confirm`）。
 *
 * 为什么需要它：`window.confirm` 是 Chromium 自绘的系统对话框（方角 + 系统底色 +
 * 系统按钮排版），CSS 完全够不到，暗色主题下尤其割裂；且它**同步阻塞**整个渲染
 * 进程，弹窗期间界面完全冻结。仓库里已有 WebSendConfirmDialog 的「store 挂请求 +
 * App 根部渲染」范式，本模块把这套范式收口成通用确认框。
 *
 * 用法（异步，不阻塞）：
 *   if (!(await confirmAction({ message: t('remoteRevokeConfirm', { name }) }))) return;
 *
 * 语义对齐 `window.confirm`：确定 → true；取消 / Esc / 点遮罩 / 被新请求顶替 → false。
 * 安全默认：所有关闭途径一律兑现 false（破坏性操作绝不因误关而放行）。
 *
 * 与 webSendGateStore 一致的单槽策略：已有待确认时旧请求按取消兑现（用户注意力
 * 已被新动作抢走），新请求顶替 —— 避免排队积压出「确认完一个又冒一个」。
 */

import { create } from 'zustand';

/** 用户对确认框的答复。`secondary` 仅在该请求提供了次要出路时可能出现。 */
export type ConfirmAnswer = 'confirm' | 'secondary' | 'cancel';

export interface ConfirmRequest {
  /** 标题（可选；缺省只显示正文）。 */
  title?: string;
  /** 正文（必填，通常是 t(...) 的结果）。 */
  message: string;
  /** 确定按钮文案（缺省「确定」）。 */
  confirmLabel?: string;
  /** 取消按钮文案（缺省「取消」）。 */
  cancelLabel?: string;
  /** 破坏性操作：确定按钮用警示红（删除 / 吊销 / 重置类）。 */
  danger?: boolean;
  /** 次要出路（可选）：与确定**并列的第二条正当选择**（如「改用系统浏览器打开」）。
   *  渲染为正文下方的独立按钮；缺省不渲染。语义与确定对等，不是「取消」的别名。 */
  secondaryLabel?: string;
  /** `confirm`（默认，确定/取消双键）或 `alert`（单键通知，替代 window.alert）。 */
  variant?: 'confirm' | 'alert';
}

type PendingConfirm = ConfirmRequest & { resolve: (answer: ConfirmAnswer) => void };

interface ConfirmState {
  pending: PendingConfirm | null;
  request(req: ConfirmRequest, resolve: (answer: ConfirmAnswer) => void): void;
  answer(answer: ConfirmAnswer): void;
}

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  pending: null,
  request(req, resolve) {
    // 旧请求按取消兑现：绝不静默丢弃（否则调用方 await 永不 settle）。
    get().pending?.resolve('cancel');
    set({ pending: { ...req, resolve } });
  },
  answer(answer) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    p.resolve(answer);
  },
}));

/** 弹出确认框并等待答复。确定 → true；取消 / Esc / 遮罩 / 被顶替 → false。 */
export async function confirmAction(req: ConfirmRequest): Promise<boolean> {
  const answer = await new Promise<ConfirmAnswer>((resolve) => {
    useConfirmStore.getState().request(req, resolve);
  });
  return answer === 'confirm';
}

/**
 * 多出路选择：确定 / 次要出路 / 取消 三态。
 * 给「两条正当出路」的场景用（如链接打开方式：内置浏览器 vs 系统浏览器 ——
 * 二者都不是「取消」，用 boolean 表达会把其中一条误标成取消）。
 */
export function chooseAction(req: ConfirmRequest & { secondaryLabel: string }): Promise<ConfirmAnswer> {
  return new Promise<ConfirmAnswer>((resolve) => {
    useConfirmStore.getState().request(req, resolve);
  });
}

/**
 * 单键通知（替代 `window.alert`）：只告知，无选择。
 * 兑现值与关闭途径无关 —— 调用方通常不关心返回值，故不返回 Promise，
 * 避免调用点被迫写 `void`（alert 的语义本就是「说完即走」）。
 */
export function notifyAction(req: Omit<ConfirmRequest, 'secondaryLabel' | 'cancelLabel'>): void {
  useConfirmStore.getState().request({ ...req, variant: 'alert' }, () => undefined);
}
