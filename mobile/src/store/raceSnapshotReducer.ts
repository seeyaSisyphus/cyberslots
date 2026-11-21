/**
 * raceSnapshotReducer — 手机端 `remoteStore` 的赛马单调快照消费助手。
 *
 * 将版本游标判断、跳号补拉与老版本 `RemoteRaceGroup` 回落集中在本叶子模块，
 * 避免 `remoteStore.ts` 控制流继续膨胀（arch-budget-guard）。
 */

import {
  classifyRaceSnapshotPull,
  classifyRaceSnapshotPush,
  fallbackRemoteGroupToViewModel,
  type RaceSnapshotCursor,
} from '@shared/raceSnapshotSync';
import type { RaceViewModel, RemoteRaceGroup, RemoteRaceUpdatedEvent } from '../rpc/protocol';

export interface MobileRaceStateSlice {
  races: RemoteRaceGroup[];
  raceViewModels: Record<string, RaceViewModel<string>>;
  raceCursors: Record<string, RaceSnapshotCursor>;
}

/**
 * 整表 `race.list` 的可选仲裁上下文（向后兼容：不传时走推送标记兜底）：
 * - `pinnedRaceIds`：本次拉取在途期间由推送新插入/更新的 raceId，缺席时保留；
 * - `baselineCursors`：拉取发起时的游标基线；当前游标严格更新（含基线缺项的新推送赛马）即保留。
 */
export interface RaceListPullOptions {
  pinnedRaceIds?: ReadonlySet<string>;
  baselineCursors?: Readonly<Record<string, RaceSnapshotCursor>>;
}

/**
 * 未显式传 options 时的兜底：记录自上次整表拉取以来被推送过的 raceId。
 * 只保护一轮 —— 下一次整表拉取仍缺席即视为真正删除，避免已删赛马被永久复活。
 */
const pushedSinceFullPull = new Set<string>();

function cursorAdvanced(
  current: RaceSnapshotCursor | undefined,
  baseline: RaceSnapshotCursor | undefined,
): boolean {
  if (!current) return false;
  // 基线里没有这场（= 拉取发起后才推送进来的新赛马）也算严格更新。
  if (!baseline) return true;
  if (current.producerEpoch !== baseline.producerEpoch) {
    return current.producerEpoch > baseline.producerEpoch;
  }
  if (current.seq !== baseline.seq) return current.seq > baseline.seq;
  return current.revision > baseline.revision;
}

function incomingHead(race: RemoteRaceGroup): { producerEpoch?: number; seq?: number; revision?: number } {
  return {
    producerEpoch: race.producerEpoch ?? race.viewModel?.head.producerEpoch,
    seq: race.seq ?? race.viewModel?.head.seq,
    revision: race.revision ?? race.viewModel?.head.revision,
  };
}

function normalizeCursor(
  state: MobileRaceStateSlice,
  raceId: string,
): RaceSnapshotCursor | undefined {
  // 若该赛马当前不在 races 列表（典型：断开重连清表或单测 beforeEach 重置 races: []），
  // 不得被历史残余游标卡住新入列表的首包快照。
  if (!state.races.some((r) => r.id === raceId)) return undefined;
  return state.raceCursors[raceId];
}

function upsertOrdered(list: readonly RemoteRaceGroup[], race: RemoteRaceGroup): RemoteRaceGroup[] {
  return [race, ...list.filter((r) => r.id !== race.id)];
}

/** 显式拉取或命令响应的单场投影单调覆写。 */
export function applyRacePullSingle(
  state: MobileRaceStateSlice,
  incoming: RemoteRaceGroup,
): MobileRaceStateSlice {
  const head = incomingHead(incoming);
  const cur = normalizeCursor(state, incoming.id);
  const verdict = classifyRaceSnapshotPull(cur, head);
  if (!verdict.apply) return state;

  const vm = fallbackRemoteGroupToViewModel(incoming);
  const nextCursors = { ...state.raceCursors };
  if (verdict.nextCursor) {
    nextCursors[incoming.id] = verdict.nextCursor;
  } else {
    delete nextCursors[incoming.id];
  }
  return {
    races: upsertOrdered(state.races, incoming),
    raceViewModels: { ...state.raceViewModels, [incoming.id]: vm },
    raceCursors: nextCursors,
  };
}

