import type { SessionMeta } from './types';
import type { BackgroundTaskStatus } from './backgroundTask';
import { hasActiveBackgroundWork } from './toolPresentation';

/**
 * 切引擎分支（`chained`）在数据上仍是独立新会话：
 * - 仍有活跃成员（`running` / `awaiting`，或经 `activeIds` 传入的投递中/后台运行中会话）时，
 *   按 `sessionId` 逐个保留全部活跃成员 —— 父子同时在跑时绝不能折叠掉任何一个，确保总控台
 *   卡片、Active Tasks 计数、Stop all 与桌面萌宠都能看到并独立操作每个仍在运行的会话。
 * - 仅当整条链全部结束后，才沿 `parentId` 链收敛为最近活动的一名代表（`updatedAt` →
 *   `createdAt` → 深度），避免已完成历史在平铺看板上重复堆叠同标题卡片。
 *
 * （历史背景：旧实现会物理冒泡祖先链 updatedAt 致父卡时间失真；现改为排序期
 * computeFamilyTimestamps 家族推导，父级自身 updatedAt 保持真实。）
 *
 * 普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
 */
export interface BoardSessionSelectionOptions {
  /** 外部补充的活跃会话 id（如发送/主进程投递在途、引擎后台任务存活）。 */
  activeIds?: ReadonlySet<string>;
}

interface ChainMember {
  session: SessionMeta;
  depth: number;
  rootId: string;
}

function turnActive(session: SessionMeta): boolean {
  return session.status === 'running' || session.status === 'awaiting';
}

function isBoardMemberActive(session: SessionMeta, activeIds?: ReadonlySet<string>): boolean {
  return turnActive(session) || Boolean(activeIds?.has(session.id));
}

function preferChainMember(candidate: ChainMember, current: ChainMember): boolean {
  if (candidate.session.updatedAt !== current.session.updatedAt) {
    return candidate.session.updatedAt > current.session.updatedAt;
  }
  if (candidate.session.createdAt !== current.session.createdAt) {
    return candidate.session.createdAt > current.session.createdAt;
  }
  return candidate.depth > current.depth;
}

function preferredChainMember(members: ChainMember[]): ChainMember | undefined {
  let best: ChainMember | undefined;
  for (const member of members) if (!best || preferChainMember(member, best)) best = member;
  return best;
}

