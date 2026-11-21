/**
 * useRailDismiss / useAsyncRailDismiss — 移动端输入框上方 rails 行条的共享隐藏状态机。
 *
 * 此前每个 Pill 各自手写「210ms 离场动画 + 落库前签名复核 + 撤销 / 卸载清理」，
 * 部分组件漏了卸载清理或会话切换取消，迟到的落库会写到已卸载的组件甚至别的会话。
 * 本 Hook 把生命周期收口到一处，两版共享同一份内部实现：
 *
 * · `useRailDismiss`（同步版）：`handleDismiss(): void`，供 ChangesStatusPill /
 *   ShadowGitPill / ContextOverflowPill / TowerPill / PlanWidget / BackgroundRailPill /
 *   InterruptedResumePill 等沿用「SwipeRail 立即弹 Toast」语义的行条。
 * · `useAsyncRailDismiss`（异步版）：`handleDismiss(): Promise<boolean>`，配合
 *   SwipeRail 的 Promise 语义 —— 只在真正落库（resolve(true)）后才弹「已隐藏」，
 *   210ms 窗口内状态真变化 / 撤销 / 卸载时 resolve(false)，不谎报。
 *
 * 五条不变量（两版一致）：
 * 1. 离场态派生自签名：`dismissing = Boolean(signature) && dismissingSig === signature`，
 *    窗口内签名变化 → dismissing 立即自动变 false；
 * 2. 落库前复核最新签名（latestSigRef）：到点时签名已变（或 resolveCommitKey 返回
 *    null）→ 不调用 onCommit（异步版 resolve(false)）；
 * 3. 重复触发 / 覆盖：若上一笔尚在飞，先取消旧定时器并把旧 Promise 结算为 false，
 *    不让旧 Promise 永久悬空；
 * 4. 卸载与 resetKey（切会话）清理：清掉挂起定时器、结算挂起 Promise 为 false、
 *    清空 dismissingSig，防止卸载后延迟写 store 或写进错误会话；
 * 5. 撤销清理：handleUndoDismiss 同时取消定时器、结算 Promise 为 false、调用 onUndo、
 *    清空 dismissingSig。
 *
 * 所有 React Hooks 均在顶层无条件执行（scripts/hooks-guard.mjs 硬拦）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { mlog } from '../log/logger';

/** 离场动画时长：与 rail-row-out 动画严格同拍，到点才落库。 */
export const RAIL_DISMISS_ANIM_MS = 210;

interface RailDismissBaseOptions {
  /** 通常传 sessionId；变化（切会话）时取消挂起定时器并清空 dismissingSig。 */
  resetKey?: string;
  /** 禁用隐藏（如工作流进行中：行条承载实时态势，必须常驻）。 */
  disabled?: boolean;
  /** 落库：committedKey 默认为点击时所见的签名，可由 resolveCommitKey 动态改写。 */
  onCommit: (committedKey: string) => void;
  /** 撤销：调用方清掉已落库的隐藏键（通常写空串）。 */
  onUndo: () => void;
  /**
   * 落库前动态算键（如 PlanWidget 的 planDismissKey：签名未变但键还需拼当前回合号）。
   * 返回 null 表示中止落库（异步版 resolve(false)）。
   */
  resolveCommitKey?: (clickedSig: string) => string | null;
  /** 点击瞬间的同步副作用（如行条起跑时立即收起展开态）。 */
  onBeforeDismiss?: () => void;
}

export interface RailDismissOptions extends RailDismissBaseOptions {
  signature: string;
}

export interface AsyncRailDismissOptions extends RailDismissBaseOptions {
  signature: string | null;
}

export interface UseRailDismissResult {
  dismissing: boolean;
  handleDismiss: () => void;
  handleUndoDismiss: () => void;
}

export interface UseAsyncRailDismissResult {
  dismissing: boolean;
  handleDismiss: () => Promise<boolean>;
  handleUndoDismiss: () => void;
}

interface RailDismissCoreOptions extends RailDismissBaseOptions {
  signature: string | null;
  /** 异步版只在真正落库（即将弹 Toast）时更新撤销锁，避免旧 Toast 被新 attempt 覆盖。 */
  notifyOnCommitOnly?: boolean;
}

interface RailDismissCoreResult {
  dismissing: boolean;
  handleDismiss: () => Promise<boolean>;
  handleUndoDismiss: () => void;
}

