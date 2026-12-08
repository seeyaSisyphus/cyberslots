/**
 * sidebarModel — 侧栏的**纯函数层**（无 React、无 JSX、无 DOM）。
 *
 * 从 `Sidebar.tsx` 抽出（契约 448 叶子模块抽取 / 契约 452 体量棘轮）：
 *   1. 成员谓词（isSidebarMember / isLiveWorkspaceMember / isLiveProjectMember）；
 *   2. 分组 groupSessions（含工作区按家族活跃度动态排序）/ filterEmptyGroups / applyFilter；
 *   3. 树序扁平化 arrange / computeTreeRailLines 与树形导轨几何常量（契约 157 / 291）；
 *   4. 展示投影：formatSidebarSessionTitle（标题尾随括号绝对路径降噪）、
 *      projectWorkspaceName（多根同名工作区消歧，契约 318 —— 只读投影，不改落库名）；
 *   5. flattenVisibleSidebarIds（`shortcuts.ts` 的 Alt+↑/↓ 视觉树序单一真源）；
 *   6. 赛马状态按宿主预聚合（消除每行 Object.values(races) 的 O(N×M) 扫描）。
 *
 * 依赖方向：本模块只依赖 `@shared/*` 与 `workspaceContext`；禁止 import 任何组件
 * （避免 Sidebar ↔ 子模块循环依赖）。
 */

