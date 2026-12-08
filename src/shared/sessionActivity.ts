import type { BackgroundTaskStatus } from './backgroundTask';
import { isBackgroundRunning, type BackgroundCounts } from './boardSessions';
import type { RaceStage } from './race';
import { effectiveSessionRank, SESSION_STATUS_RANK } from './sessionFamily';
import type { SessionStatus } from './types';

/** 对话回合自身处于运行或等待应答态（不同于 starting 引擎握手中）。 */
export function isSessionTurnActive(status: SessionStatus): boolean {
  return status === 'running' || status === 'awaiting';
}

/** 会话对话层忙碌（运行中 / 等待应答 / 主进程投递在途）。 */
export function isConversationBusy(status: SessionStatus, dispatching?: boolean): boolean {
  return isSessionTurnActive(status) || Boolean(dispatching);
}

export interface ArchiveGateInput {
  locked?: boolean;
  status: SessionStatus;
  dispatching?: boolean;
  raceActive?: boolean;
  sidechatActive?: boolean;
  undoing?: boolean;
  compacting?: boolean;
}

/** 会话是否禁止归档（主进程/桌面/手机唯一真源：涵盖 running / starting / awaiting /
 *  dispatching / raceActive / sidechatActive / locked / undoing / compacting）。 */
export function isSessionArchiveBlocked(input: ArchiveGateInput): boolean {
  return Boolean(
    input.locked ||
      input.undoing ||
      input.compacting ||
      input.raceActive ||
      input.sidechatActive ||
      input.dispatching ||
      input.status === 'running' ||
      input.status === 'starting' ||
      input.status === 'awaiting',
  );
}

export interface CompactGateInput {
  archived?: boolean;
  status: SessionStatus;
  dispatching?: boolean;
  undoing?: boolean;
  compacting?: boolean;
}

/** 是否允许发起上下文压缩：starting 放行（ensureRuntime 会等就绪），running / awaiting /
 *  dispatching / undoing / compacting / archived 一律拦截。 */
export function canCompactSession(input: CompactGateInput): boolean {
  return (
    !input.archived &&
    !input.undoing &&
    !input.compacting &&
    !input.dispatching &&
    !isSessionTurnActive(input.status)
  );
}

// ------------------------------------------------------------ host race summary

/** `RaceViewModel` 的最小结构子集：宿主赛马聚合只读这些字段。
 *  `awaitingDecision/awaitingFinalize` 为必填视图语义位，`RaceGroup` 因此不兼容本类型
 *  （编排记录没有视图判定位，禁止把持久化阶段直接当活跃态真源）。 */
export interface HostRaceViewModel {
  id: string;
  parentSessionId?: string;
  stage: RaceStage;
  interrupted?: boolean;
  awaitingDecision: boolean;
  awaitingFinalize: boolean;
  activeAt?: number;
  updatedAt: number;
}

/** 赛马投影容器：桌面/手机 store 以 Record 存储，列表页以数组消费。
 *  泛型保持调用点原始 `RaceViewModel` 子类型（侧栏徽标需要完整模型，不能收窄成最小子集）。 */
export type HostRaceCollection<T extends HostRaceViewModel = HostRaceViewModel> =
  | readonly T[]
  | Readonly<Record<string, T>>;

export type HostRacePhase = 'awaiting' | 'running' | 'interrupted' | null;

/** 宿主会话名下赛马的正交事实快照（三端唯一真源）。 */
export interface HostRaceSummary {
  /** 名下存在任意赛马记录（含 config/done，用于徽标是否出现）。 */
  hasRace: boolean;
  hasAwaiting: boolean;
  hasRunning: boolean;
  hasInterrupted: boolean;
  /** 有真实工作（运行或等待人工处理）；interrupted 单独不算 active（可归档）。 */
  active: boolean;
  /** 展示相位优先级：awaiting > running > interrupted > null。 */
  phase: HostRacePhase;
  latestId: string | null;
  /** 最近一场是否非 config/done（interrupted 也算，用于徽标）。 */
  latestActive: boolean;
}

export const NO_HOST_RACE: HostRaceSummary = Object.freeze({
  hasRace: false,
  hasAwaiting: false,
  hasRunning: false,
  hasInterrupted: false,
  active: false,
  phase: null,
  latestId: null,
  latestActive: false,
});

