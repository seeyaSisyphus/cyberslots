/**
 * ScreencastHostRouter — XAgent 派生子会话归属解析、多子会话并发仲裁、
 * 浏览器/桌面目标路由与会话销毁/归档对账的纯叶子模块（无 Electron 依赖）。
 */

import type { RemoteScreencastKind, RemoteToolActivity } from '@shared/remote';
import type { BrowserPanelState, BrowserSessionActivity, ComputerPanelState } from '@shared/types';

export interface ScreencastHostMapping {
  /** 所属手机端可见宿主会话 ID（普通会话 = 自身；xagent 子会话 = 父会话）。 */
  hostSessionId: string;
  /** 派生子会话来源短标签（如 `Pi · ZH Promo Publisher`）；普通会话省略。 */
  label?: string;
}

export interface ScreencastHostRouterDeps {
  isSessionVisible: (sessionId: string) => boolean;
  resolveHostSession?: (sessionId: string) => ScreencastHostMapping | undefined;
  getBrowserState?: () => BrowserPanelState | undefined;
  readComputerState?: () => { supported: boolean; state?: ComputerPanelState };
  pushToolActivity: (activity: RemoteToolActivity) => void;
}

export interface BrowserTargetResolution {
  targetSessionId: string;
  hasKnownTarget: boolean;
}

function sessionHasLiveTab(session: Partial<BrowserSessionActivity> & { sessionId: string }): boolean {
  if (typeof session.tabCount === 'number') return session.tabCount > 0;
  if (Array.isArray(session.tabs)) return session.tabs.length > 0;
  return true;
}

function mapActingSummary(
  hostSessionId: string,
  chosenSid: string,
  mapped: ScreencastHostMapping,
  rawSummary: string | undefined,
): string | undefined {
  if (chosenSid !== hostSessionId && mapped.label) {
    return rawSummary ? `[${mapped.label}] ${rawSummary}` : mapped.label;
  }
  return rawSummary;
}

function extractRawSummary(
  kind: RemoteScreencastKind,
  chosenSid: string,
  state: BrowserPanelState | ComputerPanelState,
  inFlightSummaries?: ReadonlyMap<string, string>,
): string | undefined {
  if (kind === 'computer' && inFlightSummaries !== undefined) {
    return inFlightSummaries.get(chosenSid);
  }
  if (kind === 'browser' && 'sessions' in state && Array.isArray(state.sessions)) {
    return state.sessions.find((s) => s.sessionId === chosenSid)?.inFlight?.summary;
  }
  return state.actions.find((a) => a.sessionId === chosenSid)?.summary;
}

export class ScreencastHostRouter {
  /** 按宿主会话聚合后的 acting 计数（`chooseKind` / `activityFor` / 边沿 diff 数据源）。 */
  private acting: Record<RemoteScreencastKind, ReadonlyMap<string, number>> = {
    browser: new Map(),
    computer: new Map(),
  };
  /** 底层服务原始会话 ID 的 acting 快照（browser 目标路由与多子会话并列仲裁）。 */
  private rawActing: Record<RemoteScreencastKind, Map<string, number>> = {
    browser: new Map(),
    computer: new Map(),
  };
  private actingSeq = 0;
  private rawActingSeq: Record<RemoteScreencastKind, Map<string, number>> = {
    browser: new Map(),
    computer: new Map(),
  };
  private lastHostRawTarget: Record<RemoteScreencastKind, Map<string, string>> = {
    browser: new Map(),
    computer: new Map(),
  };
  private browserLiveSessions: Set<string> | null = null;
  private browserLiveSeq = new Map<string, number>();
  private browserLastTargetByHost = new Map<string, string>();
  private computerOwner: { sessionId: string; expiresAt?: number } | undefined;
  private readonly toolActivities: Record<RemoteScreencastKind, Map<string, RemoteToolActivity>> = {
    browser: new Map(),
    computer: new Map(),
  };

  constructor(private readonly deps: ScreencastHostRouterDeps) {}

  isHostVisible(sessionId: string): boolean {
    return this.deps.isSessionVisible(sessionId);
  }

  resolveHost(rawSessionId: string): ScreencastHostMapping | undefined {
    if (this.deps.resolveHostSession) {
      const mapped = this.deps.resolveHostSession(rawSessionId);
      if (!mapped) return undefined;
      return this.deps.isSessionVisible(mapped.hostSessionId) ? mapped : undefined;
    }
    return this.deps.isSessionVisible(rawSessionId) ? { hostSessionId: rawSessionId } : undefined;
  }

