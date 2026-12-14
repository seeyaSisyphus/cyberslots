/**
 * webTabLifecycle —— WebBrowserService 标签页 / 视图 / 视图组生命周期叶子模块。
 *
 * 从 WebBrowserService.ts 拆出，承接采集预热（warmUpCapture / dropBlankHistoryEntry）、
 * tab 激活/关闭/冻结/保活零界挂载（mountTab / unmountTab / destroyView）与组清理/LRU 淘汰。
 */

import type { BrowserWindow, WebContentsView } from 'electron';

import type { WebBrowserSettings, WebWriteAck } from '../../shared/webBrowser';
import { log } from '../log/logger';
import { sleep } from '../util/async';
import {
  clearedCaptureState,
  isCaptureReady,
  isCurrentCaptureWarmup,
  type CaptureFlags,
} from './captureDebugger';
import { clearNetBuffers } from './netCapture';
import { sweepNetFiles } from './recordArtifacts';
import { CAPTURE_WARMUP_MAX_MS, OFF, type WebGroup, type WebTab } from './webBrowserTypes';
import { pickLruVictim, shouldEvictGroup } from './webLru';
import { clearPartitionData } from './webSessionPartition';

export interface WebTabLifecycleHost {
  readonly groups: Map<string, WebGroup>;
  getWin: () => BrowserWindow | null;
  cfg: () => WebBrowserSettings;
  activeTab: (g: WebGroup) => WebTab;
  pushState: (g: WebGroup) => void;
  pushOff: (sessionId: string) => void;
  sessionFor: (partition: string) => Electron.Session;
  buildView: (g: WebGroup, tab: WebTab, initDebugger?: boolean) => WebContentsView;
  loadTabUrl: (g: WebGroup, tab: WebTab, rawUrl: string, manualInput?: boolean) => void;
  applyViewport: (g: WebGroup) => void;
  reapplyTabAgentViewport?: (g: WebGroup, tab: WebTab) => void;
  fitPopup: (g: WebGroup) => void;
  ensureDebugger: (g: WebGroup, tab: WebTab) => Promise<Electron.Debugger>;
  captureFlags: (tab: WebTab) => CaptureFlags;
  applyRecordState: (g: WebGroup, tab: WebTab) => Promise<void>;
  syncAnnotationListToTab?: (g: WebGroup, tab: WebTab) => Promise<void> | void;
  evalInLayer: (g: WebGroup, tab: WebTab, expr: string) => Promise<unknown>;
  sweepRecordCrops: (tab: WebTab | undefined) => void;
  clearCdpSub: (wcId: number) => void;
  clearViewReadySubs: (sessionId: string) => void;
  clearDownloadCountsCache: (sessionId: string) => void;
  maybeEmitAgentViewReady: (g: WebGroup) => void;
  closeSession: (sessionId: string) => void;
  destroyGroup?: (g: WebGroup) => void;
  settlePermPendingIfGroup: (g: WebGroup) => void;
}

/**
 * 采集预热（首次导航前的硬闸门）：先 loadURL('about:blank') 起 renderer，再 await ensureDebugger。
 */
export function warmUpCaptureImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): Promise<void> {
  if (tab.captureWarmup) return tab.captureWarmup;
  const warm = (async () => {
    const view = tab.view;
    if (!view || tab.dead) return;
    try {
      if (!view.webContents.getURL()) {
        await view.webContents.loadURL('about:blank');
        try { tab.blankNavIndexes.push(view.webContents.navigationHistory.getActiveIndex()); } catch { /* 历史 API 不可用 */ }
      }
      await h.ensureDebugger(g, tab);
    } catch (err) {
      log.warn('web.debug', 'capture warmup failed', { sessionId: g.sessionId, tabId: tab.id }, err);
    }
  })();
  const raced = Promise.race([warm, sleep(CAPTURE_WARMUP_MAX_MS)]);
  const clearWarmup = (): void => {
    if (isCurrentCaptureWarmup(tab.captureWarmup, raced)) tab.captureWarmup = null;
  };
  void warm.then(clearWarmup, clearWarmup);
  void raced.then(clearWarmup, clearWarmup);
  tab.captureWarmup = raced;
  return raced;
}

