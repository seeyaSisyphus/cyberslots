/**
 * useArmedConfirm — 双端共用的「两步 3s 武装确认」Hook（R7-P 纯净，零平台依赖）。
 *
 * 适用于中止赛马 / 停止单个角色 / 剔除选手 / 人工放行 / 重回规划等不可逆操作：
 *  - 首击进入 armed 态并启动定时自动复归（默认 3000ms）；
 *  - 武装期内再击确认并立即复归后执行 `onConfirm`；
 *  - `resetKey` / `disabled` / `busy` 变化或组件卸载时自动复归并清理定时器。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS, type RaceConfirmMode } from '@shared/raceSpec';

export interface UseArmedConfirmOptions {
  /** 武装自动复归时长（ms）；默认 `RACE_CONFIRM_ARMED_TIMEOUT_MS`（3000ms）。<= 0 时不设自动超时。 */
  timeoutMs?: number;
  /** 确认模式；`'direct'` 下 `trigger()` 直接触发确认，不经过两步武装。默认 `'two-step-3s'`。 */
  confirmMode?: RaceConfirmMode;
  /** 外部上下文键（如 `raceId:stage:role`）；任一值变化时自动撤除武装态。 */
  resetKey?: string | number | boolean | null;
  /** 禁用状态；为 true 时撤除武装态并拒绝激活。 */
  disabled?: boolean;
  /** 忙碌/提交中状态；为 true 时撤除武装态并拒绝激活或确认。 */
  busy?: boolean;
  /** 确认触发回调（第二击确认，或 `confirmMode === 'direct'` 下的首击）。 */
  onConfirm?: () => void | Promise<void>;
}

export interface UseArmedConfirmResult {
  armed: boolean;
  arm: () => void;
  trigger: () => boolean;
  reset: () => void;
}

export function useArmedConfirm(options: UseArmedConfirmOptions = {}): UseArmedConfirmResult {
  const {
    timeoutMs = RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode = 'two-step-3s',
    resetKey,
    disabled = false,
    busy = false,
    onConfirm,
  } = options;

  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onConfirmRef = useRef(onConfirm);

  useEffect(() => {
    onConfirmRef.current = onConfirm;
  }, [onConfirm]);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    clearPendingTimer();
    armedRef.current = false;
    setArmed(false);
  }, [clearPendingTimer]);

  const arm = useCallback(() => {
    if (disabled || busy || confirmMode === 'direct') {
      reset();
      return;
    }
    clearPendingTimer();
    armedRef.current = true;
    setArmed(true);
    if (timeoutMs > 0) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        armedRef.current = false;
        setArmed(false);
      }, timeoutMs);
    }
  }, [busy, clearPendingTimer, confirmMode, disabled, reset, timeoutMs]);

  const trigger = useCallback((): boolean => {
    if (disabled || busy) {
      reset();
      return false;
    }
    if (confirmMode === 'direct') {
      reset();
      void onConfirmRef.current?.();
      return true;
    }
    if (!armedRef.current) {
      arm();
      return false;
    }
    reset();
    void onConfirmRef.current?.();
    return true;
  }, [arm, busy, confirmMode, disabled, reset]);

  useEffect(() => {
    reset();
  }, [reset, resetKey]);

  useEffect(() => {
    if (disabled || busy || confirmMode === 'direct') {
      reset();
    }
  }, [busy, confirmMode, disabled, reset]);

  useEffect(() => {
    return () => {
      clearPendingTimer();
      armedRef.current = false;
    };
  }, [clearPendingTimer]);

  return { armed, arm, trigger, reset };
}