  private effectiveBrowserLiveSessions(): ReadonlySet<string> | null {
    if (this.browserLiveSessions !== null) return this.browserLiveSessions;
    try {
      const sessions = this.deps.getBrowserState?.()?.sessions;
      if (!Array.isArray(sessions)) return null;
      const live = new Set<string>();
      for (const s of sessions) {
        if (sessionHasLiveTab(s)) live.add(s.sessionId);
      }
      return live;
    } catch {
      return null;
    }
  }

  hasKnownBrowserTarget(hostSessionId: string): boolean {
    return this.resolveBrowserTarget(hostSessionId).hasKnownTarget;
  }

  hasAuthoritativeBrowserSessions(): boolean {
    return this.effectiveBrowserLiveSessions() !== null;
  }

  resolveBrowserTargetSessionId(hostSessionId: string): string {
    return this.resolveBrowserTarget(hostSessionId).targetSessionId;
  }

  resolveBrowserTarget(hostSessionId: string): BrowserTargetResolution {
    const liveSet = this.effectiveBrowserLiveSessions();
    const isLiveOrUnset = (rawSid: string): boolean => liveSet === null || liveSet.has(rawSid);

    if (
      (this.rawActing.browser.get(hostSessionId) ?? 0) > 0 &&
      isLiveOrUnset(hostSessionId) &&
      this.resolveHost(hostSessionId)
    ) {
      return { targetSessionId: hostSessionId, hasKnownTarget: true };
    }

    let bestActing: string | undefined;
    let bestActingSeq = -1;
    for (const [rawSid, count] of this.rawActing.browser) {
      if (count <= 0 || !isLiveOrUnset(rawSid)) continue;
      if (this.resolveHost(rawSid)?.hostSessionId !== hostSessionId) continue;
      const seq = this.rawActingSeq.browser.get(rawSid) ?? 0;
      if (seq > bestActingSeq) {
        bestActingSeq = seq;
        bestActing = rawSid;
      }
    }
    if (bestActing) return { targetSessionId: bestActing, hasKnownTarget: true };

    const lastTarget = this.browserLastTargetByHost.get(hostSessionId);
    if (lastTarget) {
      const belongsToHost =
        lastTarget === hostSessionId
          ? this.resolveHost(hostSessionId) !== undefined
          : this.resolveHost(lastTarget)?.hostSessionId === hostSessionId;
      if (belongsToHost && isLiveOrUnset(lastTarget)) {
        return { targetSessionId: lastTarget, hasKnownTarget: true };
      }
      this.browserLastTargetByHost.delete(hostSessionId);
    }

    if (liveSet !== null) {
      if (liveSet.has(hostSessionId) && this.resolveHost(hostSessionId)) {
        return { targetSessionId: hostSessionId, hasKnownTarget: true };
      }
      let bestLive: string | undefined;
      let bestLiveSeq = -1;
      for (const rawSid of liveSet) {
        if (this.resolveHost(rawSid)?.hostSessionId !== hostSessionId) continue;
        const seq = this.browserLiveSeq.get(rawSid) ?? 0;
        if (seq > bestLiveSeq) {
          bestLiveSeq = seq;
          bestLive = rawSid;
        }
      }
      if (bestLive) return { targetSessionId: bestLive, hasKnownTarget: true };
      return { targetSessionId: hostSessionId, hasKnownTarget: false };
    }

    return { targetSessionId: hostSessionId, hasKnownTarget: true };
  }

  resolveComputerInputSessionId(hostSessionId: string): string {
    let ownerId: string | undefined;
    let readerSupported = false;
    if (this.deps.readComputerState) {
      try {
        const res = this.deps.readComputerState();
        readerSupported = res.supported;
        ownerId = res.state?.ownerSessionId;
      } catch {
        readerSupported = true;
        ownerId = undefined;
      }
    }
    if (
      !readerSupported &&
      this.computerOwner &&
      (this.computerOwner.expiresAt === undefined || this.computerOwner.expiresAt > Date.now())
    ) {
      ownerId = this.computerOwner.sessionId;
    }
    if (!ownerId || ownerId === hostSessionId) return hostSessionId;
    const mapped = this.resolveHost(ownerId);
    return mapped?.hostSessionId === hostSessionId ? ownerId : hostSessionId;
  }

