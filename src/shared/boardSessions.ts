import type { SessionMeta } from './types';
import type { BackgroundTaskStatus } from './backgroundTask';
import { hasActiveBackgroundWork } from './toolPresentation';

/**
 * 切引擎分支（`chained`）在数据上仍是独立新会话，但视觉上“接管”父会话：
 * 同一条对话沿 parentId 链折叠，优先显示仍在活动的成员，其次显示最近活动者。
 * 返回较早的父会话续跑时，旧分支不能再把它遮住。
 *
 * 总控台是平铺看板，若不折叠，父子会以同标题出两张卡。
 * （历史背景：旧实现会物理冒泡祖先链 updatedAt 致父卡时间失真；现改为排序期
 * computeFamilyTimestamps 家族推导，父级自身 updatedAt 保持真实 —— 本折叠
 * 保留纯为去重展示。）
 *
 * 普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
 */
interface ChainMember {
  session: SessionMeta;
  depth: number;
  rootId: string;
  lineage: SessionMeta[];
}

function turnActive(session: SessionMeta): boolean {
  return session.status === 'running' || session.status === 'awaiting';
}

function preferChainMember(candidate: ChainMember, current: ChainMember): boolean {
  const candidateActive = turnActive(candidate.session);
  if (candidateActive !== turnActive(current.session)) return candidateActive;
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

export function collapseChainedAncestors(sessions: SessionMeta[]): SessionMeta[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const families = new Map<string, ChainMember[]>();
  const membersById = new Map<string, ChainMember>();
  for (const session of sessions) {
    let root = session;
    let depth = 0;
    const lineage = [session];
    const seen = new Set([session.id]);
    while (root.chained && root.parentId) {
      const parent = byId.get(root.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      root = parent;
      lineage.push(parent);
      depth += 1;
    }
    const member = { session, depth, rootId: root.id, lineage };
    membersById.set(session.id, member);
    const family = families.get(root.id);
    if (family) family.push(member);
    else families.set(root.id, [member]);
  }

  const hasChainedChild = new Set<string>();
  for (const session of sessions) {
    if (session.chained && session.parentId && byId.has(session.parentId)) hasChainedChild.add(session.parentId);
  }
  const visible = new Set<string>();
  for (const [rootId, family] of families) {
    const active = family.filter((member) => turnActive(member.session));
    if (active.length === 0) {
      const representative = preferredChainMember(family);
      if (representative) visible.add(representative.session.id);
      continue;
    }
    const terminals = family.filter((member) => !hasChainedChild.has(member.session.id));
    for (const terminal of terminals.length > 0 ? terminals : family) {
      const lineage = terminal.lineage
        .map((session) => membersById.get(session.id))
        .filter((member): member is ChainMember => member?.rootId === rootId && turnActive(member.session));
      const representative = preferredChainMember(lineage);
      if (representative) visible.add(representative.session.id);
    }
  }
  if (visible.size === sessions.length) return sessions;
  return sessions.filter((s) => visible.has(s.id));
}

/** 总控台与萌宠共用的会话展示集；内部角色与已被接管的祖先不单独展示。 */
export function selectBoardSessions(sessions: SessionMeta[]): SessionMeta[] {
  return collapseChainedAncestors(
    sessions.filter((s) => !s.archived && !s.raceId && !s.sidechat && s.derivedKind !== 'xagent'),
  );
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
