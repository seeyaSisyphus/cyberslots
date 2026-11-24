/**
 * useSessionActivity（移动端）— 会话活跃态唯一派生入口（与桌面共用 `@shared/sessionActivity`）。
 *
 * 纪律：
 *  - 低频投影在 zustand selector 内完成（会话事实 / 宿主赛马状态签名），`useMemo` 只做
 *    解析与合成；赛马 `activity/elapsedMs/updatedAt/activeAt/seq` 不进签名，流式期不重渲染。
 *  - 同一份 races 引用跨行复用模块级 WeakMap 投影结果（整表签名 + 逐宿主签名），
 *    单会话 Hook 只订阅本行签名，不因别的会话变化重渲染。
 *  - 手机端没有桌面本地 `sending` 轴：inFlight 只由远端投递 `dispatching` 决定。
 *  - `useMobileHostRaceActiveAt` 只给顶层排序器用（每帧可重算），不进入行级组件。
 */

import { useMemo } from 'react';

import {
  NO_HOST_RACE,
  collectHostRaceActiveAt,
  encodeHostRaceStatusSignature,
  indexRacesByHost,
  parseHostRaceStatusSignature,
  resolveSessionActivity,
  summarizeHostRaces,
  type HostRaceSummary,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import type { SessionStatus } from '@shared/types';
import type { RemoteStore } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { useMobileXAgentStore } from '../store/xagentRemoteActions';
import { useBackgroundRunningIds } from './useBackgroundRunningIds';

type MobileRaceRecord = RemoteStore['raceViewModels'];
type MobileSessionList = RemoteStore['sessions'];

/** sessions 数组 → id 索引缓存：同一数组引用只建一次，避免每个行级 selector 做 O(N) find。 */
const sessionIndexCache = new WeakMap<MobileSessionList, ReadonlyMap<string, MobileSessionList[number]>>();

function sessionIndex(sessions: MobileSessionList): ReadonlyMap<string, MobileSessionList[number]> {
  const cached = sessionIndexCache.get(sessions);
  if (cached) return cached;
  const index = new Map<string, MobileSessionList[number]>();
  for (const m of sessions) index.set(m.id, m);
  sessionIndexCache.set(sessions, index);
  return index;
}

/** 未知会话 id 的稳定快照（同一引用，避免每次调用换对象）。 */
const IDLE_ACTIVITY: SessionActivitySnapshot = resolveSessionActivity({ status: 'idle' });

interface SessionActivityFact {
  id: string;
  status: SessionStatus;
  dispatching: boolean;
  locked: boolean;
  interrupted: boolean;
}

const SESSION_STATUSES: readonly SessionStatus[] = [
  'starting',
  'idle',
  'running',
  'awaiting',
  'error',
  'closed',
];

function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === 'string' && (SESSION_STATUSES as readonly string[]).includes(value);
}

/** 单行事实签名：只编码活跃裁决用到的低频位，不含消息流/时间戳等高频字段。 */
function sessionFactSignature(s: RemoteStore, id: string): string {
  const m = sessionIndex(s.sessions).get(id);
  if (!m) return '';
  return JSON.stringify([
    m.id,
    m.status,
    s.dispatching[id] ? 1 : 0,
    m.locked ? 1 : 0,
    m.interrupted ? 1 : 0,
  ]);
}

function parseSessionFact(signature: string): SessionActivityFact | undefined {
  if (!signature) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(signature);
  } catch {
    return undefined;
  }
  if (!Array.isArray(row) || row.length < 5) return undefined;
  const [id, status, dispatching, locked, interrupted] = row;
  if (typeof id !== 'string' || !isSessionStatus(status)) return undefined;
  return {
    id,
    status,
    dispatching: dispatching === 1,
    locked: locked === 1,
    interrupted: interrupted === 1,
  };
}

/** 整表事实签名：逐行复用同一套低频位编码。 */
function selectSessionFactsSignature(s: RemoteStore): string {
  const rows: string[] = [];
  for (const m of s.sessions) {
    rows.push(
      JSON.stringify([
        m.id,
        m.status,
        s.dispatching[m.id] ? 1 : 0,
        m.locked ? 1 : 0,
        m.interrupted ? 1 : 0,
      ]),
    );
  }
  return rows.join('\n');
}

function parseSessionFacts(signature: string): SessionActivityFact[] {
  const facts: SessionActivityFact[] = [];
  if (!signature) return facts;
  for (const line of signature.split('\n')) {
    const fact = parseSessionFact(line);
    if (fact) facts.push(fact);
  }
  return facts;
}

interface HostRaceProjection {
  /** 整表签名（活跃表 / 聚合表共用）。 */
  signature: string;
  /** 逐宿主签名（单会话 Hook 订阅用，别的宿主变化不影响本行）。 */
  perHost: ReadonlyMap<string, string>;
}

const raceProjectionCache = new WeakMap<MobileRaceRecord, HostRaceProjection>();