/**
 * 显式拉取 `race.list` 列表的整表或按会话局刷覆盖。
 * 整表拉取可用 `options` 保守保留「拉取在途期间被推送、但快照里还没有」的赛马；
 * 未传 options 时由 `reduceRaceUpdatedPush` 记下的推送标记兜底一轮。
 */
export function applyRacePullList(
  state: MobileRaceStateSlice,
  list: RemoteRaceGroup[],
  sessionIdOrOptions?: string | RaceListPullOptions,
  maybeOptions?: RaceListPullOptions,
): MobileRaceStateSlice {
  // 第三参历史上是 sessionId；同时兼容直接把 options 当第三参传入（不传 sessionId 的整表拉取）。
  const sessionId = typeof sessionIdOrOptions === 'string' ? sessionIdOrOptions : undefined;
  const options =
    typeof sessionIdOrOptions === 'string' ? maybeOptions : sessionIdOrOptions ?? maybeOptions;
  // 调用方给了仲裁上下文就完全以它为准；整表拉取未给上下文时才用推送标记兜底。
  // 按会话局刷的语义是「本会话明确返回了什么」，不能用全局推送标记反向复活成员。
  const usePushFallback =
    !sessionId &&
    options?.pinnedRaceIds === undefined &&
    options?.baselineCursors === undefined;
  // 重连/清表后列表为空：历史推送标记没有可保护的成员，清掉避免跨生命周期复活。
  if (!sessionId && state.races.length === 0) pushedSinceFullPull.clear();
  const prevById = new Map(state.races.map((r) => [r.id, r]));
  const nextCursors: Record<string, RaceSnapshotCursor> = sessionId ? { ...state.raceCursors } : {};
  const nextVms: Record<string, RaceViewModel<string>> = sessionId ? { ...state.raceViewModels } : {};
  const mergedList: RemoteRaceGroup[] = [];
  const incomingIds = new Set(list.map((r) => r.id));

  const shouldKeepAbsent = (raceId: string): boolean => {
    if (options?.pinnedRaceIds?.has(raceId)) return true;
    if (
      options?.baselineCursors !== undefined &&
      cursorAdvanced(state.raceCursors[raceId], options.baselineCursors[raceId])
    ) {
      return true;
    }
    return usePushFallback && pushedSinceFullPull.has(raceId);
  };

  const keepRace = (race: RemoteRaceGroup): void => {
    mergedList.push(race);
    nextVms[race.id] = state.raceViewModels[race.id] ?? fallbackRemoteGroupToViewModel(race);
    const cur = state.raceCursors[race.id];
    if (cur) nextCursors[race.id] = cur;
  };

  for (const incoming of list) {
    const head = incomingHead(incoming);
    const cur = state.races.some((r) => r.id === incoming.id) ? state.raceCursors[incoming.id] : undefined;
    const verdict = classifyRaceSnapshotPull(cur, head);
    const prev = prevById.get(incoming.id);
    if (!verdict.apply && prev) {
      // 已有推送游标更新：慢速 race.list 快照不得把成员/游标降级。
      keepRace(prev);
      continue;
    }
    mergedList.push(incoming);
    nextVms[incoming.id] = fallbackRemoteGroupToViewModel(incoming);
    if (verdict.nextCursor) nextCursors[incoming.id] = verdict.nextCursor;
  }

  if (!sessionId) {
    // 整表拉取：state 里有、incoming 里没有的赛马默认视为已删除；仅保留被钉住/游标更新的在途推送。
    for (const race of state.races) {
      if (incomingIds.has(race.id) || !shouldKeepAbsent(race.id)) continue;
      keepRace(race);
    }
    // 标记只保护这一轮；下一轮整表仍缺席就是真正删除（missing === deleted 语义不被破坏）。
    pushedSinceFullPull.clear();
    return { races: mergedList, raceViewModels: nextVms, raceCursors: nextCursors };
  }

  // 按会话局刷：不属于本会话的赛马原样保留，属于本会话且缺席的按同一套在途推送规则仲裁。
  const preserved: RemoteRaceGroup[] = [];
  for (const r of state.races) {
    if (incomingIds.has(r.id)) continue;
    const belongs = r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId);
    if (shouldKeepAbsent(r.id)) {
      preserved.push(r);
      nextVms[r.id] = state.raceViewModels[r.id] ?? fallbackRemoteGroupToViewModel(r);
      const cur = state.raceCursors[r.id];
      if (cur) nextCursors[r.id] = cur;
      continue;
    }
    if (belongs) {
      delete nextCursors[r.id];
      delete nextVms[r.id];
      continue;
    }
    preserved.push(r);
  }
  // 已出现在局部列表里的赛马不再需要兜底标记；本会话保留的推送标记留待下一次整表拉取裁决。
  for (const id of incomingIds) pushedSinceFullPull.delete(id);

  return {
    races: [...mergedList, ...preserved].sort((a, b) => b.updatedAt - a.updatedAt),
    raceViewModels: nextVms,
    raceCursors: nextCursors,
  };
}