/** 确保采集域就绪（抽屉/增量的按需补挂）。 */
export async function ensureCaptureImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): Promise<void> {
  if (isCaptureReady(h.captureFlags(tab))) return;
  if (!tab.url) {
    await warmUpCaptureImpl(h, g, tab);
    return;
  }
  await h.ensureDebugger(g, tab);
}

/** 摘掉预热那一步留下的 about:blank 历史项。 */
export function dropBlankHistoryEntryImpl(tab: WebTab): void {
  const idxs = tab.blankNavIndexes.splice(0).sort((a, b) => b - a);
  if (!idxs.length) return;
  const nav = tab.view?.webContents.navigationHistory;
  if (!nav) return;
  try {
    const entries = nav.getAllEntries();
    for (const i of idxs) {
      if (entries[i]?.url !== 'about:blank') continue;
      nav.removeEntryAtIndex(i);
    }
  } catch { /* 历史 API 不可用：白页项留在栈里，不影响采集 */ }
}

/**
 * 激活 tab：旧 view 卸载 → 新 view 挂载并重放 dockRect/popup fit；冻结 tab 惰性重建。
 */
export function activateTabImpl(h: WebTabLifecycleHost, sessionId: string, tabId: string): WebWriteAck {
  const g = h.groups.get(sessionId);
  const tab = g?.tabs.find((t) => t.id === tabId);
  if (!g || !tab) return { ok: false, sessionId, ...(tabId ? { tabId } : {}), reason: 'missing' };
  if (tab.id === g.activeTabId && !tab.frozen) {
    return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
  }
  const prev = h.activeTab(g);
  if (prev && prev.id !== tab.id) {
    if (prev.annotating) {
      prev.annotating = false;
      void h.evalInLayer(g, prev, 'window.__cyberAnnotate && window.__cyberAnnotate.setActive(false)').catch(() => undefined);
    }
    if (prev.recording) {
      void h.evalInLayer(
        g, prev, 'window.__cyberAnnotate && window.__cyberAnnotate.setRecord(false)',
      ).catch(() => undefined);
    }
    prev.debugWatch = false;
    prev.debugPending = { console: [], network: [] };
    if (prev.debugFlushTimer) { clearTimeout(prev.debugFlushTimer); prev.debugFlushTimer = null; }
    unmountTabImpl(h, g, prev);
  }
  g.activeTabId = tab.id;
  if (prev && prev.id !== tab.id && (prev.owner === 'agent' || prev.agentViewport)) {
    h.reapplyTabAgentViewport?.(g, prev);
  }
  tab.lastActiveAt = Date.now();
  if (tab.frozen) {
    tab.frozen = false;
    tab.keepAlive = true;
    tab.status = 'ready';
    tab.view = h.buildView(g, tab, !!tab.url);
    mountTabImpl(h, g, tab);
    if (tab.url) h.loadTabUrl(g, tab, tab.url);
  } else {
    mountTabImpl(h, g, tab);
  }
  tab.debugWatch = g.debugWatchWanted;
  enforceTabLruImpl(h, g);
  if (tab.recording && tab.id === g.activeTabId) void h.applyRecordState(g, tab);
  if (tab.id === g.activeTabId && !tab.dead && (g.annotations?.length || tab.isoContextId)) {
    void h.syncAnnotationListToTab?.(g, tab);
  }
  h.pushState(g);
  log.info('web.tab', 'tab activated', { sessionId, tabId: tab.id });
  return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
}

/** 为即将进行的导航唤醒冻结 tab（不加载旧 URL，由调用方紧接着 loadTabUrl）。 */
export function thawTabForNavigationImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  if (!tab.frozen || tab.dead) return;
  tab.frozen = false;
  tab.keepAlive = true;
  tab.status = 'ready';
  tab.lastActiveAt = Date.now();
  tab.view = h.buildView(g, tab, true);
  if (tab.id === g.activeTabId) mountTabImpl(h, g, tab);
  enforceTabLruImpl(h, g);
  h.pushState(g);
}

/** 切到相邻 tab（冻结/关闭活动 tab 前用）：优先右侧，其次左侧。 */
function activateNeighborImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  const i = g.tabs.findIndex((t) => t.id === tab.id);
  const next = g.tabs[i + 1] ?? g.tabs[i - 1];
  if (next) activateTabImpl(h, g.sessionId, next.id);
}

