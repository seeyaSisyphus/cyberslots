/**
 * useSessionActivity — 桌面端会话活跃态唯一派生入口（共享裁决核 `@shared/sessionActivity`）。
 *
 * 纪律：
 *  - 低频投影在 zustand selector 内完成（会话事实 / 宿主赛马状态签名），`useMemo` 只做
 *    解析与合成；赛马 `activity/elapsedMs/updatedAt/activeAt/seq` 不进签名，流式期不重渲染。
 *  - 同一份 races 引用跨行复用模块级 WeakMap 投影结果（整表签名 + 逐宿主签名），
 *    单会话 Hook 只订阅本行签名，不因别的会话变化重渲染。
 *  - `getState` 只允许出现在非 React 快照函数 `getSessionActivitySnapshot` 与 `getSessionActivityMap`。
 */

import { useMemo } from 'react';

import {
  NO_HOST_RACE,
  NO_HOST_SIDECHAT,
  encodeHostRaceStatusSignature,
  encodeHostSidechatStatusSignature,
  indexRacesByHost,
  parseHostRaceStatusSignature,
  parseHostSidechatStatusSignature,
  resolveSessionActivity,
  summarizeHostRaces,
  summarizeHostSidechats,
  type HostRaceSummary,
  type HostSidechatFact,
  type HostSidechatSummary,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import type { SessionStatus } from '@shared/types';
import type { ChatState } from '../store/chatStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import { useBackgroundRunningIds } from './useBackgroundRunningIds';

type DesktopRaceRecord = ReturnType<typeof useRaceStore.getState>['races'];
type XAgentState = ReturnType<typeof useXAgentStore.getState>;
type DesktopSessionList = ChatState['sessions'];

/** sessions 数组 → id 索引缓存：同一数组引用只建一次，避免每个行级 selector 做 O(N) find。 */
const sessionIndexCache = new WeakMap<DesktopSessionList, ReadonlyMap<string, DesktopSessionList[number]>>();

function sessionIndex(sessions: DesktopSessionList): ReadonlyMap<string, DesktopSessionList[number]> {
  const cached = sessionIndexCache.get(sessions);
  if (cached) return cached;
  const index = new Map<string, DesktopSessionList[number]>();
  for (const m of sessions) index.set(m.id, m);
  sessionIndexCache.set(sessions, index);
  return index;
}

/** 未知会话 id 的稳定快照（同一引用，避免每次调用换对象）。 */
const IDLE_ACTIVITY: SessionActivitySnapshot = resolveSessionActivity({ status: 'idle' });

interface SessionActivityFact {
  id: string;
  status: SessionStatus;
  sending: boolean;
  dispatching: boolean;
  undoing: boolean;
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

let lastFactCache:
  | {
      sessions: ChatState['sessions'];
      sending: ChatState['sending'];
      dispatching: ChatState['dispatching'];
      undoing: ChatState['undoing'];
      perId: Map<string, string>;
      full?: string;
    }
  | undefined;

function factCacheFor(s: ChatState): NonNullable<typeof lastFactCache> {
  if (
    lastFactCache &&
    lastFactCache.sessions === s.sessions &&
    lastFactCache.sending === s.sending &&
    lastFactCache.dispatching === s.dispatching &&
    lastFactCache.undoing === s.undoing
  ) {
    return lastFactCache;
  }
  lastFactCache = {
    sessions: s.sessions,
    sending: s.sending,
    dispatching: s.dispatching,
    undoing: s.undoing,
    perId: new Map(),
  };
  return lastFactCache;
}

/** 单行事实签名：只编码活跃裁决用到的低频位，不含消息流/时间戳等高频字段；四张源表引用未变时 O(1) 复用。 */
function sessionFactSignature(s: ChatState, id: string): string {
  const cache = factCacheFor(s);
  const hit = cache.perId.get(id);
  if (hit !== undefined) return hit;
  const m = sessionIndex(s.sessions).get(id);
  const sig = m
    ? JSON.stringify([
        m.id,
        m.status,
        s.sending[id] ? 1 : 0,
        s.dispatching[id] ? 1 : 0,
        s.undoing[id] ? 1 : 0,
        m.locked ? 1 : 0,
        m.interrupted ? 1 : 0,
      ])
    : '';
  cache.perId.set(id, sig);
  return sig;
}

function parseSessionFact(signature: string): SessionActivityFact | undefined {
  if (!signature) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(signature);
  } catch {
    return undefined;
  }
  if (!Array.isArray(row) || row.length < 7) return undefined;
  const [id, status, sending, dispatching, undoing, locked, interrupted] = row;
  if (typeof id !== 'string' || !isSessionStatus(status)) return undefined;
  return {
    id,
    status,
    sending: sending === 1,
    dispatching: dispatching === 1,
    undoing: undoing === 1,
    locked: locked === 1,
    interrupted: interrupted === 1,
  };
}

/** 整表事实签名：逐行复用同一套低频位编码；四张源表引用未变时 O(1) 复用，流式期零 JSON.stringify。 */
function selectSessionFactsSignature(s: ChatState): string {
  const cache = factCacheFor(s);
  if (cache.full !== undefined) return cache.full;
  const rows: string[] = [];
  for (const m of s.sessions) {
    rows.push(sessionFactSignature(s, m.id));
  }
  cache.full = rows.join('\n');
  return cache.full;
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

const raceProjectionCache = new WeakMap<DesktopRaceRecord, HostRaceProjection>();

/** 宿主赛马投影（同一 races 引用只聚合一次；高频字段不入签名）。 */
function projectHostRaces(races: DesktopRaceRecord): HostRaceProjection {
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

function selectHostRaceStatusSignature(s: ReturnType<typeof useRaceStore.getState>): string {
  return projectHostRaces(s.races).signature;
}

function collectHostSidechatFacts(
  chat: ChatState,
  hostId: string,
  branchIds: readonly string[] | undefined,
  isBgActive: (branchId: string) => boolean,
): HostSidechatFact[] {
  if (!branchIds || branchIds.length === 0) return [];
  const idx = sessionIndex(chat.sessions);
  const facts: HostSidechatFact[] = [];
  for (const bid of branchIds) {
    const meta = idx.get(bid);
    if (!meta || !meta.sidechat || meta.parentId !== hostId) continue;
    facts.push({
      id: bid,
      status: meta.status,
      sending: Boolean(chat.sending[bid]),
      dispatching: Boolean(chat.dispatching[bid]),
      undoing: Boolean(chat.undoing[bid]),
      bgActive: isBgActive(bid),
      unread: meta.unread,
      interrupted: meta.interrupted,
    });
  }
  return facts;
}

function selectHostSidechatSignatureFor(
  chat: ChatState,
  hostId: string,
  xagentBranchIdsCsv: string,
): string {
  const branchIds = chat.sidechats[hostId];
  if (!branchIds || branchIds.length === 0) return '';
  const xagentActive = xagentBranchIdsCsv ? new Set(xagentBranchIdsCsv.split(',')) : null;
  const facts = collectHostSidechatFacts(chat, hostId, branchIds, (bid) => {
    const ui = chat.ui[bid];
    return (
      hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks) ||
      Boolean(xagentActive?.has(bid))
    );
  });
  if (facts.length === 0) return '';
  return encodeHostSidechatStatusSignature(new Map([[hostId, summarizeHostSidechats(facts)]]));
}

function selectAllHostSidechatsSignature(
  chat: ChatState,
  backgroundIds: ReadonlySet<string>,
): string {
  const entries = Object.entries(chat.sidechats);
  if (entries.length === 0) return '';
  const summaries = new Map<string, HostSidechatSummary>();
  for (const [hostId, branchIds] of entries) {
    const facts = collectHostSidechatFacts(chat, hostId, branchIds, (bid) => backgroundIds.has(bid));
    if (facts.length > 0) summaries.set(hostId, summarizeHostSidechats(facts));
  }
  return encodeHostSidechatStatusSignature(summaries);
}

/** 裁决唯一出口：事实 + 宿主赛马 + 宿主 Sidechat + 后台活跃位 → 快照。 */
function resolveActivity(
  fact: SessionActivityFact | undefined,
  hostRace: HostRaceSummary,
  bgActive: boolean,
  hostSidechat: HostSidechatSummary = NO_HOST_SIDECHAT,
): SessionActivitySnapshot {
  if (!fact) {
    if (!hostRace.hasRace && !bgActive && hostSidechat.count === 0) return IDLE_ACTIVITY;
    return resolveSessionActivity({ status: 'idle', bgActive, hostRace, hostSidechat });
  }
  return resolveSessionActivity({
    status: fact.status,
    sending: fact.sending,
    dispatching: fact.dispatching,
    undoing: fact.undoing,
    locked: fact.locked,
    interrupted: fact.interrupted,
    bgActive,
    hostRace,
    hostSidechat,
  });
}

function buildActivityMap(
  facts: readonly SessionActivityFact[],
  summaries: ReadonlyMap<string, HostRaceSummary>,
  sidechatSummaries: ReadonlyMap<string, HostSidechatSummary>,
  backgroundIds: ReadonlySet<string>,
): ReadonlyMap<string, SessionActivitySnapshot> {
  const map = new Map<string, SessionActivitySnapshot>();
  for (const fact of facts) {
    map.set(
      fact.id,
      resolveActivity(
        fact,
        summaries.get(fact.id) ?? NO_HOST_RACE,
        backgroundIds.has(fact.id),
        sidechatSummaries.get(fact.id) ?? NO_HOST_SIDECHAT,
      ),
    );
  }
  // 只有赛马宿主记录、没有会话元数据的 id 也要覆盖（角色会话不进 sessions 列表）。
  for (const [hostId, summary] of summaries) {
    if (map.has(hostId)) continue;
    map.set(
      hostId,
      resolveActivity(
        undefined,
        summary,
        backgroundIds.has(hostId),
        sidechatSummaries.get(hostId) ?? NO_HOST_SIDECHAT,
      ),
    );
  }
  return map;
}

/** 全表活跃快照（总控台/自动任务树共用；低频签名变化才换引用）。 */
export function useSessionActivityMap(): ReadonlyMap<string, SessionActivitySnapshot> {
  const factsSignature = useChatStore(selectSessionFactsSignature);
  const raceSignature = useRaceStore(selectHostRaceStatusSignature);
  const backgroundIds = useBackgroundRunningIds();
  const sidechatSignature = useChatStore((s) => selectAllHostSidechatsSignature(s, backgroundIds));
  return useMemo(() => {
    const summaries = parseHostRaceStatusSignature(raceSignature);
    const sidechats = parseHostSidechatStatusSignature(sidechatSignature);
    return buildActivityMap(parseSessionFacts(factsSignature), summaries, sidechats, backgroundIds);
  }, [factsSignature, raceSignature, sidechatSignature, backgroundIds]);
}

function useHostSidechatSignature(sessionId: string): string {
  const sidechatIds = useChatStore((s) => s.sidechats[sessionId]);
  const sidechatXAgentActive = useXAgentStore((s) => {
    if (!sidechatIds || sidechatIds.length === 0) return '';
    return sidechatIds.filter((bid) => s.parentSignals[bid]?.active).join(',');
  });
  return useChatStore((s) => selectHostSidechatSignatureFor(s, sessionId, sidechatXAgentActive));
}

function useHostSidechatSummaryFromSignature(sessionId: string, signature: string): HostSidechatSummary {
  return useMemo(
    () => parseHostSidechatStatusSignature(signature).get(sessionId) ?? NO_HOST_SIDECHAT,
    [signature, sessionId],
  );
}

/** 单会话活跃快照 + Sidechat 聚合（共享一次 sidechat 签名订阅，避免行组件重复订阅计算）。 */
export function useSessionActivityWithSidechat(sessionId: string): {
  activity: SessionActivitySnapshot;
  hostSidechat: HostSidechatSummary;
} {
  const factSignature = useChatStore((s) => sessionFactSignature(s, sessionId));
  const raceSignature = useRaceStore((s) => projectHostRaces(s.races).perHost.get(sessionId) ?? '');
  const sidechatSignature = useHostSidechatSignature(sessionId);
  // 行级 O(1) 订阅：只认本会话的后台事实（引擎后台任务 / XAgent 宿主信号），
  // 不订阅整表活跃 id 集，别的会话活跃变化不会重渲染本行。
  const engineBgActive = useChatStore((s) => {
    const ui = s.ui[sessionId];
    return hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks);
  });
  const xagentBgActive = useXAgentStore((s) => Boolean(s.parentSignals[sessionId]?.active));
  const bgActive = engineBgActive || xagentBgActive;
  const hostSidechat = useHostSidechatSummaryFromSignature(sessionId, sidechatSignature);
  const activity = useMemo(() => {
    const hostRace =
      parseHostRaceStatusSignature(raceSignature).get(sessionId) ?? NO_HOST_RACE;
    return resolveActivity(parseSessionFact(factSignature), hostRace, bgActive, hostSidechat);
  }, [factSignature, raceSignature, bgActive, hostSidechat, sessionId]);
  return useMemo(() => ({ activity, hostSidechat }), [activity, hostSidechat]);
}

/** 单会话活跃快照（行级签名；未知 id 返回稳定 idle 快照）。 */
export function useSessionActivity(sessionId: string): SessionActivitySnapshot {
  return useSessionActivityWithSidechat(sessionId).activity;
}

/** 单宿主 Sidechat 分支聚合（逐宿主签名；别的宿主分支变化不会重渲染本行）。 */
export function useHostSidechatSummary(sessionId: string): HostSidechatSummary {
  const signature = useHostSidechatSignature(sessionId);
  return useHostSidechatSummaryFromSignature(sessionId, signature);
}

/** 宿主会话 → Sidechat 分支聚合表（不含高频时间戳）。 */
export function useHostSidechatSummaries(): ReadonlyMap<string, HostSidechatSummary> {
  const backgroundIds = useBackgroundRunningIds();
  const signature = useChatStore((s) => selectAllHostSidechatsSignature(s, backgroundIds));
  return useMemo(() => parseHostSidechatStatusSignature(signature), [signature]);
}

/** 单宿主赛马聚合（逐宿主签名；别的宿主赛马变化不会重渲染本行）。 */
export function useHostRaceSummary(sessionId: string): HostRaceSummary {
  const signature = useRaceStore((s) => projectHostRaces(s.races).perHost.get(sessionId) ?? '');
  return useMemo(
    () => parseHostRaceStatusSignature(signature).get(sessionId) ?? NO_HOST_RACE,
    [signature, sessionId],
  );
}

/** 宿主会话 → 赛马状态聚合（徽标/提示用；不含高频时间戳）。 */
export function useHostRaceSummaries(): ReadonlyMap<string, HostRaceSummary> {
  const signature = useRaceStore(selectHostRaceStatusSignature);
  return useMemo(() => parseHostRaceStatusSignature(signature), [signature]);
}

/**
 * 非 React 全表快照（快捷键/命令面板等一次性判定）：一次 index/summarize +
 * 每会话裁决，避免逐会话重索引 races。后台活跃位与 `useBackgroundRunningIds`
 * 同一事实口径：引擎后台任务 ∪ XAgent 宿主活跃信号。
 */
export function getSessionActivityMap(): ReadonlyMap<string, SessionActivitySnapshot> {
  const chat = useChatStore.getState();
  const xagent = useXAgentStore.getState();
  const races = useRaceStore.getState().races;
  const summaries = new Map<string, HostRaceSummary>();
  for (const [hostId, list] of indexRacesByHost(races)) {
    summaries.set(hostId, summarizeHostRaces(list));
  }
  const sidechatSummaries = new Map<string, HostSidechatSummary>();
  for (const [hostId, branchIds] of Object.entries(chat.sidechats)) {
    const branchFacts = collectHostSidechatFacts(chat, hostId, branchIds, (bid) =>
      desktopBackgroundActive(chat, xagent, bid),
    );
    if (branchFacts.length > 0) sidechatSummaries.set(hostId, summarizeHostSidechats(branchFacts));
  }
  const backgroundIds = new Set<string>();
  const facts: SessionActivityFact[] = [];
  for (const m of chat.sessions) {
    facts.push({
      id: m.id,
      status: m.status,
      sending: Boolean(chat.sending[m.id]),
      dispatching: Boolean(chat.dispatching[m.id]),
      undoing: Boolean(chat.undoing[m.id]),
      locked: Boolean(m.locked),
      interrupted: Boolean(m.interrupted),
    });
    if (desktopBackgroundActive(chat, xagent, m.id)) backgroundIds.add(m.id);
  }
  for (const hostId of summaries.keys()) {
    if (desktopBackgroundActive(chat, xagent, hostId)) backgroundIds.add(hostId);
  }
  return buildActivityMap(facts, summaries, sidechatSummaries, backgroundIds);
}

/**
 * 非 React 同步读取（快捷键/命令面板等一次性判定）。后台活跃位与
 * `useBackgroundRunningIds` 同一事实口径：引擎后台任务 ∪ XAgent 宿主活跃信号。
 */
export function getSessionActivitySnapshot(sessionId: string): SessionActivitySnapshot {
  const chat = useChatStore.getState();
  const xagent = useXAgentStore.getState();
  const races = useRaceStore.getState().races;
  const meta = sessionIndex(chat.sessions).get(sessionId);
  const hostRace = summarizeHostRaces(indexRacesByHost(races).get(sessionId));
  const branchFacts = collectHostSidechatFacts(chat, sessionId, chat.sidechats[sessionId], (bid) =>
    desktopBackgroundActive(chat, xagent, bid),
  );
  const hostSidechat = summarizeHostSidechats(branchFacts);
  if (!meta && !hostRace.hasRace && hostSidechat.count === 0) return IDLE_ACTIVITY;
  const bgActive = desktopBackgroundActive(chat, xagent, sessionId);
  return resolveSessionActivity({
    status: meta?.status ?? 'idle',
    sending: Boolean(chat.sending[sessionId]),
    dispatching: Boolean(chat.dispatching[sessionId]),
    undoing: Boolean(chat.undoing[sessionId]),
    locked: meta?.locked,
    interrupted: Boolean(meta?.interrupted),
    bgActive,
    hostRace,
    hostSidechat,
  });
}

function desktopBackgroundActive(chat: ChatState, xagent: XAgentState, sessionId: string): boolean {
  const ui = chat.ui[sessionId];
  return (
    hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks) ||
    Boolean(xagent.parentSignals[sessionId]?.active)
  );
}
