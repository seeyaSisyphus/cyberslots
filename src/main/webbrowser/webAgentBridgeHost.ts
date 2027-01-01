/**
 * 内置浏览器 Agent CDP 桥宿主 + 调试捕获事件路由器（从 WebBrowserService 拆出）：
 *  - debugger message 分发（agent 桥扇出 / binding / 子 target / Network 采集）
 *  - agent* CDP 桥原语（目标枚举 / 就位 / 转发 / 截图 / 后台 tab / 正文取体 / localStorage）
 *  - 调试事件增量缓冲与清空（debugPush / flushDebug / debugClear / debugDrawerToggle）
 */
import type { BrowserWindow, WebContentsView } from 'electron';
import { IPC } from '../../shared/ipc';
import { cutText } from '../../shared/text';
import { WEB_AGENT_DEFAULT_VIEWPORT, type WebConsoleEntry, type WebNetworkEntry, type WebShortcutEvent, type WebTabOwner, type WebWriteAck } from '../../shared/webBrowser';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import type { BuiltinCaptureDiagnostics } from '../util/captureSurfacePolicy';
import { L } from '../i18n';
import { captureAgentTabImpl, noteAgentScreencastCommand, type AgentCaptureOptions } from './webAgentCapture';
export type { AgentCaptureOptions } from './webAgentCapture';
import { captureFlagsOf, agentNetworkEntries, isTargetExposed, type CaptureFlags } from './captureDebugger';
import { ByteWatermarkGate, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET } from './netBuffer';
import { netEntryId } from './netEntryId';
import type { NetBodyFetchOptions } from './netBodyFetch';
import {
  clearNetBuffers, collectNetworkBodies, markNetTombstone, onAttachedToTarget, onNetEventSourceMessage, onNetExtraInfo,
  onNetFailed, onNetFinished, onNetRequest, onNetResponse, onNetWebSocketClosed, onNetWebSocketCreated,
  onNetWebSocketFrame, onNetWebSocketFrameError, onNetWebSocketHandshakeRequest,
  onNetWebSocketHandshakeResponse, purgeNetEntryMeta, trimGlobalGroupsNetBodies, type NetBodyOutcome, type NetEntryPush,
} from './netCapture';
import {
  buildBuiltinEvidenceProjection,
  recordPartialClearCutoff,
  type WebEvidenceProjection,
} from './webEvidenceProjection';
import { OFF, type WebGroup, type WebTab } from './webBrowserTypes';
import {
  armIsolatedSubtargetClipboardGuard,
  buildAgentNewTabResult,
  buildTabIsolationFields,
  evictRejectedOopifSession,
  isIsolatedSpecTainted,
  isTabDebuggerReadyForSecretFill,
  isTabEligibleForAgentStorage,
  isTabIsolated,
  isTabReadStillClean,
  isTabTainted,
  isTabWebContentsLive,
  isTargetExposedForBridge,
  noteDialogSignalIfClean,
  resolveIsolatedPartitionSpec,
  secretContextIdOfTab,
  shouldCacheExecContextForSession,
} from './webSecretTaintGuard';
import { isPopupReady } from './popupWindowSecurity';
import { ensureOffscreenTabView } from './webViewMount';
import { ExecutionContextCache } from './executionContextCache';
import { OopifTargetTracker, type OopifBridgeEvent } from './oopifTargetTracker';
import {
  computeAgentTabQuota,
  debugSnapshotEvictionMeta,
  handleConsoleMessage,
  noteAgentTabFailure,
  recordFrameCdpConsole,
  resolveAndAdvanceSyntheticDocSeq,
  type AgentNewTabFailure,
  type AgentTabQuotaInfo,
} from './webSessionPartition';
import {
  buildAgentTabLogFields,
  buildFrozenAgentTabTargets,
  canCallerAccessTab,
  canCallerCloseAgentTab,
  filterAgentLiveTabs,
  resolveAgentGroupSessionId,
  resolveAgentGroupTarget,
  selectClosableAgentTabs,
  tabOwnerSessionId,
  type AgentSessionGroupResolver,
} from './webAgentGroupScope';
export type { AgentSessionGroupResolver } from './webAgentGroupScope';

export interface WebAgentBridgeEnv {
  groups: Map<string, WebGroup>;
  getWin: () => BrowserWindow | null;
  tabLimit: () => number;
  activeTab: (g: WebGroup) => WebTab;
  createGroup: (sessionId: string, url: string, root: string, opts?: { skipInitialTab?: boolean }) => WebGroup;
  activateTab: (sessionId: string, tabId: string) => void;
  tabClose: (sessionId: string, tabId: string) => void;
  closeTransientGroup?: (g: WebGroup, opts?: { preserveLastFailure?: boolean }) => void;
  recreateTab: (g: WebGroup, tab: WebTab) => void;
  buildView: (g: WebGroup, tab: WebTab, deferred: boolean) => WebContentsView;
  ensureDebugger: (g: WebGroup, tab: WebTab) => Promise<Electron.Debugger>;
  captureFlags: (tab: WebTab) => CaptureFlags;
  markAgentInput: (tab: WebTab, method: string) => void;
  isHostLocked?: () => boolean;
  onLayerMessage: (g: WebGroup, tab: WebTab, payload: string, executionContextId?: number) => Promise<void>;
  onNotifyMessage: (g: WebGroup, tab: WebTab, payload: string) => void;
  pushState: (g: WebGroup) => void;
  send: (channel: string, payload: unknown) => void;
  sendPopupShortcut?: (popup: BrowserWindow, evt: WebShortcutEvent) => void;
  secretRegistry?: SecretContextRegistry;
  getSecretRegistry?: () => SecretContextRegistry | undefined;
  awaitBeforePartitionReuse?: (partition: string | undefined) => Promise<void>;
}

export interface AgentViewportOptions {
  deviceScaleFactor?: number;
  mobile?: boolean;
  pinned?: boolean;
}

const DEFAULT_AGENT_VIEWPORT = WEB_AGENT_DEFAULT_VIEWPORT;

export class WebAgentBridgeHost {
  private agentTargetsNotify: (() => void) | null = null;
  private readonly agentCdpSubs = new Map<number, Set<(method: string, params: unknown) => void>>();
  private readonly oopifSubs = new Map<number, Set<(ev: OopifBridgeEvent) => void>>();
  private readonly agentViewReadySubs = new Map<string, Set<() => void>>();
  private readonly execCtxCache = new ExecutionContextCache();
  private readonly oopifs = new OopifTargetTracker();
  private readonly reattachTimers = new Map<WebTab, ReturnType<typeof setTimeout>>();
  private readonly reattachAttempts = new WeakMap<WebTab, number>();
  private readonly captureDiag = new Map<string, BuiltinCaptureDiagnostics>();
  private readonly lastNewTabFailure = new Map<string, AgentNewTabFailure>();
  private readonly newTabSeqBySession = new Map<string, number>();
  private readonly globalBodyGate = new ByteWatermarkGate(GLOBAL_NET_BODY_BUDGET);
  private newTabSeq = 0;
  private isoSeq = 0;
  private readonly pendingScreencastStarts = new WeakMap<WebTab, number>();
  private groupResolver: AgentSessionGroupResolver | null = null;

  constructor(private readonly env: WebAgentBridgeEnv) {}

  private registry(): SecretContextRegistry | undefined {
    return this.env.secretRegistry ?? this.env.getSecretRegistry?.();
  }

  private taintGen(): number {
    return this.registry()?.taintedGeneration() ?? 0;
  }

