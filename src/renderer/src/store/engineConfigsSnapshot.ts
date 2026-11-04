/**
 * engineConfigsSnapshot — 最近一次**未被更新的请求超越**的引擎配置快照（进程内单槽）。
 *
 * 为什么需要它（2026-11-05 实测）：`useEngineCatalogs`（迁移前名
 * `useRoleCatalogs`）原先自己 `await
 * refreshEngineConfigsTracked()` 再 `if (!next.stale) setSnap(...)` —— 但设置页
 * `EnginePane` 在子组件 effect 之后立刻发起 **force** 刷新（`reload(true)`），
 * 非 force 的请求当场被超越（`stale = true`），hook 永远拿不到快照 → 模型列表
 * 退化成静态别名（用户看到「Claude Sonnet」而不是网关实际模型名）。
 *
 * 修法：快照的**胜出者**（非 stale 的那一次，通常是 force）写入本单槽；所有
 * 消费方（`useEngineCatalogs`）订阅单槽，而不是依赖「自己那次请求恰好没被超越」。
 * 单槽只在渲染进程内存里，随页面刷新重建，不落盘。
 *
 * 依赖方向：本文件只依赖 React 与 `@shared/types`；写入方是
 * `store/engineConfigsRefresh.ts`（同一 store 目录的叶子模块）。
 */

import { useSyncExternalStore } from 'react';

import type { EngineConfigsSnapshot } from '@shared/types';

let current: EngineConfigsSnapshot | null = null;
const listeners = new Set<() => void>();

export function getEngineConfigsSnapshot(): EngineConfigsSnapshot | null {
  return current;
}

/** 写入胜出快照（同一引用不重复通知，避免无谓重渲染）。 */
export function setEngineConfigsSnapshot(snap: EngineConfigsSnapshot): void {
  if (current === snap) return;
  current = snap;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React 订阅入口（`useSyncExternalStore`；getSnapshot 为模块级稳定函数）。 */
export function useEngineConfigsSnapshot(): EngineConfigsSnapshot | null {
  return useSyncExternalStore(subscribe, getEngineConfigsSnapshot, getEngineConfigsSnapshot);
}

/** 测试用：清空单槽（模块级状态不随组件卸载重置）。 */
export function resetEngineConfigsSnapshotForTest(): void {
  current = null;
}
