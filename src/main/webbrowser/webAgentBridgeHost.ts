/**
 * 内置浏览器 Agent CDP 桥宿主 + 调试捕获事件路由器（从 WebBrowserService 拆出）：
 *  - debugger message 分发（agent 桥扇出 / binding / 子 target / Network 采集）
 *  - agent* CDP 桥原语（目标枚举 / 就位 / 转发 / 截图 / 后台 tab / 正文取体 / localStorage）
 *  - 调试事件增量缓冲与清空（debugPush / flushDebug / debugClear / debugDrawerToggle）
 */
import type { BrowserWindow, WebContentsView } from 'electron';
import { IPC } from '../../shared/ipc';
import type { WebConsoleEntry, WebNetworkEntry, WebTabOwner } from '../../shared/webBrowser';
import { log } from '../log/logger';
import { captureFlagsOf, agentNetworkEntries, isTargetExposed, type CaptureFlags } from './captureDebugger';
import { netEntryId } from './netEntryId';
import type { NetBodyFetchOptions } from './netBodyFetch';
import {
  clearNetBuffers, collectNetworkBodies, onAttachedToTarget, onNetEventSourceMessage, onNetExtraInfo,
  onNetFailed, onNetFinished, onNetRequest, onNetResponse, onNetWebSocketClosed, onNetWebSocketCreated,
  onNetWebSocketFrame, onNetWebSocketFrameError, onNetWebSocketHandshakeRequest,
  onNetWebSocketHandshakeResponse, type NetBodyOutcome, type NetEntryPush,
} from './netCapture';
import { noteRecordSignal } from './recordEvidence';
import { OFF, type WebGroup, type WebTab } from './webBrowserTypes';

export interface WebAgentBridgeEnv {
  groups: Map<string, WebGroup>;
  getWin: () => BrowserWindow | null;
  tabLimit: () => number;
  activeTab: (g: WebGroup) => WebTab;
  createGroup: (sessionId: string, url: string, root: string) => WebGroup;
  activateTab: (sessionId: string, tabId: string) => void;
  tabClose: (sessionId: string, tabId: string) => void;
  recreateTab: (g: WebGroup, tab: WebTab) => void;
  buildView: (g: WebGroup, tab: WebTab, deferred: boolean) => WebContentsView;
  ensureDebugger: (g: WebGroup, tab: WebTab) => Promise<Electron.Debugger>;
  captureFlags: (tab: WebTab) => CaptureFlags;
  markAgentInput: (tab: WebTab, method: string) => void;
  onLayerMessage: (g: WebGroup, tab: WebTab, payload: string, executionContextId?: number) => Promise<void>;
  onNotifyMessage: (g: WebGroup, tab: WebTab, payload: string) => void;
  pushState: (g: WebGroup) => void;
  send: (channel: string, payload: unknown) => void;
}

export class WebAgentBridgeHost {
  private agentTargetsNotify: (() => void) | null = null;
  private readonly agentCdpSubs = new Map<number, Set<(method: string, params: unknown) => void>>();
  private readonly agentViewReadySubs = new Map<string, Set<() => void>>();

  constructor(private readonly env: WebAgentBridgeEnv) {}

  notifyTargetsChanged(): void {
    this.agentTargetsNotify?.();
  }

  clearViewReadySubs(sessionId: string): void {
    this.agentViewReadySubs.delete(sessionId);
  }

  clearCdpSub(wcId: number): void {
    this.agentCdpSubs.delete(wcId);
  }

  clearAll(): void {
    this.agentTargetsNotify = null;
    this.agentCdpSubs.clear();
    this.agentViewReadySubs.clear();
  }