/** 关闭 tab（webTabClose）：关活动 tab 先切相邻；最后一个 = 视图回 off。 */
export function tabCloseImpl(h: WebTabLifecycleHost, sessionId: string, tabId: string): WebWriteAck {
  const g = h.groups.get(sessionId);
  const tab = g?.tabs.find((t) => t.id === tabId);
  if (!g || !tab) return { ok: false, sessionId, ...(tabId ? { tabId } : {}), reason: 'missing' };
  const epoch = g.epoch;
  if (g.tabs.length <= 1) {
    h.closeSession(sessionId);
    return { ok: true, sessionId, epoch, tabId };
  }
  if (tab.id === g.activeTabId) activateNeighborImpl(h, g, tab);
  h.sweepRecordCrops(tab);
  destroyViewImpl(h, g, tab);
  g.tabs = g.tabs.filter((t) => t.id !== tabId);
  if (
    tab.ephemeralPartition &&
    tab.partitionOverride &&
    !g.tabs.some((t) => t.partitionOverride === tab.partitionOverride)
  ) {
    void clearPartitionData(h.sessionFor(tab.partitionOverride), false).catch(() => undefined);
  }
  h.pushState(g);
  log.info('web.tab', 'tab closed', { sessionId, tabId });
  return { ok: true, sessionId, epoch, tabId };
}

/** 冻结/解冻 tab（webTabFreeze）：手动休眠放弃保活态，解冻恢复保活并激活。 */
export function setTabFrozenImpl(h: WebTabLifecycleHost, sessionId: string, tabId: string, frozen: boolean): WebWriteAck {
  const g = h.groups.get(sessionId);
  const tab = g?.tabs.find((t) => t.id === tabId);
  if (!g || !tab) return { ok: false, sessionId, ...(tabId ? { tabId } : {}), reason: 'missing' };
  if (tab.owner === 'agent') return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
  if (!frozen) return activateTabImpl(h, sessionId, tabId);
  if (tab.frozen) return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
  if (tab.id === g.activeTabId) {
    if (g.tabs.length < 2) return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
    activateNeighborImpl(h, g, tab);
  }
  tab.keepAlive = false;
  freezeTabImpl(h, g, tab);
  h.pushState(g);
  return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
}

/** 销毁 view 保留 tab 条目；永不冻活动 tab、agent tab 与 keepAlive tab。 */
function freezeTabImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  if (tab.id === g.activeTabId || tab.frozen || tab.owner === 'agent' || tab.keepAlive) return;
  tab.annotating = false;
  tab.devtoolsOpen = false;
  tab.dead = false;
  destroyViewImpl(h, g, tab);
  tab.frozen = true;
  log.info('web.tab', 'tab frozen', { sessionId: g.sessionId, tabId: tab.id });
}

/** 组内 LRU：存活（非冻结）view 数 ≤ viewLruLimit。 */
function enforceTabLruImpl(h: WebTabLifecycleHost, g: WebGroup): void {
  const limit = h.cfg().viewLruLimit || 3;
  for (;;) {
    const victim = pickLruVictim(g.tabs, limit, g.activeTabId);
    if (!victim) return;
    freezeTabImpl(h, g, victim);
  }
}

/** 挂载 tab 的 view 到当前宿主（主窗 dock 或 popup）并重放布局。 */
export function mountTabImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  const view = tab.view;
  if (!view) return;
  const mainWin = h.getWin();
  if (tab.zeroMounted) {
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.contentView.removeChildView(view); } catch { /* noop */ }
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
    tab.zeroMounted = false;
  }
  if (g.popped && g.popup && !g.popup.isDestroyed()) {
    g.popup.contentView.addChildView(view);
    h.fitPopup(g);
  } else if (mainWin && !mainWin.isDestroyed()) {
    mainWin.contentView.addChildView(view);
    view.setBounds(g.dockRect ?? OFF);
    g.visible = g.dockRect !== null;
    h.maybeEmitAgentViewReady(g);
  } else {
    g.visible = false;
  }
  view.webContents.setBackgroundThrottling(!(tab.keepAlive || tab.owner === 'agent'));
  h.applyViewport(g);
}