  setGroupResolver(fn: AgentSessionGroupResolver | null): void {
    this.groupResolver = fn;
  }

  resolveGroupSessionId(sessionId: string): string {
    return resolveAgentGroupSessionId(this.groupResolver, sessionId);
  }

  notifyTargetsChanged(): void {
    this.agentTargetsNotify?.();
  }

  clearViewReadySubs(sessionId: string): void {
    this.agentViewReadySubs.delete(sessionId);
  }

  clearCdpSub(wcId: number): void {
    this.agentCdpSubs.delete(wcId);
    this.oopifSubs.delete(wcId);
    this.execCtxCache.clear(wcId);
    this.oopifs.clear(wcId);
  }

  onDebuggerDetach(g: WebGroup, tab: WebTab, reason?: string): void {
    tab.screencastActive = false;
    tab.screencastFallbackInFlight = false;
    const wcId = tab.view?.webContents.id;
    if (wcId !== undefined) {
      this.execCtxCache.clear(wcId);
      this.oopifs.clear(wcId);
    }
    log.warn('web.debug', 'debugger detached', {
      sessionId: g.sessionId,
      tabId: tab.id,
      owner: tab.owner,
      reason: reason || 'unknown',
    });
    this.agentTargetsNotify?.();
    if (
      tab.owner !== 'agent' ||
      tab.dead ||
      tab.frozen ||
      !tab.view ||
      tab.view.webContents.isDestroyed() ||
      reason === 'canceled_by_user' ||
      reason === 'target closed'
    ) {
      return;
    }
    const attempts = this.reattachAttempts.get(tab) ?? 0;
    if (attempts >= 3 || this.reattachTimers.has(tab)) return;
    this.reattachAttempts.set(tab, attempts + 1);
    const timer = setTimeout(() => {
      this.reattachTimers.delete(tab);
      if (
        this.env.groups.get(g.sessionId) !== g ||
        !g.tabs.includes(tab) ||
        tab.dead ||
        tab.frozen ||
        !tab.view ||
        tab.view.webContents.isDestroyed() ||
        isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab)))
      ) {
        return;
      }
      tab.debuggerDeferred = false;
      void this.env
        .ensureDebugger(g, tab)
        .then(() => {
          this.reattachAttempts.delete(tab);
          this.reapplyTabAgentViewport(g, tab);
          this.agentTargetsNotify?.();
        })
        .catch((err) => {
          log.warn('web.debug', 'agent debugger auto-reattach failed', {
            sessionId: g.sessionId,
            tabId: tab.id,
          }, err);
        });
    }, 100);
    timer.unref?.();
    this.reattachTimers.set(tab, timer);
  }

  /** 导航/DOM 就绪后兜底：若存活 agent tab 因瞬态 detach 丢失桥暴露，重新补挂 debugger。 */
  maybeReensureAgentDebugger(g: WebGroup, tab: WebTab): void {
    if (
      tab.owner !== 'agent' ||
      tab.dead ||
      tab.frozen ||
      tab.initPromise ||
      !tab.view ||
      tab.view.webContents.isDestroyed() ||
      isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab)))
    ) {
      return;
    }
    tab.debuggerDeferred = false;
    void this.env
      .ensureDebugger(g, tab)
      .then(() => {
        this.reattachAttempts.delete(tab);
        this.reapplyTabAgentViewport(g, tab);
        this.agentTargetsNotify?.();
      })
      .catch(() => undefined);
  }

  clearSessionState(sessionId: string, opts?: { preserveLastFailure?: boolean }): void {
    if (!opts?.preserveLastFailure) this.lastNewTabFailure.delete(sessionId);
    this.newTabSeqBySession.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of [...this.captureDiag.keys()]) {
      if (key.startsWith(prefix)) this.captureDiag.delete(key);
    }
  }

  clearAll(): void {
    this.agentTargetsNotify = null;
    this.agentCdpSubs.clear();
    this.oopifSubs.clear();
    this.agentViewReadySubs.clear();
    this.captureDiag.clear();
    this.lastNewTabFailure.clear();
    this.newTabSeqBySession.clear();
    for (const timer of this.reattachTimers.values()) clearTimeout(timer);
    this.reattachTimers.clear();
    this.globalBodyGate.reset();
  }

  agentCaptureDiagnostics(sessionId: string, tabId: string): BuiltinCaptureDiagnostics | undefined {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    if (!g) return undefined;
    return this.captureDiag.get(`${groupSessionId}:${g.epoch}:${tabId}`);
  }

  private recordCaptureDiagnostics(sessionId: string, diag: BuiltinCaptureDiagnostics): void {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const key = `${sessionId}:${g.epoch}:${diag.tabId}`;
    this.captureDiag.delete(key);
    this.captureDiag.set(key, diag);
    if (this.captureDiag.size > 64) {
      const oldest = this.captureDiag.keys().next().value as string | undefined;
      if (oldest) this.captureDiag.delete(oldest);
    }
  }

  private emitOopif(wcId: number | undefined, ev: OopifBridgeEvent): void {
    if (wcId === undefined) return;
    const subs = this.oopifSubs.get(wcId);
    if (subs) for (const cb of subs) cb(ev);
  }

  private recordWorkerConsole(
    g: WebGroup,
    tab: WebTab,
    targetType: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const tag = targetType === 'service_worker' ? '[SW]' : '[Worker]';
    let level: 'warning' | 'error' | null = null;
    let message = '';
    let sourceId = '';
    let lineNumber = 0;
    if (method === 'Runtime.exceptionThrown') {
      const det = params.exceptionDetails as {
        text?: string;
        url?: string;
        lineNumber?: number;
        exception?: { description?: string };
      } | undefined;
      level = 'error';
      message = `${tag} ${det?.exception?.description || det?.text || 'Uncaught exception'}`;
      sourceId = String(det?.url ?? '');
      lineNumber = typeof det?.lineNumber === 'number' ? det.lineNumber : 0;
    } else if (method === 'Runtime.consoleAPICalled') {
      const t = String(params.type ?? '');
      if (t !== 'error' && t !== 'warning') return;
      level = t === 'error' ? 'error' : 'warning';
      const args = Array.isArray(params.args) ? (params.args as Array<{ value?: unknown; description?: string }>) : [];
      message = `${tag} ${args.map((a) => (a.value !== undefined ? String(a.value) : a.description ?? '')).filter(Boolean).join(' ')}`;
    } else if (method === 'Log.entryAdded') {
      const entry = params.entry as { level?: string; text?: string; url?: string; lineNumber?: number } | undefined;
      if (!entry || (entry.level !== 'error' && entry.level !== 'warning')) return;
      level = entry.level === 'error' ? 'error' : 'warning';
      message = `${tag} ${String(entry.text ?? '')}`;
      sourceId = String(entry.url ?? '');
      lineNumber = typeof entry.lineNumber === 'number' ? entry.lineNumber : 0;
    }
    if (!level || !message.trim()) return;
    handleConsoleMessage({
      g,
      tab,
      level,
      message,
      sourceId,
      lineNumber,
      channel: 'cdp',
      debugPush: (grp, t, kind, entry) => this.debugPush(grp, t, kind, entry),
      pushState: this.env.pushState,
    });
  }

  onDebuggerMessage(g: WebGroup, tab: WebTab, method: string, params: Record<string, unknown>, sessionId?: string): void {
    const wcId = tab.view?.webContents.id;
    if (sessionId && wcId !== undefined && this.oopifs.hasSession(wcId, sessionId)) {
      this.emitOopif(wcId, { kind: 'event', targetSessionId: sessionId, method, params });
    }
    if (sessionId) {
      const stype = tab.netSessions.get(sessionId);
      if (stype === 'worker' || stype === 'service_worker' || stype === 'shared_worker') {
        this.recordWorkerConsole(g, tab, stype, method, params);
      }
    }
    if (!sessionId || (wcId !== undefined && this.oopifs.hasSession(wcId, sessionId))) {
      recordFrameCdpConsole({
        g,
        tab,
        method,
        cdpParams: params,
        isOopif: Boolean(sessionId),
        debugPush: (grp, t, kind, entry) => this.debugPush(grp, t, kind, entry),
        pushState: this.env.pushState,
      });
    }
    if (wcId !== undefined && !sessionId && !method.startsWith('Target.')) {
      const subs = this.agentCdpSubs.get(wcId);
      if (subs) for (const cb of subs) cb(method, params);
    }
    if (shouldCacheExecContextForSession(tab, wcId, sessionId, (id, sid) => this.oopifs.hasSession(id, sid))) {
      this.execCtxCache.onDebuggerMessage(wcId, method, params, sessionId);
    }
    if (method === 'Page.javascriptDialogOpening') {
      if (sessionId) return;
      noteDialogSignalIfClean(tab, params as { type?: string; message?: string }, this.registry());
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      if (sessionId) return;
      const ctx = params.context as { id: number; name?: string; auxData?: { frameId?: string } };
      if (ctx.name === 'cyber-annotate' && ctx.auxData?.frameId) {
        tab.layerContexts.set(ctx.auxData.frameId, ctx.id);
        if (tab.mainFrameId && ctx.auxData.frameId === tab.mainFrameId) tab.isoContextId = ctx.id;
      }
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      if (sessionId) return;
      tab.isoContextId = null;
      tab.layerContexts.clear();
      return;
    }
    if (method === 'Page.frameNavigated') {
      if (sessionId) return;
      const frame = (params as { frame?: { id?: string; parentId?: string } }).frame;
      if (frame) tab.layerContexts.delete(frame.id ?? '');
      if (frame && !frame.parentId) {
        const prevMainFrameId = tab.mainFrameId;
        tab.mainFrameId = frame.id ?? tab.mainFrameId;
        tab.isoContextId = null;
        if (tab.mainFrameId !== prevMainFrameId) this.agentTargetsNotify?.();
      }
      return;
    }
    if (method === 'Runtime.bindingCalled') {
      if (sessionId) return;
      const p = params as { name?: string; payload?: string; executionContextId?: number };
      if (p.name === '__cyberAnnotateSend' && typeof p.payload === 'string') {
        void this.env.onLayerMessage(g, tab, p.payload, p.executionContextId);
      } else if (p.name === '__cyberNotifySend' && typeof p.payload === 'string') {
        this.env.onNotifyMessage(g, tab, p.payload);
      }
      return;
    }
    if (method === 'Target.attachedToTarget') {
      const reg = this.env.getSecretRegistry?.();
      // 严禁在 onAttachedToTarget 完成剪贴板守卫安装、域启用与 Runtime.runIfWaitingForDebugger 之前
      // 提前向 Playwright 暴露 OOPIF target：否则 Playwright 会在同 tick 并发发送 Runtime.runIfWaitingForDebugger
      // 触发 Chromium OOPIF 导航永久冻结，且会竞态绕过未完成的剪贴板守卫或 skipResume fail-closed。
      void onAttachedToTarget(tab, params, {
        beforeIframeResume: isTabIsolated(tab)
          ? (sid, targetUrl, waitingForDebugger) =>
              armIsolatedSubtargetClipboardGuard(tab, tab.dbg, sid, reg, targetUrl, waitingForDebugger)
          : undefined,
        isTainted: () => isTabTainted(tab, reg),
        onResumed: () => {
          if (!isTabWebContentsLive(tab, wcId)) return;
          const oopif = this.oopifs.onAttached(wcId, params);
          if (oopif) this.emitOopif(wcId, { kind: 'attached', target: oopif });
        },
        onRejected: (sid) =>
          evictRejectedOopifSession(wcId, sid, this.execCtxCache, this.oopifs, (id, ev) => this.emitOopif(id, ev)),
      });
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const removed = wcId !== undefined ? this.oopifs.onDetached(wcId, params) : undefined;
      const sid = (params as { sessionId?: string }).sessionId ?? removed?.sessionId ?? '';
      if (sid) {
        tab.netSessions.delete(sid);
        tab.netDisabledSessions.delete(sid);
        if (wcId !== undefined) this.execCtxCache.clear(wcId, sid);
      }
      if (wcId !== undefined && removed) {
        this.emitOopif(wcId, { kind: 'detached', target: removed });
      }
      return;
    }
    if (method === 'Target.targetInfoChanged' && wcId !== undefined) {
      this.oopifs.onTargetInfoChanged(wcId, params);
      return;
    }
    if (sessionId && method.startsWith('Network.')) {
      params = { ...params, requestId: netEntryId(sessionId, String((params as { requestId?: unknown }).requestId ?? '')) };
    }
    if (method.startsWith('Network.')) {
      const push = this.netPush(g, tab);
      if (method === 'Network.requestWillBeSentExtraInfo') { onNetExtraInfo(tab, params, 'req', push); return; }
      if (method === 'Network.responseReceivedExtraInfo') { onNetExtraInfo(tab, params, 'res', push); return; }
      if (method === 'Network.requestWillBeSent') { onNetRequest(tab, params, push); return; }
      if (method === 'Network.responseReceived') { onNetResponse(tab, params, push); return; }
      if (method === 'Network.loadingFinished') { void onNetFinished(tab, params, push, () => this.trimGlobalBodies(tab)); return; }
      if (method === 'Network.loadingFailed') { onNetFailed(tab, params, push); return; }
      if (method === 'Network.webSocketCreated') { onNetWebSocketCreated(tab, params, push); return; }
      if (method === 'Network.webSocketWillSendHandshakeRequest') { onNetWebSocketHandshakeRequest(tab, params, push); return; }
      if (method === 'Network.webSocketHandshakeResponseReceived') { onNetWebSocketHandshakeResponse(tab, params, push); return; }
      if (method === 'Network.webSocketFrameSent') { onNetWebSocketFrame(tab, params, 'sent', push); this.trimGlobalBodies(tab); return; }
      if (method === 'Network.webSocketFrameReceived') { onNetWebSocketFrame(tab, params, 'received', push); this.trimGlobalBodies(tab); return; }
      if (method === 'Network.webSocketFrameError') { onNetWebSocketFrameError(tab, params, push); return; }
      if (method === 'Network.webSocketClosed') { onNetWebSocketClosed(tab, params, push); return; }
      if (method === 'Network.eventSourceMessageReceived') { onNetEventSourceMessage(tab, params, push); this.trimGlobalBodies(tab); return; }
    }
  }

  /** 桥注册/摘除目标集变化回调。 */
  setAgentTargetsListener(fn: (() => void) | null): void {
    this.agentTargetsNotify = fn;
  }

  /** 单 tab 真实屏幕可见判定：必须是活动 tab + 宿主窗未最小化/未隐藏 + 无弹出权限遮罩 + 物理 bounds 非零。 */
  isTabVisible(g: WebGroup, tab: WebTab): boolean {
    if (tab.id !== g.activeTabId) return false;
    if (g.popped && g.popupOverlayOpen) return false;
    const hostWin = g.popped ? g.popup : this.env.getWin();
    if (hostWin) {
      if (hostWin.isDestroyed()) return false;
      if (typeof hostWin.isMinimized === 'function' && hostWin.isMinimized()) return false;
      if (typeof hostWin.isVisible === 'function' && !hostWin.isVisible()) return false;
    }
    const b = typeof tab.view?.getBounds === 'function' ? tab.view.getBounds() : undefined;
    return !!b && b.width > 0 && b.height > 0;
  }

  /** agent 视图就绪判定：活动 tab 真实可见且 view bounds 非零。 */
  agentViewReady(sessionId: string): boolean {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g && (g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0]);
    return !!g && !!tab && this.isTabVisible(g, tab);
  }

  /** 订阅「活动 tab view bounds 由零变非零」（一次性，兑现即摘）。 */
  onAgentViewReady(sessionId: string, cb: () => void): () => void {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    let set = this.agentViewReadySubs.get(groupSessionId);
    if (!set) {
      set = new Set();
      this.agentViewReadySubs.set(groupSessionId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) this.agentViewReadySubs.delete(groupSessionId);
    };
  }

  maybeEmitAgentViewReady(g: WebGroup): void {
    const set = this.agentViewReadySubs.get(g.sessionId);
    if (!set?.size || !this.agentViewReady(g.sessionId)) return;
    this.agentViewReadySubs.delete(g.sessionId);
    for (const cb of set) cb();
  }

  /** 当前暴露给 agent 的 CDP 目标集。 */
  agentListTargets(): Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; lastValidUrl?: string; pendingUrl?: string; title: string; tabId: string; epoch: number; owner: WebTabOwner; ownerSessionId?: string; active: boolean; visible: boolean; partitionOverride?: string; secretContextId?: string }> {
    const out: Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; lastValidUrl?: string; pendingUrl?: string; title: string; tabId: string; epoch: number; owner: WebTabOwner; ownerSessionId?: string; active: boolean; visible: boolean; partitionOverride?: string; secretContextId?: string }> = [];
    for (const g of this.env.groups.values()) {
      for (const tab of g.tabs) {
        if (tab.owner !== 'agent' && tab.id !== g.activeTabId) continue;
        const wc = tab.view?.webContents;
        if (!wc || wc.isDestroyed() || !isTargetExposedForBridge(tab, isTargetExposed(captureFlagsOf(tab)))) continue;
        out.push({
          targetId: tab.mainFrameId!,
          sessionId: g.sessionId,
          webContentsId: wc.id,
          url: tab.url,
          lastValidUrl: tab.lastValidUrl,
          pendingUrl: tab.pendingUrl,
          title: tab.title,
          tabId: tab.id,
          epoch: g.epoch,
          owner: tab.owner,
          ownerSessionId: tabOwnerSessionId(g, tab),
          active: tab.id === g.activeTabId,
          visible: this.isTabVisible(g, tab),
          partitionOverride: tab.partitionOverride,
          secretContextId: secretContextIdOfTab(tab),
        });
      }
    }
    return out;
  }

  agentListTabs(
    sessionId: string,
    opts?: { includeFrozen?: boolean },
  ): Array<{
    targetId: string;
    sessionId: string;
    webContentsId: number;
    url: string;
    lastValidUrl?: string;
    pendingUrl?: string;
    title: string;
    tabId: string;
    epoch: number;
    owner: WebTabOwner;
    ownerSessionId?: string;
    active: boolean;
    visible: boolean;
    frozen?: boolean;
    ready?: boolean;
    partitionOverride?: string;
    secretContextId?: string;
  }> {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const live = filterAgentLiveTabs(this.agentListTargets(), groupSessionId, sessionId);
    if (!opts?.includeFrozen) return live;
    const seenTabs = new Set(live.map((t) => t.tabId));
    const frozenTabs = buildFrozenAgentTabTargets(this.env.groups.get(groupSessionId), seenTabs, sessionId);
    return [...live, ...frozenTabs];
  }

  agentTabQuota(sessionId: string): AgentTabQuotaInfo {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    return computeAgentTabQuota(
      this.env.groups.get(groupSessionId),
      this.lastNewTabFailure,
      this.env.tabLimit(),
      groupSessionId,
    );
  }

  agentLastKnownViewport(sessionId: string): { width: number; height: number } | null {
    const r = this.env.groups.get(this.resolveGroupSessionId(sessionId))?.lastKnownDockCssRect;
    return r && r.width > 0 && r.height > 0 ? { width: Math.round(r.width), height: Math.round(r.height) } : null;
  }

  /** agent 目标 tab 就位：无组 → 建组；冻结 → 激活；崩溃 → 重建；空白 tab → about:blank。 */
  async agentEnsureActiveTab(sessionId: string, root: string): Promise<{ targetId: string; webContentsId: number; tabId: string } | null> {
    const { groupSessionId, root: groupRoot } = resolveAgentGroupTarget(this.groupResolver, sessionId, root);
    let g = this.env.groups.get(groupSessionId);
    if (!g) g = this.env.createGroup(groupSessionId, '', groupRoot);
    let tab = this.env.activeTab(g);
    if (tab.frozen) {
      this.env.activateTab(groupSessionId, tab.id);
      tab = this.env.activeTab(g);
    }
    if (tab.dead) this.env.recreateTab(g, tab);
    if (!tab.url && tab.view) {
      try {
        await tab.view.webContents.loadURL('about:blank');
      } catch {
        /* 已销毁/竞态：后续命令会得到可诊断错误 */
      }
      try {
        tab.dbg?.detach();
      } catch {
        /* 已断开 */
      }
      tab.debuggerDeferred = false;
      await this.env.ensureDebugger(g, tab).catch(() => undefined);
    }
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    if (!isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab)))) {
      await this.env.ensureDebugger(g, tab).catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (!isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    }
    if (!isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab)))) {
      log.warn('web.view', 'agentEnsureActiveTab: main frame id unavailable', buildAgentTabLogFields(groupSessionId, sessionId, { tabId: tab.id }));
      return null;
    }
    if (tab.owner === 'agent') this.applyTabAgentViewport(g, tab);
    return { targetId: tab.mainFrameId!, webContentsId: wc.id, tabId: tab.id };
  }

  async agentCdpSend(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    const hit = this.findTabByWc(webContentsId);
    if (!hit) {
      throw new Error(
        L(
          '目标标签页不存在或已切换（活动 tab 已变更）',
          'Target tab no longer exists or active tab changed',
        ),
      );
    }
    const isStartCast = !targetSessionId && method === 'Page.startScreencast';
    if (isStartCast) {
      this.pendingScreencastStarts.set(hit.tab, (this.pendingScreencastStarts.get(hit.tab) ?? 0) + 1);
    }
    try {
      const dbg = await this.env.ensureDebugger(hit.g, hit.tab);
      this.env.markAgentInput(hit.tab, method);
      const res = await (targetSessionId
        ? dbg.sendCommand(method, params, targetSessionId)
        : dbg.sendCommand(method, params));
      if (!targetSessionId) {
        noteAgentScreencastCommand(hit.tab, method);
      }
      // 静止后台 0×0 WCV 启用 screencast 时触发一次非侵入式合成器失效，避免迟迟不出首帧而跌落 poll 档
      if (isStartCast && !this.isTabVisible(hit.g, hit.tab)) {
        try {
          hit.tab.view?.webContents.invalidate?.();
        } catch {
          /* ignore */
        }
      }
      return res;
    } finally {
      if (isStartCast) {
        const cur = this.pendingScreencastStarts.get(hit.tab) ?? 0;
        if (cur <= 1) this.pendingScreencastStarts.delete(hit.tab);
        else this.pendingScreencastStarts.set(hit.tab, cur - 1);
      }
    }
  }

  agentIsDebuggerAttached(webContentsId: number): boolean {
    return isTabDebuggerReadyForSecretFill(this.findTabByWc(webContentsId)?.tab);
  }

  agentGetExecutionContexts(webContentsId: number, targetSessionId?: string) {
    return this.execCtxCache.list(webContentsId, targetSessionId);
  }

  agentListOopifTargets(webContentsId: number) {
    return this.oopifs.list(webContentsId);
  }

  agentOopifOn(webContentsId: number, cb: (ev: OopifBridgeEvent) => void): () => void {
    let set = this.oopifSubs.get(webContentsId);
    if (!set) {
      set = new Set();
      this.oopifSubs.set(webContentsId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) this.oopifSubs.delete(webContentsId);
    };
  }

  agentCdpOn(webContentsId: number, cb: (method: string, params: unknown) => void): () => void {
    let set = this.agentCdpSubs.get(webContentsId);
    if (!set) {
      set = new Set();
      this.agentCdpSubs.set(webContentsId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) this.agentCdpSubs.delete(webContentsId);
    };
  }

  agentCaptureJpeg(webContentsId: number, qualityOrOpts: number | AgentCaptureOptions): Promise<string> {
    return captureAgentTabImpl(
      {
        findTabByWc: (id) => this.findTabByWc(id),
        getWin: () => this.env.getWin(),
        isTabVisible: (g, tab) => this.isTabVisible(g, tab),
        ensureTabMountedForOffscreen: (g, tab) => this.ensureTabMountedForOffscreen(g, tab),
        applyTabAgentViewport: (g, tab, opts) => this.applyTabAgentViewport(g, tab, opts),
        reapplyTabAgentViewport: (g, tab, opts) => this.reapplyTabAgentViewport(g, tab, opts),
        ensureDebugger: (g, tab) => this.env.ensureDebugger(g, tab),
        recordDiagnostics: (sid, diag) => this.recordCaptureDiagnostics(sid, diag),
        isHostLocked: () => this.env.isHostLocked?.() ?? false,
        isScreencastActive: (tab) =>
          Boolean(tab.screencastActive || (this.pendingScreencastStarts.get(tab) ?? 0) > 0),
        secretRegistry: this.registry(),
      },
      webContentsId,
      qualityOrOpts,
    );
  }

  async agentNewTab(
    sessionId: string,
    root: string,
    opts?: { isolatedContext?: boolean | string; keepAlive?: boolean },
  ): Promise<{ targetId: string; tabId: string; partitionOverride?: string; secretContextId?: string } | null> {
    const { groupSessionId, root: groupRoot } = resolveAgentGroupTarget(this.groupResolver, sessionId, root);
    const seq = ++this.newTabSeq;
    this.newTabSeqBySession.set(groupSessionId, seq);
    this.lastNewTabFailure.delete(groupSessionId);
    const iso = resolveIsolatedPartitionSpec(sessionId, opts?.isolatedContext, () => ++this.isoSeq);
    if (isIsolatedSpecTainted(iso, this.registry())) return null;
    await this.env.awaitBeforePartitionReuse?.(iso.partitionOverride);
    if (isIsolatedSpecTainted(iso, this.registry())) return null;
    let g = this.env.groups.get(groupSessionId);
    const createdNewGroup = !g;
    if (!g) g = this.env.createGroup(groupSessionId, '', groupRoot, { skipInitialTab: true });
    const tab = this.createAgentTab(g, sessionId, iso, opts?.keepAlive === true);
    if (!tab) {
      if (createdNewGroup && g.tabs.length === 0 && this.env.closeTransientGroup) {
        this.env.closeTransientGroup(g, { preserveLastFailure: true });
      }
      return null;
    }
    try {
      const view = tab.view;
      if (view) await view.webContents.loadURL('about:blank');
      this.applyTabAgentViewport(g, tab);
      tab.debuggerDeferred = false;
      await this.env.ensureDebugger(g, tab);
      this.applyTabAgentViewport(g, tab);
    } catch (err) {
      log.warn('web.view', 'agentNewTab: background tab renderer/debugger init failed', buildAgentTabLogFields(groupSessionId, sessionId, { tabId: tab.id }), err);
    }
    const groupAlive = this.env.groups.get(groupSessionId) === g && g.tabs.includes(tab);
    if (!groupAlive) return null;
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed() || !isTargetExposedForBridge(tab, isTargetExposed(this.env.captureFlags(tab)))) {
      const reason = !wc || wc.isDestroyed() ? 'view-unavailable' : 'init-failed';
      if (this.newTabSeqBySession.get(groupSessionId) === seq) {
        noteAgentTabFailure(this.lastNewTabFailure, groupSessionId, g, this.env.tabLimit(), reason);
      }
      log.warn('web.view', 'agentNewTab: main frame id unavailable, closing zombie tab', buildAgentTabLogFields(groupSessionId, sessionId, { tabId: tab.id, reason }));
      if (g.tabs.length <= 1 && this.env.closeTransientGroup) {
        this.env.closeTransientGroup(g, { preserveLastFailure: true });
      } else {
        this.env.tabClose(groupSessionId, tab.id);
      }
      return null;
    }
    if (this.newTabSeqBySession.get(groupSessionId) === seq) {
      this.lastNewTabFailure.delete(groupSessionId);
    }
    this.env.pushState(g);
    return buildAgentNewTabResult(tab.mainFrameId!, tab.id, iso);
  }

  private createAgentTab(
    g: WebGroup,
    callerSessionId: string,
    iso: { partitionOverride?: string; ephemeralPartition?: boolean; secretContextId?: string },
    keepAlive = false,
  ): WebTab | null {
    if (g.tabs.length >= this.env.tabLimit()) {
      noteAgentTabFailure(this.lastNewTabFailure, g.sessionId, g, this.env.tabLimit(), 'tab-limit');
      log.warn('web.tab', 'tab limit reached (agent tab)', buildAgentTabLogFields(g.sessionId, callerSessionId, { limit: this.env.tabLimit() }));
      return null;
    }
    const tab: WebTab = {
      id: `tab-${++g.tabSeq}`, owner: 'agent', sessionId: callerSessionId, view: null, frozen: false, keepAlive, zeroMounted: false,
      status: 'ready', url: '', title: '', ownership: 'external',
      annotating: false, recording: false, recordPaused: false,
      recordSteps: [], recordStartedAt: 0, recordPausedAt: 0, recordPausedMs: 0, recordDrainUntil: 0, recordSignals: [],
      recordCropDirs: new Set(),
      agentInputUntil: 0,
      consoleErrors: [], consoleErrorEntries: [], netErrors: [], netErrorEntries: [],
      consoleLog: [], consoleSeq: 0, netLog: [], netMime: new Map(), netExtra: new Map(), netSessions: new Map(), netDisabledSessions: new Set(), netFinished: new Set(), netHop: new Map(), netBodyBytes: 0, netNavPending: false, blankNavIndexes: [],
      debugWatch: false, debugPreserve: false, debugDocumentSeq: 1,
      debugPending: { console: [], network: [] }, debugFlushTimer: null,
      captureReady: false, frameReady: false, layerReady: false, initPromise: null, captureEpoch: 0, captureWarmup: null, navSeq: 0,
      dead: false, devtoolsOpen: false, lastActiveAt: Date.now(),
      dbg: null, debuggerDeferred: true, mainFrameId: null, isoContextId: null,
      layerContexts: new Map(),
      agentViewport: { ...DEFAULT_AGENT_VIEWPORT },
      ...buildTabIsolationFields(iso),
    };
    g.tabs.push(tab);
    tab.view = this.env.buildView(g, tab, false);
    this.agentMountZeroBounds(g.sessionId, tab.id);
    log.info('web.tab', 'agent tab created', buildAgentTabLogFields(g.sessionId, callerSessionId, { tabId: tab.id }));
    this.env.pushState(g);
    return tab;
  }

  async agentCloseTab(sessionId: string, tabId: string): Promise<boolean> {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!canCallerCloseAgentTab(g, tab, sessionId)) return false;
    this.lastNewTabFailure.delete(groupSessionId);
    this.env.tabClose(groupSessionId, tabId);
    return true;
  }

  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    if (!g) return;
    this.lastNewTabFailure.delete(groupSessionId);
    const agentTabs = selectClosableAgentTabs(g, sessionId, opts?.preserveTabIds);
    let closed = 0;
    for (const tab of agentTabs) {
      if (!g.tabs.includes(tab)) continue;
      if (tab.partitionOverride) tab.ephemeralPartition = true;
      this.env.tabClose(groupSessionId, tab.id);
      closed++;
    }
    if (closed > 0) log.info('web.tab', 'agent tabs closed for session', buildAgentTabLogFields(groupSessionId, sessionId, { closed }));
  }

  private ensureTabMountedForOffscreen(g: WebGroup, tab: WebTab): void {
    const view = tab.view;
    if (!view || view.webContents.isDestroyed()) return;
    try {
      view.webContents.setBackgroundThrottling?.(false);
    } catch {
      /* ignore */
    }
    const res = ensureOffscreenTabView({
      mainWin: this.env.getWin(),
      popped: g.popped,
      popup: g.popup,
      popupReady: isPopupReady(g.popup),
      isActive: tab.id === g.activeTabId,
      zeroMounted: tab.zeroMounted,
      view,
      offBounds: OFF,
    });
    if (res.zeroMounted !== undefined) tab.zeroMounted = res.zeroMounted;
    if (res.error !== undefined) {
      log.warn('web.view', 'ensureTabMountedForOffscreen failed', { sessionId: g.sessionId, tabId: tab.id }, res.error);
    }
  }

  agentMountZeroBounds(sessionId: string, tabId: string): void {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return;
    this.ensureTabMountedForOffscreen(g, tab);
  }

  agentSetBackgroundViewport(
    sessionId: string,
    tabId: string,
    width: number,
    height: number,
    opts?: AgentViewportOptions,
  ): void {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g?.tabs.find((t) => t.id === tabId);
    const wc = tab?.view?.webContents;
    if (!g || !tab || !wc || wc.isDestroyed()) return;
    if (tab.agentViewport?.pinned && !opts?.pinned) {
      this.reapplyTabAgentViewport(g, tab);
      return;
    }
    if (!opts?.pinned && tab.owner !== 'agent') return;
    if (!opts?.pinned && tab.owner === 'agent') {
      tab.agentViewport ??= { ...DEFAULT_AGENT_VIEWPORT };
      this.reapplyTabAgentViewport(g, tab);
      return;
    }
    const w = Math.max(1, Math.min(4096, Math.round(width)));
    const h = Math.max(1, Math.min(4096, Math.round(height)));
    const dsf = typeof opts?.deviceScaleFactor === 'number' && Number.isFinite(opts.deviceScaleFactor)
      ? Math.max(0.25, Math.min(4, opts.deviceScaleFactor))
      : tab.agentViewport?.deviceScaleFactor ?? 1;
    const mobile = typeof opts?.mobile === 'boolean' ? opts.mobile : tab.agentViewport?.mobile ?? false;
    tab.agentViewport = {
      width: w,
      height: h,
      deviceScaleFactor: dsf,
      mobile,
      ...(opts?.pinned || tab.agentViewport?.pinned ? { pinned: true } : {}),
    };
    this.applyTabAgentViewport(g, tab);
  }

  hasPinnedViewport(tab: WebTab | undefined): boolean {
    return !!tab?.agentViewport?.pinned;
  }

  /** 清除 emulate / 手动视口覆写：后台 agent tab 回默认 1920×1080；前台/用户 tab 取消 deviceEmulation，
   *  返回 true 表示宿主需要重放组视口预设（后台页已就地套默认虚拟视口，返回 false）。 */
  agentClearBackgroundViewport(sessionId: string, tabId: string): boolean {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return false;
    const wc = tab.view?.webContents;
    const clearCdp = (): void => {
      if (tab.dbg?.isAttached()) {
        void tab.dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      }
    };
    if (tab.owner === 'user') {
      delete tab.agentViewport;
      if (wc && !wc.isDestroyed() && wc.getURL()) {
        try { wc.disableDeviceEmulation(); } catch { /* ignore */ }
      }
      clearCdp();
      if (tab.dbg?.isAttached()) {
        void tab.dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
      }
      return this.isTabVisible(g, tab);
    }
    tab.agentViewport = { ...DEFAULT_AGENT_VIEWPORT };
    if (this.isTabVisible(g, tab)) {
      if (wc && !wc.isDestroyed() && wc.getURL()) {
        try { wc.disableDeviceEmulation(); } catch { /* ignore */ }
      }
      clearCdp();
      return true;
    }
    this.applyTabAgentViewport(g, tab);
    return false;
  }

  /** 前台未 pinned 且处于自适应模式时，解除设备仿真并清除残留的 CDP 视口覆写。 */
  clearForegroundAgentOverride(tab: WebTab): void {
    const wc = tab.view?.webContents;
    if (wc && !wc.isDestroyed() && wc.getURL()) {
      try { wc.disableDeviceEmulation(); } catch { /* ignore */ }
    }
    if (tab.owner === 'agent' && tab.dbg?.isAttached()) {
      void tab.dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      void tab.dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
    }
  }

  reapplyTabAgentViewport(g: WebGroup, tab: WebTab, opts?: { skipCdp?: boolean }): void {
    const vp = tab.agentViewport;
    if (!vp) return;
    if (!vp.pinned && this.isTabVisible(g, tab)) return;
    this.applyTabAgentViewport(g, tab, opts);
  }

  private applyTabAgentViewport(g: WebGroup, tab: WebTab, opts?: { skipCdp?: boolean }): void {
    const vp = tab.agentViewport;
    const wc = tab.view?.webContents;
    if (!vp || !wc || wc.isDestroyed() || !wc.getURL()) return;
    try {
      wc.enableDeviceEmulation({
        screenPosition: vp.mobile ? 'mobile' : 'desktop',
        screenSize: { width: vp.width, height: vp.height },
        viewSize: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.deviceScaleFactor,
        viewPosition: { x: 0, y: 0 },
        scale: 1,
      });
    } catch (err) {
      log.warn('web.view', 'agent background viewport failed', { sessionId: g.sessionId, tabId: tab.id }, err);
    }
    if (!opts?.skipCdp && tab.dbg?.isAttached()) {
      void tab.dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.deviceScaleFactor,
        mobile: vp.mobile,
        screenWidth: vp.width,
        screenHeight: vp.height,
      }).catch(() => undefined);
      if (tab.owner === 'agent' || (vp.pinned && !this.isTabVisible(g, tab))) {
        void withTimeout(
          tab.dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }),
          500,
          '',
        ).catch(() => undefined);
      }
    }
  }

  agentActivateTab(
    sessionId: string,
    tabId: string,
    opts?: { focus?: boolean },
  ): { ok: boolean; visible: boolean; popped: boolean } {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || !canCallerAccessTab(g, tab, sessionId) || isTabTainted(tab, this.registry())) {
      return { ok: false, visible: false, popped: false };
    }
    this.env.activateTab(groupSessionId, tabId);
    // Agent 工具触发的切页/解冻（focus=false）只切换目标 tab，不唤起或聚焦独立弹出窗，避免打断用户输入；
    // 用户在面板点击查看（默认 focus=true）仍恢复/置前/聚焦弹出窗。
    if (g.popped && g.popup && !g.popup.isDestroyed()) {
      try {
        if (opts?.focus !== false) {
          if (g.popup.isMinimized()) g.popup.restore();
          g.popup.show();
          g.popup.focus();
        } else if (!g.popup.isMinimized() && !g.popup.isVisible() && typeof g.popup.showInactive === 'function') {
          // 实测最小化态 restore() 在 X11 会同步抢占 OS 焦点，因此仅对非最小化隐藏窗用 showInactive() 显窗。
          g.popup.showInactive();
        }
      } catch {
        /* best-effort focus */
      }
    }
    return { ok: true, visible: this.agentViewReady(groupSessionId), popped: g.popped };
  }

  agentClearDebug(sessionId: string, tabId: string, target: 'console' | 'network' | 'all' = 'all', upToTs?: number): boolean {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return false;
    const cutoff = typeof upToTs === 'number' && Number.isFinite(upToTs) ? upToTs : undefined;
    if (target === 'console' || target === 'all') {
      tab.consoleClearVersion = (tab.consoleClearVersion ?? 0) + 1;
      if (cutoff !== undefined) {
        tab.consoleLastPartialClearCutoff = recordPartialClearCutoff(tab.consoleLastPartialClearCutoff, cutoff);
        tab.consoleLog = tab.consoleLog.filter((e) => e.ts > cutoff);
        tab.consoleErrorEntries = (tab.consoleErrorEntries ?? []).filter((e) => e.ts > cutoff);
        tab.consoleErrors = tab.consoleErrorEntries.slice(-20).map((e) => e.text);
      } else {
        tab.consoleLastPartialClearCutoff = undefined;
        tab.consoleErrors = [];
        tab.consoleErrorEntries = [];
        tab.consoleLog = [];
        tab.consoleLogEvictedSeq = 0;
      }
      tab.recentConsoleFingerprints?.clear();
      tab.debugPending.console = [];
    }
    if (target === 'network' || target === 'all') {
      if (cutoff !== undefined) {
        tab.networkClearVersion = (tab.networkClearVersion ?? 0) + 1;
        tab.networkLastPartialClearCutoff = recordPartialClearCutoff(tab.networkLastPartialClearCutoff, cutoff);
        tab.netErrorEntries = (tab.netErrorEntries ?? []).filter((e) => e.ts > cutoff);
        tab.netErrors = tab.netErrorEntries.slice(-20).map((e) => e.text);
        const kept = tab.netLog.filter((e) => e.ts > cutoff);
        const keptIds = new Set(kept.map((e) => e.id));
        for (const e of tab.netLog) {
          if (!keptIds.has(e.id)) {
            purgeNetEntryMeta(tab, e.id);
            markNetTombstone(tab, e.id);
          }
        }
        tab.netLog = kept;
        tab.netBodyBytes = kept.reduce((sum, e) => sum + (e.body ? Buffer.byteLength(e.body, 'utf8') : 0), 0);
      } else {
        tab.netErrors = [];
        tab.netErrorEntries = [];
        clearNetBuffers(tab);
      }
      tab.debugPending.network = [];
      this.globalBodyGate.reset();
    }
    if (tab.debugWatch && tab.id === g.activeTabId) {
      this.env.send(IPC.webDebugEvent, {
        sessionId: groupSessionId,
        epoch: g.epoch,
        tabId: tab.id,
        console: [],
        network: [],
        reset: target === 'all' && cutoff === undefined,
      });
    }
    this.env.pushState(g);
    return true;
  }

  async agentDebugSnapshot(sessionId: string, tabId: string): Promise<{
    url: string;
    title: string;
    navigationId: number;
    consoleErrors: string[];
    consoleErrorEntries: Array<{ text: string; ts: number; navigationId?: number }>;
    netErrors: string[];
    netErrorEntries: Array<{ text: string; ts: number; method?: string; url?: string; status?: number | string; navigationId?: number }>;
    console: WebConsoleEntry[];
    network: WebNetworkEntry[];
    consoleLogEvictedSeq?: number;
    consoleBufferCap?: number;
    netEvictedSeq?: number;
    networkBufferCap?: number;
    timings?: Record<string, {
      dnsMs?: number;
      tcpMs?: number;
      tlsMs?: number;
      waitTtfbMs?: number;
      downloadMs?: number;
      totalMs?: number;
      protocol?: string;
      priority?: string;
      encodedDataLength?: number;
    }>;
  } | null> {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || isTabTainted(tab, this.registry())) return null;
    const genBefore = this.taintGen();
    try {
      if (tab.view && !tab.dead) await this.env.ensureDebugger(g, tab);
    } catch {
      /* 返回已捕获缓冲 */
    }
    if (!isTabReadStillClean(tab, genBefore, this.registry())) return null;
    const timings: Record<string, {
      dnsMs?: number;
      tcpMs?: number;
      tlsMs?: number;
      waitTtfbMs?: number;
      downloadMs?: number;
      totalMs?: number;
      protocol?: string;
      priority?: string;
      encodedDataLength?: number;
    }> = {};
    if (tab.netTimings && tab.netTimings.size > 0) {
      for (const e of tab.netLog) {
        const t = tab.netTimings.get(e.id);
        if (!t) continue;
        timings[e.id] = {
          ...(t.dnsMs !== undefined ? { dnsMs: t.dnsMs } : {}),
          ...(t.tcpMs !== undefined ? { tcpMs: t.tcpMs } : {}),
          ...(t.tlsMs !== undefined ? { tlsMs: t.tlsMs } : {}),
          ...(t.waitTtfbMs !== undefined ? { waitTtfbMs: t.waitTtfbMs } : {}),
          ...(t.downloadMs !== undefined ? { downloadMs: t.downloadMs } : {}),
          ...(t.totalMs !== undefined ? { totalMs: t.totalMs } : {}),
          ...(t.protocol ? { protocol: t.protocol } : {}),
          ...(t.priority ? { priority: t.priority } : {}),
          ...(t.encodedDataLength !== undefined ? { encodedDataLength: t.encodedDataLength } : {}),
        };
      }
    }
    return {
      url: tab.url,
      title: tab.title,
      navigationId: tab.debugDocumentSeq ?? 0,
      consoleErrors: [...tab.consoleErrors],
      consoleErrorEntries: [...(tab.consoleErrorEntries ?? [])],
      netErrors: [...tab.netErrors],
      netErrorEntries: [...(tab.netErrorEntries ?? [])],
      console: [...tab.consoleLog],
      network: agentNetworkEntries(tab.netLog),
      ...debugSnapshotEvictionMeta(tab),
      ...(Object.keys(timings).length > 0 ? { timings } : {}),
    };
  }

  async agentNetworkBodies(
    sessionId: string,
    tabId: string,
    ids: readonly string[],
    opts?: NetBodyFetchOptions,
  ): Promise<Map<string, NetBodyOutcome>> {
    const tab = this.env.groups.get(this.resolveGroupSessionId(sessionId))?.tabs.find((t) => t.id === tabId);
    if (!tab || isTabTainted(tab, this.registry())) return new Map();
    const genBefore = this.taintGen();
    const res = await collectNetworkBodies(tab, ids, opts);
    return isTabReadStillClean(tab, genBefore, this.registry()) ? res : new Map();
  }

  async agentStorageSnapshot(
    sessionId: string,
    tabId: string,
    values: boolean,
    keys?: string[],
    prefix?: string,
    storageType: 'local' | 'session' | 'cookies' = 'local',
  ): Promise<{
    origin: string;
    entries: Array<[key: string, value: string, chars: number]>;
  } | null> {
    const groupSessionId = this.resolveGroupSessionId(sessionId);
    const g = this.env.groups.get(groupSessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !isTabEligibleForAgentStorage(tab, this.registry())) return null;
    const genBefore = this.taintGen();
    try {
      const dbg = await this.env.ensureDebugger(g, tab);
      if (!isTabReadStillClean(tab, genBefore, this.registry())) return null;
      const origin = new URL(tab.url).origin;
      let rawEntries: Array<[string, string]> = [];
      if (storageType === 'cookies') {
        await dbg.sendCommand('Network.enable').catch(() => undefined);
        const res = await dbg.sendCommand('Network.getCookies', { urls: [tab.url] }) as {
          cookies?: Array<{ name?: string; value?: string }>;
        } | undefined;
        rawEntries = (res?.cookies ?? [])
          .filter((c): c is { name: string; value?: string } => typeof c?.name === 'string' && c.name.length > 0)
          .map((c) => [c.name, String(c.value ?? '')]);
      } else {
        await dbg.sendCommand('DOMStorage.enable');
        const res = await dbg.sendCommand('DOMStorage.getDOMStorageItems', {
          storageId: { securityOrigin: origin, isLocalStorage: storageType === 'local' },
        }) as { entries?: Array<[string, string]> } | undefined;
        rawEntries = res?.entries ?? [];
      }
      if (!isTabReadStillClean(tab, genBefore, this.registry())) return null;
      const wanted = keys && keys.length > 0 ? new Set(keys) : undefined;
      const keyPrefix = typeof prefix === 'string' && prefix ? prefix : undefined;
      const entries = rawEntries
        .filter(([key]) => (!wanted || wanted.has(key)) && (!keyPrefix || key.startsWith(keyPrefix)))
        .map(([key, value]) => {
          const s = String(value);
          return [key, cutText(s, 8192), s.length] as [string, string, number];
        });
      log.info('web.debug', 'storage snapshot for agent tool', {
        sessionId,
        tabId,
        origin,
        storageType,
        count: entries.length,
        values,
        keys: keys?.length ?? 0,
        prefixChars: keyPrefix?.length ?? 0,
      });
      return {
        origin,
        entries: values ? entries : entries.map(([key, , chars]) => [key, '', chars] as [string, string, number]),
      };
    } catch (err) {
      log.warn('web.debug', 'agent storage snapshot failed', { sessionId, tabId, storageType }, err);
      return null;
    }
  }

  ownsWebContents(webContentsId: number): boolean {
    for (const g of this.env.groups.values()) {
      for (const tab of g.tabs) {
        if (tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.id === webContentsId) return true;
      }
    }
    return false;
  }

  findTabByWc(webContentsId: number): { g: WebGroup; tab: WebTab } | null {
    for (const g of this.env.groups.values()) {
      for (const tab of g.tabs) {
        const wc = tab.view?.webContents;
        if (wc && !wc.isDestroyed() && wc.id === webContentsId) return { g, tab };
      }
    }
    return null;
  }

  private netPush(g: WebGroup, tab: WebTab): NetEntryPush {
    return (entry) => this.debugPush(g, tab, 'network', { ...entry });
  }

  debugPush(g: WebGroup, tab: WebTab, kind: 'console' | 'network', entry: WebConsoleEntry | WebNetworkEntry): void {
    if (!tab.debugWatch || isTabTainted(tab, this.registry())) return;
    if (kind === 'network') {
      const buf = tab.debugPending.network;
      const i = buf.findIndex((e) => e.id === (entry as WebNetworkEntry).id);
      if (i >= 0) buf[i] = entry as WebNetworkEntry;
      else buf.push(entry as WebNetworkEntry);
    } else {
      tab.debugPending.console.push(entry as WebConsoleEntry);
    }
    if (!tab.debugFlushTimer) {
      tab.debugFlushTimer = setTimeout(() => {
        tab.debugFlushTimer = null;
        this.flushDebug(g, tab);
      }, 300);
    }
  }

  flushDebug(g: WebGroup, tab: WebTab): void {
    const pending = tab.debugPending;
    if (!pending.console.length && !pending.network.length) return;
    tab.debugPending = { console: [], network: [] };
    if (this.env.groups.get(g.sessionId) !== g || tab.id !== g.activeTabId || isTabTainted(tab, this.registry())) return;
    this.env.send(IPC.webDebugEvent, {
      sessionId: g.sessionId,
      epoch: g.epoch,
      tabId: tab.id,
      console: pending.console,
      network: pending.network,
    });
  }

  /** 同步构造指定 `(epoch, tabId)` 的归一化证据投影（epoch 失配、tab 消失或 tainted 返回 undefined）。 */
  agentEvidenceProjection(sessionId: string, epoch: number, tabId: string): WebEvidenceProjection | undefined {
    const g = this.env.groups.get(this.resolveGroupSessionId(sessionId));
    const tab = g?.epoch === epoch ? g.tabs.find((t) => t.id === tabId) : undefined;
    return tab && !isTabTainted(tab, this.registry()) ? buildBuiltinEvidenceProjection(tab) : undefined;
  }

  /** 静态 HTML 注入（Page.setDocumentContent）显式推进文档代次（避免跨用例日志串味与落后一档）。 */
  agentAdvanceDocumentSeq(
    sessionId: string,
    epoch: number,
    tabId: string,
    phase?: 'begin' | 'commit' | 'abort',
  ): number | undefined {
    return resolveAndAdvanceSyntheticDocSeq(
      this.env.groups.get(this.resolveGroupSessionId(sessionId)),
      epoch,
      tabId,
      phase,
    );
  }

  debugClear(sessionId: string): WebWriteAck {
    const g = this.env.groups.get(sessionId);
    if (!g) return { ok: false, sessionId, reason: 'missing' };
    const tab = this.env.activeTab(g);
    tab.consoleClearVersion = (tab.consoleClearVersion ?? 0) + 1;
    tab.consoleLastPartialClearCutoff = undefined;
    tab.consoleLog = [];
    tab.consoleErrors = [];
    tab.consoleErrorEntries = [];
    tab.netErrors = [];
    tab.netErrorEntries = [];
    tab.recentConsoleFingerprints?.clear();
    clearNetBuffers(tab);
    this.globalBodyGate.reset();
    tab.debugPending = { console: [], network: [] };
    if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    this.env.send(IPC.webDebugEvent, {
      sessionId,
      epoch: g.epoch,
      tabId: tab.id,
      console: [],
      network: [],
      reset: true,
    });
    return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
  }

  private trimGlobalBodies(tab: WebTab): void {
    trimGlobalGroupsNetBodies(
      this.env.groups.values(),
      tab,
      GLOBAL_NET_BODY_BUDGET,
      GLOBAL_NET_BODY_TARGET,
      this.globalBodyGate,
    );
  }

  debugDrawerToggle(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    const evt: WebShortcutEvent = { sessionId, key: 'debugdrawer' };
    if (g?.popped && g.popup && !g.popup.isDestroyed() && this.env.sendPopupShortcut) {
      this.env.sendPopupShortcut(g.popup, evt);
      return;
    }
    this.env.send(IPC.webShortcut, evt);
  }
}
