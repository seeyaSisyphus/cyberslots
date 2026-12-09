/**
 * sessionCardSummary — 总控台会话卡片所需的轻量投影纯函数（零 React / store 依赖）。
 *
 * 为什么抽成叶子：
 *  - `hydrateSession` / `desktopEventProjector` 在主消息数组落位后即可同步计算
 *    200B 级别的轻量摘要（`planProgress` / `pendingRequest` / `cardSummary`）；
 *  - `evictSessionHistories` 卸载 50 MiB+ 闲置历史时保留该轻量摘要，总控台
 *    `done` / `interrupted` 卡片无需 `pinHistory()` 即可持续展示成果与进度，
 *    `running` 卡片也无需订阅 `ui[id].messages` 或拉全量磁盘历史。
 */

import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { PlanEntry, UnifiedMessage } from '@shared/types';

export type PendingCardRequest = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

export interface SessionPlanProgress {
  done: number;
  total: number;
}

export interface SessionFileStats {
  files: number;
  add: number;
  del: number;
}

export interface SessionCardSummary {
  plan: SessionPlanProgress | null;
  summary: string | null;
  stats: SessionFileStats | null;
  step: string | null;
}

/** 最后一条未应答的 permission/ask_user（卡面直批的数据源）。 */
export function findPendingRequest(messages: readonly UnifiedMessage[] | undefined): PendingCardRequest | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) return m;
  }
  return null;
}

/** 按 plan entries 列表计算进度（空表清空，返回 null）。 */
export function summarizePlanEntries(entries: readonly PlanEntry[] | undefined): SessionPlanProgress | null {
  if (!entries || entries.length === 0) return null;
  let done = 0;
  for (const e of entries) {
    if (e.status === 'completed') done += 1;
  }
  return { done, total: entries.length };
}

/** 最新 plan 的完成度（进度环数据源）。
 *
 *  **以最后一条 plan 为准**（含空表）：`entries: []` 是清空快照，必须收起进度环；
 *  倒扫跳过空 plan 会让更早的陈旧进度一直显示到下一次非空 plan（与主进程
 *  `digestPlan` 同口径）。 */
export function planProgress(messages: readonly UnifiedMessage[] | undefined): SessionPlanProgress | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'plan') return summarizePlanEntries(m.entries);
  }
  return null;
}

/** done 列成果摘要：最后一段正文的首两行。 */
export function finalReply(messages: readonly UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'text' && m.text.trim()) {
      return m.text.trim().split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 160);
    }
    if (m.kind === 'user') break;
  }
  return null;
}

/** 被打断卡片「进行到哪一步」：从尾部找最近一次有内容的工具调用 / 回答 / 提问。 */
export function lastStep(messages: readonly UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) return m.title.trim().slice(0, 80);
    if (m.kind === 'text' && m.text.trim()) return m.text.trimStart().split('\n', 1)[0]!.slice(0, 80);
    if (m.kind === 'user' && (m.text.trim() || (m.sessionLinks?.length ?? 0) > 0)) {
      const plain = formatSessionLinkPlainText(m.text, m.sessionLinks).trimStart().split('\n', 1)[0]!.trim();
      if (plain) return plain.slice(0, 80);
    }
  }
  return null;
}

export function lastError(messages: readonly UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'error') return m.message.split('\n', 1)[0]!.slice(0, 140);
    if (m.kind === 'user') break;
  }
  return null;
}

/** 错误卡双态分流守卫（契约：引擎失败 ≠ 回合失败）：
 *  尾扫消息流——最后一条 user 之前存在 turn_end 即「已应答」；
 *  只有「发出提问但从未收到任何 turn_end」才是真正的未应答回合。 */
export function hasUnansweredUserTurn(messages: readonly UnifiedMessage[] | undefined): boolean {
  if (!messages) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') return false;
    if (m.kind === 'user') return true;
  }
  return false;
}

/** 文件变更统计：聚合本会话 edit 类工具调用（去重路径 + 行数增减）。 */
export function fileStats(messages: readonly UnifiedMessage[] | undefined): SessionFileStats | null {
  if (!messages) return null;
  const paths = new Set<string>();
  let add = 0;
  let del = 0;
  for (const m of messages) {
    if (m.kind !== 'tool_call' || m.toolKind !== 'edit' || m.status !== 'completed') continue;
    for (const loc of m.locations ?? []) paths.add(loc);
    if (m.content?.diff?.path) paths.add(m.content.diff.path);
    add += m.content?.additions ?? 0;
    del += m.content?.deletions ?? 0;
  }
  if (paths.size === 0 && add === 0 && del === 0) return null;
  return { files: Math.max(paths.size, 1), add, del };
}

/** 一次提取总控台卡片展示所需的全部轻量摘要（~200B），供历史淘汰后延续展示。 */
export function extractSessionCardSummary(messages: readonly UnifiedMessage[] | undefined): SessionCardSummary {
  return {
    plan: planProgress(messages),
    summary: finalReply(messages),
    stats: fileStats(messages),
    step: lastStep(messages),
  };
}