export function collapseChainedAncestors(
  sessions: SessionMeta[],
  opts?: BoardSessionSelectionOptions,
): SessionMeta[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const families = new Map<string, ChainMember[]>();
  for (const session of sessions) {
    let root = session;
    let depth = 0;
    const seen = new Set([session.id]);
    while (root.chained && root.parentId) {
      const parent = byId.get(root.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      root = parent;
      depth += 1;
    }
    const member = { session, depth, rootId: root.id };
    const family = families.get(root.id);
    if (family) family.push(member);
    else families.set(root.id, [member]);
  }

  const visible = new Set<string>();
  const activeIds = opts?.activeIds;
  for (const family of families.values()) {
    const active = family.filter((member) => isBoardMemberActive(member.session, activeIds));
    if (active.length === 0) {
      const representative = preferredChainMember(family);
      if (representative) visible.add(representative.session.id);
      continue;
    }
    for (const member of active) visible.add(member.session.id);
  }
  if (visible.size === sessions.length) return sessions;
  return sessions.filter((s) => visible.has(s.id));
}

/** 看板候选会话谓词：排除归档、赛马角色、临时分支与 xagent 派生子会话。 */
export function isBoardCandidateSession(session: SessionMeta): boolean {
  return !session.archived && !session.raceId && !session.sidechat && session.derivedKind !== 'xagent';
}

/**
 * 收集看板外部活跃会话 id（发送/主进程投递在途、引擎后台任务存活）。
 * 仅遍历看板候选会话，与 `MissionControl` / `PetWindow` / `useBoardInboxCount` 同源。
 */
export function collectBoardActiveSessionIds(
  sessions: readonly SessionMeta[],
  sending: Readonly<Record<string, boolean>>,
  dispatching: Readonly<Record<string, boolean>>,
  bgRunning: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  let ids: Set<string> | undefined;
  for (const s of sessions) {
    if (!isBoardCandidateSession(s)) continue;
    const inFlight = Boolean(sending[s.id] || dispatching[s.id]);
    const bgActive = isBackgroundRunning(s.status, undefined, inFlight, bgRunning.has(s.id));
    if (inFlight || bgActive) {
      if (!ids) ids = new Set<string>();
      ids.add(s.id);
    }
  }
  return ids;
}

/** 总控台与萌宠共用的会话展示集；内部角色排除，已全部结束的 chained 链收敛为最近会话。 */
export function selectBoardSessions(
  sessions: SessionMeta[],
  opts?: BoardSessionSelectionOptions,
): SessionMeta[] {
  return collapseChainedAncestors(sessions.filter(isBoardCandidateSession), opts);
}

/** 总控台入口与任务栏共用的待处理角标计数：折叠 chained 祖先后的 awaiting/error 会话 + 非归档赛马宿主待处理数。 */
export function countBoardInbox(
  sessions: SessionMeta[],
  hostRaces?: ReadonlyMap<string, { hasAwaiting: boolean }>,
  opts?: BoardSessionSelectionOptions,
): number {
  let count = 0;
  for (const m of selectBoardSessions(sessions, opts)) {
    if (m.status === 'awaiting' || m.status === 'error') count += 1;
  }
  if (hostRaces && hostRaces.size > 0) {
    const archivedIds = new Set<string>();
    for (const s of sessions) {
      if (s.archived) archivedIds.add(s.id);
    }
    for (const [hostId, summary] of hostRaces) {
      if (summary.hasAwaiting && !archivedIds.has(hostId)) count += 1;
    }
  }
  return count;
}

/** 引擎后台任务计数快照（`background.status` 的 alive/pending）。 */
export interface BackgroundCounts {
  alive: number;
  pending: number;
}

/**
 * 回合已收尾、但引擎侧仍有后台任务存活或待接续 —— 双端「后台运行中」的唯一门槛。
 *
 * 只有 `idle` / `closed` / `starting` 才有这个语义：`running` / `awaiting` 由会话自身
 * 状态表达，`error` 优先显示错误；投递在途（`dispatching`）也不算 —— 那一拍主进程
 * 正在起回合。`starting` 本身只是引擎生命周期，但预热期间若已有真实后台任务/XAgent
 * 在跑，仍必须按后台运行表达（否则握手中的会话会把后台工作藏起来）。
 *
 * 调用点可再叠加自有优先级（手机端赛马 `raceAwaiting` 等），但**不得另写计数门槛**
 * （此前桌面看板/侧栏筛选/萌宠/手机端排序各写一份，`bgPending` 一处漏读就让
 * 「后台运行中」的会话掉进「最近完成」或沉到列表末尾）。
 */
export function isBackgroundRunning(
  status: SessionMeta['status'],
  bg: BackgroundCounts | undefined,
  dispatching = false,
  tasksOrActive?: boolean | readonly { status: BackgroundTaskStatus }[],
): boolean {
  if (dispatching) return false;
  if (status !== 'idle' && status !== 'closed' && status !== 'starting') return false;
  if (typeof tasksOrActive === 'boolean') return hasActiveBackgroundWork(bg, undefined) || tasksOrActive;
  return hasActiveBackgroundWork(bg, tasksOrActive);
}

/**
 * 看板泳道归属。`backgroundRunning` 由调用点按 {@link isBackgroundRunning} 算好
 * （需要读该会话的 `bgPending`，本模块不持有 UI 状态）。
 *
 * **后台任务在跑 = 进行中**：主进程在 `turn.ended` 带 `backgroundPending` 时刻意不盖
 * `completedAt`、不发完成通知，看板若只看 `completedAt` 就会把仍在跑后台任务的会话
 * 塞进「最近完成」（旧轮次的时间戳还在），首轮即派发的会话甚至从看板消失。
 *
 * 被打断仍优先于后台存活：那是用户唯一能看到「继续执行」入口的泳道，且卡面徽章
 * 仍按 bg 显示「后台运行中」—— 两处语义不冲突（一个决定卡片放哪、一个决定卡面文案）。
 */
export function boardSessionLane(
  session: SessionMeta,
  dispatching = false,
  backgroundRunning = false,
): 'inbox' | 'interrupted' | 'running' | 'done' | null {
  if (session.status === 'awaiting' || session.status === 'error') return 'inbox';
  if (session.interrupted) return 'interrupted';
  if (session.status === 'running' || dispatching || backgroundRunning) return 'running';
  return session.completedAt != null ? 'done' : null;
}
