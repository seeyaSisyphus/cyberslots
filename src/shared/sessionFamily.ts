/**
 * sessionFamily — 会话家族关系与排序时间戳推导纯函数（SSOT）。
 *
 * 核心契约：
 * 1. 会话卡片展示的 updatedAt 必须严格为该会话自身最后一次真实产生对话活动的时间；
 *    活动（回合开跑/收尾/元数据变更）只刷会话本体，严禁物理改写祖先链的 updatedAt
 *    （旧实现沿 parentId 链整链覆写，导致早已停下的父卡显示「刚刚」且顶到「已完成」列首）。
 * 2. 排序时按家族时间戳（自身或任意子孙的最大 updatedAt）冒泡定序：
 *    列表 / 侧栏 / 总控台 / 托盘 / 检索「最近」/ 项目组「最近使用」一律用它。
 * 3. **家族宇宙 = 全量会话**：计算必须覆盖不进展示集的成员（sidechat 临时分支、
 *    赛马角色会话、已归档会话、被筛选器/折叠隐藏者），否则不可见子孙的活动顶不起父行；
 *    展示子集只负责呈现与筛选。缺省参数/单测场景可回落展示集自身。
 * 4. 严格防环（环形引用跳出）。
 * 消费方：桌面主进程/渲染层经 `@shared/*` 别名直接引用；移动端 PWA 经
 * `mobile/vite.config.ts` 的 `@shared` 别名 + tsconfig paths 复用同一份实现
 * （构建期打包进产物，运行时无跨端依赖）—— 严禁再复制副本。 */

import type { SessionStatus } from './types';

export interface SessionFamilyNode {
  id: string;
  parentId?: string;
  updatedAt: number;
}

/** 会话状态排序权重 SSOT（「进行中优先」等状态排序按会话自身状态取值）：running
 *  最优先，awaiting（待审批/提问）次之，error 再次；starting 仅引擎生命周期、
 *  不算对话进行中，与 idle/closed 同级。 */
export const SESSION_STATUS_RANK: Record<SessionStatus, number> = {
  running: 0,
  awaiting: 1,
  error: 2,
  starting: 3,
  idle: 3,
  closed: 3,
};

/**
 * 计算每个会话及其所有子孙的最大 updatedAt。
 * 父级会话继承其子孙的最大时间戳用于排序，但不物理改写父级本身的 updatedAt。
 */
export function computeFamilyTimestamps<T extends SessionFamilyNode>(sessions: T[]): Map<string, number> {
  const byId = new Map<string, T>();
  const familyMax = new Map<string, number>();

  for (const s of sessions) {
    byId.set(s.id, s);
    familyMax.set(s.id, s.updatedAt);
  }

  for (const s of sessions) {
    let cur = s.parentId;
    const seen = new Set<string>();
    while (cur) {
      if (seen.has(cur)) break; // 防环
      seen.add(cur);
      const parent = byId.get(cur);
      if (!parent) break;
      const curMax = familyMax.get(cur) ?? parent.updatedAt;
      if (s.updatedAt > curMax) {
        familyMax.set(cur, s.updatedAt);
      }
      cur = parent.parentId;
    }
  }

  return familyMax;
}