function isTerminalRaceStage(stage: RaceStage): boolean {
  return stage === 'config' || stage === 'done';
}

function isHostRaceArray<T extends HostRaceViewModel>(
  races: HostRaceCollection<T>,
): races is readonly T[] {
  return Array.isArray(races);
}

function hostRaceList<T extends HostRaceViewModel>(
  races: HostRaceCollection<T> | undefined,
): readonly T[] {
  if (!races) return [];
  return isHostRaceArray(races) ? races : Object.values(races);
}

/** 按宿主会话聚合赛马投影：侧栏/首页一次建索引，避免每行扫描整张 races。
 *  泛型只为保留调用点完整模型类型，运行语义与字段读取不变。 */
export function indexRacesByHost<T extends HostRaceViewModel>(
  races: HostRaceCollection<T> | undefined,
): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const race of hostRaceList(races)) {
    const hostId = race.parentSessionId;
    if (!hostId) continue;
    const list = index.get(hostId);
    if (list) list.push(race);
    else index.set(hostId, [race]);
  }
  return index;
}

/** 单宿主赛马聚合。`latest*` 含 config/done（徽标需要显示最近一场），
 *  正交工作位只看非 config/done；被打断的场次只进 hasInterrupted。 */
export function summarizeHostRaces(list: readonly HostRaceViewModel[] | undefined): HostRaceSummary {
  if (!list || list.length === 0) return NO_HOST_RACE;
  let hasAwaiting = false;
  let hasRunning = false;
  let hasInterrupted = false;
  let latest: HostRaceViewModel | undefined;
  for (const race of list) {
    if (
      !latest ||
      race.updatedAt > latest.updatedAt ||
      (race.updatedAt === latest.updatedAt && race.id > latest.id)
    ) {
      latest = race;
    }
    if (isTerminalRaceStage(race.stage)) continue;
    if (race.interrupted) {
      hasInterrupted = true;
      continue;
    }
    // judging 的 AI 初审在跑时没有 awaiting 位，自然落进 hasRunning。
    if (race.awaitingDecision || race.awaitingFinalize) hasAwaiting = true;
    else hasRunning = true;
  }
  return {
    hasRace: true,
    hasAwaiting,
    hasRunning,
    hasInterrupted,
    active: hasRunning || hasAwaiting,
    phase: hasAwaiting ? 'awaiting' : hasRunning ? 'running' : hasInterrupted ? 'interrupted' : null,
    latestId: latest?.id ?? null,
    latestActive: latest ? !isTerminalRaceStage(latest.stage) : false,
  };
}

/** 宿主 id → 最近活动时刻 `max(activeAt ?? updatedAt)`。只给顶层排序器用，
 *  不得进入行级状态签名（活跃流式期每帧都会变）。 */
export function collectHostRaceActiveAt(races: HostRaceCollection | undefined): Map<string, number> {
  const activeAt = new Map<string, number>();
  for (const race of hostRaceList(races)) {
    const hostId = race.parentSessionId;
    if (!hostId) continue;
    const at = race.activeAt ?? race.updatedAt;
    const prev = activeAt.get(hostId);
    if (prev === undefined || at > prev) activeAt.set(hostId, at);
  }
  return activeAt;
}

// ------------------------------------------------------------ signature

export type HostRaceSummaryCollection =
  | ReadonlyMap<string, HostRaceSummary>
  | Readonly<Record<string, HostRaceSummary>>;

function isHostRaceSummaryMap(
  hosts: HostRaceSummaryCollection,
): hosts is ReadonlyMap<string, HostRaceSummary> {
  return hosts instanceof Map;
}

/**
 * 粗粒度赛马状态签名（桌面/手机低频派生 selector 的相等性判据）。
 * 只编码低频语义位并按 host 字典序稳定排序；`activity/elapsedMs/updatedAt/activeAt/seq`
 * 等高频字段一律不入签名。`hasAwaiting/hasInterrupted` 可由 phase 恢复（混合相位中
 * 被打断位不影响后续裁决），故不单独编码；`latestId` 必须纳入（切场要触发重渲染）。
 */
