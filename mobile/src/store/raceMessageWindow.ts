import type { RpcClient } from '../rpc/client';
import type { RaceViewModel, RemoteMessage, RemoteRaceGroup, RemoteRaceRole, RemoteStreamSnapshot } from '../rpc/protocol';
import {
  applyOlderSlice,
  canApplyOlderSlice,
  hasOlderMessages,
  mergeTailWindow,
  olderPageAnchorId,
  windowFromTail,
  type MessageWindow,
} from '../pages/messageWindow';
import {
  OLDER_PAGE_MAX_WITH_ANCHOR,
  adaptivePageLimit,
  fetchOlderRacePage,
  learnPageBytes,
  loadRaceTailWindow,
} from '../services/remoteRpc';
import {
  reconcileThinkingEndedWithItems,
  seedStreamEntry,
  type SeedStreamOptions,
  type StreamBufferEntry,
} from './streamBuffer';

const RACE_TAIL_LIMIT = 120;
const RACE_OLDER_CHUNK = 80;
const RACE_OLDER_MAX_RETRIES = 2;

export type RaceOlderLoadResult = 'applied' | 'satisfied' | 'failed';

export interface LoadOlderRaceOptions {
  beforeApply?: (hasGap: boolean) => void;
  waitForIdle?: (shouldAbort: () => boolean) => Promise<boolean>;
}

export interface RaceMessageSliceState {
  races: RemoteRaceGroup[];
  raceViewModels?: Record<string, RaceViewModel<string>>;
  raceMessages: Record<string, RemoteMessage[]>;
  raceMessageWindows: Record<string, MessageWindow>;
  streamBySession?: Record<string, StreamBufferEntry>;
  thinkingBySession?: Record<string, StreamBufferEntry>;
}