  ingestServiceState(
    kind: RemoteScreencastKind,
    state: BrowserPanelState | ComputerPanelState,
    acting: ReadonlyMap<string, number>,
    inFlightSummaries?: ReadonlyMap<string, string>,
  ): void {
    const prevRaw = this.rawActing[kind];
    for (const [rawSid, count] of acting) {
      if (count > 0) {
        const prevCount = prevRaw.get(rawSid) ?? 0;
        if (prevCount === 0 || count > prevCount) {
          this.rawActingSeq[kind].set(rawSid, ++this.actingSeq);
        }
      } else {
        this.rawActingSeq[kind].delete(rawSid);
      }
    }
    for (const rawSid of prevRaw.keys()) {
      if ((acting.get(rawSid) ?? 0) <= 0) this.rawActingSeq[kind].delete(rawSid);
    }

    if (kind === 'browser' && 'sessions' in state && Array.isArray(state.sessions)) {
      this.updateBrowserLiveSessions(state.sessions);
    }
    if (kind === 'computer' && 'ownerSessionId' in state) {
      this.computerOwner = state.ownerSessionId
        ? { sessionId: state.ownerSessionId, expiresAt: state.ownerExpiresAt }
        : undefined;
    }

    // 必须快照拷贝：acting 是 ActingLedger 内部的活 Map（原地增删），持有引用会让
    // 下一次 diff 变成「自己比自己」——边沿事件永远不再触发（实测首条后全静默）。
    this.rawActing[kind] = new Map(acting);
    this.reconcileKindActing(kind, state, inFlightSummaries);
  }

  private updateBrowserLiveSessions(sessions: ReadonlyArray<BrowserSessionActivity>): void {
    const liveSet = new Set<string>();
    for (const s of sessions) {
      if (!sessionHasLiveTab(s)) continue;
      liveSet.add(s.sessionId);
      if (!this.browserLiveSeq.has(s.sessionId) || s.state === 'acting' || Boolean(s.inFlight)) {
        this.browserLiveSeq.set(s.sessionId, ++this.actingSeq);
      }
      const mapped = this.resolveHost(s.sessionId);
      if (mapped && (s.state === 'acting' || Boolean(s.inFlight))) {
        this.browserLastTargetByHost.set(mapped.hostSessionId, s.sessionId);
      }
    }
    this.browserLiveSessions = liveSet;
    for (const sid of [...this.browserLiveSeq.keys()]) {
      if (!liveSet.has(sid)) this.browserLiveSeq.delete(sid);
    }
    this.pruneBrowserLastTargetMap(liveSet);
  }

  private pruneBrowserLastTargetMap(liveSet: ReadonlySet<string> | null): void {
    for (const [hostSid, targetSid] of [...this.browserLastTargetByHost.entries()]) {
      const hostOk = this.resolveHost(hostSid)?.hostSessionId === hostSid;
      const targetOk =
        targetSid === hostSid
          ? hostOk
          : this.resolveHost(targetSid)?.hostSessionId === hostSid;
      const liveOk = liveSet === null || liveSet.has(targetSid);
      if (!hostOk || !targetOk || !liveOk) {
        this.browserLastTargetByHost.delete(hostSid);
      }
    }
  }