export function encodeHostRaceStatusSignature(hosts: HostRaceSummaryCollection): string {
  const rows = (isHostRaceSummaryMap(hosts) ? [...hosts.entries()] : Object.entries(hosts))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([hostId, summary]) => [
      hostId,
      summary.phase,
      summary.hasRunning,
      summary.active,
      summary.hasRace,
      summary.latestId,
      summary.latestActive,
    ]);
  return JSON.stringify(rows);
}

/** 解析 {@link encodeHostRaceStatusSignature}；损坏输入回落空表（不得抛错打断渲染）。 */
export function parseHostRaceStatusSignature(
  signature: string | null | undefined,
): ReadonlyMap<string, HostRaceSummary> {
  const summaries = new Map<string, HostRaceSummary>();
  if (!signature) return summaries;
  let parsed: unknown;
  try {
    parsed = JSON.parse(signature);
  } catch {
    return summaries;
  }
  if (!Array.isArray(parsed)) return summaries;
  for (const row of parsed) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const [hostId, phase, hasRunning, active, hasRace, latestId, latestActive] = row;
    if (typeof hostId !== 'string') continue;
    const normalizedPhase: HostRacePhase =
      phase === 'awaiting' || phase === 'running' || phase === 'interrupted' ? phase : null;
    summaries.set(hostId, {
      hasRace: hasRace === true,
      hasAwaiting: normalizedPhase === 'awaiting',
      hasRunning: hasRunning === true,
      hasInterrupted: normalizedPhase === 'interrupted',
      active: active === true,
      phase: normalizedPhase,
      latestId: typeof latestId === 'string' ? latestId : null,
      latestActive: latestActive === true,
    });
  }
  return summaries;
}

// ------------------------------------------------------------ host sidechat summary

export interface HostSidechatFact {
  id: string;
  status: SessionStatus;
  sending?: boolean;
  dispatching?: boolean;
  undoing?: boolean;
  compacting?: boolean;
  bgActive?: boolean;
  unread?: boolean;
  interrupted?: unknown;
  updatedAt?: number;
}

export type HostSidechatPhase = 'awaiting' | 'running' | 'error' | 'unread' | null;

/** 宿主会话名下挂载中的 Sidechat 分支正交聚合快照。 */
export interface HostSidechatSummary {
  count: number;
  hasAwaiting: boolean;
  hasRunning: boolean;
  hasError: boolean;
  hasUnread: boolean;
  /** 存在运行中/待确认/启动中/在途分支（拦截宿主归档）。 */
  active: boolean;
  /** 存在运行中/待确认/报错/未读分支（驱动宿主标题旁按需微标）。 */
  hasAttentionOrUnread: boolean;
  /** 最高优先级跳转分支 id：awaiting > error > unread > running > 首条。 */
  priorityTargetId: string | null;
  /** 最高优先级展示相位：awaiting > running > error > unread > null。 */
  phase: HostSidechatPhase;
}

export const NO_HOST_SIDECHAT: HostSidechatSummary = Object.freeze({
  count: 0,
  hasAwaiting: false,
  hasRunning: false,
  hasError: false,
  hasUnread: false,
  active: false,
  hasAttentionOrUnread: false,
  priorityTargetId: null,
  phase: null,
});

function sidechatPhaseOf(
  hasAwaiting: boolean,
  hasRunning: boolean,
  hasError: boolean,
  hasUnread: boolean,
): HostSidechatPhase {
  if (hasAwaiting) return 'awaiting';
  if (hasRunning) return 'running';
  if (hasError) return 'error';
  if (hasUnread) return 'unread';
  return null;
}