import { GROUP_VISIBLE_DEFAULT } from '@shared/groupExpand';
import {
  arrangeSessionTree,
  computeTreeRailLines,
  RAIL_BASE_X,
  RAIL_LEAD_W,
  RAIL_LINE_COLOR,
  RAIL_STEP,
  type RailLine,
} from '@shared/sessionTree';
import {
  bubbleFamilyRanks,
  computeFamilyTimestamps,
  SESSION_STATUS_RANK,
  withDerivedFamilyNodes,
  type DerivedFamilySignal,
} from '@shared/sessionFamily';
import {
  NO_HOST_RACE as EMPTY_HOST_RACE_SUMMARY,
  resolveSessionActivity,
  summarizeHostRaces,
  type HostRaceSummary,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import type { RaceViewModel } from '@shared/raceViewModel';
import { baseName } from '@shared/format';
import { workspaceDisplayName } from '@shared/workspaceName';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import type { WorktreePendingSummary } from '@shared/ipc';
import type { SidebarFilter } from '../../store/chatStore';
import { isSidebarMember, pathBaseName, pathKey, sessionProjectKey } from '../../workspaceContext';
// 契约 448：公开符号原名重导出（成员谓词真源已下沉到 workspaceContext，避免循环依赖）。
export { isSidebarMember };

// ------------------------------------------------------------- predicates

/** Workspace 组的「未归档侧栏成员」谓词：移除守卫与批量归档作用域同源。 */
export function isLiveWorkspaceMember(meta: SessionMeta, workspaceId: string): boolean {
  return isSidebarMember(meta) && !meta.archived && meta.workspaceId === workspaceId;
}

/** Project 组的「未归档侧栏成员」谓词：谓词与 groupSessions 项目分组同源
 *  （inProject：worktree 会话归源仓库组；无 workspaceId 或其 workspaceId 不在
 *  现有工作区集内（孤儿）才算本项目成员）。 */
export function isLiveProjectMember(meta: SessionMeta, cwd: string, wsIds: Set<string>): boolean {
  return isSidebarMember(meta) && !meta.archived && inProject(meta, cwd) && (!meta.workspaceId || !wsIds.has(meta.workspaceId));
}

let cachedLiveWsSessions: readonly SessionMeta[] | undefined;
let cachedLiveWsIds: ReadonlySet<string> = new Set();

/** 按 sessions 引用缓存「存在未归档侧栏成员的 workspaceId 集」—— 同源契约 134，
 *  避免每个 WorkspaceGroup 在高频流式 set() 时全表线性扫描数百条会话。 */
export function liveWorkspaceIdSet(sessions: readonly SessionMeta[]): ReadonlySet<string> {
  if (sessions === cachedLiveWsSessions) return cachedLiveWsIds;
  const set = new Set<string>();
  for (const meta of sessions) {
    if (isSidebarMember(meta) && !meta.archived && meta.workspaceId) {
      set.add(meta.workspaceId);
    }
  }
  cachedLiveWsSessions = sessions;
  cachedLiveWsIds = set;
  return set;
}

let cachedLiveProjSessions: readonly SessionMeta[] | undefined;
let cachedLiveProjWorkspaces: readonly WorkspaceInfo[] | undefined;
let cachedLiveProjKeys: ReadonlySet<string> = new Set();

/** 按 (sessions, workspaces) 引用缓存「存在未归档侧栏成员的 projectKey 集」——
 *  与 isLiveProjectMember 严格同源（契约 134），把 25+ ProjectGroup 的每次流式
 *  selector 从 O(groups × sessions × pathKey) 降为 O(1) 指针命中 + 哈希查询。 */
export function liveProjectKeySet(
  sessions: readonly SessionMeta[],
  workspaces: readonly WorkspaceInfo[] | undefined,
): ReadonlySet<string> {
  if (sessions === cachedLiveProjSessions && workspaces === cachedLiveProjWorkspaces) {
    return cachedLiveProjKeys;
  }
  const wsIds = new Set<string>();
  if (workspaces) {
    for (const w of workspaces) wsIds.add(w.id);
  }
  const set = new Set<string>();
  for (const meta of sessions) {
    if (
      isSidebarMember(meta) &&
      !meta.archived &&
      meta.chatMode === 'work' &&
      (!meta.workspaceId || !wsIds.has(meta.workspaceId))
    ) {
      set.add(pathKey(sessionProjectKey(meta)));
    }
  }
  cachedLiveProjSessions = sessions;
  cachedLiveProjWorkspaces = workspaces;
  cachedLiveProjKeys = set;
  return set;
}

/** 项目组成员判定：分组键与 groupSessions 同源（worktree 会话归源仓库主
 *  工作区根），路径比较经 pathKey 归一化（Windows 不区分大小写/斜杠向）。 */
export function inProject(x: SessionMeta, cwd: string): boolean {
  return x.chatMode === 'work' && pathKey(sessionProjectKey(x)) === pathKey(cwd);
}

// --------------------------------------------------------------- grouping

export interface Groups {
  /** 置顶对话 — 置顶区，排在 Workspaces 之前；从原分组（workspace/project/chat）移出。 */
  pinned: SessionMeta[];
  workspaces: Array<{ workspace: WorkspaceInfo; sessions: SessionMeta[] }>;
  projects: Array<{ cwd: string; name: string; sessions: SessionMeta[] }>;
  chats: SessionMeta[];
}

/** 分组排序口径（与 FilterMenu「更新时间 / 进行中优先 / 创建时间」同源）。 */
export type SidebarSort = SidebarFilter['sort'];

/** 「进行中优先」排序所需的运行时在途信号（全可选；缺省仅看 SessionMeta.status）。
 *  新调用点优先提供 `activities`（共享裁决快照整表）；旧字段保留以兼容既有调用点。 */
export interface SidebarSortSignals {
  /** 共享活跃态快照（单一真源；优先于下面逐项信号）。 */
  activities?: ReadonlyMap<string, SessionActivitySnapshot>;
  /** 前端发送在途（chatStore.sending）。 */
  sending?: Readonly<Record<string, boolean>>;
  /** 主进程投递在途（chatStore.dispatching，覆盖 cron/赛马等自动来源）。 */
  dispatching?: Readonly<Record<string, boolean>>;
  /** 按宿主预聚合的赛马列表（indexRacesByHost 产物）。 */
  raceIndex?: ReadonlyMap<string, RaceViewModel[]>;
  /** 后台任务运行中会话 id 集（与 useBackgroundRunningIds / bgPending 同源）。 */
  bgRunning?: ReadonlySet<string>;
  /** 派生/不可见子代理（如 XAgent）向宿主冒泡的排序信号（不改变真实 SessionMeta）。 */
  derivedFamilySignals?: Readonly<Record<string, DerivedFamilySignal>>;
}

/** 旧 signals 输入的统一裁决：没有整表快照时按逐项信号交给共享核，避免手写 hint/rank 拼装。 */
function activityForSort(
  m: SessionMeta,
  signals: SidebarSortSignals | undefined,
  legacyBgRunning: ReadonlySet<string> | undefined,
): SessionActivitySnapshot {
  const fromTable = signals?.activities?.get(m.id);
  if (fromTable) return fromTable;
  return resolveSessionActivity({
    status: m.status,
    sending: Boolean(signals?.sending?.[m.id]),
    dispatching: Boolean(signals?.dispatching?.[m.id]),
    bgActive: (signals?.bgRunning ?? legacyBgRunning)?.has(m.id) ?? false,
    interrupted: Boolean(m.interrupted),
    locked: m.locked,
    hostRace: summarizeHostRaces(signals?.raceIndex?.get(m.id)),
  });
}

/** 计算单个会话在「进行中优先」下的有效梯队（数值越小越靠前）。
 *  已归档节点自身回落空闲梯队，避免已归档旧错污染未归档祖先，
 *  同时允许子树中活跃后代的状态穿透归档中间层继续向上冒泡。 */
export function sessionRankForSort(
  m: Pick<SessionMeta, 'id' | 'status' | 'archived' | 'interrupted'>,
  signals?: SidebarSortSignals,
): number {
  if (m.archived) return SESSION_STATUS_RANK.idle;
  const fromTable = signals?.activities?.get(m.id);
  if (fromTable) return fromTable.rank;
  return resolveSessionActivity({
    status: m.status,
    sending: Boolean(signals?.sending?.[m.id]),
    dispatching: Boolean(signals?.dispatching?.[m.id]),
    bgActive: signals?.bgRunning?.has(m.id) ?? false,
    interrupted: Boolean(m.interrupted),
    hostRace: summarizeHostRaces(signals?.raceIndex?.get(m.id)),
  }).rank;
}

function minGroupRank(
  list: SessionMeta[],
  familyRanks: ReadonlyMap<string, number>,
  signals?: SidebarSortSignals,
): number {
  let best: number = SESSION_STATUS_RANK.idle;
  for (const m of list) {
    const r = familyRanks.get(m.id) ?? sessionRankForSort(m, signals);
    if (r < best) best = r;
  }
  return best;
}

export function groupSessions(
  sessions: SessionMeta[],
  workspaces: WorkspaceInfo[],
  allSessions: SessionMeta[],
  sort: SidebarSort = 'updated',
  signals?: SidebarSortSignals,
): Groups {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const pinned: SessionMeta[] = [];
  const chats: SessionMeta[] = [];
  const byWs = new Map<string, SessionMeta[]>();
  // 项目组键 = pathKey(sessionProjectKey(s))：worktree 会话归进源仓库主工作区根
  // （不另立组）；pathKey 归一化吸收 cwd（realpath 反斜杠）与 repoRoot（git
  // 输出正斜杠/大小写）的表示差。rawByKey 记首个原始路径作显示/操作载体。
  const byCwd = new Map<string, SessionMeta[]>();
  const rawByKey = new Map<string, string>();
  const pushProject = (s: SessionMeta): void => {
    const raw = sessionProjectKey(s);
    const k = pathKey(raw);
    if (!byCwd.has(k)) {
      byCwd.set(k, []);
      rawByKey.set(k, raw);
    }
    byCwd.get(k)!.push(s);
  };

  for (const s of sessions) {
    // 置顶的会话收纳进置顶组，不再占原分组（归类而非复制）。
    if (s.pinned) {
      pinned.push(s);
      continue;
    }
    if (s.workspaceId && wsIds.has(s.workspaceId)) {
      byWs.set(s.workspaceId, [...(byWs.get(s.workspaceId) ?? []), s]);
    } else if (s.chatMode === 'work') {
      pushProject(s);
    } else {
      chats.push(s);
    }
  }

  // Project 组常驻：会话全部归档（或被筛选器滤空）后项目不消失，空置显示。
  // cwd 集合与排序时间戳都从全量列表推导，谓词与上面的分组规则一致。
  // 排序时间用家族时间戳（分支活动 = 项目最近使用；含 XAgent 等派生信号）。
  const familyTimes = computeFamilyTimestamps(
    withDerivedFamilyNodes(allSessions, signals?.derivedFamilySignals, '__xagent__'),
  );
  const latestByCwd = new Map<string, number>();
  // 「按创建时间」口径：项目不存在显式 createdAt，取组内成员最早创建时间作为
  // 项目诞生时刻（与工作区 workspace.createdAt 同语义：先出现的排前面）。
  const createdByCwd = new Map<string, number>();
  for (const s of allSessions) {
    // 隐藏成员（sidechat/赛马角色）不撑起空项目组：常驻只认侧栏成员的归档态。
    if (!isSidebarMember(s) || s.pinned || s.chatMode !== 'work' || (s.workspaceId && wsIds.has(s.workspaceId))) continue;
    const k = pathKey(sessionProjectKey(s));
    if (!byCwd.has(k)) {
      byCwd.set(k, []);
      rawByKey.set(k, sessionProjectKey(s));
    }
    latestByCwd.set(k, Math.max(latestByCwd.get(k) ?? 0, familyTimes.get(s.id) ?? s.updatedAt));
    createdByCwd.set(k, Math.min(createdByCwd.get(k) ?? Number.POSITIVE_INFINITY, s.createdAt));
  }

  // 工作区组级活跃时间戳：组内（未归档/已归档都算）侧栏成员的家族时间戳最大值，
  // 与 workspace.createdAt 取较大值 —— 空工作区仍有稳定的创建序，有活动的按活跃度上浮。
  const wsLatest = new Map<string, number>();
  for (const w of workspaces) wsLatest.set(w.id, w.createdAt ?? 0);
  for (const s of allSessions) {
    if (!isSidebarMember(s) || !s.workspaceId) continue;
    if (!wsLatest.has(s.workspaceId)) continue;
    wsLatest.set(s.workspaceId, Math.max(wsLatest.get(s.workspaceId) ?? 0, familyTimes.get(s.id) ?? s.updatedAt));
  }

  const familyRanks =
    sort === 'status' ? bubbleFamilyRanks(allSessions, (m) => sessionRankForSort(m, signals)) : undefined;

  const wsGroups = workspaces.map((workspace) => ({ workspace, sessions: byWs.get(workspace.id) ?? [] }));
  wsGroups.sort((a, b) => {
    if (sort === 'created') return (b.workspace.createdAt ?? 0) - (a.workspace.createdAt ?? 0);
    if (familyRanks) {
      const rDiff =
        minGroupRank(a.sessions, familyRanks, signals) - minGroupRank(b.sessions, familyRanks, signals);
      if (rDiff !== 0) return rDiff;
    }
    return (wsLatest.get(b.workspace.id) ?? 0) - (wsLatest.get(a.workspace.id) ?? 0);
  });

  const projGroups = [...byCwd.entries()].map(([k, list]) => {
    const cwd = rawByKey.get(k) ?? k;
    // 展示名走共享 pathBaseName：磁盘根 cwd（如 C:\）不能落成空标题。
    return { cwd, name: pathBaseName(cwd), sessions: list };
  });
  projGroups.sort((a, b) => {
    const ka = pathKey(a.cwd);
    const kb = pathKey(b.cwd);
    if (sort === 'created') {
      return (createdByCwd.get(kb) ?? 0) - (createdByCwd.get(ka) ?? 0);
    }
    if (familyRanks) {
      const rDiff =
        minGroupRank(a.sessions, familyRanks, signals) - minGroupRank(b.sessions, familyRanks, signals);
      if (rDiff !== 0) return rDiff;
    }
    return (latestByCwd.get(kb) ?? 0) - (latestByCwd.get(ka) ?? 0);
  });

  return { pinned, workspaces: wsGroups, projects: projGroups, chats };
}

/** 侧栏渲染前的分组可见性过滤：开启时只保留当前展示集里仍有会话的
 *  工作区/项目组。pinned/chats 不受影响；空项目组常驻的数据口径仍保留在
 *  groupSessions 内，关闭开关即可恢复。 */
export function filterEmptyGroups(
  groups: Groups,
  hideEmptyGroups: boolean,
  keepWorkspaceIds?: ReadonlySet<string>,
): Groups {
  if (!hideEmptyGroups) return groups;
  return {
    ...groups,
    workspaces: groups.workspaces.filter((g) => g.sessions.length > 0 || keepWorkspaceIds?.has(g.workspace.id) === true),
    projects: groups.projects.filter((g) => g.sessions.length > 0),
  };
}

// export：快捷键模块（shortcuts.ts）复用同一谓词算「Alt 系会话切换」的可见序列。
// allSessions = 家族宇宙（全量会话，含归档/赛马角色/sidechat 这些不进侧栏的成员）：
// 家族时间戳必须基于它计算，否则不可见子孙（如 sidechat 回合）的活动顶不起父行；
// 展示子集只负责呈现与筛选。缺省回落到展示集（单测/无隐藏子孙场景）。
export function applyFilter(
  sessions: SessionMeta[],
  f: SidebarFilter,
  pending: WorktreePendingSummary,
  allSessions: SessionMeta[] = sessions,
  bgRunning?: ReadonlySet<string>,
  signals?: SidebarSortSignals,
): SessionMeta[] {
  // 归档的会话不进侧栏 — 只在「已归档」入口里查看。
  let out = sessions.filter((s) => !s.archived);
  const effectiveSignals: SidebarSortSignals =
    !bgRunning || signals?.bgRunning ? signals ?? {} : { ...signals, bgRunning };
  if (f.status !== 'all') {
    // 四类非 all 严格互斥，判据只认共享裁决的 displayPhase：
    // running/awaiting/error/done 各取一相；interrupted/starting 只在「全部」可见。
    out = out.filter((s) => {
      const phase = activityForSort(s, effectiveSignals, bgRunning).displayPhase;
      switch (f.status) {
        case 'running':
          return phase === 'running';
        case 'awaiting':
          return phase === 'awaiting';
        case 'error':
          return phase === 'error';
        case 'done':
          return phase === 'idle';
        default:
          return true;
      }
    });
  }
  if (f.unreadOnly) out = out.filter((s) => Boolean(s.unread || effectiveSignals?.activities?.get(s.id)?.sidechatUnread));
  // 仅看待合流：有待合流提交（ahead>0）/未提交改动（dirty）/冲突解决中
  // （merging）的隔离会话；不在汇总表里（探测失败/非隔离）一律视为无待合流。
  if (f.pendingMergeOnly) out = out.filter((s) => !!s.worktree && !!pending[s.id] && (pending[s.id]!.merging || pending[s.id]!.ahead > 0 || pending[s.id]!.dirty));
  const familyTimes = computeFamilyTimestamps(
    withDerivedFamilyNodes(allSessions, signals?.derivedFamilySignals, '__xagent__'),
  );
  if (f.sort === 'created') {
    return [...out].sort((a, b) => b.createdAt - a.createdAt);
  }
  if (f.sort === 'status') {
    const rankOf = (m: SessionMeta): number => sessionRankForSort(m, effectiveSignals);
    const familyRanks = bubbleFamilyRanks(allSessions, rankOf);
    return [...out].sort((a, b) => {
      const rDiff = (familyRanks.get(a.id) ?? rankOf(a)) - (familyRanks.get(b.id) ?? rankOf(b));
      if (rDiff !== 0) return rDiff;
      return (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt);
    });
  }
  return [...out].sort((a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt));
}

// ---------------------------------------------------------- tree ordering

/** Order sessions so fork branches (including engine-switch chained branches)
 *  nest under their nearest *visible* ancestor with depth+1 indentation.
 *  子会话沿 parentId 链挂到最近一个仍可见的祖先下（父归档/被筛选隐藏时不提升
 *  为一级）；整条祖先链都不可见才兜底 root。数据不动，父还原后自动缩回原位。
 *  allSessions 仅用于沿链向上找最近可见祖先；锚点只在当前展示集里挑，跨组不拼。 */
export interface ArrangedRow {
  meta: SessionMeta;
  depth: number;
}

export function arrange(sessions: SessionMeta[], allSessions: SessionMeta[]): ArrangedRow[] {
  return arrangeSessionTree(sessions, allSessions, { maxDepth: 3 }).map(({ item, depth }) => ({
    meta: item,
    depth,
  }));
}

/** 分组内默认可见的会话上限（共享阶梯单一真源 `@shared/groupExpand`）：渲染与导航序列共用。 */
export const GROUP_VISIBLE_LIMIT = GROUP_VISIBLE_DEFAULT;

/** 二级组「展开更多」分页上限的键（工作区按 id、项目按归一化路径键）。 */
export function groupLimitKey(kind: 'ws' | 'proj', key: string): string {
  return `${kind}:${key}`;
}

/**
 * 按渲染期「分页切片 + 嵌套分支折叠」过滤 arrange 行 —— 与 `ArrangedRows` 的
 * 可见性算法逐行同构：先按上限切片，再沿深度栈剔除被折叠父行的整棵子树。
 * （渲染处 `visibleRows = rows.slice(0, visibleCount)`，此处顺序必须一致。）
 */
function visibleArrangedRows(
  rows: ArrangedRow[],
  limit: number,
  collapsedBranches: ReadonlySet<string> | undefined,
): ArrangedRow[] {
  const sliced = rows.length > limit ? rows.slice(0, limit) : rows;
  if (!collapsedBranches || collapsedBranches.size === 0) return sliced;
  const out: ArrangedRow[] = [];
  const stack: { depth: number; collapsed: boolean }[] = [];
  for (const row of sliced) {
    while (stack.length && stack[stack.length - 1]!.depth >= row.depth) stack.pop();
    const hidden = stack.some((e) => e.collapsed);
    if (!hidden) out.push(row);
    stack.push({ depth: row.depth, collapsed: collapsedBranches.has(row.meta.id) });
  }
  return out;
}

/**
 * 侧栏真实渲染树序的可见会话 ID 列表（`shortcuts.ts` 的 Alt+↑/↓ 单一真源）：
 * Pinned → Workspaces → Projects → Chats；组内走 arrange 分支序。
 *
 * **可见性判据与渲染严格同源**（缺一不可，否则会出现「导航进看不见的会话」）：
 *   1. 一级分类折叠（pinned / workspaces / projects / chats）整段让位；
 *   2. 二级工作区/项目折叠整组让位；
 *   3. 组内「展开更多」分页上限（`groupVisibleLimits`，缺省 `GROUP_VISIBLE_LIMIT`）；
 *   4. 嵌套分支折叠（`collapsedBranches`，父行收起后其后代不参与导航）。
 * 前两条状态原先是组件本地 state，现与 3/4 一并上收到 `sidebarLayoutStore`。
 */
export interface SidebarTreeOrder {
  pinnedCollapsed?: boolean;
  wsCollapsed?: boolean;
  projCollapsed?: boolean;
  chatCollapsed?: boolean;
  collapsedWorkspaces?: Record<string, boolean>;
  collapsedProjects?: Record<string, boolean>;
  /** 二级组分页上限（键 = groupLimitKey）；缺省按 GROUP_VISIBLE_LIMIT。 */
  groupVisibleLimits?: Record<string, number>;
  /** 嵌套分支折叠集合（与 ArrangedRows 同源）。 */
  collapsedBranches?: ReadonlySet<string>;
  /** 家族宇宙（arrange 找最近可见祖先用，与展示集同源）。 */
  allSessions: SessionMeta[];
}

export function flattenVisibleSidebarIds(groups: Groups, order: SidebarTreeOrder): string[] {
  const ids: string[] = [];
  const limitOf = (key: string): number => order.groupVisibleLimits?.[key] ?? GROUP_VISIBLE_LIMIT;
  const push = (list: SessionMeta[], limit: number): void => {
    for (const row of visibleArrangedRows(arrange(list, order.allSessions), limit, order.collapsedBranches)) {
      ids.push(row.meta.id);
    }
  };
  if (groups.pinned.length > 0 && !order.pinnedCollapsed) push(groups.pinned, Number.POSITIVE_INFINITY);
  if (!order.wsCollapsed) {
    for (const g of groups.workspaces) {
      if (order.collapsedWorkspaces?.[g.workspace.id]) continue;
      push(g.sessions, limitOf(groupLimitKey('ws', g.workspace.id)));
    }
  }
  if (!order.projCollapsed) {
    for (const g of groups.projects) {
      if (order.collapsedProjects?.[pathKey(g.cwd)]) continue;
      push(g.sessions, limitOf(groupLimitKey('proj', pathKey(g.cwd))));
    }
  }
  if (!order.chatCollapsed) push(groups.chats, Number.POSITIVE_INFINITY);
  return ids;
}

// ----------------------------------------------------------- title hygiene

/** 芯片序列化残留的尾随括号绝对路径：`xxx.md(C:\Users\…)` / `xxx.md (D:/a/b)`。
 *  只认「括号内以盘符、POSIX/UNC 根或 ~ 开头」的尾部片段 —— 普通括号备注
 *  （如「修复 (第二版)」）绝不剥。 */
const TRAILING_ABS_PATH_RE = /\s*[（(]\s*(?:[A-Za-z]:[\\/]|~[\\/]|\\\\|\/)[^()（）]*[)）]\s*$/;

/** 侧栏行标题展示投影：剥掉尾随的括号绝对路径噪声（`chat-at-skills.md(C:\Users\…)`
 *  → `chat-at-skills.md`）。**纯展示**：overflow Tip 与重命名输入框仍用原始标题，
 *  持久层 `SessionMeta.title` 一个字节都不动（契约 318 只读投影）。 */
export function formatSidebarSessionTitle(title: string): string {
  if (!title) return title;
  const stripped = title.replace(TRAILING_ABS_PATH_RE, '').trim();
  return stripped.length > 0 ? stripped : title;
}

// ------------------------------------------------- workspace name projection

export interface WorkspaceNameProjection {
  /** 弹性主名（多根自动名 = 首目录基名）。 */
  main: string;
  /** 固定尾标：已移除行内尾标展示（恒为 null），保留字段保持类型兼容。 */
  tail: string | null;
}

/** 多根同名工作区展示（契约 318）：**只读投影**，不改 `@shared/workspaceName`
 *  的落库逻辑与 `WorkspaceInfo.name`。自动拼名多根工作区只展示首目录基名，
 *  去除行内尾随 `+N` / `+ 第二目录名` 挤占（目录详情由右侧悬浮卡承载）；
 *  用户显式命名的工作区一律按原名展示。 */
export function projectWorkspaceName(
  workspace: WorkspaceInfo,
  _all?: readonly WorkspaceInfo[],
): WorkspaceNameProjection {
  const folders = workspace.folders;
  if (folders.length <= 1 || workspace.name !== workspaceDisplayName(folders)) {
    return { main: workspace.name, tail: null };
  }
  const first = baseName(folders[0] ?? '');
  return { main: first || workspace.name, tail: null };
}

// ------------------------------------------------------------ race index

/** 赛马状态按宿主会话预聚合（共享真源 `@shared/sessionActivity`，契约 202）。
 *  本项目只保留旧 `HostRaceState` 门面兼容：共享 summary + 最近一场完整模型。
 *  侧栏新代码直接消费 `useSessionActivity*`，不再走这里拼活跃态。 */
export interface HostRaceState extends HostRaceSummary {
  /** 名下有进行中的赛马（含等人工处理；被打断的不算）。 */
  busy: boolean;
  /** 旧行尾提示字段：只映射共享相位 awaiting/running；interrupted 独立为 null。 */
  hint: 'awaiting' | 'running' | null;
  /** 名下最近一场赛马（标题右侧徽标数据源），按共享 latestId 从原 list 找回。 */
  latest: RaceViewModel | null;
}

export const EMPTY_RACES: Record<string, RaceViewModel> = {};
export const EMPTY_RACE_LIST: RaceViewModel[] = [];
export const NO_HOST_RACE: HostRaceState = {
  ...EMPTY_HOST_RACE_SUMMARY,
  busy: false,
  hint: null,
  latest: null,
};

export { indexRacesByHost } from '@shared/sessionActivity';

/** 薄适配：共享 `summarizeHostRaces` 定相位/正交位，latest 按 latestId 从原 list 找回。 */
export function hostRaceState(list: RaceViewModel[] | undefined): HostRaceState {
  if (!list || list.length === 0) return NO_HOST_RACE;
  const summary = summarizeHostRaces(list);
  return {
    ...summary,
    busy: summary.active,
    hint: summary.phase === 'awaiting' ? 'awaiting' : summary.phase === 'running' ? 'running' : null,
    latest: summary.latestId ? (list.find((g) => g.id === summary.latestId) ?? null) : null,
  };
}

// ------------------------------------------------------------ tree rails（唯一真源 @shared/sessionTree，契约 202）

export { computeTreeRailLines, RAIL_BASE_X, RAIL_LEAD_W, RAIL_LINE_COLOR, RAIL_STEP };
export type { RailLine };