  onDebuggerMessage(g: WebGroup, tab: WebTab, method: string, params: Record<string, unknown>, sessionId?: string): void {
    const wcId = tab.view?.webContents.id;
    if (wcId !== undefined && !sessionId && !method.startsWith('Target.')) {
      const subs = this.agentCdpSubs.get(wcId);
      if (subs) for (const cb of subs) cb(method, params);
    }
    if (method === 'Page.javascriptDialogOpening') {
      const d = params as { type?: string; message?: string };
      noteRecordSignal(tab, 'dialog', String(d.type || 'dialog') + (d.message ? ' "' + String(d.message).slice(0, 60) + '"' : ''));
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context as { id: number; name?: string; auxData?: { frameId?: string } };
      if (ctx.name === 'cyber-annotate' && ctx.auxData?.frameId) {
        tab.layerContexts.set(ctx.auxData.frameId, ctx.id);
        if (tab.mainFrameId && ctx.auxData.frameId === tab.mainFrameId) tab.isoContextId = ctx.id;
      }
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      tab.isoContextId = null;
      tab.layerContexts.clear();
      return;
    }
    if (method === 'Page.frameNavigated') {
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
      const p = params as { name?: string; payload?: string; executionContextId?: number };
      if (p.name === '__cyberAnnotateSend' && typeof p.payload === 'string') {
        void this.env.onLayerMessage(g, tab, p.payload, p.executionContextId);
      } else if (p.name === '__cyberNotifySend' && typeof p.payload === 'string') {
        this.env.onNotifyMessage(g, tab, p.payload);
      }
      return;
    }
    if (method === 'Target.attachedToTarget') { void onAttachedToTarget(tab, params); return; }
    if (method === 'Target.detachedFromTarget') {
      const sid = (params as { sessionId?: string }).sessionId ?? '';
      tab.netSessions.delete(sid);
      tab.netDisabledSessions.delete(sid);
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
      if (method === 'Network.loadingFinished') { void onNetFinished(tab, params, push); return; }
      if (method === 'Network.loadingFailed') { onNetFailed(tab, params, push); return; }
      if (method === 'Network.webSocketCreated') { onNetWebSocketCreated(tab, params, push); return; }
      if (method === 'Network.webSocketWillSendHandshakeRequest') { onNetWebSocketHandshakeRequest(tab, params, push); return; }
      if (method === 'Network.webSocketHandshakeResponseReceived') { onNetWebSocketHandshakeResponse(tab, params, push); return; }
      if (method === 'Network.webSocketFrameSent') { onNetWebSocketFrame(tab, params, 'sent', push); return; }
      if (method === 'Network.webSocketFrameReceived') { onNetWebSocketFrame(tab, params, 'received', push); return; }
      if (method === 'Network.webSocketFrameError') { onNetWebSocketFrameError(tab, params, push); return; }
      if (method === 'Network.webSocketClosed') { onNetWebSocketClosed(tab, params, push); return; }
      if (method === 'Network.eventSourceMessageReceived') { onNetEventSourceMessage(tab, params, push); return; }
    }
  }

  /** 桥注册/摘除目标集变化回调。 */
  setAgentTargetsListener(fn: (() => void) | null): void {
    this.agentTargetsNotify = fn;
  }

