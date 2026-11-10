/**
 * towerRail —— 塔（Tower）行条的**双端唯一真源**：可见性判定 / 关闭签名 / 文案映射。
 *
 * 平台无关纯逻辑（契约 24）：桌面 `TowerRail` 与手机 `TowerPill` 共用本文件，
 * 严禁在 `src/renderer` 或 `mobile/src` 再抄一份判据（`scripts/check-reuse.mjs` R1）。
 * 本文件**不碰 DOM / localStorage**（R2）—— 关闭记忆的读写留在各端 store。
 *
 * ## 为什么塔是「行条」而不是对话流消息
 *
 * 塔的工作循环是**回合碎片化**的：`TowerInit`/`TowerPlan`/`TowerSpawn` 在回合 1，
 * `TowerInbox`/`TowerStatus` 在回合 2（worker 完成通知唤醒），`TowerMerge` 在回合 N。
 * 若把看板落成消息流里的一张聚合卡（WorkflowCard 式），回合 1 一结束它就被
 * `foldFinishedTurns` 折进 `Worked for`，而后续回合的 Tower* 卡落在消息流两端 ——
 * 用户滚到哪儿都看不全。故它必须住输入框上方的**会话级常驻位**（与 GoalBar /
 * ShadowGitRail 同区同范式），随塔的开关状态存续。
 *
 * ## 数据是「双速」的
 *
 * · **实时层**（永远准）：塔开关、在跑成员数 —— 来自协议事件（`tower.update` /
 *   子代理生命周期），随事件即时更新。
 * · **快照层**（只在塔动作时变）：base / mission 表 / roster / 评审闸门 / inbox 计数
 *   —— 来自只读 `.tower/comms/state.json`。塔每次调用 `Tower*` 工具都会重写它，
 *   而**那些调用我们已经在消息流里看得见**，故失效信号是免费的：任意 Tower* 工具
 *   结果到达 → 主进程标脏重读。**不做文件监听**。
 *
 * 签名（`towerRailSignature`）必须能区分「同一条状态」与「有新进展」：
 * 含 base + 每个 mission 的 id/status + 评审轮次 + 在跑数，故塔一动签名就变、
 * 被用户关掉的行条会自动复活。
 */

import type { TowerSnapshot } from './types';

export const TOWER_WORKER_PROFILE = 'tower-worker';

/** 行条可见性输入（桌面与手机各自的 store 形状不同，此处只取公共部分）。 */
export interface TowerRailInput {
  /** 塔是否开启（实时层；`tower.update` / 会话 status 水合）。 */
  active: boolean;
  /** 快照层（可缺席：尚未拉取 / 引擎无该面）。 */
  snapshot?: TowerSnapshot;
  /** 实时在跑成员数（子代理生命周期台账；可缺席 = 未观测）。 */
  runningMembers?: number;
}

/** 行条视图（渲染所需的全部已归约数据）。 */
export interface TowerRailView {
  active: boolean;
  snapshot?: TowerSnapshot;
  runningMembers: number;
  /** mission 状态计数（只含快照有的 status；未知 status 计入 `other`）。 */
  counts: TowerMissionCounts;
  /** 是否有任何快照数据可展示（决定展开区显看板还是降级提示）。 */
  hasBoard: boolean;
  /** 收起态主行右侧态势段（与视图同源算出，双端一律直接渲染 `view.summary`）。 */
  summary: readonly TowerRailSummaryItem[];
  /** 关闭签名 —— **与视图同源算出**（`buildTowerRailView` 内），双端一律用
   *  `view.signature` 落关闭记忆。严禁在组件里再调一次 `towerRailSignature`：
   *  两处各算一遍 = 判据分叉（项目契约「可点性与点击目标同源」同型风险）。 */
  signature: string;
}

/** mission 状态计数。7 值枚举 + other（未知值兜底，不丢数）。 */
export interface TowerMissionCounts {
  total: number;
  planned: number;
  active: number;
  completed: number;
  blocked: number;
  paused: number;
  merged: number;
  abandoned: number;
  /** 引擎将来新增的 status 落这里（按未知处理，不报错、不丢计数）。 */
  other: number;
}

/** 引擎侧 status → 计数槽。未知值一律进 `other`（红线：不假设枚举闭合）。 */
function countSlot(status: string): keyof Omit<TowerMissionCounts, 'total'> {
  switch (status) {
    case 'planned':
    case 'active':
    case 'completed':
    case 'blocked':
    case 'paused':
    case 'merged':
    case 'abandoned':
      return status;
    default:
      return 'other';
  }
}