/** `race.updated` 推送单调消费结果。 */
export function reduceRaceUpdatedPush(
  state: MobileRaceStateSlice,
  payload: RemoteRaceUpdatedEvent,
): { nextState?: MobileRaceStateSlice; fetchRaceId?: string; refetchAll?: boolean } {
  const { raceId } = payload;
  const race = payload.race;
  const vm = payload.viewModel as RaceViewModel<string> | undefined;
  const hasSnapshot = Boolean(race || vm);
  const head = {
    producerEpoch: payload.producerEpoch ?? race?.producerEpoch ?? vm?.head.producerEpoch,
    seq: payload.seq ?? race?.seq ?? vm?.head.seq,
    revision: payload.revision ?? race?.revision ?? vm?.head.revision,
  };
  const cur = normalizeCursor(state, raceId);
  const decision = classifyRaceSnapshotPush(cur, { ...head, hasSnapshot });

  if (decision.kind === 'discard') return {};
  // 任何非丢弃推送都证明这场比当前快照新（含 brand-new 赛马）；整表拉取若先回，
  // 兜底标记保证它不会被不含该场的旧列表删掉。
  pushedSinceFullPull.add(raceId);
  if (decision.kind === 'refetchAll') return { refetchAll: true };
  if (decision.kind === 'gap') return { fetchRaceId: raceId };
  if (!race && !vm) return { refetchAll: true };

  const resolvedVm = (vm ?? fallbackRemoteGroupToViewModel(race!)) as RaceViewModel<string>;
  const resolvedRace: RemoteRaceGroup =
    race ?? {
      id: resolvedVm.id,
      prompt: resolvedVm.prompt,
      stage: resolvedVm.stage,
      repairRound: resolvedVm.repairRound,
      parentSessionId: resolvedVm.parentSessionId,
      roles: resolvedVm.roles as RemoteRaceGroup['roles'],
      sessions: { ...resolvedVm.sessions },
      roleViews: resolvedVm.roleViews as RemoteRaceGroup['roleViews'],
      finalPlanVersion: resolvedVm.finalPlanVersion,
      hasFinalPlan: resolvedVm.hasFinalPlan,
      awaitingDecision: resolvedVm.awaitingDecision,
      awaitingFinalize: resolvedVm.awaitingFinalize,
      preJudgeReviewing: resolvedVm.preJudgeReviewing,
      maxRepairRounds: resolvedVm.maxRepairRounds,
      createdAt: resolvedVm.createdAt,
      updatedAt: resolvedVm.updatedAt,
      producerEpoch: resolvedVm.head.producerEpoch,
      seq: resolvedVm.head.seq,
      revision: resolvedVm.head.revision,
      viewModel: resolvedVm as RemoteRaceGroup['viewModel'],
    };
  const nextCursors = { ...state.raceCursors };
  if (decision.nextCursor) {
    nextCursors[raceId] = decision.nextCursor;
  } else {
    delete nextCursors[raceId];
  }
  return {
    nextState: {
      races: upsertOrdered(state.races, resolvedRace),
      raceViewModels: { ...state.raceViewModels, [raceId]: resolvedVm },
      raceCursors: nextCursors,
    },
  };
}
