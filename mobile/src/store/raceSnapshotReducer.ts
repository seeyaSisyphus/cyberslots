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

/** 显式拉取 `race.list` 列表的整表或按会话局刷覆盖。 */
export function applyRacePullList(
  state: MobileRaceStateSlice,
  list: RemoteRaceGroup[],
  sessionId?: string,
): MobileRaceStateSlice {
  const prevById = new Map(state.races.map((r) => [r.id, r]));
  const nextCursors: Record<string, RaceSnapshotCursor> = sessionId ? { ...state.raceCursors } : {};
  const nextVms: Record<string, RaceViewModel<string>> = sessionId ? { ...state.raceViewModels } : {};
  const mergedList: RemoteRaceGroup[] = [];

  for (const incoming of list) {
    const head = incomingHead(incoming);
    const cur = state.races.some((r) => r.id === incoming.id) ? state.raceCursors[incoming.id] : undefined;
    const verdict = classifyRaceSnapshotPull(cur, head);
    const prev = prevById.get(incoming.id);
    if (!verdict.apply && prev) {
      mergedList.push(prev);
      nextVms[incoming.id] = state.raceViewModels[incoming.id] ?? fallbackRemoteGroupToViewModel(prev);
      if (cur) nextCursors[incoming.id] = cur;
      continue;
    }
    mergedList.push(incoming);
    nextVms[incoming.id] = fallbackRemoteGroupToViewModel(incoming);
    if (verdict.nextCursor) nextCursors[incoming.id] = verdict.nextCursor;
  }

  if (!sessionId) {
    return { races: mergedList, raceViewModels: nextVms, raceCursors: nextCursors };
  }

  const incomingIds = new Set(list.map((r) => r.id));
  const preserved: RemoteRaceGroup[] = [];
  for (const r of state.races) {
    const belongs = r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId);
    if (belongs && !incomingIds.has(r.id)) {
      delete nextCursors[r.id];
      delete nextVms[r.id];
      continue;
    }
    if (!belongs && !incomingIds.has(r.id)) {
      preserved.push(r);
    }
  }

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