/** 归约计数（纯函数，双端共用）。 */
export function countMissions(snapshot: TowerSnapshot | undefined): TowerMissionCounts {
  const c: TowerMissionCounts = {
    total: 0,
    planned: 0,
    active: 0,
    completed: 0,
    blocked: 0,
    paused: 0,
    merged: 0,
    abandoned: 0,
    other: 0,
  };
  for (const m of snapshot?.missions ?? []) {
    c.total += 1;
    c[countSlot(m.status)] += 1;
  }
  return c;
}

/**
 * 行条可见性。**关闭态由调用方折进**（各端 store 的 `dismissedTower[sessionId]`）——
 * 本函数只看「该不该出现」，不看「用户关没关」。
 *
 * 规则：塔开着就出现（哪怕快照还没读到 —— 实时层的「N 在跑」本身就是有效信息，
 * 且「塔已开启但尚未初始化」是需要告诉用户的状态，不是空白）。
 */
export function towerRailVisible(input: TowerRailInput): boolean {
  return input.active === true;
}

/** 归约成渲染视图。 */
export function buildTowerRailView(input: TowerRailInput): TowerRailView | null {
  if (!towerRailVisible(input)) return null;
  const snapshot = input.snapshot;
  const counts = countMissions(snapshot);
  const runningMembers = Math.max(0, input.runningMembers ?? 0);
  const hasBoard = snapshot?.status === 'ok' && counts.total > 0;
  return {
    active: true,
    snapshot,
    runningMembers,
    counts,
    hasBoard,
    summary: towerRailSummary({ counts, runningMembers, hasBoard }),
    // 与视图同源：调用方直接用这个，不要再自己调 towerRailSignature。
    signature: towerRailSignature({ ...input, runningMembers }),
  };
}

/**
 * 关闭签名 —— 用户关掉行条后，**同一条状态**保持隐藏、**真变化**即复活。
 *
 * 组成（顺序固定，任一项变化即视为新状态）：
 *   ① 读取状态（降级原因变化要重新提示：如「尚未初始化」→ 有看板）
 *   ② base（换基准分支是重要变化）
 *   ③ 每个 mission 的 `id:status`（规划/推进/合并都会变）
 *   ④ 每个 mission 的任务完成比（塔勾任务是进展，即使 status 未变）
 *   ⑤ 评审闸门的 `target:round:status`
 *   ⑥ 在跑成员数（实时层变化）
 *
 * **刻意不含** `readAt` / `inboxCount` / `findingsCount`：
 * · `readAt` 每次重读都变 → 含它会让「用户刚关掉、主进程恰好重读一次」就复活，噪声。
 * · inbox/findings 计数变化不改变「塔在做什么」的语义，且它们随时可能因别人的
 *   一次 `TowerSend` 而变 —— 把行条弹回来打扰用户不划算。
 */
export function towerRailSignature(input: TowerRailInput): string {
  const s = input.snapshot;
  const parts: string[] = [s?.status ?? 'no-snapshot', s?.base ?? ''];
  for (const m of s?.missions ?? []) {
    parts.push(`${m.id}:${m.status}:${String(m.tasksDone)}/${String(m.tasksTotal)}`);
  }
  for (const r of s?.reviewGate ?? []) {
    parts.push(`r:${r.target}:${String(r.round)}:${r.status}`);
  }
  parts.push(`live:${String(Math.max(0, input.runningMembers ?? 0))}`);
  return parts.join('|');
}

/** 展开面板任务行状态 → emoji（与引擎 `TowerStatus` 自己的映射同口径，便于对照官方输出；收起态主行不用彩球）。 */
export const TOWER_STATUS_EMOJI: Record<string, string> = {
  planned: '🟡',
  active: '🔵',
  completed: '🟢',
  blocked: '🔴',
  paused: '⏸️',
  merged: '✅',
  abandoned: '🚫',
};

/** 取状态 emoji；未知 status 给中性点（不假装认识）。
 *
 *  `other` 是**计数槽名**（引擎将来新增 status 的兜底桶），不是真实 status ——
 *  显式给 `?` 与文档一致（此前落到未知分支的 ⚪，看起来像个真状态）。
 */
export function towerStatusEmoji(status: string): string {
  if (status === 'other') return '?';
  return TOWER_STATUS_EMOJI[status] ?? '⚪';
}