/** 单宿主 Sidechat 分支聚合（只统计当前挂载中的活跃分支）。 */
export function summarizeHostSidechats(
  branches: readonly HostSidechatFact[] | undefined,
): HostSidechatSummary {
  if (!branches || branches.length === 0) return NO_HOST_SIDECHAT;
  let hasAwaiting = false;
  let hasRunning = false;
  let hasError = false;
  let hasUnread = false;
  let active = false;
  let priorityTargetId: string | null = null;
  let bestScore = -1;
  for (const branch of branches) {
    const branchActivity = resolveSessionActivity({
      status: branch.status,
      sending: branch.sending,
      dispatching: branch.dispatching,
      undoing: branch.undoing,
      compacting: branch.compacting,
      bgActive: branch.bgActive,
      interrupted: Boolean(branch.interrupted),
    });
    if (branchActivity.isAwaiting) hasAwaiting = true;
    if (branchActivity.isRunning) hasRunning = true;
    if (branchActivity.isError) hasError = true;
    const branchUnread = isSessionUnreadVisible(branch, branchActivity);
    if (branchUnread) hasUnread = true;
    if (branchActivity.archiveBlocked) active = true;
    const score = branchActivity.isAwaiting
      ? 4
      : branchActivity.isError
        ? 3
        : branchUnread
          ? 2
          : branchActivity.isRunning
            ? 1
            : 0;
    if (score > bestScore) {
      bestScore = score;
      priorityTargetId = branch.id;
    }
  }
  return {
    count: branches.length,
    hasAwaiting,
    hasRunning,
    hasError,
    hasUnread,
    active,
    hasAttentionOrUnread: hasAwaiting || hasRunning || hasError || hasUnread,
    priorityTargetId,
    phase: sidechatPhaseOf(hasAwaiting, hasRunning, hasError, hasUnread),
  };
}

export type HostSidechatSummaryCollection =
  | ReadonlyMap<string, HostSidechatSummary>
  | Readonly<Record<string, HostSidechatSummary>>;

/** 低频 Sidechat 状态签名（不编码 updatedAt/消息流，流式期零重渲染）。 */
export function encodeHostSidechatStatusSignature(hosts: HostSidechatSummaryCollection): string {
  const entries = hosts instanceof Map ? [...hosts.entries()] : Object.entries(hosts);
  if (entries.length === 0) return '';
  const rows = entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([hostId, s]) => [
      hostId,
      s.count,
      s.hasAwaiting ? 1 : 0,
      s.hasRunning ? 1 : 0,
      s.hasError ? 1 : 0,
      s.hasUnread ? 1 : 0,
      s.active ? 1 : 0,
      s.priorityTargetId,
    ]);
  return JSON.stringify(rows);
}

/** 解析 {@link encodeHostSidechatStatusSignature}；损坏输入安全回落空表。 */
export function parseHostSidechatStatusSignature(
  signature: string | null | undefined,
): ReadonlyMap<string, HostSidechatSummary> {
  const summaries = new Map<string, HostSidechatSummary>();
  if (!signature) return summaries;
  let parsed: unknown;
  try {
    parsed = JSON.parse(signature);
  } catch {
    return summaries;
  }
  if (!Array.isArray(parsed)) return summaries;
  for (const row of parsed) {
    if (!Array.isArray(row) || row.length < 8) continue;
    const [hostId, count, awaiting, running, error, unread, active, priorityTargetId] = row;
    if (typeof hostId !== 'string' || typeof count !== 'number') continue;
    const hasAwaiting = awaiting === 1;
    const hasRunning = running === 1;
    const hasError = error === 1;
    const hasUnread = unread === 1;
    summaries.set(hostId, {
      count,
      hasAwaiting,
      hasRunning,
      hasError,
      hasUnread,
      active: active === 1,
      hasAttentionOrUnread: hasAwaiting || hasRunning || hasError || hasUnread,
      priorityTargetId: typeof priorityTargetId === 'string' ? priorityTargetId : null,
      phase: sidechatPhaseOf(hasAwaiting, hasRunning, hasError, hasUnread),
    });
  }
  return summaries;
}

// ------------------------------------------------------------ mobile sort projections

/** 赛马对宿主会话的排序信号（移动端首页列表排序期消费）。 */
export interface RaceSortSignal {
  hint: 'running' | 'awaiting' | null;
  activeAt: number;
}

function hintOf(summary: HostRaceSummary): 'running' | 'awaiting' | null {
  return summary.phase === 'awaiting' || summary.phase === 'running' ? summary.phase : null;
}

/** 宿主会话的赛马卡片提示：只认 awaiting/running 相位，其余（打断/完赛/配置）不占位。 */
export function mobileRaceHintForSession(
  races: HostRaceCollection | undefined,
  sessionId: string,
): 'running' | 'awaiting' | null {
  return hintOf(summarizeHostRaces(hostRaceList(races).filter((race) => race.parentSessionId === sessionId)));
}