  /** agent 视图就绪判定：活动 tab 的 view bounds 非零。 */
  agentViewReady(sessionId: string): boolean {
    const g = this.env.groups.get(sessionId);
    const tab = g && (g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0]);
    const b = tab?.view?.getBounds();
    return !!b && b.width > 0 && b.height > 0;
  }

  /** 订阅「活动 tab view bounds 由零变非零」（一次性，兑现即摘）。 */
  onAgentViewReady(sessionId: string, cb: () => void): () => void {
    let set = this.agentViewReadySubs.get(sessionId);
    if (!set) {
      set = new Set();
      this.agentViewReadySubs.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) this.agentViewReadySubs.delete(sessionId);
    };
  }

  maybeEmitAgentViewReady(g: WebGroup): void {
    const set = this.agentViewReadySubs.get(g.sessionId);
    if (!set?.size || !this.agentViewReady(g.sessionId)) return;
    this.agentViewReadySubs.delete(g.sessionId);
    for (const cb of set) cb();
  }

  /** 当前暴露给 agent 的 CDP 目标集。 */
  agentListTargets(): Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; title: string; tabId: string; epoch: number; owner: WebTabOwner; active: boolean }> {
    const out: Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; title: string; tabId: string; epoch: number; owner: WebTabOwner; active: boolean }> = [];
    for (const g of this.env.groups.values()) {
      for (const tab of g.tabs) {
        if (tab.owner !== 'agent' && tab.id !== g.activeTabId) continue;
        const wc = tab.view?.webContents;
        if (!wc || wc.isDestroyed() || !isTargetExposed(captureFlagsOf(tab))) continue;
        out.push({
          targetId: tab.mainFrameId!,
          sessionId: g.sessionId,
          webContentsId: wc.id,
          url: tab.url,
          title: tab.title,
          tabId: tab.id,
          epoch: g.epoch,
          owner: tab.owner,
          active: tab.id === g.activeTabId,
        });
      }
    }
    return out;
  }

  agentListTabs(sessionId: string): ReturnType<WebAgentBridgeHost['agentListTargets']> {
    return this.agentListTargets().filter((t) => t.sessionId === sessionId);
  }

  /** agent 目标 tab 就位：无组 → 建组；冻结 → 激活；崩溃 → 重建；空白 tab → about:blank。 */
  async agentEnsureActiveTab(sessionId: string, root: string): Promise<{ targetId: string; webContentsId: number; tabId: string } | null> {
    let g = this.env.groups.get(sessionId);
    if (!g) g = this.env.createGroup(sessionId, '', root);
    let tab = this.env.activeTab(g);
    if (tab.frozen) {
      this.env.activateTab(sessionId, tab.id);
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
    if (!isTargetExposed(this.env.captureFlags(tab))) {
      await this.env.ensureDebugger(g, tab).catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (!isTargetExposed(this.env.captureFlags(tab)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    }
    if (!isTargetExposed(this.env.captureFlags(tab))) {
      log.warn('web.view', 'agentEnsureActiveTab: main frame id unavailable', { sessionId, tabId: tab.id });
      return null;
    }
    return { targetId: tab.mainFrameId!, webContentsId: wc.id, tabId: tab.id };
  }

  async agentCdpSend(webContentsId: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    const hit = this.findTabByWc(webContentsId);
    if (!hit) throw new Error('目标标签页不存在或已切换（活动 tab 已变更）');
    const dbg = await this.env.ensureDebugger(hit.g, hit.tab);
    this.env.markAgentInput(hit.tab, method);
    return dbg.sendCommand(method, params);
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

  async agentCaptureJpeg(webContentsId: number, quality: number): Promise<string> {
    const hit = this.findTabByWc(webContentsId);
    const view = hit?.tab.view;
    if (!hit || !view) throw new Error('目标标签页不存在或已销毁');
    const b = view.getBounds();
    if (b.width <= 0 || b.height <= 0)
      throw new Error(
        '内置浏览器后台运行中（面板未展开/窗口最小化），无法截图；可改用 snapshot/extract_content 等文本工具',
      );
    const img = await view.webContents.capturePage();
    if (img.isEmpty()) throw new Error('截图为空');
    const size = img.getSize();
    const dsf = size.width / b.width;
    const out = dsf > 1.01 ? img.resize({ width: b.width, height: Math.round(size.height / dsf), quality: 'good' }) : img;
    return out.toJPEG(Math.max(0, Math.min(100, Math.round(quality)))).toString('base64');
  }

  async agentNewTab(sessionId: string, root: string): Promise<{ targetId: string; tabId: string } | null> {
    let g = this.env.groups.get(sessionId);
    if (!g) g = this.env.createGroup(sessionId, '', root);
    const tab = this.createAgentTab(g);
    if (!tab) return null;
    try {
      const view = tab.view;
      if (view) await view.webContents.loadURL('about:blank');
      tab.debuggerDeferred = false;
      await this.env.ensureDebugger(g, tab);
    } catch (err) {
      log.warn('web.view', 'agentNewTab: background tab renderer/debugger init failed', { sessionId, tabId: tab.id }, err);
    }
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed() || !isTargetExposed(this.env.captureFlags(tab))) {
      log.warn('web.view', 'agentNewTab: main frame id unavailable', { sessionId, tabId: tab.id });
      return null;
    }
    this.env.pushState(g);
    return { targetId: tab.mainFrameId!, tabId: tab.id };
  }

  private createAgentTab(g: WebGroup): WebTab | null {
    if (g.tabs.length >= this.env.tabLimit()) {
      log.warn('web.tab', 'tab limit reached (agent tab)', { sessionId: g.sessionId, limit: this.env.tabLimit() });
      return null;
    }
    const tab: WebTab = {
      id: `tab-${++g.tabSeq}`, owner: 'agent', sessionId: g.sessionId, view: null, frozen: false, keepAlive: false, zeroMounted: false,
      status: 'ready', url: '', title: '', ownership: 'external',
      annotating: false, recording: false, recordPaused: false,
      recordSteps: [], recordStartedAt: 0, recordPausedAt: 0, recordPausedMs: 0, recordDrainUntil: 0, recordSignals: [],
      recordCropDirs: new Set(),
      agentInputUntil: 0,
      consoleErrors: [], netErrors: [],
      consoleLog: [], consoleSeq: 0, netLog: [], netMime: new Map(), netExtra: new Map(), netSessions: new Map(), netDisabledSessions: new Set(), netFinished: new Set(), netHop: new Map(), netBodyBytes: 0, netNavPending: false, blankNavIndexes: [],
      debugWatch: false, debugPreserve: false,
      debugPending: { console: [], network: [] }, debugFlushTimer: null,
      captureReady: false, frameReady: false, layerReady: false, initPromise: null, captureEpoch: 0, captureWarmup: null, navSeq: 0,
      domPickPending: null, domPickTimer: null,
      dead: false, devtoolsOpen: false, lastActiveAt: Date.now(),
      dbg: null, debuggerDeferred: true, mainFrameId: null, isoContextId: null,
      layerContexts: new Map(),
    };
    g.tabs.push(tab);
    tab.view = this.env.buildView(g, tab, false);
    log.info('web.tab', 'agent tab created', { sessionId: g.sessionId, tabId: tab.id });
    this.env.pushState(g);
    return tab;
  }

  async agentCloseTab(sessionId: string, tabId: string): Promise<boolean> {
    const g = this.env.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || tab.owner !== 'agent') return false;
    this.env.tabClose(sessionId, tabId);
    return true;
  }

  closeAgentTabs(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const agentTabs = g.tabs.filter((t) => t.owner === 'agent');
    let closed = 0;
    for (const tab of agentTabs) {
      if (!g.tabs.includes(tab)) continue;
      this.env.tabClose(sessionId, tab.id);
      closed++;
    }
    if (closed > 0) log.info('web.tab', 'agent tabs closed for session', { sessionId, closed });
  }

  agentMountZeroBounds(sessionId: string, tabId: string): void {
    const g = this.env.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    const view = tab?.view;
    if (!g || !tab || !view || tab.id === g.activeTabId || tab.zeroMounted) return;
    const win = this.env.getWin();
    try {
      if (win && !win.isDestroyed() && !view.webContents.isDestroyed()) {
        win.contentView.addChildView(view);
        view.setBounds(OFF);
        view.webContents.setBackgroundThrottling(false);
        tab.zeroMounted = true;
      }
    } catch (err) {
      log.warn('web.view', 'agentMountZeroBounds failed', { sessionId, tabId }, err);
    }
  }

  agentSetBackgroundViewport(sessionId: string, tabId: string, width: number, height: number): void {
    const g = this.env.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    const wc = tab?.view?.webContents;
    if (!g || !tab || tab.owner !== 'agent' || !wc || wc.isDestroyed()) return;
    if (!wc.getURL()) return;
    try {
      wc.enableDeviceEmulation({
        screenPosition: 'desktop',
        screenSize: { width, height },
        viewSize: { width, height },
        deviceScaleFactor: 1,
        viewPosition: { x: 0, y: 0 },
        scale: 1,
      });
    } catch (err) {
      log.warn('web.view', 'agent background viewport failed', { sessionId, tabId }, err);
    }
  }

  async agentDebugSnapshot(sessionId: string, tabId: string): Promise<{
    url: string;
    title: string;
    consoleErrors: string[];
    netErrors: string[];
    console: WebConsoleEntry[];
    network: WebNetworkEntry[];
  } | null> {
    const g = this.env.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return null;
    try {
      if (tab.view && !tab.dead) await this.env.ensureDebugger(g, tab);
    } catch {
      /* 返回已捕获缓冲 */
    }
    return {
      url: tab.url,
      title: tab.title,
      consoleErrors: [...tab.consoleErrors],
      netErrors: [...tab.netErrors],
      console: [...tab.consoleLog],
      network: agentNetworkEntries(tab.netLog),
    };
  }

  async agentNetworkBodies(
    sessionId: string,
    tabId: string,
    ids: readonly string[],
    opts?: NetBodyFetchOptions,
  ): Promise<Map<string, NetBodyOutcome>> {
    const tab = this.env.groups.get(sessionId)?.tabs.find((t) => t.id === tabId);
    return collectNetworkBodies(tab, ids, opts);
  }

  async agentStorageSnapshot(sessionId: string, tabId: string, values: boolean, keys?: string[]): Promise<{
    origin: string;
    entries: Array<[key: string, value: string, chars: number]>;
  } | null> {
    const g = this.env.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || tab.dead || !tab.view || !/^https?:/.test(tab.url)) return null;
    try {
      const dbg = await this.env.ensureDebugger(g, tab);
      await dbg.sendCommand('DOMStorage.enable');
      const origin = new URL(tab.url).origin;
      const res = await dbg.sendCommand('DOMStorage.getDOMStorageItems', {
        storageId: { securityOrigin: origin, isLocalStorage: true },
      }) as { entries?: Array<[string, string]> } | undefined;
      const wanted = keys && keys.length > 0 ? new Set(keys) : undefined;
      const entries = (res?.entries ?? [])
        .filter(([key]) => !wanted || wanted.has(key))
        .map(([key, value]) => [key, String(value).slice(0, 8192), String(value).length] as [string, string, number]);
      log.info('web.debug', 'localStorage snapshot for agent tool', { sessionId, tabId, origin, count: entries.length, values, keys: keys?.length ?? 0 });
      return {
        origin,
        entries: values ? entries : entries.map(([key, , chars]) => [key, '', chars] as [string, string, number]),
      };
    } catch (err) {
      log.warn('web.debug', 'agent DOMStorage snapshot failed', { sessionId, tabId }, err);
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
    if (!tab.debugWatch) return;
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
    if (this.env.groups.get(g.sessionId) !== g) return;
    this.env.send(IPC.webDebugEvent, { sessionId: g.sessionId, console: pending.console, network: pending.network });
  }

  debugClear(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const tab = this.env.activeTab(g);
    tab.consoleLog = [];
    clearNetBuffers(tab);
    tab.debugPending = { console: [], network: [] };
    if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    this.env.send(IPC.webDebugEvent, { sessionId, console: [], network: [], reset: true });
  }

  debugDrawerToggle(sessionId: string): void {
    this.env.send(IPC.webShortcut, { sessionId, key: 'debugdrawer' });
  }
}