type SetRaceSlice = (
  partial:
    | Partial<RaceMessageSliceState>
    | ((state: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
) => void;

type GetRaceSlice = () => RaceMessageSliceState;

let raceWindowEpoch = 0;
/** 按泳道单调递增的尾窗请求序号：慢响应晚于新响应到达时自动丢弃，防旧快照覆写新进展。 */
const laneTailSeq = new Map<string, number>();
/** 当前仍有在途尾窗拉取的泳道计数：兜底定时轮询据此跳过重叠请求，防网络抖动堆积。 */
const laneTailInFlight = new Map<string, number>();
/** 活跃赛马泳道流式订阅引用计数（按 sessionId）：防快关快开 / StrictMode 双挂载误发退订。 */
const activeLaneSubs = new Map<string, number>();

/** 断连/unpair 时推进代次，确保在途的 race.messages 响应不回写已清空的 store。 */
export function bumpRaceWindowEpoch(): void {
  raceWindowEpoch += 1;
  laneTailSeq.clear();
  laneTailInFlight.clear();
  activeLaneSubs.clear();
}

export function isRaceTailInFlight(raceId: string, role: RemoteRaceRole): boolean {
  return (laneTailInFlight.get(`${raceId}:${role}`) ?? 0) > 0;
}

export function acquireLaneSub(sessionId: string): number {
  const next = (activeLaneSubs.get(sessionId) ?? 0) + 1;
  activeLaneSubs.set(sessionId, next);
  return next;
}

export function releaseLaneSub(sessionId: string): boolean {
  const left = (activeLaneSubs.get(sessionId) ?? 1) - 1;
  if (left <= 0) {
    activeLaneSubs.delete(sessionId);
    return true;
  }
  activeLaneSubs.set(sessionId, left);
  return false;
}

export function isLaneSubActive(sessionId: string): boolean {
  return (activeLaneSubs.get(sessionId) ?? 0) > 0;
}

function resolveRaceRoleSessionId(
  races: readonly RemoteRaceGroup[],
  raceId: string,
  role: RemoteRaceRole,
  raceViewModels?: Record<string, RaceViewModel<string>>,
): string | undefined {
  return raceViewModels?.[raceId]?.sessions?.[role] ?? races.find((r) => r.id === raceId)?.sessions?.[role];
}

export function raceWindowSessionId(
  races: readonly RemoteRaceGroup[],
  raceId: string,
  role: RemoteRaceRole,
  raceViewModels?: Record<string, RaceViewModel<string>>,
): string {
  const sid = resolveRaceRoleSessionId(races, raceId, role, raceViewModels);
  return sid ? `${raceId}:${role}:${sid}` : `${raceId}:${role}`;
}

function buildLiveSeedPatch(
  state: RaceMessageSliceState,
  sessionId: string | undefined,
  items: readonly RemoteMessage[],
  stream?: RemoteStreamSnapshot,
  thinking?: RemoteStreamSnapshot,
  opts?: SeedStreamOptions,
): Partial<Pick<RaceMessageSliceState, 'streamBySession' | 'thinkingBySession'>> {
  if (!sessionId) return {};
  const patch: Partial<Pick<RaceMessageSliceState, 'streamBySession' | 'thinkingBySession'>> = {};
  if (stream && state.streamBySession) {
    const cur = state.streamBySession[sessionId];
    const next = seedStreamEntry(cur, stream, opts);
    if (next && next !== cur) {
      patch.streamBySession = { ...state.streamBySession, [sessionId]: next };
    }
  }
  if (state.thinkingBySession) {
    const cur = state.thinkingBySession[sessionId];
    const next = thinking?.text
      ? seedStreamEntry(cur, thinking, opts)
      : reconcileThinkingEndedWithItems(cur, items);
    if (next && next !== cur) {
      patch.thinkingBySession = { ...state.thinkingBySession, [sessionId]: next };
    }
  }
  return patch;
}

/** 赛马泳道尾部窗口拉取与前缀融合：已向上翻开的前缀在轮询/刷新期间保留，
 *  不因尾部刷新丢顶；带按泳道请求序号护栏防乱序覆盖，并顺带种子化活跃流基线。 */
export async function loadRaceMessagesAction(
  client: RpcClient,
  set: SetRaceSlice,
  get: GetRaceSlice,
  raceId: string,
  role: RemoteRaceRole,
  opts?: SeedStreamOptions,
): Promise<boolean> {
  const epoch = raceWindowEpoch;
  const key = `${raceId}:${role}`;
  const reqSeq = (laneTailSeq.get(key) ?? 0) + 1;
  laneTailSeq.set(key, reqSeq);
  laneTailInFlight.set(key, (laneTailInFlight.get(key) ?? 0) + 1);
  try {
    const result = await loadRaceTailWindow(client, raceId, role, RACE_TAIL_LIMIT);
    if (epoch !== raceWindowEpoch) return false;
    // 已有更新的尾窗请求发出：放弃本次较老快照，绝不用旧数据覆写新内容。
    if (laneTailSeq.get(key) !== reqSeq) return true;
    set((state) => {
      const winSid = raceWindowSessionId(state.races, raceId, role, state.raceViewModels);
      const roleSessionId = resolveRaceRoleSessionId(state.races, raceId, role, state.raceViewModels);
      const prev = state.raceMessageWindows[key];
      // 同一次会话且已有前部/尾部缓存、且 total 未退到当前窗口起点之前时融合保留前缀；
      // 重跑/换角色会话或首次加载则以 tail 为起点重建窗口。
      const canMerge =
        prev != null &&
        prev.sessionId === winSid &&
        prev.items.length > 0 &&
        result.total >= prev.start;
      const nextWin = canMerge
        ? mergeTailWindow(prev, result.total, result.items)
        : windowFromTail(winSid, result.total, result.items);
      return {
        raceMessageWindows: { ...state.raceMessageWindows, [key]: nextWin },
        raceMessages: { ...state.raceMessages, [key]: nextWin.items },
        ...buildLiveSeedPatch(state, roleSessionId, nextWin.items, result.stream, result.thinking, opts),
      };
    });
    return true;
  } catch {
    // 已被更新请求取代的旧失败不汇报为失败，防止闪出错误态覆盖在途新请求。
    if (epoch === raceWindowEpoch && laneTailSeq.get(key) !== reqSeq) return true;
    // 失败保留旧缓存：lane Sheet 据此区分「仍在加载/加载失败」与「真的没有输出」。
    return false;
  } finally {
    if (epoch === raceWindowEpoch) {
      const left = (laneTailInFlight.get(key) ?? 1) - 1;
      if (left <= 0) laneTailInFlight.delete(key);
      else laneTailInFlight.set(key, left);
    }
  }
}

/** 赛马泳道向上翻页（先回填内部缺口，再加载紧邻窗口上方的历史页）。 */
export async function loadOlderRaceMessagesAction(
  client: RpcClient,
  set: SetRaceSlice,
  get: GetRaceSlice,
  raceId: string,
  role: RemoteRaceRole,
  opts?: LoadOlderRaceOptions,
): Promise<RaceOlderLoadResult> {
  const epoch = raceWindowEpoch;
  const key = `${raceId}:${role}`;
  const adaptiveKey = `race:${key}`;
  const initialSnap = get().raceMessageWindows[key];
  if (!initialSnap || !hasOlderMessages(initialSnap)) return 'satisfied';

  try {
    for (let attempt = 0; attempt <= RACE_OLDER_MAX_RETRIES; attempt++) {
      if (epoch !== raceWindowEpoch) return 'failed';
      const snap = get().raceMessageWindows[key];
      if (!snap || snap.sessionId !== initialSnap.sessionId) return 'failed';
      if (!hasOlderMessages(snap)) return 'satisfied';

      const gap = snap.gap;
      const chunk = Math.min(adaptivePageLimit(adaptiveKey, RACE_OLDER_CHUNK), OLDER_PAGE_MAX_WITH_ANCHOR);
      const fetchStart = gap ? Math.max(gap.start, gap.end - chunk) : Math.max(0, snap.start - chunk);
      const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
      if (limit <= 0) return 'satisfied';

      const anchorId = olderPageAnchorId(snap);
      const page = await fetchOlderRacePage(client, raceId, role, fetchStart, limit, anchorId, snap.total);
      if (!page || epoch !== raceWindowEpoch) return 'failed';
      learnPageBytes(adaptiveKey, page.items.length, page.items);

      if (opts?.waitForIdle) {
        const idleOk = await opts.waitForIdle(() => {
          if (epoch !== raceWindowEpoch) return true;
          const latest = get().raceMessageWindows[key];
          return !latest || latest.sessionId !== snap.sessionId || !canApplyOlderSlice(latest, snap, fetchStart, page.items);
        });
        if (!idleOk) {
          const latest = get().raceMessageWindows[key];
          if (epoch !== raceWindowEpoch || !latest || latest.sessionId !== initialSnap.sessionId) return 'failed';
          if (attempt < RACE_OLDER_MAX_RETRIES && hasOlderMessages(latest)) continue;
          return 'failed';
        }
      }

      const cur = get().raceMessageWindows[key];
      if (epoch !== raceWindowEpoch || !cur || cur.sessionId !== snap.sessionId) return 'failed';
      const preview = applyOlderSlice(cur, snap, fetchStart, page.items, page.total);
      if (!preview) {
        if (attempt < RACE_OLDER_MAX_RETRIES && hasOlderMessages(cur)) continue;
        return 'failed';
      }
      if (preview === 'satisfied') return 'satisfied';

      opts?.beforeApply?.(Boolean(cur.gap));
      let applied = false;
      set((state) => {
        const latest = state.raceMessageWindows[key];
        const res = latest ? applyOlderSlice(latest, snap, fetchStart, page.items, page.total) : null;
        if (!res || res === 'satisfied') return state;
        applied = true;
        return {
          raceMessageWindows: { ...state.raceMessageWindows, [key]: res.next },
          raceMessages: { ...state.raceMessages, [key]: res.next.items },
        };
      });
      if (applied) return 'applied';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
