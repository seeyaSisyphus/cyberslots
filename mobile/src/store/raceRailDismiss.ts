/**
 * raceRailDismiss — 赛马状态行条「手动隐藏」记忆（手机端）。
 *
 * 独立成模块而非塞进 `remoteStore.ts`：`remoteStore.ts` 已逼近架构体量棘轮上限
 * （`scripts/arch-budget-guard.mjs`），本状态与主 store 的其余职责无关；
 * 独立小模块既避免主仓继续膨胀，也让「赛马行条可隐藏」这条链路
 * （读签名 → 落盘 → 撤销删键）集中可读。
 *
 * 签名口径走 `@shared/raceNotice` 的 `raceNoticeSignature`
 * （阶段 + 状态 + updatedAt）：赛马换代 / 推进 / 报错变化即签名变化，
 * 行条自动复活 —— 隐藏不是永久静音。
 */

import { useSyncExternalStore } from 'react';
import { commitDismissSignature, parseDismissedSignatures, serializeDismissedSignatures } from '@shared/dismissedRails';

/** 赛马行条关闭记忆的 localStorage 键（按会话 id 键控，重启保留，
 *  同构于桌面端 `cs.raceRailDismissed`）。 */
export const RACE_RAIL_DISMISS_KEY = 'cs.raceRailDismissed';

function readDismissed(): Record<string, string | undefined> {
  try {
    return parseDismissedSignatures(localStorage.getItem(RACE_RAIL_DISMISS_KEY));
  } catch {
    return {};
  }
}

function persistDismissed(_key: string, value: Record<string, string | undefined>): void {
  try {
    localStorage.setItem(RACE_RAIL_DISMISS_KEY, serializeDismissedSignatures(value));
  } catch {
    // 存储不可用时静默降级 — 仅本次运行内生效。
  }
}

let dismissed: Record<string, string | undefined> = readDismissed();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

/** 读取某会话的赛马行条隐藏签名（无记录 = undefined）。 */
export function readRaceRailDismissed(sessionId: string): string | undefined {
  return dismissed[sessionId];
}

/** 落库某会话的赛马行条隐藏签名；`signature` 传空串 = 撤销隐藏（删键）。 */
export function persistRaceRailDismissed(sessionId: string, signature: string): void {
  dismissed = commitDismissSignature(
    dismissed,
    sessionId,
    signature,
    persistDismissed,
    RACE_RAIL_DISMISS_KEY,
    true,
  );
  emit();
}

/** 订阅某会话的赛马行条隐藏签名（组件用）。 */
export function useRaceRailDismissed(sessionId: string): string | undefined {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => dismissed[sessionId],
    () => undefined,
  );
}

/** 清空全部隐藏记忆（仅测试用：模块级状态跨用例不自动重置）。 */
export function resetRaceRailDismissed(): void {
  dismissed = {};
  try {
    localStorage.removeItem(RACE_RAIL_DISMISS_KEY);
  } catch {
    // 存储不可用时静默降级。
  }
  emit();
}