/** 两版共用的唯一真源（公开 Hook 只是对它的同步 / 异步外观包装）。 */
function useRailDismissCore(options: RailDismissCoreOptions): RailDismissCoreResult {
  const { signature, resetKey, disabled, onCommit, onUndo, resolveCommitKey, onBeforeDismiss, notifyOnCommitOnly } = options;

  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const latestSigRef = useRef<string | null>(signature);
  const disabledRef = useRef<boolean>(Boolean(disabled));
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleRef = useRef<((committed: boolean) => void) | null>(null);
  // 回调一律走 ref：定时器在 210ms 后才读它们，闭包快照可能已切会话 / 换 store 键。
  const onCommitRef = useRef(onCommit);
  const onUndoRef = useRef(onUndo);
  // Toast 撤销窗（4.5s）可能跨越切会话：锁定触发本次关闭时的 onUndo，避免切到新会话后误清另一会话的隐藏键。
  const lastDismissUndoRef = useRef<(() => void) | null>(null);
  const resolveCommitKeyRef = useRef(resolveCommitKey);
  const onBeforeDismissRef = useRef(onBeforeDismiss);

  useEffect(() => {
    // latestSigRef 与回调用 effect 提交（渲染期写 ref 在并发渲染下可能落进被丢弃的帧，
    // 与 RaceStatusPill 同一口径）。
    latestSigRef.current = signature;
    disabledRef.current = Boolean(disabled);
    onCommitRef.current = onCommit;
    onUndoRef.current = onUndo;
    resolveCommitKeyRef.current = resolveCommitKey;
    onBeforeDismissRef.current = onBeforeDismiss;
  }, [signature, disabled, onCommit, onUndo, resolveCommitKey, onBeforeDismiss]);

  /** 取消挂起定时器并结算挂起 Promise（幂等）：撤销 / 覆盖 / 卸载 / 切会话共用。 */
  const cancelPending = useCallback((committed: boolean): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const settle = settleRef.current;
    settleRef.current = null;
    settle?.(committed);
  }, []);

  // 卸载与 resetKey（切会话）清理：定时器 / Promise / 离场态一并收口，防止迟到的
  // 落库在组件卸载后写入 store，或把隐藏键写进新会话。
  useLayoutEffect(
    () => () => {
      cancelPending(false);
      setDismissingSig(null);
    },
    [resetKey, cancelPending],
  );

  // 不变量 1：离场态派生自签名（空签名 = 无可隐藏内容，永不进入离场态）。
  const dismissing = Boolean(signature) && dismissingSig === signature;

  const handleDismiss = useCallback((): Promise<boolean> => {
    const clickedSig = latestSigRef.current;
    if (disabledRef.current || !clickedSig || dismissing) return Promise.resolve(false);
    // 不变量 3：上一笔尚在飞（签名已变、离场态已自动解除，但旧定时器未到点）时，
    // 先取消并结算旧 Promise 为 false，再按点击瞬间的最新签名开新的一笔。
    cancelPending(false);
    if (!notifyOnCommitOnly) lastDismissUndoRef.current = onUndoRef.current;
    setDismissingSig(clickedSig);
    try {
      onBeforeDismissRef.current?.();
    } catch (err) {
      setDismissingSig(null);
      mlog.error('rail.dismiss', '隐藏前置动作失败', undefined, err);
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      settleRef.current = resolve;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const settle = settleRef.current;
        settleRef.current = null;
        setDismissingSig(null);
        // 不变量 2：到点时复核 disabled 与最新签名；窗口内切到禁止态或状态真变了就不落旧键。
        if (disabledRef.current || latestSigRef.current !== clickedSig) {
          settle?.(false);
          return;
        }
        try {
          // 动态算键（如 planDismissKey）：返回 null 表示当前已无落库对象，同样中止。
          const committedKey = resolveCommitKeyRef.current
            ? resolveCommitKeyRef.current(clickedSig)
            : clickedSig;
          if (committedKey === null) {
            settle?.(false);
            return;
          }
          onCommitRef.current(committedKey);
          if (notifyOnCommitOnly) lastDismissUndoRef.current = onUndoRef.current;
          settle?.(true);
        } catch (err) {
          // 算键或落库抛错都必须结算并留痕，不能变成未捕获的 window.onerror。
          settle?.(false);
          mlog.error('rail.dismiss', '隐藏行条落库失败', undefined, err);
        }
      }, RAIL_DISMISS_ANIM_MS);
    });
  }, [cancelPending, dismissing]);

  const handleUndoDismiss = useCallback((): void => {
    // 不变量 5：取消定时器 + 结算 false + onUndo + 清空 dismissingSig，顺序不可拆。
    cancelPending(false);
    const undo = lastDismissUndoRef.current ?? onUndoRef.current;
    lastDismissUndoRef.current = null;
    try {
      undo();
    } catch (err) {
      mlog.error('rail.dismiss', '撤销隐藏失败', undefined, err);
    } finally {
      setDismissingSig(null);
    }
  }, [cancelPending]);

  return { dismissing, handleDismiss, handleUndoDismiss };
}

/** 同步版：SwipeRail 立即弹 Toast（落库结果不作为 Toast 判据）。 */
export function useRailDismiss(options: RailDismissOptions): UseRailDismissResult {
  const core = useRailDismissCore(options);
  const handleDismiss = useCallback((): void => {
    // 同步外观：内部仍走同一套 Promise 结算，仅在此丢弃结果（清理 / 覆盖逻辑不丢）。
    void core.handleDismiss();
  }, [core.handleDismiss]);
  return {
    dismissing: core.dismissing,
    handleDismiss,
    handleUndoDismiss: core.handleUndoDismiss,
  };
}

/** 异步结算版：SwipeRail 仅在 resolve(true) 后弹 Toast，不谎报「已隐藏」。 */
export function useAsyncRailDismiss(options: AsyncRailDismissOptions): UseAsyncRailDismissResult {
  const core = useRailDismissCore({ ...options, notifyOnCommitOnly: true });
  return {
    dismissing: core.dismissing,
    handleDismiss: core.handleDismiss,
    handleUndoDismiss: core.handleUndoDismiss,
  };
}