/** 卸载 tab 的 view：保活 tab 改挂零 bounds，非保活才摘挂载 + 限流。 */
function unmountTabImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  const view = tab.view;
  if (!view) return;
  const mainWin = h.getWin();
  const popupHost = g.popped && g.popup && !g.popup.isDestroyed() ? g.popup : null;
  const mainHost = mainWin && !mainWin.isDestroyed() ? mainWin : null;
  const host = popupHost ?? mainHost;
  if ((tab.keepAlive || tab.owner === 'agent') && host && !view.webContents.isDestroyed()) {
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.contentView.removeChildView(view); } catch { /* noop */ }
    try {
      host.contentView.addChildView(view);
      view.setBounds(OFF);
      view.webContents.setBackgroundThrottling(false);
      tab.zeroMounted = true;
    } catch (err) {
      log.warn('web.view', 'keep-alive zero-mount failed', { sessionId: g.sessionId, tabId: tab.id }, err);
      tab.zeroMounted = false;
    }
    return;
  }
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.contentView.removeChildView(view); } catch { /* noop */ }
  try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
  view.webContents.setBackgroundThrottling(!(tab.keepAlive || tab.owner === 'agent'));
  tab.zeroMounted = false;
}

/** 销毁 tab 的 view：CDP detach、清定时器与缓冲、摘挂载、关 webContents。 */
export function destroyViewImpl(h: WebTabLifecycleHost, g: WebGroup, tab: WebTab): void {
  const wcId = tab.view?.webContents.id;
  try { if (tab.dbg?.isAttached()) tab.dbg.detach(); } catch { /* noop */ }
  tab.dbg = null; tab.isoContextId = null;
  tab.screencastActive = false;
  tab.screencastFallbackInFlight = false;
  tab.captureEpoch++;
  Object.assign(tab, clearedCaptureState());
  tab.captureWarmup = null;
  tab.initPromise = null;
  tab.pendingUrl = undefined;
  if (wcId !== undefined) h.clearCdpSub(wcId);
  if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
  tab.debugPending = { console: [], network: [] };
  clearNetBuffers(tab);
  tab.netSessions.clear(); tab.netDisabledSessions.clear(); tab.blankNavIndexes.length = 0;
  const view = tab.view;
  tab.view = null;
  tab.zeroMounted = false;
  if (!view) return;
  try { view.webContents.close(); } catch { /* noop */ }
  const mainWin = h.getWin();
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.contentView.removeChildView(view); } catch { /* noop */ }
  try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
}

/** 销毁整个会话 WebGroup：了结挂起权限、回收未交付裁图、销毁弹出窗与所有 view。 */
export function destroyGroupImpl(h: WebTabLifecycleHost, g: WebGroup): void {
  h.settlePermPendingIfGroup(g);
  for (const tab of g.tabs) h.sweepRecordCrops(tab);
  sweepNetFiles();
  try { if (g.popup && !g.popup.isDestroyed()) g.popup.destroy(); g.popup = null; } catch { /* noop */ }
  for (const p of g.popupGuests) { try { if (!p.isDestroyed()) p.destroy(); } catch { /* noop */ } }
  g.popupGuests.clear();
  const isoPartitions = new Set<string>();
  for (const tab of g.tabs) {
    if (tab.partitionOverride && !tab.partitionOverride.startsWith('persist:')) {
      isoPartitions.add(tab.partitionOverride);
    }
    destroyViewImpl(h, g, tab);
  }
  g.tabs = [];
  for (const part of isoPartitions) {
    void clearPartitionData(h.sessionFor(part), false).catch(() => undefined);
  }
  h.clearViewReadySubs(g.sessionId);
  h.clearDownloadCountsCache(g.sessionId);
  h.groups.delete(g.sessionId);
}

/** LRU：常驻组数超限销毁最久未用的（全冻结占位组零视图不计入存活，含保活 tab 的组受保护）。 */
export function evictLruImpl(h: WebTabLifecycleHost, keepSessionId: string): void {
  const limit = h.cfg().viewLruLimit || 3;
  let liveCount = 0;
  const candidates: WebGroup[] = [];
  for (const [id, g] of h.groups) {
    if (!g.tabs.some((t) => !t.frozen)) continue;
    liveCount++;
    if (id !== keepSessionId && shouldEvictGroup(g.tabs)) candidates.push(g);
  }
  for (const g of candidates) {
    if (liveCount <= limit) break;
    if (h.destroyGroup) h.destroyGroup(g);
    else destroyGroupImpl(h, g);
    h.pushOff(g.sessionId);
    liveCount--;
  }
  if (liveCount > limit) {
    log.warn('web.lru', 'groups over limit (all remaining protected by keep-alive)', {
      size: liveCount, limit,
    });
  }
}