/** 收起态态势段的语义着色令牌（双端映射到各自的主题色样式，不在组件内再做状态判断）。 */
export type TowerRailSummaryTone = 'err' | 'accent' | 'ok' | 'soft' | 'faint';

/**
 * 收起态主行右侧态势段（方案 A 单一真源，双端共用同一组段序与判据）。
 *
 * 为什么弃用 7 态 Emoji 密码串（`✅7 🔵1 🟡1 🟢1 🚫1`）：
 *   ① 4 个纯色圆球无形状语义，`✅`（已合并）与 `🟢`（交卷待合流）双绿撞车，`🟡`（已规划）误导为警告；
 *   ② 收起态只需回答「有无卡住 / 谁在跑 / 有效合并进度」，7 个细桶归属展开后的任务看板；
 *   ③ 与同组行条（PlanWidget / WorkflowRail / ChangesBar）统一为「左主语 + 右对齐态势」。
 *
 * 段序（仅出命中的段，消费端以 ` · ` 连接并按 `tone` 着色）：
 *   1. `blocked`（`hasBoard && counts.blocked > 0`）：唯一需人工介入的异常信号，置首红色预警；
 *   2. `running`（`runningMembers > 0`）：实时层在跑成员数，金色高亮；
 *   3. 进度主段（互斥完备）：
 *      · `allMerged`：有效任务（剔除 `abandoned`）已全部合并 → `✓ 已合并 N`；
 *      · `mergedProgress`：尚有未合并有效任务 → `已合并 M/N`（分母剔除 `abandoned`，防卡在 `10/11`）；
 *      · `allAbandoned`：看板内全部任务均为 `abandoned` → `已放弃 N`（如实兜底，不编造 0/0）；
 *      · `idle`：尚无看板任务且无在跑成员 → `已开启 · 尚无任务`。
 */
export type TowerRailSummaryItem =
  | { readonly kind: 'blocked'; readonly n: number; readonly tone: 'err' }
  | { readonly kind: 'running'; readonly n: number; readonly tone: 'accent' }
  | { readonly kind: 'allMerged'; readonly n: number; readonly tone: 'ok' }
  | { readonly kind: 'mergedProgress'; readonly merged: number; readonly total: number; readonly tone: 'soft' }
  | { readonly kind: 'allAbandoned'; readonly n: number; readonly tone: 'faint' }
  | { readonly kind: 'idle'; readonly tone: 'faint' };

/** 收起态态势段关联的双端共享 i18n 键（漏配任一端即触发编译期类型错误）。 */
export type TowerRailSummaryKey =
  | 'towerRailBlocked'
  | 'towerRailRunning'
  | 'towerRailAllMerged'
  | 'towerRailMergedProgress'
  | 'towerRailAllAbandoned'
  | 'towerRailIdle';

/** 计算收起态主行的态势段（纯函数，双端共用）。 */
export function towerRailSummary(input: {
  counts: TowerMissionCounts;
  runningMembers: number;
  hasBoard: boolean;
}): TowerRailSummaryItem[] {
  const { counts, hasBoard } = input;
  const running = Math.max(0, input.runningMembers);
  const items: TowerRailSummaryItem[] = [];

  if (hasBoard && counts.blocked > 0) {
    items.push({ kind: 'blocked', n: counts.blocked, tone: 'err' });
  }
  if (running > 0) {
    items.push({ kind: 'running', n: running, tone: 'accent' });
  }

  if (hasBoard) {
    const effectiveTotal = Math.max(0, counts.total - counts.abandoned);
    if (effectiveTotal === 0) {
      items.push({ kind: 'allAbandoned', n: counts.abandoned, tone: 'faint' });
    } else if (counts.merged >= effectiveTotal) {
      items.push({ kind: 'allMerged', n: counts.merged, tone: 'ok' });
    } else {
      items.push({
        kind: 'mergedProgress',
        merged: counts.merged,
        total: effectiveTotal,
        tone: 'soft',
      });
    }
  } else if (running === 0) {
    items.push({ kind: 'idle', tone: 'faint' });
  }

  return items;
}

/** 将单个态势段格式化为本地化文案（双端共用，消除组件内重复 switch）。 */
export function formatTowerSummaryItem(
  item: TowerRailSummaryItem,
  t: (key: TowerRailSummaryKey, params?: Record<string, string | number>) => string,
): string {
  switch (item.kind) {
    case 'blocked':
      return t('towerRailBlocked', { n: item.n });
    case 'running':
      return t('towerRailRunning', { n: item.n });
    case 'allMerged':
      return t('towerRailAllMerged', { n: item.n });
    case 'mergedProgress':
      return t('towerRailMergedProgress', { merged: item.merged, total: item.total });
    case 'allAbandoned':
      return t('towerRailAllAbandoned', { n: item.n });
    case 'idle':
      return t('towerRailIdle');
  }
}