/** 宿主 id → 排序信号；相位复用 {@link summarizeHostRaces}，时间戳复用
 *  {@link collectHostRaceActiveAt}，不得另写第二套相位逻辑。 */
export function raceHostSignals(races: HostRaceCollection | undefined): Map<string, RaceSortSignal> {
  const activeAt = collectHostRaceActiveAt(races);
  const signals = new Map<string, RaceSortSignal>();
  for (const [hostId, list] of indexRacesByHost(races)) {
    signals.set(hostId, {
      hint: hintOf(summarizeHostRaces(list)),
      activeAt: activeAt.get(hostId) ?? 0,
    });
  }
  return signals;
}

// ------------------------------------------------------------ unified activity

export type SessionDisplayPhase =
  | 'running'
  | 'awaiting'
  | 'error'
  | 'interrupted'
  | 'starting'
  | 'idle';

export type SessionActivitySource = 'turn' | 'dispatch' | 'background' | 'race' | 'sidechat' | null;

export interface SessionActivityInput {
  status: SessionStatus;
  /** 桌面本地发送在途。 */
  sending?: boolean;
  /** 主进程投递在途（cron/赛马等自动来源）。 */
  dispatching?: boolean;
  /** 引擎后台任务计数快照。 */
  bg?: BackgroundCounts;
  /** 后台任务快照（可含 XAgent 派生任务）。 */
  backgroundTasks?: readonly { status: BackgroundTaskStatus }[];
  /** 后台工作活跃布尔信号（双端投影的 XAgent 等非任务事实）。 */
  bgActive?: boolean;
  /** 名下赛马聚合；缺省即无赛马。 */
  hostRace?: HostRaceSummary;
  /** 名下 Sidechat 分支聚合；缺省即无分支。 */
  hostSidechat?: HostSidechatSummary;
  /** 会话自身被打断。 */
  interrupted?: boolean;
  locked?: boolean;
  undoing?: boolean;
  compacting?: boolean;
}

/** 会话活跃态唯一裁决快照：展示相位、筛选/排序、归档闸口全部同源。 */
export interface SessionActivitySnapshot {
  inFlight: boolean;
  conversationRunning: boolean;
  bgRunning: boolean;
  /** 会话本体阻塞（awaiting/error）；会压过后台与宿主赛马/sidechat 的运行/等待信号。 */
  ownBlocking: boolean;
  isRunning: boolean;
  isAwaiting: boolean;
  isError: boolean;
  isInterrupted: boolean;
  displayPhase: SessionDisplayPhase;
  source: SessionActivitySource;
  rank: number;
  raceActive: boolean;
  sidechatActive: boolean;
  sidechatUnread: boolean;
  archiveBlocked: boolean;
}