  private reconcileKindActing(
    kind: RemoteScreencastKind,
    state?: BrowserPanelState | ComputerPanelState,
    inFlightSummaries?: ReadonlyMap<string, string>,
  ): void {
    const nextHostActing = new Map<string, number>();
    const actorsByHost = new Map<string, Array<{ rawSid: string; mapped: ScreencastHostMapping; seq: number }>>();
    for (const [rawSid, count] of this.rawActing[kind]) {
      if (count <= 0) continue;
      const mapped = this.resolveHost(rawSid);
      if (!mapped) continue;
      nextHostActing.set(mapped.hostSessionId, (nextHostActing.get(mapped.hostSessionId) ?? 0) + count);
      let list = actorsByHost.get(mapped.hostSessionId);
      if (!list) {
        list = [];
        actorsByHost.set(mapped.hostSessionId, list);
      }
      list[list.length] = { rawSid, mapped, seq: this.rawActingSeq[kind].get(rawSid) ?? 0 };
    }

    const prev = this.acting[kind];
    const allKeys = new Set([...prev.keys(), ...nextHostActing.keys()]);
    for (const sid of allKeys) {
      const was = prev.get(sid) ?? 0;
      const now = nextHostActing.get(sid) ?? 0;
      const prevChosenSid = this.lastHostRawTarget[kind].get(sid);
      const prevActivity = this.toolActivities[kind].get(sid);
      let chosenSid: string | undefined;
      let summary: string | undefined;
      if (now > 0) {
        const actors = actorsByHost.get(sid) ?? [];
        const chosen =
          actors.find((a) => a.rawSid === sid) ??
          actors.reduce((best, cur) => (cur.seq >= best.seq ? cur : best), actors[0]!);
        chosenSid = chosen.rawSid;
        if (kind === 'browser' && (this.browserLiveSessions === null || this.browserLiveSessions.has(chosenSid))) {
          this.browserLastTargetByHost.set(sid, chosenSid);
        }
        const rawSummary = state
          ? extractRawSummary(kind, chosenSid, state, inFlightSummaries)
          : undefined;
        summary = state
          ? mapActingSummary(sid, chosenSid, chosen.mapped, rawSummary)
          : prevChosenSid === chosenSid
            ? prevActivity?.summary
            : chosenSid !== sid
              ? chosen.mapped.label
              : undefined;
        this.lastHostRawTarget[kind].set(sid, chosenSid);
      } else {
        this.lastHostRawTarget[kind].delete(sid);
      }
      const activity: RemoteToolActivity = {
        sessionId: sid,
        kind,
        acting: now > 0,
        running: now,
        ...(summary ? { summary } : {}),
        at: Date.now(),
      };
      if (now > 0) this.toolActivities[kind].set(sid, activity);
      else this.toolActivities[kind].delete(sid);
      const targetSwitched = now > 0 && prevChosenSid !== undefined && prevChosenSid !== chosenSid;
      const summaryChanged = now > 0 && prevActivity !== undefined && prevActivity.summary !== summary;
      if ((was !== now || targetSwitched || summaryChanged) && this.deps.isSessionVisible(sid)) {
        this.deps.pushToolActivity(activity);
      }
    }

    this.acting[kind] = nextHostActing;
  }

  dropSession(sessionId: string): void {
    if (!sessionId) return;
    for (const kind of ['browser', 'computer'] as const) {
      this.rawActing[kind].delete(sessionId);
      this.rawActingSeq[kind].delete(sessionId);
    }
    this.browserLiveSessions?.delete(sessionId);
    this.browserLiveSeq.delete(sessionId);
    if (this.computerOwner?.sessionId === sessionId) {
      this.computerOwner = undefined;
    }
    for (const [hostSid, targetSid] of [...this.browserLastTargetByHost.entries()]) {
      if (hostSid === sessionId || targetSid === sessionId) {
        this.browserLastTargetByHost.delete(hostSid);
      }
    }
    if (!this.deps.isSessionVisible(sessionId)) {
      for (const kind of ['browser', 'computer'] as const) {
        this.toolActivities[kind].delete(sessionId);
        this.lastHostRawTarget[kind].delete(sessionId);
      }
    }
    this.reconcileKindActing('browser');
    this.reconcileKindActing('computer');
  }

  reconcileSessions(): void {
    for (const kind of ['browser', 'computer'] as const) {
      for (const rawSid of [...this.rawActing[kind].keys()]) {
        if (!this.resolveHost(rawSid)) {
          this.rawActing[kind].delete(rawSid);
          this.rawActingSeq[kind].delete(rawSid);
        }
      }
    }
    if (this.browserLiveSessions) {
      for (const sid of [...this.browserLiveSessions]) {
        if (!this.resolveHost(sid)) {
          this.browserLiveSessions.delete(sid);
          this.browserLiveSeq.delete(sid);
        }
      }
    }
    if (this.computerOwner && !this.resolveHost(this.computerOwner.sessionId)) {
      this.computerOwner = undefined;
    }
    this.pruneBrowserLastTargetMap(this.browserLiveSessions);
    for (const kind of ['browser', 'computer'] as const) {
      for (const hostSid of [...this.toolActivities[kind].keys()]) {
        if (!this.deps.isSessionVisible(hostSid)) {
          this.toolActivities[kind].delete(hostSid);
          this.lastHostRawTarget[kind].delete(hostSid);
        }
      }
      this.reconcileKindActing(kind);
    }
  }

  activityFor(sessionId: string): { browser: number; computer: number } {
    return {
      browser: this.acting.browser.get(sessionId) ?? 0,
      computer: this.acting.computer.get(sessionId) ?? 0,
    };
  }

  toolActivitiesFor(sessionId: string): RemoteToolActivity[] {
    const activities: RemoteToolActivity[] = [];
    for (const kind of ['browser', 'computer'] as const) {
      const activity = this.toolActivities[kind].get(sessionId);
      if (activity && activity.running > 0) activities[activities.length] = { ...activity };
    }
    return activities;
  }
}
