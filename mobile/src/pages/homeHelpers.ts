import { SESSION_STATUS_RANK, statusRank } from '@shared/sessionFamily';
import type { RaceViewModel } from '@shared/raceViewModel';

import type { SessionSortData, SessionSortKey } from '../components/sessionTree';
import { translate, type MobileMsgKey } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
import {
  readMobileHomeCollapsed,
  readMobileHomeGroupSteps,
  writeMobileHomeCollapsed,
  writeMobileHomeGroupSteps,
} from '../store/uiPreferenceStore';
import { appendEmptyPositionGroups, groupSessionsByProject, type ProjectGroup, type WorkspaceRef } from './projectGroups';

export const STAGE_KEYS: Record<string, MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 赛马是否处于「正在跑」：未终结且无任何需人工介入的状态。 */
export function isRaceRunning(r: RaceViewModel<string>): boolean {
  return (
    r.stage !== 'done' &&
    !r.interrupted &&
    !r.error &&
    !r.awaitingDecision &&
    !r.awaitingFinalize
  );
}

/** 赛马紧急度评分（排序优先级 SSOT）：待决策(3) > 异常/未交付(2) > 进行中(1) */
export function racePriorityScore(r: RaceViewModel<string>): number {
  if (r.awaitingDecision || r.awaitingFinalize) return 3;
  if (r.error || r.interrupted) return 2;
  return 1;
}

export function compareHomeRace(a: RaceViewModel<string>, b: RaceViewModel<string>): number {
  const diff = racePriorityScore(b) - racePriorityScore(a);
  if (diff !== 0) return diff;
  return b.updatedAt - a.updatedAt;
}

export function stageLabelForRace(
  race: RaceViewModel<string>,
  t: (key: MobileMsgKey) => string,
): string {
  if (race.error || race.needsAttention) {
    return t('raceHomeStripError');
  }
  if (race.interrupted) {
    return t('racePillStopped');
  }
  if (race.awaitingDecision || race.awaitingFinalize) {
    return t('raceStageJudging');
  }
  if (race.stage === 'planning') {
    return race.roles?.racerC ? t('raceStagePlanningThree') : t('raceStagePlanning');
  }
  if (race.stage === 'building' && race.repairRound) {
    return t('raceStageRepairing');
  }
  return t(STAGE_KEYS[race.stage] ?? 'raceStagePlanning');
}

export const PINNED_GROUP_KEY = '__pinned__';

/** 折叠状态按 host 维度落盘（空 hostId 归 unpaired）；编解码/旧键回退全部委托共享中心。 */
export function readStoredCollapsed(hostId = ''): Record<string, boolean> {
  return readMobileHomeCollapsed(hostId);
}

export function writeStoredCollapsed(value: Record<string, boolean>, hostId = '', options?: { preserveOnFailure?: boolean }): void {
  writeMobileHomeCollapsed(hostId, value, options);
}

/** 读展开阶段（按 host）：`[0, TREE_ALL_STEP]` 钳制与 200 条上限由共享中心负责。 */
export function readStoredGroupSteps(hostId = ''): Record<string, number> {
  return readMobileHomeGroupSteps(hostId);
}

export function writeStoredGroupSteps(value: Record<string, number>, hostId = '', options?: { preserveOnFailure?: boolean }): void {
  writeMobileHomeGroupSteps(hostId, value, options);
}

/** 按位置分组；命名工作区优先于 cwd 项目（worktree 会话归源项目组），纯聊天归「聊天」组。 */
export function groupSessions(
  sorted: SessionSummary[],
  workspaces: ReadonlyArray<WorkspaceRef>,
  sortKey: SessionSortKey,
  chatLabel = translate('groupChatLabel'),
  emptyUniverse?: ReadonlyArray<SessionSummary>,
  sortData?: SessionSortData,
): ProjectGroup<SessionSummary>[] {
  const result = groupSessionsByProject(sorted, workspaces, chatLabel);
  if (result.length > 1) {
    const rankOf = (s: SessionSummary): number => {
      if (sortData) return sortData.familyRanks.get(s.id) ?? sortData.rankOf(s);
      return s.archivedAt != null ? SESSION_STATUS_RANK.idle : statusRank(s.status);
    };
    const recencyOf = (s: SessionSummary): number =>
      sortData ? (sortData.familyTimes.get(s.id) ?? s.updatedAt) : s.updatedAt;
    const minGroupRank = (g: ProjectGroup<SessionSummary>): number =>
      g.sessions.length ? Math.min(...g.sessions.map(rankOf)) : SESSION_STATUS_RANK.idle;
    const maxGroupRecency = (g: ProjectGroup<SessionSummary>): number =>
      g.sessions.length ? Math.max(...g.sessions.map(recencyOf)) : 0;

    if (sortKey === 'status') {
      // 进行中优先：分组内最小家族状态梯队升序，其次组内最大家族更新时间降序（与桌面侧栏一致）。
      result.sort(
        (a, b) =>
          minGroupRank(a) - minGroupRank(b) || maxGroupRecency(b) - maxGroupRecency(a),
      );
    } else if (sortKey === 'updated') {
      // 更新时间：按组内最大家族更新时间降序（考虑子代与赛马冒泡，避免纯首条时间偏差）。
      result.sort((a, b) => maxGroupRecency(b) - maxGroupRecency(a));
    }
    // created：沿用 groupSessionsByProject 基于已按 createdAt 降序排好之列表的首次出现顺序。
  }
  return emptyUniverse ? appendEmptyPositionGroups(result, emptyUniverse, workspaces) : result;
}