/**
 * 快照降级原因的**文案 key**（双端共用同一套 key，各自 i18n 域里提供词条）。
 *
 * 返回 `null` = 无需提示（`ok` 或尚未拉取）。
 * **绝不**为降级编造看板数据 —— 每个原因都对应一句「为什么看不到 + 下一步」。
 */
export type TowerDegradeReason =
  | 'not-initialized'
  | 'unowned-legacy'
  | 'owned-by-other-session'
  | 'version-mismatch'
  | 'malformed'
  | 'unreadable';

export function towerDegradeReason(snapshot: TowerSnapshot | undefined): TowerDegradeReason | null {
  if (!snapshot || snapshot.status === 'ok') return null;
  return snapshot.status;
}

/** 降级原因的 i18n key。**单一真源**（双端共用）—— UI 里严禁写
 *  `` t(`towerDegrade_${reason}`) `` 这种模板串：它会退化成 `as never` 强转，
 *  把「词条漏配」从编译错误降级成**运行期静默渲染空串**（对抗评审 F7）。
 *  返回类型是字面量联合，漏配词条时类型检查直接报错。 */
export function towerDegradeKey(reason: TowerDegradeReason): `towerDegrade_${TowerDegradeReason}` {
  return `towerDegrade_${reason}`;
}

/** 评审闸门是否「干净可合并」（供 UI 给绿灯；未知 status 一律不给绿灯）。 */
export function reviewGateClean(status: string): boolean {
  return status === 'clean';
}

/** mission 是否为终态（merged / abandoned）。**completed 不是终态** —— 非 clean 评审会翻回 active。 */
export function missionTerminal(status: string): boolean {
  return status === 'merged' || status === 'abandoned';
}

/** 名册条目是否「意外死亡」（需要先诊断，而非一键复活）。 */
export function rosterUnexpectedDeath(entry: { died: boolean; stoppedByUser: boolean }): boolean {
  return entry.died && !entry.stoppedByUser;
}

/** 任务状态枚举。 */
export type TowerMissionStatus =
  | 'planned'
  | 'active'
  | 'completed'
  | 'blocked'
  | 'paused'
  | 'merged'
  | 'abandoned';

/**
 * 任务状态的 i18n key。**单一真源**（双端共用，契约 24）。
 * 未知状态返回 null，调用方以原字符串兜底展示（不报错、不丢失新状态）。
 */
export function towerMissionStatusKey(status: string): `towerMissionStatus_${TowerMissionStatus}` | null {
  switch (status) {
    case 'planned':
    case 'active':
    case 'completed':
    case 'blocked':
    case 'paused':
    case 'merged':
    case 'abandoned':
      return `towerMissionStatus_${status}`;
    default:
      return null;
  }
}

/** 名册角色枚举。 */
export type TowerRosterKind = 'worker' | 'reviewer';

/**
 * 名册角色的 i18n key。**单一真源**（双端共用，契约 24）。
 * 未知角色返回 null，调用方以原字符串兜底展示。
 */
export function towerRosterKindKey(kind: string): `towerRosterKind_${TowerRosterKind}` | null {
  switch (kind) {
    case 'worker':
    case 'reviewer':
      return `towerRosterKind_${kind}`;
    default:
      return null;
  }
}

/** 评审闸门合并建议枚举。 */
export type TowerReviewMerge = 'merge' | 'fix-then-merge' | 'hold';

/** 评审闸门合并建议的 i18n key。未知建议返回 null。 */
export function towerReviewMergeKey(merge: string): `towerReviewMerge_${'merge' | 'fix_then_merge' | 'hold'}` | null {
  switch (merge) {
    case 'merge':
      return 'towerReviewMerge_merge';
    case 'fix-then-merge':
      return 'towerReviewMerge_fix_then_merge';
    case 'hold':
      return 'towerReviewMerge_hold';
    default:
      return null;
  }
}

/** 评审闸门状态的 i18n key。clean 状态返回 key，非 clean（如 p1-1items 动态串）返回 null 兜底。 */
export function towerReviewStatusKey(status: string): 'towerReviewStatus_clean' | null {
  if (status === 'clean') return 'towerReviewStatus_clean';
  return null;
}