/** 宿主赛马投影（同一 raceViewModels 引用只聚合一次；高频字段不入签名）。 */
function projectHostRaces(races: MobileRaceRecord): HostRaceProjection {
  const cached = raceProjectionCache.get(races);
  if (cached) return cached;
  const summaries = new Map<string, HostRaceSummary>();
  for (const [hostId, list] of indexRacesByHost(races)) {
    summaries.set(hostId, summarizeHostRaces(list));
  }
  const perHost = new Map<string, string>();
  for (const [hostId, summary] of summaries) {
    perHost.set(hostId, encodeHostRaceStatusSignature(new Map([[hostId, summary]])));
  }
  const projection: HostRaceProjection = {
    signature: encodeHostRaceStatusSignature(summaries),
    perHost,
  };
  raceProjectionCache.set(races, projection);
  return projection;
}

function selectHostRaceStatusSignature(s: RemoteStore): string {
  return projectHostRaces(s.raceViewModels).signature;
}

/** 裁决唯一出口：事实 + 宿主赛马 + 后台活跃位 → 快照。 */
function resolveActivity(
  fact: SessionActivityFact | undefined,
  hostRace: HostRaceSummary,
  bgActive: boolean,
): SessionActivitySnapshot {
  if (!fact) {
    if (!hostRace.hasRace && !bgActive) return IDLE_ACTIVITY;
    return resolveSessionActivity({ status: 'idle', bgActive, hostRace });
  }
  return resolveSessionActivity({
    status: fact.status,
    dispatching: fact.dispatching,
    locked: fact.locked,
    interrupted: fact.interrupted,
    bgActive,
    hostRace,
  });
}

function buildActivityMap(
  facts: readonly SessionActivityFact[],
  summaries: ReadonlyMap<string, HostRaceSummary>,
  backgroundIds: ReadonlySet<string>,
): ReadonlyMap<string, SessionActivitySnapshot> {
  const map = new Map<string, SessionActivitySnapshot>();
  for (const fact of facts) {
    map.set(
      fact.id,
      resolveActivity(fact, summaries.get(fact.id) ?? NO_HOST_RACE, backgroundIds.has(fact.id)),
    );
  }
  // 只有赛马宿主记录、没有会话摘要的 id 也要覆盖（角色会话不进 session.list）。
  for (const [hostId, summary] of summaries) {
    if (map.has(hostId)) continue;
    map.set(hostId, resolveActivity(undefined, summary, backgroundIds.has(hostId)));
  }
  return map;
}

/** 全表活跃快照（首页/自动任务树共用；低频签名变化才换引用）。 */
export function useSessionActivityMap(): ReadonlyMap<string, SessionActivitySnapshot> {
  const factsSignature = useRemoteStore(selectSessionFactsSignature);
  const raceSignature = useRemoteStore(selectHostRaceStatusSignature);
  const backgroundIds = useBackgroundRunningIds();
  return useMemo(() => {
    const summaries = parseHostRaceStatusSignature(raceSignature);
    return buildActivityMap(parseSessionFacts(factsSignature), summaries, backgroundIds);
  }, [factsSignature, raceSignature, backgroundIds]);
}

/** 单会话活跃快照（行级签名；未知 id 返回稳定 idle 快照）。 */
export function useSessionActivity(sessionId: string): SessionActivitySnapshot {
  const factSignature = useRemoteStore((s) => sessionFactSignature(s, sessionId));
  const raceSignature = useRemoteStore(
    (s) => projectHostRaces(s.raceViewModels).perHost.get(sessionId) ?? '',
  );
  // 行级 O(1) 订阅：只认本会话的 digest[d] 与 XAgent 宿主信号，不订阅整表活跃 id 集。
  const digestBgActive = useRemoteStore((s) => {
    const digest = s.digests[sessionId];
    const bg = digest?.bg;
    return Boolean((bg && bg.alive + bg.pending > 0) || digest?.bgActive);
  });
  const xagentBgActive = useMobileXAgentStore((s) => Boolean(s.parentSignals[sessionId]?.active));
  const bgActive = digestBgActive || xagentBgActive;
  return useMemo(() => {
    const hostRace =
      parseHostRaceStatusSignature(raceSignature).get(sessionId) ?? NO_HOST_RACE;
    return resolveActivity(parseSessionFact(factSignature), hostRace, bgActive);
  }, [factSignature, raceSignature, bgActive, sessionId]);
}

/** 单宿主赛马聚合（逐宿主签名；别的宿主赛马变化不会重渲染本行）。 */
export function useHostRaceSummary(sessionId: string): HostRaceSummary {
  const signature = useRemoteStore(
    (s) => projectHostRaces(s.raceViewModels).perHost.get(sessionId) ?? '',
  );
  return useMemo(
    () => parseHostRaceStatusSignature(signature).get(sessionId) ?? NO_HOST_RACE,
    [signature, sessionId],
  );
}

/** 宿主会话 → 赛马状态聚合（徽标/提示用；不含高频时间戳）。 */
export function useHostRaceSummaries(): ReadonlyMap<string, HostRaceSummary> {
  const signature = useRemoteStore(selectHostRaceStatusSignature);
  return useMemo(() => parseHostRaceStatusSignature(signature), [signature]);
}

/**
 * 宿主 id → 最近赛马活动时刻。**只给顶层排序器**（首页列表排序期每拍可重算），
 * 严禁进入行级组件 —— 活跃流式期每帧都会变。
 */
export function useMobileHostRaceActiveAt(): ReadonlyMap<string, number> {
  const races = useRemoteStore((s) => s.raceViewModels);
  return useMemo(() => collectHostRaceActiveAt(races), [races]);
}
