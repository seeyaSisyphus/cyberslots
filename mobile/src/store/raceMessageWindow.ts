import type { RpcClient } from '../rpc/client';
import type { RaceViewModel, RemoteMessage, RemoteRaceGroup, RemoteRaceRole } from '../rpc/protocol';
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
}

type SetRaceSlice = (
  partial:
    | Partial<RaceMessageSliceState>
    | ((state: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
) => void;

type GetRaceSlice = () => RaceMessageSliceState;

let raceWindowEpoch = 0;

/** 断连/unpair 时推进代次，确保在途的 race.messages 响应不回写已清空的 store。 */
export function bumpRaceWindowEpoch(): void {
  raceWindowEpoch += 1;
}

export function raceWindowSessionId(
  races: readonly RemoteRaceGroup[],
  raceId: string,
  role: RemoteRaceRole,
  raceViewModels?: Record<string, RaceViewModel<string>>,
): string {
  const sid = raceViewModels?.[raceId]?.sessions?.[role] ?? races.find((r) => r.id === raceId)?.sessions?.[role];
  return sid ? `${raceId}:${role}:${sid}` : `${raceId}:${role}`;
}

/** 赛马泳道尾部窗口拉取与前缀融合：已向上翻开的前缀在 2s 轮询期间保留，不因尾部刷新丢顶。 */
export async function loadRaceMessagesAction(
  client: RpcClient,
  set: SetRaceSlice,
  get: GetRaceSlice,
  raceId: string,
  role: RemoteRaceRole,
): Promise<boolean> {
  const epoch = raceWindowEpoch;
  try {
    const result = await loadRaceTailWindow(client, raceId, role, RACE_TAIL_LIMIT);
    if (epoch !== raceWindowEpoch) return false;
    const key = `${raceId}:${role}`;
    set((state) => {
      const winSid = raceWindowSessionId(state.races, raceId, role, state.raceViewModels);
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
      };
    });
    return true;
  } catch {
    // 失败保留旧缓存：lane Sheet 据此区分「仍在加载/加载失败」与「真的没有输出」。
    return false;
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