/** 综合裁决：本体回合 > 宿主赛马 > 宿主 Sidechat > 后台任务；打断只在无其它活动时成立。 */
export function resolveSessionActivity(input: SessionActivityInput): SessionActivitySnapshot {
  const { status } = input;
  const hostRace = input.hostRace ?? NO_HOST_RACE;
  const hostSidechat = input.hostSidechat ?? NO_HOST_SIDECHAT;
  const inFlight = Boolean(input.sending || input.dispatching);
  const conversationRunning = status === 'running' || inFlight;
  // backgroundTasks 与 bgActive 是同一事实的两种投影；布尔信号为真时直接按活跃处理。
  const backgroundSignal = input.bgActive ? true : input.backgroundTasks;
  const bgRunning = !conversationRunning && isBackgroundRunning(status, input.bg, inFlight, backgroundSignal);
  const ownBlocking = status === 'awaiting' || status === 'error';
  const isRunning =
    conversationRunning || (!ownBlocking && (bgRunning || hostRace.hasRunning || hostSidechat.hasRunning));
  const isAwaiting =
    status === 'awaiting' || (!conversationRunning && !ownBlocking && (hostRace.hasAwaiting || hostSidechat.hasAwaiting));
  const isError = status === 'error' || (!conversationRunning && !ownBlocking && hostSidechat.hasError);
  const isInterrupted =
    !conversationRunning &&
    !ownBlocking &&
    !hostRace.hasAwaiting &&
    !hostRace.hasRunning &&
    !bgRunning &&
    !hostSidechat.hasAwaiting &&
    !hostSidechat.hasRunning &&
    !hostSidechat.hasError &&
    (Boolean(input.interrupted) || hostRace.hasInterrupted);
  const displayPhase: SessionDisplayPhase = conversationRunning
    ? 'running'
    : status === 'awaiting'
      ? 'awaiting'
      : status === 'error'
        ? 'error'
        : hostRace.hasAwaiting || hostSidechat.hasAwaiting
          ? 'awaiting'
          : hostRace.hasRunning || hostSidechat.hasRunning || bgRunning
            ? 'running'
            : hostSidechat.hasError
              ? 'error'
              : isInterrupted
                ? 'interrupted'
                : status === 'starting'
                  ? 'starting'
                  : 'idle';
  const source: SessionActivitySource =
    displayPhase === 'running'
      ? inFlight
        ? 'dispatch'
        : status === 'running'
          ? 'turn'
          : hostRace.hasRunning
            ? 'race'
            : hostSidechat.hasRunning
              ? 'sidechat'
              : bgRunning
                ? 'background'
                : null
      : displayPhase === 'awaiting'
        ? status === 'awaiting'
          ? 'turn'
          : hostRace.hasAwaiting
            ? 'race'
            : hostSidechat.hasAwaiting
              ? 'sidechat'
              : null
        : displayPhase === 'error'
          ? status === 'error'
            ? null
            : hostSidechat.hasError
              ? 'sidechat'
              : null
          : null;
  const sidechatHint = hostSidechat.hasRunning ? 'running' : hostSidechat.hasAwaiting ? 'awaiting' : undefined;
  const baseRank = effectiveSessionRank(status, {
    dispatching: inFlight,
    bgRunning,
    raceHint: hostRace.hasRunning ? 'running' : hostRace.hasAwaiting ? 'awaiting' : sidechatHint,
  });
  const rank =
    !ownBlocking &&
    !conversationRunning &&
    !hostRace.hasRunning &&
    !hostRace.hasAwaiting &&
    !bgRunning &&
    hostSidechat.hasError
      ? Math.min(baseRank, SESSION_STATUS_RANK.error)
      : baseRank;
  const raceActive = hostRace.active;
  const sidechatActive = hostSidechat.active;
  const sidechatUnread = hostSidechat.hasUnread;
  const archiveBlocked = isSessionArchiveBlocked({
    locked: input.locked,
    status,
    dispatching: inFlight,
    raceActive,
    sidechatActive,
    undoing: input.undoing,
    compacting: input.compacting,
  });
  return {
    inFlight,
    conversationRunning,
    bgRunning,
    ownBlocking,
    isRunning,
    isAwaiting,
    isError,
    isInterrupted,
    displayPhase,
    source,
    rank,
    raceActive,
    sidechatActive,
    sidechatUnread,
    archiveBlocked,
  };
}

export interface UnreadDisplayInput {
  status: SessionStatus;
  unread?: boolean;
  updatedAt?: number;
  interrupted?: unknown;
  locked?: boolean;
}

/**
 * 会话是否应亮「已完成未查看」未读金点（双端列表行 / 折叠组头 / 手机卡片唯一真源，契约 202）：
 *  - 本体 `unread === true`（且未被本机已读账压制），或名下 Sidechat 分支存在可见未读（`activity.sidechatUnread`）；
 *  - 本体处于可收口空闲态（`idle` / `closed`、未被打断）且综合展示相位为 `'idle'`
 *    （进行中 / 后台在跑 / 投递在途 / 赛马在跑或待决 / 待处理 / 报错 / 启动中一律不亮）。
 */
export function isSessionUnreadVisible(
  session: UnreadDisplayInput,
  activity?: Pick<SessionActivitySnapshot, 'displayPhase' | 'sidechatUnread'>,
  locallyReadAt?: number,
): boolean {
  const ownUnread =
    Boolean(session.unread) &&
    !(locallyReadAt !== undefined && locallyReadAt >= (session.updatedAt ?? 0));
  if (!ownUnread && !activity?.sidechatUnread) return false;
  if ((session.status !== 'idle' && session.status !== 'closed') || Boolean(session.interrupted)) {
    return false;
  }
  return activity ? activity.displayPhase === 'idle' : true;
}
