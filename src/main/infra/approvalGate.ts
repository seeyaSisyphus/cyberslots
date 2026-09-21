/**
 * approvalGate — browser / computer 两套工具服务共用的审批闸口原语。
 *
 * 为什么集中：browser/policy.ts 与 computer/policy.ts 各持一份逐字相同的
 * `GRANT_MEMORY_MAX` / `GrantMemory` / `isAutoApproveMode`（复制粘贴后各自演化，
 * 已经出过一次「英文界面弹中文」的漂移）。这里是**纯状态**部分 ——
 * 授权记忆 Map、免审批档判定；审批弹窗的事件编组与预览构建仍留在各服务内
 * （两者的 preview / 工具分级本就不同，强行合并会得到一个满是分支的巨型函数）。
 */

import type { PermissionMode } from '@shared/types';

/** 审批记忆容量上限（超出 FIFO 淘汰，防膨胀）。 */
export const GRANT_MEMORY_MAX = 500;

/**
 * 「本会话允许」授权记忆：内存 Map（不持久化，stop 时清空、按会话前缀清键），
 * cap `GRANT_MEMORY_MAX` 条、超出 FIFO 淘汰。
 */
export class GrantMemory {
  private readonly granted = new Map<string, true>();

  has(key: string): boolean {
    return this.granted.has(key);
  }

  add(key: string): void {
    if (this.granted.has(key)) return;
    if (this.granted.size >= GRANT_MEMORY_MAX) {
      const oldest = this.granted.keys().next().value;
      if (oldest !== undefined) this.granted.delete(oldest);
    }
    this.granted.set(key, true);
  }

  clear(): void {
    this.granted.clear();
  }

  /** 按键前缀删除（会话回收：`${sessionId}|` 前缀的键全部失效）；返回清理条数。 */
  deletePrefix(prefix: string): number {
    let removed = 0;
    for (const key of this.granted.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.granted.delete(key);
      removed++;
    }
    return removed;
  }

  /** 单会话清理（等价 `deletePrefix(\`${sessionId}|\`)`）；返回清理条数。 */
  deleteSession(sessionId: string): number {
    return this.deletePrefix(`${sessionId}|`);
  }

  get size(): number {
    return this.granted.size;
  }
}

/** 免审批档判定：仅明确的免审批档（auto/yolo，与引擎适配器口径一致）且不在 plan
 *  期间通透；default 及 plan（只读意图）一律照旧审批。plan 已拆为独立开关（2026-08）。 */
export function isAutoApproveMode(mode: PermissionMode | undefined, planMode?: boolean): boolean {
  return planMode !== true && (mode === 'auto' || mode === 'yolo');
}
