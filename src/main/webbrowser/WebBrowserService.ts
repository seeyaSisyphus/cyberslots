/**
 * WebBrowserService — 内置浏览器内核（V1.5 多 tab）。
 *
 * 对应方案 §4/§8 各节。核心不变量：
 *  - 每个 sessionId 一个 WebGroup（视图组），组内 WebTab 各持一个 WebContentsView
 *  - 一个时刻只挂载活动 tab 的 view（主窗 dock 或 popup）；后台 tab 保留 WCV 实例
 *    但不挂载（backgroundThrottling 限流）；冻结 tab 的 view 已销毁，激活时惰性重建
 *  - 可见 view 有界、隐藏 view 恒 {0,0,0,0}（dock 内隐藏 = setBounds 归零，不 removeChildView）
 *  - 任何渲染层 overlay 打开 → 渲染层报 null bounds → 全部归零（airspace，附录 E/P1 实测）
 *
 * 生命周期：createWindow 后 attach(win)；app quit 前 dispose()。
 * IPC 注册在文件底部 registerWebBrowserIpc（由 main/ipc.ts 调用）。
 */
import {
  app, BrowserWindow, clipboard, Menu, net, powerMonitor, shell, WebContentsView,
} from 'electron';
import type { ContextMenuParams, WebContents } from 'electron';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type {
  PopupLayoutInsets, WebBookmark, WebBookmarkCreateInput, WebBookmarkFolderCreateInput, WebBookmarkFolderUpdateInput,
  WebBookmarkHtmlExportResult, WebBookmarkHtmlImportResult, WebBookmarkMoveInput, WebBookmarkMutationResult,
  WebBookmarkSnapshot, WebBookmarkUpdateInput, WebBrowserSettings, WebChromeHistoryEntry, WebChromeImportRequest,
  WebChromeImportResult, WebChromeProfile, WebDebugSnapshot, WebDownloadCmd, WebDownloadItem,
  WebErrorReport, WebPermission, WebPermissionAsk, WebPermissionDecision, WebPopupBookmarkMenuRequest,
  WebRecaptureRequest, WebRecaptureResult, WebSessionInfo, WebTabOpenResult, WebViewState, WebViewportPreset,
  WebRecordingAttachResult, WebRecordingSnapshot,
} from '../../shared/webBrowser';
import { WEB_NARROW_VIEWPORT_PX, WEB_TAB_LIMIT_DEFAULT, WEB_VIEW_OFF, WEB_VIEWPORT_PRESETS } from '../../shared/webBrowser';
import type { ResolvedMode } from '../../shared/types';
import type { SettingsStore } from '../config/settings';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import { sendToRenderer } from '../util/ipcSend';
import { L } from '../i18n';
import { WCO_OVERLAY_COLOR, appIconPath, applyWindowTheme, attachWindowChromeState, chromeFor, resolveMode, usesWcoOverlay } from '../windowTheme';
import { applyZoom, attachZoomShortcuts, clampZoom } from '../windowState';
import { normalizeAddressBarInput, normalizeNavUrl } from './urlClassify';
import { type WindowOpenDecision } from './windowOpenPolicy';
import { POPUP_TABSTRIP_H, resolvePopupBounds, type PopupDisplay } from './popupPlacement';
import { popupViewBounds } from './popupOverlay';
import { POPUP_MIN_WINDOW_DIP, hasActivePopupInsets, resolvePopupLayout, safePopupZoom } from './popupLayout';
import {
  attachPopupActiveViewOnReady,
  attachPopupFullscreenSync,
  attachPopupNavigationGuards,
  cleanupPopupLifecycle,
  isLivePopup,
  isLiveReadyPopup,
  markPopupPending,
  probeAllowedUrl,
  sendPopupZoomOnReady,
  showAndMaximizePopup,
  syncPopupChromeOnLoad,
  syncPopupChromeVars,
  trackPopupTimer,
  untrackPopupTimer,
  addPopupCleanup,
} from './popupWindowSecurity';
import { resolveTargetRecordTab } from './recordArtifacts';
import { routeDebugChannel, routePasswordAsk, routeRecordingChannel, type HostAuthContext } from './webHostAuth';
import { WebActionRelay } from './webActionRelay';
// 导航日志脱敏（契约 415「地址绝不进日志」的端到端兑现）：复用 browser use 的
// 数据出口唯一真源 —— 敏感 query 参数打码（token/auth/secret…）、hash 剥除。
// 本地日志允许保留非敏感 query 以免导航可观测性退化，故不用 stripUrlSensitive。
import { redactUrlForTool } from '../util/urlRedact';
import { freezeEvidenceOnCrash } from './recordEvidence';
import {
  attachChildView,
  detachChildView,
  popInViews,
} from './webViewMount';

function safePowerMonitor(): Electron.PowerMonitor | undefined {
  try {
    return powerMonitor;
  } catch {
    return undefined;
  }
}

import { listUrls as poolListUrls, noteUrl as poolNoteUrl, removeUrl as poolRemoveUrl } from './urlPool';
import { applyPopupOverlayReason, WebBookmarkHost } from './webBookmarkHost';
import { importChromeData, listChromeHistory, listChromeProfiles } from './chromeImport';
import { removeChromeHistory } from './chromeHistoryStore';
import { WebPasswordStore } from './passwordStore';
import { lookupProtocolName, schemeOfExternalUrl } from './protocolName';
import type { NetBodyFetchOptions } from './netBodyFetch';
import { reclaimWebGroupsMemory, type WebMemoryReclaimResult } from './netCapture';
import { CAPTURE_INIT_TOTAL_MS, CAPTURE_STAGE_TIMEOUT_MS, captureFlagsOf, clearedCaptureState, createCaptureInitDriver, ensureCaptureInit, initCaptureForTab, isCaptureReady, type CaptureFlags } from './captureDebugger';
import { stripWrapperTokens } from './userAgent';
import { currentDocumentErrorTexts } from '../util/documentEvidence';
import {
  buildWebContextMenuEntries,
  executeWebContextMenuAction,
  type WebContextMenuAction,
} from './webContextMenu';
import { DEBUGGER_BOUND, OFF, POPUP_CHROME_TOTAL_H, type WebGroup, type WebTab } from './webBrowserTypes';
import { WebDownloadHost } from './webDownloadHost';
import type { AgentDownloadReadResult, AgentDownloadSnapshotItem, AgentDownloadVerifyResult } from './downloadAgent';
import { AgentCertificateTrust, type AgentCertificateError, type AgentTabIdentity } from './agentCertificateTrust';
import { invalidateAgentTab } from './agentCompositor';
import { WebAgentBridgeHost, type AgentCaptureOptions, type AgentSessionGroupResolver, type AgentViewportOptions } from './webAgentBridgeHost';
import { WebAnnotationRecorder } from './webAnnotationRecorder';
import {
  applyLocalFileScrollbar, attachHarnessFrameGuard, blockWebNavigation, clearAllPartitionsData, clearPartitionData, confirmFallbackPermission,
  dispatchWindowOpen, displaySnapshot, ensurePartitionSession, executeWindowOpen, existingPopupRects,
  handleBeforeInputEvent, handleCertificateError, handleConsoleMessage, handleDidFailNavigation, handleDidNavigate, handleDidStartNavigation,
  isClipboardPermission, partitionFor, projectPartition, reloadActiveWebContents, syncTabNavigation, trackGuestPopup,
  type IsolatedNewTabOptions,
} from './webSessionPartition';
import {
  armIsolatedClipboardGuard,
  buildGuardedPopupTitle,
  buildGuardedWebViewState,
  buildIsolatedViewWebPreferences,
  buildTabIsolationFields,
  findTabOrGuestByWc,
  handleWebContextTainted,
  isActiveTabIsolatedOrTainted,
  isIsolatedTabLoadBlocked,
  isPasswordPendingEntryBlocked,
  isTabActionAllowed,
  isTabAnnotateAllowed,
  isTabGuardReadyForCapture,
  isTabIsolated,
  isTabIsolatedOrTainted,
  isTabTainted,
  isTabViewOpAllowed,
  IsolatedPartitionLifecycleTracker,
  markTabPreloadError,
  redactFailLoadDescForTab,
  redactLogUrlForTab,
  resolveAllowedPasswordSender,
  resolveOpenerIsolatedMeta,
  secretContextIdForPermissionHit,
  shouldDenyGatePermission,
  trustableCertOfTab,
  viewIfTabNotTainted,
  type WebContentsOwnerHit,
} from './webSecretTaintGuard';
import { type IsolatedGuestMeta } from './webBrowserTypes';
import {
  activateTabImpl,
  destroyGroupImpl,
  destroyViewImpl,
  dropBlankHistoryEntryImpl,
  ensureCaptureImpl,
  evictLruImpl,
  mountTabImpl,
  setTabFrozenImpl,
  setTabKeepAliveImpl,
  tabCloseImpl,
  thawTabForNavigationImpl,
  thawTabInBackgroundImpl,
  warmUpCaptureImpl,
  type WebTabLifecycleHost,
} from './webTabLifecycle';
import { buildRestoredGroup, WebTabRestoreStore } from './webTabRestoreStore';
import { planWebOpen } from './webTabOpenPolicy';
import { bumpFreezeSeq, captureFreezeFrameAndHide } from './webFreezeFrame';
import {
  applyDockedGroupBounds,
  bindMainWindowLifecycle,
  clearDockedGroupBounds,
  migrateDockedGroupsToWindow,
  resolveLiveDockDipRect,
} from './webBoundsUtil';

export class WebBrowserService {
  private win: BrowserWindow | null = null;
  private mainWinUnsub?: () => void;
  private groups = new Map<string, WebGroup>();
  /** 未建组（尚无 URL）前预先选定的视口档位：建组时消费，off 状态推送同步回显。 */
  private pendingViewports = new Map<string, WebViewportPreset>();
  /** 组代次自增器（服务级单调）：组重建不复用旧代次，供 agent 桥的 `(epoch, tabId)` 键。 */
  private groupSeq = 0;
  /** 密码管理器（V2）：捕获/填充/确认闸全在里面；send 复用主窗推送，开关跟 settings 走。 */
  readonly passwords = new WebPasswordStore({
    send: (channel, payload) => this.send(channel, payload),
    sendAsk: (ask, sid) =>
      routePasswordAsk(
        this.authContext(),
        (payload) => this.send(IPC.webPasswordSaveAsk, payload),
        (popup, payload) => sendToRenderer(popup, IPC.webPasswordSaveAsk, payload, { mode: 'ordered-stream' }),
        ask,
        sid,
      ),
    enabled: () => this.cfg().passwordManager,
  });
  private readonly downloadHost = new WebDownloadHost({
    groups: this.groups,
    activeTab: (g) => this.activeTab(g),
    send: (channel, payload) => this.send(channel, payload),
    pushState: (g) => this.pushState(g),
    findTabByWc: (wcId) => this.bridge.findTabByWc(wcId),
    resolveGroupSessionId: (sessionId) => this.bridge.resolveGroupSessionId(sessionId),
    sessionFor: (partition) => this.sessionFor(partition),
    getSecretRegistry: () => this.secretRegistry,
    focusMainWindow: () => this.focusMainWindow(),
    sendPopupShortcut: (popup, evt) => sendToRenderer(popup, IPC.webShortcut, evt, { mode: 'ordered-stream' }),
  });
  private readonly bookmarkHost = new WebBookmarkHost({
    getWin: () => this.win,
    getGroup: (id) => this.groups.get(id),
    activeTab: (g) => this.activeTab(g),
    allGroups: () => this.groups.values(),
    tabLimit: () => this.tabLimit(),
    navigateTab: (sid, url, root) => this.navigate(sid, url, root),
    tabNew: (sid, url) => this.tabNew(sid, url),
    fitPopup: (g) => this.fitPopup(g),
    setPopupOverlay: (g, open, reason) => this.setPopupOverlay(g, open, reason),
    lang: () => (this.settings.get().language === 'en' ? 'en' : 'zh'),
    sendMainChanged: (snap) => this.send(IPC.webBookmarksChanged, snap),
    sendPopupChanged: (popup, snap) => sendToRenderer(popup, IPC.webBookmarksChanged, snap, { mode: 'ordered-stream' }),
    sendPopupAction: (popup, action) => sendToRenderer(popup, IPC.webPopupBookmarkAction, action, { mode: 'ordered-stream' }),
    sendPopupShortcut: (popup, evt) => sendToRenderer(popup, IPC.webShortcut, evt, { mode: 'ordered-stream' }),
    isTabTainted: (tab) => isTabTainted(tab, this.secretRegistry),
  });
  private readonly bridge = new WebAgentBridgeHost({
    groups: this.groups,
    getWin: () => this.win,
    tabLimit: () => this.tabLimit(),
    activeTab: (g) => this.activeTab(g),
    createGroup: (sessionId, url, root, opts) => this.createGroup(sessionId, url, root, false, opts?.skipInitialTab === true),
    activateTab: (sessionId, tabId) => this.activateTab(sessionId, tabId),
    tabClose: (sessionId, tabId) => this.tabClose(sessionId, tabId),
    closeTransientGroup: (g, opts) => this.closeTransientGroup(g, opts),
    recreateTab: (g, tab) => this.recreateTab(g, tab),
    buildView: (g, tab, deferred) => this.buildView(g, tab, deferred),
    ensureDebugger: (g, tab) => this.ensureDebugger(g, tab),
    captureFlags: (tab) => this.captureFlags(tab),
    markAgentInput: (tab, method) => this.annotator.markAgentInput(tab, method),
    isHostLocked: () => this.isHostScreenLocked(),
    onLayerMessage: (g, tab, payload, executionContextId) => this.annotator.onLayerMessage(g, tab, payload, executionContextId),
    onNotifyMessage: (g, tab, payload) => this.annotator.onNotifyMessage(g, tab, payload),
    pushState: (g) => this.pushState(g),
    send: (channel, payload) => this.sendDebugAware(channel, payload),
    sendPopupShortcut: (popup, evt) => sendToRenderer(popup, IPC.webShortcut, evt, { mode: 'ordered-stream' }),
    getSecretRegistry: () => this.secretRegistry,
    awaitBeforePartitionReuse: (partition) => this.partitionLifecycle.awaitBeforePartitionReuse(partition),
  });
  private readonly annotator = new WebAnnotationRecorder({
    groups: this.groups,
    activeTab: (g) => this.activeTab(g),
    annotateSupported: (g) => isTabAnnotateAllowed(this.activeTab(g), this.secretRegistry),
    lang: () => (this.settings.get().language === 'en' ? 'en' : 'zh'),
    theme: () => resolveMode(this.settings.get().themeMode),
    cfg: () => this.cfg(),
    ensureDebugger: (g, tab) => this.ensureDebugger(g, tab),
    ensureCapture: (g, tab) => this.ensureCapture(g, tab),
    effectiveViewportSize: (g, tab) => this.effectiveViewportSize(g, tab),
    focusMainWindow: () => this.focusMainWindow(),
    pushState: (g) => this.pushState(g),
    send: (channel, payload) => this.sendRecordingAware(channel, payload),
    sendPopupShortcut: (popup, evt) => sendToRenderer(popup, IPC.webShortcut, evt, { mode: 'ordered-stream' }),
    getSecretRegistry: () => this.secretRegistry,
  });

  private get agentTargetsNotify(): (() => void) | null {
    return () => this.bridge.notifyTargetsChanged();
  }

  private readonly tabRestore: WebTabRestoreStore;
  readonly relay = new WebActionRelay({
    authContext: () => this.authContext(),
    focusSession: (sessionId) => this.focusSession(sessionId),
    sendMainAction: (mainWin, req) =>
      sendToRenderer(mainWin as BrowserWindow, IPC.webMainAction, req, { mode: 'ordered-stream' }),
    sendMainActionCancel: (mainWin, info) =>
      sendToRenderer(mainWin as BrowserWindow, IPC.webMainActionCancel, info, { mode: 'ordered-stream' }),
    sendPopupGateAsk: (popup, ask) =>
      sendToRenderer(popup as BrowserWindow, IPC.webSendGatePopupAsk, ask, { mode: 'ordered-stream' }),
    ackTimeoutMs: 2500,
  });
  private restoringGroups = false;
  private rendererNeedsSync = false;
  private settingsUnsub?: () => void;
  private screenLocked = false;
  private screenLockUnsub?: () => void;
  private secretTaintUnsub?: () => void;
  private readonly partitionLifecycle = new IsolatedPartitionLifecycleTracker();
  private readonly agentCertTrust = new AgentCertificateTrust();

  constructor(
    private settings: SettingsStore,
    tabRestoreDir?: string | null,
    private readonly secretRegistry?: SecretContextRegistry,
  ) {
    this.tabRestore = new WebTabRestoreStore(tabRestoreDir);
    this.secretTaintUnsub = this.secretRegistry?.onTainted((ctxId) => {
      handleWebContextTainted(
        {
          groups: this.groups,
          activeTab: (g) => this.activeTab(g),
          unmountOffscreen: (g, tab) => {
            if (!tab.view) return;
            try { tab.view.setBounds(OFF); } catch { /* ignore */ }
            detachChildView(this.win, tab.view);
            detachChildView(g.popup, tab.view);
            tab.zeroMounted = false;
          },
          activateTab: (sid, tid) => { this.activateTab(sid, tid); },
          settlePermPendingForContext: (cid) => {
            if (this.permPending?.secretContextId === cid) this.settlePermPending(null, 'deny');
          },
          dropPendingPasswordForContext: (cid) => this.passwords.dropPendingForContext(cid),
          purgeDownloadsForContext: (cid) => this.downloadHost.purgeContext(cid),
          sweepRecordCrops: (tab) => this.sweepRecordCrops(tab),
          pushState: (g) => this.pushState(g),
          send: (ch, pl) => this.send(ch, pl),
          sendDebugAware: (ch, pl) => this.sendDebugAware(ch, pl),
          bumpFreezeSeq: (g) => bumpFreezeSeq(g),
          registry: this.secretRegistry!,
        },
        ctxId,
      );
    });
    this.settingsUnsub = this.settings.onChanged?.((next, before) => {
      const prevOn = before.browser?.restoreTabs !== false;
      const nextOn = next.browser?.restoreTabs !== false;
      if (prevOn && !nextOn) this.tabRestore.clearAll();
      else if (!prevOn && nextOn) this.tabRestore.flush(this.groups.values(), true);
      if (next.browser?.tabLimit !== before.browser?.tabLimit) {
        for (const g of this.groups.values()) this.pushState(g);
      }
    });
    const pm = safePowerMonitor();
    if (typeof pm?.on === 'function') {
      const onLock = (): void => { this.screenLocked = true; };
      const onUnlock = (): void => { this.screenLocked = false; };
      const onResume = (): void => {
        try {
          if (pm.getSystemIdleState?.(1) !== 'locked') this.screenLocked = false;
        } catch {
          this.screenLocked = false;
        }
      };
      const detach = (): void => {
        const pmAny = pm as unknown as {
          off?: (ev: string, fn: () => void) => void;
          removeListener?: (ev: string, fn: () => void) => void;
        };
        const unsub = pmAny.off ?? pmAny.removeListener;
        try { unsub?.call(pm, 'lock-screen', onLock); } catch { /* noop */ }
        try { unsub?.call(pm, 'unlock-screen', onUnlock); } catch { /* noop */ }
        try { unsub?.call(pm, 'resume', onResume); } catch { /* noop */ }
      };
      try {
        pm.on('lock-screen', onLock);
        pm.on('unlock-screen', onUnlock);
        pm.on('resume', onResume);
        this.screenLockUnsub = detach;
      } catch (err) {
        detach();
        log.warn('web.view', 'powerMonitor listener attach failed', undefined, err);
      }
    }
  }

  isHostScreenLocked(): boolean {
    try {
      const idle = safePowerMonitor()?.getSystemIdleState?.(1);
      if (idle === 'locked') return true;
      if (idle === 'active' || idle === 'idle') {
        this.screenLocked = false;
        return false;
      }
    } catch {
      /* fallback to cached event state */
    }
    return this.screenLocked;
  }

  attach(win: BrowserWindow): void {
    const prevWin = this.win;
    this.mainWinUnsub?.();
    this.win = win;
    this.mainWinUnsub = bindMainWindowLifecycle(win, {
      onReset: () => {
        this.rendererNeedsSync = true;
        this.hideAll();
      },
      onVisibilityChange: () => {
        for (const g of this.groups.values()) {
          if (g.popped) continue;
          this.applyViewport(g);
          this.maybeEmitAgentViewReady(g);
        }
        this.agentTargetsNotify?.();
      },
    });
    migrateDockedGroupsToWindow(
      prevWin,
      win,
      this.groups.values(),
      (g) => this.activeTab(g).view,
      OFF,
      () => {
        this.rendererNeedsSync = true;
        this.hideAll();
      },
    );
  }

  private send(channel: string, payload: unknown): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, payload);
  }

  private sendDebugAware(channel: string, payload: unknown): void {
    routeDebugChannel(
      this.authContext(),
      (c, p) => this.send(c, p),
      (popup, c, p) => sendToRenderer(popup, c, p, { mode: 'ordered-stream' }),
      channel,
      payload,
    );
  }

  private sendRecordingAware(channel: string, payload: unknown): void {
    routeRecordingChannel(
      this.authContext(),
      (c, p) => this.send(c, p),
      (popup, c, p) => sendToRenderer(popup, c, p, { mode: 'ordered-stream' }),
      channel,
      payload,
    );
  }

  private syncPopupOverlaysOnReady(g: WebGroup, popup: BrowserWindow): void {
    if (!g.popped || g.popup !== popup || popup.isDestroyed()) return;
    this.passwords.migrateSession(g.sessionId);
    if (this.permPending?.g === g && this.permPending.ask) {
      this.send(IPC.webPermissionAsk, null);
      this.setPopupOverlay(g, true, 'permission');
      sendToRenderer(popup, IPC.webPermissionAsk, this.permPending.ask, { mode: 'ordered-stream' });
    }
    this.relay.remigrateSessionGates(g.sessionId, popup);
  }

  private cfg(): WebBrowserSettings { return this.settings.get().browser; }

  // ---------- partition / session ----------

  /** 工程级 partition 名（persist:browser-<sha1(root) 前 16 位>）；空 root 归 global 桶。 */
  private projectPartition(root: string): string {
    return projectPartition(root);
  }

  private partitionFor(sessionId: string, root: string): string {
    return partitionFor(sessionId, root, this.cfg().partitionScope);
  }

  /**
   * 内置浏览器对外的网络身份（UA）—— 本服务的唯一真源，页面侧（sessionFor）与
   * agent 桥侧（BuiltinBridgeBackend.userAgent）共用同一串。
   * 策略「为什么只剥封装标记、不伪造能力」见 userAgent.ts 文件头。
   */
  browserUserAgent(): string {
    return stripWrapperTokens(app.userAgentFallback, app.getName());
  }

  private sessionFor(partition: string): Electron.Session {
    return ensurePartitionSession(partition, {
      groups: this.groups,
      cfg: () => this.cfg(),
      userAgent: () => this.browserUserAgent(),
      gatePermission: (wc, perm, cb, details) => this.gatePermission(wc, perm, cb, details),
      trackDownload: (item, wc, part) => this.downloadHost.trackDownload(item, wc, part),
      pushState: (g) => this.pushState(g),
      isWebContentsVisible: (wc) => this.isHitVisibleForPermission(this.groupForWebContents(wc)),
      lookupPermissionDecision: (wc, perm) => {
        const hit = this.groupForWebContents(wc);
        if (!hit || perm === 'openExternal') return undefined;
        return hit.g.permDecisions.get(`perm:${perm}`);
      },
      secretRegistry: this.secretRegistry,
    });
  }

  private isHitVisibleForPermission(hit: { g: WebGroup; guest: boolean; tab?: WebTab; guestWin?: BrowserWindow } | null): boolean {
    if (!hit) return false;
    if (hit.guest) {
      return Boolean(hit.guestWin && !hit.guestWin.isDestroyed() && !hit.guestWin.isMinimized() && hit.guestWin.isVisible());
    }
    return Boolean(hit.tab && this.bridge.isTabVisible(hit.g, hit.tab));
  }

  /** 组外窗口（罕见竞态）的原生确认框兜底：权限请求找不到所属 WebGroup 时只能
   *  贴着发起窗口弹系统框；组内请求（含 SSO 客窗）一律走自绘闸（gatePermission）。 */
  private confirmPermission(wc: Electron.WebContents, perm: WebPermission, cb: (ok: boolean) => void): void {
    confirmFallbackPermission(wc, perm, this.win, this.cfg(), cb);
  }

  // ---------- 网页权限统一自绘确认闸 ----------

  /** 挂起槽：全局单 pending（新请求顶替旧的，旧请求按拒了结；组销毁/TTL 同路径收口）。 */
  private permPending: {
    requestId: string;
    g: WebGroup;
    /** 记忆键：openExternal = `ext:<scheme>`，其余 = `perm:<name>`（日志同用此键，绝不带 URL）。 */
    memKey: string;
    cb: (ok: boolean) => void;
    ask?: WebPermissionAsk;
    secretContextId?: string;
    timer: NodeJS.Timeout;
  } | null = null;

  /** 发起 webContents → 组路由：tab view 命中 = 普通页；popupGuests 命中 = 客窗（含隔离分区 fail-closed 兜底）。 */
  findTabOrGuestByWc(webContentsId: number): WebContentsOwnerHit | null {
    return findTabOrGuestByWc(this.groups.values(), webContentsId, (p) => this.sessionFor(p));
  }

  private groupForWebContents(wc: Electron.WebContents): WebContentsOwnerHit | null {
    return this.findTabOrGuestByWc(wc.id);
  }

  /** 统一权限闸口（全权限类型）：taint/隔离剪贴板最高优先（早于全局 allow）；其余按全局策略/后台剪贴板/组记忆/自绘确认分流。 */
  private async gatePermission(wc: Electron.WebContents, perm: string, cb: (ok: boolean) => void, details: unknown): Promise<void> {
    const hit = this.groupForWebContents(wc);
    if (shouldDenyGatePermission(wc, perm, hit, this.secretRegistry)) { cb(false); return; }
    const policy = this.cfg().permissions[perm as WebPermission] ?? 'ask';
    if (policy === 'allow') { cb(true); return; }
    if (policy === 'deny') { cb(false); return; }
    if (isClipboardPermission(perm) && !this.isHitVisibleForPermission(hit)) {
      log.info('web.perm', 'background clipboard permission denied immediately', {
        sessionId: hit?.g.sessionId,
        perm,
        tabId: hit?.tab?.id,
        owner: hit?.tab?.owner,
        guest: hit?.guest ?? false,
      });
      cb(false);
      return;
    }
    if (!hit) {
      this.confirmPermission(wc, perm as WebPermission, cb);
      return;
    }
    const { g } = hit;
    // openExternal 附带协议解析（形态漂移时 scheme 缺省，仍走统一弹窗）。
    const externalURL = perm === 'openExternal'
      ? ((details as { externalURL?: string } | undefined)?.externalURL ?? '')
      : '';
    const scheme = perm === 'openExternal' ? (schemeOfExternalUrl(externalURL) ?? undefined) : undefined;
    const memKey = perm === 'openExternal' ? `ext:${scheme ?? ''}` : `perm:${perm}`;
    const remembered = g.permDecisions.get(memKey);
    if (remembered) {
      log.info('web.perm', 'permission remembered', { sessionId: g.sessionId, key: memKey, decision: remembered });
      cb(remembered === 'allow');
      return;
    }
    // 单 pending：新请求顶替旧请求（旧请求按拒了结并收弹窗）。
    this.settlePermPending(null, 'deny');
    const requestId = `perm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => this.settlePermPending(requestId, 'deny'), 60_000);
    const secretContextId = secretContextIdForPermissionHit(wc, hit);
    this.permPending = { requestId, g, memKey, cb, secretContextId, timer };
    const appName = scheme ? await lookupProtocolName(scheme) : null;
    // await 期间被顶替 / destroyGroup / onTainted 了结：pending 已易主，不再推送。
    if (this.permPending?.requestId !== requestId) return;
    let origin = '';
    try { origin = new URL(wc.getURL()).origin; } catch { /* 保持空串 */ }
    const rawMediaTypes = perm === 'media'
      ? (details as { mediaTypes?: unknown } | undefined)?.mediaTypes
      : undefined;
    const mediaTypes = Array.isArray(rawMediaTypes)
      ? rawMediaTypes.filter((x): x is string => typeof x === 'string')
      : undefined;
    const ask: WebPermissionAsk = {
      requestId, sessionId: g.sessionId, origin, permission: perm,
      ...(mediaTypes ? { mediaTypes } : {}),
      ...(perm === 'openExternal' ? { scheme, appName, url: externalURL } : {}),
    };
    this.permPending.ask = ask;
    if (g.popped && g.popup && !g.popup.isDestroyed()) {
      // 权限模态停靠右侧槽（绝不 0×0 遮蔽网页），仅标记 popupOverlayOpen 阻断 Agent 并通知桥。
      this.setPopupOverlay(g, true);
      g.popup.webContents.send(IPC.webPermissionAsk, ask);
    } else {
      this.send(IPC.webPermissionAsk, ask);
    }
    log.info('web.perm', 'permission asked', { sessionId: g.sessionId, key: memKey, origin, guest: hit.guest });
  }

  permissionPendingSessionId(requestId?: string): string | undefined {
    const p = this.permPending;
    return p && requestId && p.requestId === requestId ? p.g.sessionId : undefined;
  }

  /** 渲染层答复入口（IPC webPermissionAnswer）。 */
  answerPermission(requestId: string, decision: WebPermissionDecision): void {
    this.settlePermPending(requestId, decision);
  }

  /** 了结挂起闸：requestId=null = 顶替/销毁兜底（无条件拒当前 pending）；
   *  always-* 写入组记忆（本对话×权限类型；openExternal 为本对话×协议）；了结后广播 clear 收两端弹窗。 */
  private settlePermPending(requestId: string | null, decision: WebPermissionDecision): void {
    const p = this.permPending;
    if (!p) return;
    if (requestId !== null && p.requestId !== requestId) return;
    this.permPending = null;
    clearTimeout(p.timer);
    if (decision === 'always-allow') p.g.permDecisions.set(p.memKey, 'allow');
    if (decision === 'always-deny') p.g.permDecisions.set(p.memKey, 'deny');
    const allow = decision === 'allow' || decision === 'always-allow';
    log.info('web.perm', 'permission settled', { sessionId: p.g.sessionId, key: p.memKey, decision });
    this.send(IPC.webPermissionAsk, null);
    if (p.g.popup && !p.g.popup.isDestroyed()) {
      p.g.popup.webContents.send(IPC.webPermissionAsk, null);
      // 先送 clear 再恢复页面，模态离场瞬间不会闪回被页面盖住的一帧。
    }
    this.setPopupOverlay(p.g, false);
    p.cb(allow);
  }

  // ---------- 状态推送 ----------

  /** 活动 tab（不变量：组存活期间 tabs 恒非空——最后一个 tab 关闭 = 组销毁）。 */
  private activeTab(g: WebGroup): WebTab {
    const tab = g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0];
    if (!tab) throw new Error('web group without tabs');
    return tab;
  }

  /** 全量状态 = 活动 tab 的同名状态 + 组内 tab 摘要列表（经污点守卫按判别联合净化）。 */
  private buildState(g: WebGroup): WebViewState {
    const tab = this.activeTab(g);
    const nav = tab.view?.webContents.navigationHistory;
    const dc = this.downloadHost.counts(g.sessionId);
    return buildGuardedWebViewState(
      g,
      tab,
      {
        sessionId: g.sessionId,
        epoch: g.epoch,
        status: tab.status,
        url: tab.url,
        title: tab.title,
        canBack: nav?.canGoBack() ?? false,
        canForward: nav?.canGoForward() ?? false,
        errorCode: tab.errorCode,
        errorText: tab.errorText,
        certError: tab.certError,
        annotating: tab.annotating,
        annotationCount: g.annotations?.length ?? 0,
        recording: this.annotator.recordingState(tab),
        consoleErrorCount: currentDocumentErrorTexts(tab.consoleErrorEntries, tab.consoleErrors, tab.debugDocumentSeq).length,
        netErrorCount: currentDocumentErrorTexts(tab.netErrorEntries, tab.netErrors, tab.debugDocumentSeq).length,
        downloadActive: dc.active,
        downloadUnread: dc.unread,
        downloadFailed: dc.failed,
        narrowViewport: g.narrowViewport,
        viewportPreset: g.viewportPreset,
        visible: g.visible,
        popped: g.popped,
        ownership: tab.ownership,
        annotateSupported: isTabAnnotateAllowed(tab, this.secretRegistry),
        activeTabId: g.activeTabId,
        tabLimit: this.tabLimit(),
        devtoolsOpen: tab.devtoolsOpen,
        devtoolsMode: this.cfg().devtoolsMode,
      },
      this.secretRegistry,
    );
  }

  private pushState(g: WebGroup): void {
    if (this.groups.get(g.sessionId) !== g) return;
    const state = this.buildState(g);
    this.send(IPC.webEvent, state);
    // 弹出态：chrome 工具条页订阅同一份状态（地址栏/导航钮/批注钮同步）
    if (g.popup && !g.popup.isDestroyed()) {
      g.popup.webContents.send(IPC.webEvent, state);
      this.syncPopupTitle(g);
    }
    this.agentTargetsNotify?.(); // agent CDP 桥：活动 tab 集/标题/URL 可能已变（桥侧 diff，廉价幂等）
    if (!this.restoringGroups) {
      this.tabRestore.noteGroup(g, this.cfg().restoreTabs !== false);
    }
  }

  /**
   * 弹出窗的 OS 层标题（任务栏 / Alt+Tab / 窗口列表）同步。
   *
   * 契约：**对话标题恒在首位**（用户报告「任务栏两个弹出窗都叫 CyberSlots Browser，
   * 分不清哪个是哪个对话」），活动页面的标题只作后缀补充。挂在本组状态推送的
   * 唯一出口上：切 tab / 页面标题变化 / 导航都会经 pushState 到达这里，
   * 不需要在各调用点重复接线。标题未变时不触碰原生窗口（防无谓的 setTitle 抖动）。
   */
  private syncPopupTitle(g: WebGroup): void {
    const popup = g.popup;
    if (!popup || popup.isDestroyed()) return;
    const next = this.popupTitle(g, this.activeTab(g));
    try {
      if (popup.getTitle() !== next) popup.setTitle(next);
    } catch { /* 窗口销毁竞态：静默（下一次 pushState 已无窗口） */ }
  }

  /**
   * 弹出窗标题的**单一拼装实现**（建窗初值、状态推送、页面标题事件共用）。
   *
   * `g.sessionTitle` 由渲染层传入，形如「会话标题 · 工作目录」（popup chrome 页的
   * 会话胶囊取第一段作可见文案、整串留给悬浮提示）—— OS 层标题沿用同一约定只取
   * 第一段：任务栏/Alt+Tab 本就截断，把 cwd 堆进去只会把真正要认的对话标题挤没。
   * 页面标题作后缀补充（无标题时退化为主机名），两者皆无才回落到品牌串 ——
   * 无论如何都不会再出现「两个窗口同名」的裸品牌串。
   */
  private popupTitle(g: WebGroup, tab: WebTab): string {
    return buildGuardedPopupTitle(g, tab, this.secretRegistry);
  }

  private pushOff(sessionId: string): void {
    const viewportPreset = this.pendingViewports.get(sessionId) ?? this.cfg().viewportDefault;
    this.send(IPC.webEvent, { ...WEB_VIEW_OFF, sessionId, viewportPreset });
    this.send(IPC.webAnnotationsSync, { sessionId, items: [] });
    this.agentTargetsNotify?.(); // 组销毁 → 桥侧摘目标
  }

  private ensureGroup(sessionId: string, root = ''): WebGroup {
    const existing = this.groups.get(sessionId);
    if (existing) return existing;
    const g = this.createGroup(sessionId, '', root, false);
    this.evictLru(sessionId);
    return g;
  }

  // ---------- group / tab 生命周期 ----------

  private createGroup(
    sessionId: string,
    url: string,
    root: string,
    manualInput = false,
    skipInitialTab = false,
  ): WebGroup {
    const partition = this.partitionFor(sessionId, root);
    const viewportPreset = this.pendingViewports.get(sessionId) ?? this.cfg().viewportDefault;
    this.pendingViewports.delete(sessionId);
    const g: WebGroup = {
      sessionId, root, partition, epoch: ++this.groupSeq,
      tabs: [], activeTabId: '', tabSeq: 0,
      dockRect: null, dockCssRect: null, visible: false, narrowViewport: false,
      viewportPreset,
      debugWatchWanted: false, popped: false, popup: null,
      popupOverlayOpen: false,
      popupGuests: new Set(),
      permDecisions: new Map(),
      annotations: [],
    };
    this.groups.set(sessionId, g);
    if (!skipInitialTab) {
      this.newTab(g, url, manualInput);
    }
    log.info('web.view', 'group created', { sessionId, partition, url: redactUrlForTool(url), skipInitialTab });
    return g;
  }

  /** 建 tab 的 WebContentsView（出生即隐藏，等挂载 + 渲染层报 bounds）。
   *  initDebugger=false 用于空白 tab：空 WCV 尚无 renderer 时 Page.enable 等
   *  CDP 命令会永久挂起；这类 tab 的 debugger 由 agentEnsureActiveTab 在
   *  about:blank 落盘后、或首次 loadTabUrl 前按需初始化，避免悬死命令占住
   *  Electron debugger 命令队列。 */
  private buildView(g: WebGroup, tab: WebTab, initDebugger = true): WebContentsView {
    const view = new WebContentsView({
      webPreferences: buildIsolatedViewWebPreferences(
        this.sessionFor(tab.partitionOverride ?? g.partition),
        import.meta.dirname,
        isTabIsolated(tab),
      ),
    });
    // 每次 buildView 都是全新 WebContentsView（全新 webContents）：旧滚动条样式 key
    // 的宿主已不存在（removeInsertedCSS 只会白失败），先清字段防重建后误用。
    tab.scrollbarCssKey = undefined;
    // 对齐标准桌面浏览器：默认画布底色恒为纯白 #ffffff（防未显式声明 body 背景色的浅色网页透出窗口深色底变成大花脸）
    view.setBackgroundColor('#ffffff');
    view.setBounds(OFF);
    this.wireWebContents(g, tab, view);
    // 采集预热（不 await：建 tab 不能被它阻塞）。**必须是预热而不是裸 ensureDebugger** ——
    // 首屏请求的完整性取决于它，见 warmUpCapture；首次导航会在 loadTabUrl 的闸门处
    // await 同一条 promise，所以这里 fire-and-forget 是安全的。
    // 空白 tab（无 url）延后：不做预热，等它真的要导航时由闸门统一处理。
    if (initDebugger) {
      void this.warmUpCapture(g, tab).catch(() => undefined);
    } else {
      tab.debuggerDeferred = true;
    }
    return view;
  }

  /** 导航总闸门（实现见 webSessionPartition.blockWebNavigation）。 */
  private blockNavigation(g: WebGroup, url: string, tab?: WebTab): boolean {
    return blockWebNavigation(g, url, (grp) => this.pushState(grp), tab);
  }

  private tabLifecycleHost(): WebTabLifecycleHost {
    return {
      groups: this.groups,
      getWin: () => this.win,
      cfg: () => this.cfg(),
      activeTab: (g) => this.activeTab(g),
      pushState: (g) => this.pushState(g),
      pushOff: (sessionId) => this.pushOff(sessionId),
      sessionFor: (partition) => this.sessionFor(partition),
      buildView: (g, tab, initDebugger) => this.buildView(g, tab, initDebugger),
      loadTabUrl: (g, tab, rawUrl, manualInput) => this.loadTabUrl(g, tab, rawUrl, manualInput),
      applyViewport: (g) => this.applyViewport(g),
      reapplyTabAgentViewport: (g, tab) => this.bridge.reapplyTabAgentViewport(g, tab),
      fitPopup: (g) => this.fitPopup(g),
      ensureDebugger: (g, tab) => this.ensureDebugger(g, tab),
      captureFlags: (tab) => this.captureFlags(tab),
      applyRecordState: (g, tab) => this.annotator.applyRecordState(g, tab, {}),
      syncAnnotationListToTab: (g, tab) => this.annotator.syncAnnotationListToTab(g, tab),
      evalInLayer: (g, tab, expr) => this.annotator.evalInLayer(g, tab, expr),
      sweepRecordCrops: (tab) => this.sweepRecordCrops(tab),
      clearCdpSub: (wcId) => this.bridge.clearCdpSub(wcId),
      clearViewReadySubs: (sessionId) => this.bridge.clearViewReadySubs(sessionId),
      clearDownloadCountsCache: (sessionId) => this.downloadHost.clearCountsCache(sessionId),
      maybeEmitAgentViewReady: (g) => this.maybeEmitAgentViewReady(g),
      closeSession: (sessionId) => this.close(sessionId),
      destroyGroup: (g) => this.destroyGroup(g),
      settlePermPendingIfGroup: (g) => {
        if (this.permPending?.g === g) this.settlePermPending(null, 'deny');
      },
      secretRegistry: this.secretRegistry,
      tryClearAndReleasePartition: (part) => this.tryClearAndReleasePartition(part),
      collectGroupIsolatedPartitions: (g) => this.partitionLifecycle.collectGroupIsolatedPartitions(g),
    };
  }

  private tryClearAndReleasePartition(partition: string): Promise<boolean> {
    return this.partitionLifecycle.tryClearAndReleasePartition({
      partition,
      groups: this.groups,
      clearData: (p) => clearPartitionData(this.sessionFor(p), false),
      registry: this.secretRegistry,
    });
  }

  private warmUpCapture(g: WebGroup, tab: WebTab): Promise<void> {
    return warmUpCaptureImpl(this.tabLifecycleHost(), g, tab);
  }

  private ensureCapture(g: WebGroup, tab: WebTab): Promise<void> {
    return ensureCaptureImpl(this.tabLifecycleHost(), g, tab);
  }

  private dropBlankHistoryEntry(tab: WebTab): void {
    dropBlankHistoryEntryImpl(tab);
  }

  /** 指定 tab 加载 URL（面板导航 / 新 tab 首载 / 冻结重建 / window.open 回退共用）。 */
  private loadTabUrl(g: WebGroup, tab: WebTab, rawUrl: string, manualInput = false): void {
    // manualInput 只由地址栏导航传入：允许裸本地路径；其余入口保持严格协议判定。
    const target = manualInput ? normalizeAddressBarInput(rawUrl) : normalizeNavUrl(rawUrl);
    if (!target || !tab.view || tab.dead) return;
    // 地址栏主动输入 / tab 首载 / 冻结重建同一条闸门：不可渲染的本地文件与 Harness 越界 URL 不导航。
    if (this.blockNavigation(g, target, tab)) return;
    tab.status = 'loading';
    tab.pendingUrl = target;
    tab.errorCode = undefined; tab.errorText = undefined; tab.certError = undefined;
    this.pushState(g);
    log.info('web.nav', 'loadURL', { sessionId: g.sessionId, tabId: tab.id, target: redactLogUrlForTab(tab, target, this.secretRegistry) });
    const seq = ++tab.navSeq;
    void (async () => {
      // 采集闸门：view 刚建 / 冻结重建后 Network 域尚未 enable，先预热再导航。
      if (!tab.captureReady) {
        await this.warmUpCapture(g, tab);
        // 预热期间可能又来了一次导航（地址栏连续输入 / window.open 竞速）：让最新那次落地。
        if (seq !== tab.navSeq || tab.dead) return;
      }
      const wc = tab.view?.webContents;
      if (!wc || tab.dead || seq !== tab.navSeq || isIsolatedTabLoadBlocked(tab, this.secretRegistry)) return;
      await wc.loadURL(target)
        .then(() => {
          this.dropBlankHistoryEntry(tab);
          // 兜底：预热真失败过时（四标志未全真）补挂。判据必须是采集四真而不是
          // debuggerDeferred —— 普通新 tab 的它恒为 false，用它当判据等于兜底从未生效。
          if (isCaptureReady(this.captureFlags(tab))) return;
          tab.debuggerDeferred = false;
          void this.ensureDebugger(g, tab).catch(() => undefined);
        })
        .catch((err: unknown) => {
          log.warn('web.nav', 'loadURL rejected', { sessionId: g.sessionId, tabId: tab.id, target: redactLogUrlForTab(tab, target, this.secretRegistry) }, err);
        });
    })();
  }

  /** 组内页签上限（tabLimit 未配置时默认 20）：newTab / agent tab / window.open
   *  策略 / 右键菜单置灰共用同一口径 —— 各写一份默认常量会在调整时漂移。 */
  private tabLimit(): number {
    return this.cfg().tabLimit || WEB_TAB_LIMIT_DEFAULT;
  }

  /** 新建 tab 并激活（「+」/ window.open 同源 / 建组首个 tab）。超限（tabLimit）返回 null。 */
  private newTab(g: WebGroup, url: string, manualInput = false, isolatedOpts?: IsolatedNewTabOptions): WebTab | null {
    if (g.tabs.length >= this.tabLimit()) {
      log.warn('web.tab', 'tab limit reached', { sessionId: g.sessionId, limit: this.cfg().tabLimit });
      return null;
    }
    this.partitionLifecycle.bumpPartitionGen(isolatedOpts?.partitionOverride);
    const tab: WebTab = {
      id: `tab-${++g.tabSeq}`,
      owner: isolatedOpts ? isolatedOpts.owner : 'user',
      sessionId: isolatedOpts ? isolatedOpts.callerSessionId : g.sessionId,
      view: null, frozen: false, keepAlive: true, zeroMounted: false,
      status: 'ready', url: '', title: '', ownership: 'external',
      annotating: false, recording: false, recordPaused: false,
      recordSteps: [], recordStartedAt: 0, recordPausedAt: 0, recordPausedMs: 0, recordDrainUntil: 0, recordSignals: [],
      recordCropDirs: new Set(),
      recordStopSeq: 0,
      agentInputUntil: 0,
      consoleErrors: [], consoleErrorEntries: [], netErrors: [], netErrorEntries: [],
      consoleLog: [], consoleSeq: 0, netLog: [], netMime: new Map(), netExtra: new Map(), netSessions: new Map(), netDisabledSessions: new Set(), netFinished: new Set(), netHop: new Map(), netBodyBytes: 0, netNavPending: false, blankNavIndexes: [],
      debugWatch: false, debugPreserve: false, debugDocumentSeq: 1,
      debugPending: { console: [], network: [] }, debugFlushTimer: null,
      captureReady: false, frameReady: false, layerReady: false, initPromise: null, captureEpoch: 0, captureWarmup: null, navSeq: 0,
      dead: false, devtoolsOpen: false, lastActiveAt: Date.now(),
      dbg: null, debuggerDeferred: false, mainFrameId: null, isoContextId: null,
      layerContexts: new Map(),
      ...(isolatedOpts ? buildTabIsolationFields(isolatedOpts) : {}),
    };
    g.tabs.push(tab);
    // 后台非激活新建页签（如隔离页签 window.open 降级）先建空壳 view 再零尺寸挂载，
    // 随后由 loadTabUrl 统一执行 warmUpCapture，避免未挂载 view 上预热竞速卡死。
    tab.view = this.buildView(g, tab, Boolean(url) && isolatedOpts?.activate !== false);
    log.info('web.tab', 'tab created', { sessionId: g.sessionId, tabId: tab.id, url: redactLogUrlForTab(tab, url, this.secretRegistry) });
    if (isolatedOpts?.activate === false) {
      this.bridge.agentMountZeroBounds(g.sessionId, tab.id);
      if (url) this.loadTabUrl(g, tab, url, manualInput);
      else this.pushState(g);
    } else {
      this.activateTab(g.sessionId, tab.id); // 内含挂载 / enforceTabLru / pushState
      if (url) this.loadTabUrl(g, tab, url, manualInput);
    }
    return tab;
  }

  activateTab(sessionId: string, tabId: string): ReturnType<typeof activateTabImpl> {
    return activateTabImpl(this.tabLifecycleHost(), sessionId, tabId);
  }

  /** 新建 tab（webTabNew；url 缺省 = 空白 tab 等地址栏输入）。 */
  tabNew(sessionId: string, url?: string): WebTabOpenResult {
    const g = this.groups.get(sessionId);
    if (!g) return { ok: false };
    const limit = this.tabLimit();
    const created = this.newTab(g, url ?? '');
    if (!created) return { ok: false, reason: 'tab-limit', limit };
    return { ok: true };
  }

  /** 关闭 tab（webTabClose）：关活动 tab 先切相邻；最后一个 = 视图回 off。 */
  tabClose(sessionId: string, tabId: string): ReturnType<typeof tabCloseImpl> {
    return tabCloseImpl(this.tabLifecycleHost(), sessionId, tabId);
  }

  /** 冻结/解冻 tab（webTabFreeze）：实现在 webTabLifecycle.ts。 */
  setTabFrozen(sessionId: string, tabId: string, frozen: boolean): ReturnType<typeof setTabFrozenImpl> {
    return setTabFrozenImpl(this.tabLifecycleHost(), sessionId, tabId, frozen);
  }

  /** 挂载 tab 的 view 到当前宿主（主窗 dock 或 popup）并重放布局。 */
  private mountTab(g: WebGroup, tab: WebTab): void {
    mountTabImpl(this.tabLifecycleHost(), g, tab);
  }

  /** 销毁 tab 的 view：实现在 webTabLifecycle.ts。 */
  private destroyView(g: WebGroup, tab: WebTab): void {
    destroyViewImpl(this.tabLifecycleHost(), g, tab);
  }

  /** 崩溃/unresponsive 后原地重建：销毁 view 重开，保留 URL（活动 tab 重挂载）。 */
  private recreateTab(g: WebGroup, tab: WebTab): void {
    bumpFreezeSeq(g);
    const url = tab.url || tab.pendingUrl || '';
    const wasActive = tab.id === g.activeTabId;
    this.destroyView(g, tab);
    tab.status = 'ready';
    tab.errorCode = undefined; tab.errorText = undefined; tab.certError = undefined;
    tab.annotating = false;
    tab.dead = false;
    tab.devtoolsOpen = false;
    tab.frozen = false;
    tab.view = this.buildView(g, tab, !!url);
    if (wasActive) {
      this.mountTab(g, tab);
      tab.debugWatch = g.debugWatchWanted;
    }
    if (url) this.loadTabUrl(g, tab, url);
    this.pushState(g);
    log.info('web.view', 'tab recreated after crash', { sessionId: g.sessionId, tabId: tab.id, url: redactLogUrlForTab(tab, url, this.secretRegistry) });
  }

  private wireWebContents(g: WebGroup, tab: WebTab, view: WebContentsView): void {
    const wc = view.webContents;
    const id = g.sessionId;

    const syncNav = (): void => {
      syncTabNavigation(g, tab, wc, this.cfg().ownershipRules, {
        pushState: (grp) => this.pushState(grp),
        pushAnnotateMode: (grp, t) => this.annotator.pushAnnotateMode(grp, t),
        onRecordNavigate: (grp, t, url) => this.annotator.onRecordStep(grp, t, { action: 'navigate', url }),
      });
    };

    wc.on('will-navigate', (details) => {
      if (this.blockNavigation(g, details.url, tab)) details.preventDefault();
    });
    wc.on('will-redirect', (details) => {
      if (this.blockNavigation(g, details.url, details.isMainFrame === false ? undefined : tab)) details.preventDefault();
    });
    attachHarnessFrameGuard(wc, id, tab.id);
    wc.on('did-start-loading', () => {
      tab.status = 'loading';
      this.agentCertTrust.clearError(tab);
      tab.errorCode = undefined; tab.errorText = undefined; tab.certError = undefined;
      this.pushState(g);
    });
    wc.on('did-stop-loading', () => {
      if (tab.status === 'loading') tab.status = 'ready';
      syncNav();
      if (tab.id === g.activeTabId) this.applyViewport(g);
      this.bridge.reapplyTabAgentViewport(g, tab);
      if (tab.annotating) void this.annotator.rearmAnnotation(g, tab);
      if (tab.id === g.activeTabId && g.annotations?.length) void this.annotator.syncAnnotationListToTab(g, tab);
      if (tab.recording && tab.id === g.activeTabId) void this.annotator.applyRecordState(g, tab, {});
    });
    wc.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      handleDidStartNavigation(id, tab, isMainFrame, (ch, payload) => this.sendDebugAware(ch, payload), details.isSameDocument || isInPlace);
    });
    wc.on('did-navigate', () => {
      handleDidNavigate(id, tab, true, (ch, payload) => this.sendDebugAware(ch, payload), g.epoch);
      syncNav();
      this.bridge.reapplyTabAgentViewport(g, tab);
      this.bridge.maybeReensureAgentDebugger(g, tab);
    });
    wc.on('did-navigate-in-page', syncNav);
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      this.pushState(g);
    });
    wc.on('did-fail-provisional-load', (_e, _code, _desc, _url, isMainFrame) => {
      handleDidFailNavigation(tab, isMainFrame);
    });
    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      handleDidFailNavigation(tab, isMainFrame);
      if (!isMainFrame || code === -3) return;
      log.warn('web.nav', 'did-fail-load', { sessionId: id, code, desc: redactFailLoadDescForTab(tab, desc, this.secretRegistry) });
      tab.status = 'error';
      tab.errorCode = code;
      tab.errorText = desc;
      this.pushState(g);
    });
    wc.on('did-finish-load', () => log.info('web.nav', 'did-finish-load', { sessionId: id, url: redactLogUrlForTab(tab, wc.getURL(), this.secretRegistry) }));
    wc.on('dom-ready', () => {
      void this.applyLocalFileScrollbar(g, tab, wc);
      void this.annotator.ensureNotifyInjected(g, tab).catch(() => undefined);
      this.bridge.maybeReensureAgentDebugger(g, tab);
    });

    wc.on('render-process-gone', (_e, details) => {
      tab.dead = true;
      tab.annotating = false;
      tab.status = 'crashed';
      tab.errorText = `render-process-gone: ${details.reason}`;
      freezeEvidenceOnCrash(tab);
      this.pushState(g);
    });
    wc.on('unresponsive', () => { tab.status = 'unresponsive'; this.pushState(g); });
    wc.on('responsive', () => {
      if (tab.status === 'unresponsive') { tab.status = 'ready'; this.pushState(g); }
    });

    wc.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => {
      handleCertificateError({
        trustedCerts: this.cfg().trustedCerts,
        agentTrusted: this.agentCertTrust.isTrusted(tab, url, certificate.fingerprint),
        g, tab, event, url, error, fingerprint: certificate.fingerprint,
        callback, isMainFrame, pushState: (grp) => this.pushState(grp),
      });
      if (isMainFrame) this.agentCertTrust.noteError(tab, url, error, certificate.fingerprint);
    });

    wc.on('preload-error', (_e, preloadPath, error) => {
      markTabPreloadError(tab, this.secretRegistry);
      log.error('web.preload', 'preload failed', { sessionId: id, preloadPath }, error);
    });

    wc.on('console-message', (details) => {
      handleConsoleMessage({
        g, tab, level: details.level, message: details.message,
        sourceId: details.sourceId, lineNumber: details.lineNumber,
        channel: 'wc',
        debugPush: (grp, t, kind, entry) => this.bridge.debugPush(grp, t, kind, entry),
        pushState: (grp) => this.pushState(grp),
      });
    });

    wc.setWindowOpenHandler((details) =>
      dispatchWindowOpen({
        g, details, openerUrl: wc.getURL(), tab,
        rules: this.cfg().ownershipRules,
        tabLimit: this.tabLimit(),
        blockFileNavigation: (grp, url, t) => this.blockNavigation(grp, url, t),
        executeWindowOpen: (grp, d, t, gw, rawUrl) => this.executeWindowOpen(grp, d, t, gw, rawUrl),
      }));
    wc.on('did-create-window', (win) => this.trackGuestPopup(g, win, resolveOpenerIsolatedMeta(g, tab)));

    wc.on('before-input-event', (event, input) => {
      handleBeforeInputEvent({
        id, tab, event, input,
        send: (ch, payload) => this.bookmarkHost.routeShortcut(g, ch, payload, (c, p) => this.send(c, p)),
        toggleDevtools: (sid) => this.toggleDevtools(sid),
        annotate: (sid, active) => this.annotate(sid, active),
        setRecord: (sid, active) => this.setRecord(sid, active),
        reload: (sid, hard) => this.reload(sid, hard),
        secretRegistry: this.secretRegistry,
      });
    });

    // 页面右键菜单（契约 415）：Electron webContents 无自带右键菜单，必须监听
    // context-menu 自行 Menu.popup（原生菜单 —— 页面内容是 WebContentsView，渲染层
    // HTML 菜单会被 airspace 盖住，与 devtoolsModeMenu 同一约束）。页面
    // preventDefault(contextmenu) 时 Chromium 不上报本事件（网页自定义菜单天然
    // 优先）；批注/拾取模式的注入层 block（preventDefault）同理天然压住本菜单。
    wc.on('context-menu', (_e, params) => {
      this.showWebContextMenu(g, tab, wc, params);
    });

    // DevTools 关闭回写：工具条按钮高亮与 webOpenDevtools 的开/关分流都以
    // `tab.devtoolsOpen` 为真源，而 DevTools 也能从**它自己的窗口**被关掉
    // （停靠面板的 ✕ / 独立窗口关窗）—— 那条路径不经过 toggleDevtools，不在这里
    // 回写就会永远停在「开着」：按钮持续高亮，再点一下还会走 open 分支（关不掉）。
    // 打开方向不需要旁听：toggleDevtools / setDevtoolsMode / 右键「检查」三条入口
    // 都会同步置 true，Electron 没有按 F12 之类的隐式开门路径。
    wc.on('devtools-closed', () => {
      // 换停靠模式 = close→open 连发：事件若滞后到重开之后，必须按真实状态判定，
      // 否则刚重开的 DevTools 会被标成关闭（高亮灭了但窗口还在）。
      if (wc.isDestroyed() || wc.isDevToolsOpened()) return;
      if (!tab.devtoolsOpen) return;
      tab.devtoolsOpen = false;
      this.pushState(g);
      log.info('web.view', 'devtools closed', { sessionId: id, tabId: tab.id });
    });
  }

  private async applyLocalFileScrollbar(g: WebGroup, tab: WebTab, wc: Electron.WebContents): Promise<void> {
    await applyLocalFileScrollbar(g, tab, wc);
  }

  private displaySnapshot(): PopupDisplay[] {
    return displaySnapshot();
  }

  private existingPopupRects(): Array<{ x: number; y: number; width: number; height: number }> {
    return existingPopupRects(this.groups.values());
  }

  /** 用户在已持焦视图触发 target="_blank" 开新 tab 时接力焦点；新视图尚无已提交页面时延至首帧 did-finish-load，并复核宿主窗仍持焦且未切回主窗输入框，防跨窗或异步夺焦。 */
  private focusNewTabWhenCommitted(g: WebGroup, tab: WebTab): void {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.focus();
    if (wc.getURL()) return;
    wc.once('did-finish-load', () => {
      if (this.groups.get(g.sessionId) !== g || tab.dead || g.activeTabId !== tab.id) return;
      if (tab.view?.webContents !== wc || wc.isDestroyed() || wc.isFocused()) return;
      const hostWin = g.popped ? g.popup : this.win;
      if (hostWin && (hostWin.isDestroyed() || !hostWin.isFocused())) return;
      if (!g.popped && this.win && !this.win.isDestroyed() && this.win.webContents.isFocused()) return;
      wc.focus();
    });
  }

  private executeWindowOpen(
    g: WebGroup,
    d: WindowOpenDecision,
    tab?: WebTab,
    guestWin?: BrowserWindow,
    rawUrl?: string,
  ): Electron.WindowOpenHandlerResponse {
    return executeWindowOpen({
      g, d, tab, guestWin, rawUrl,
      loadTabUrl: (grp, t, target) => this.loadTabUrl(grp, t, target),
      newTab: (grp, target, isolatedOpts) => this.newTab(grp, target, false, isolatedOpts),
      focusOpenedTab: (grp, t) => this.focusNewTabWhenCommitted(grp, t),
      sessionFor: (partition) => this.sessionFor(partition),
      secretRegistry: this.secretRegistry,
    });
  }

  private trackGuestPopup(g: WebGroup, win: BrowserWindow, openerIso?: IsolatedGuestMeta): void {
    trackGuestPopup({
      g, win,
      activeTab: (grp) => this.activeTab(grp),
      cfg: () => this.cfg(),
      tabLimit: () => this.tabLimit(),
      blockFileNavigation: (grp, url) => this.blockNavigation(grp, url),
      executeWindowOpen: (grp, d, gw, rawUrl) => this.executeWindowOpen(grp, d, undefined, gw, rawUrl),
      openerIso,
      secretRegistry: this.secretRegistry,
      onIsolatedGuestClosed: (part) => { void this.tryClearAndReleasePartition(part); },
    });
  }

  // ---------- 公开操作 ----------

  getState(sessionId: string): WebViewState {
    const g = this.groups.get(sessionId);
    if (g) return this.buildState(g);
    return {
      ...WEB_VIEW_OFF,
      sessionId,
      viewportPreset: this.pendingViewports.get(sessionId) ?? this.cfg().viewportDefault,
    };
  }

  noteUrl(root: string, url: string, sessionId?: string): void {
    if (isActiveTabIsolatedOrTainted(sessionId ? this.groups.get(sessionId) : undefined, (g) => this.activeTab(g), this.secretRegistry, this.groups.values())) return;
    poolNoteUrl(root, url, sessionId);
  }

  async open(sessionId: string, url: string, root: string): Promise<WebTabOpenResult> {
    const existing = this.groups.get(sessionId);
    if (existing) {
      // 程序化打开（聊天链接 / 终端 URL / 通知）：严格归一化，不享受地址栏的裸路径放宽。
      if (!url) {
        if (this.activeTab(existing).frozen) {
          this.activateTab(sessionId, this.activeTab(existing).id);
          this.evictLru(sessionId);
        }
        this.touch(sessionId);
        this.revealPoppedWindow(existing);
        this.pushState(existing);
        return { ok: true };
      }
      const target = normalizeNavUrl(url);
      if (!target) {
        this.revealPoppedWindow(existing);
        this.pushState(existing);
        return { ok: false, reason: 'invalid-url', limit: this.tabLimit() };
      }
      const plan = planWebOpen(existing.tabs, existing.activeTabId, target, this.tabLimit());
      if (plan.kind === 'limit-reached') {
        log.warn('web.tab', 'tab limit reached on open', { sessionId, limit: plan.limit });
        return { ok: false, reason: 'tab-limit', limit: plan.limit };
      }
      if (plan.kind === 'activate') {
        const targetTab = existing.tabs.find((t) => t.id === plan.tabId);
        if (targetTab) {
          const wasFrozen = targetTab.frozen;
          this.activateTab(sessionId, targetTab.id);
          if (targetTab.dead) {
            this.recreateTab(existing, targetTab);
            if (targetTab.url !== target) this.loadTabUrl(existing, targetTab, target);
          } else if (!wasFrozen && plan.reload) {
            this.loadTabUrl(existing, targetTab, target);
          }
        }
      } else if (plan.kind === 'reuse-blank') {
        const blankTab = existing.tabs.find((t) => t.id === plan.tabId);
        if (blankTab && !blankTab.dead) {
          if (blankTab.frozen) thawTabForNavigationImpl(this.tabLifecycleHost(), existing, blankTab);
          if (existing.activeTabId !== blankTab.id) this.activateTab(sessionId, blankTab.id);
          this.loadTabUrl(existing, blankTab, target);
        }
      } else {
        const created = this.newTab(existing, target);
        if (!created) return { ok: false, reason: 'tab-limit', limit: this.tabLimit() };
      }
      this.touch(sessionId);
      this.evictLru(sessionId);
      this.revealPoppedWindow(existing);
      this.pushState(existing);
      return { ok: true };
    }
    this.createGroup(sessionId, url, root);
    this.evictLru(sessionId);
    return { ok: true };
  }

  /**
   * 地址栏导航（手动输入）= 活动 tab 导航；组尚未建立时按地址栏语义就地建组。
   * **唯一**允许裸本地路径（`/…`、`C:\…`、`\\host\share\…`）的入口，见
   * `normalizeAddressBarInput`。程序化打开走 `open` → `loadTabUrl` 默认严格档。
   */
  navigate(sessionId: string, url: string, root = ''): import('../../shared/webBrowser').WebWriteAck {
    const g = this.groups.get(sessionId);
    if (!g) {
      if (!url.trim()) return { ok: false, sessionId, reason: 'invalid-url' };
      const createdGroup = this.createGroup(sessionId, url, root, true);
      this.evictLru(sessionId);
      return { ok: true, sessionId, epoch: createdGroup.epoch, tabId: createdGroup.activeTabId };
    }
    const tab = this.activeTab(g);
    if (!isTabActionAllowed(tab, this.secretRegistry)) return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
    if (tab.frozen) thawTabForNavigationImpl(this.tabLifecycleHost(), g, tab);
    this.loadTabUrl(g, tab, url, true);
    if (g.popped && (!g.popup || g.popup.isDestroyed() || g.popup.isMinimized() || !g.popup.isVisible() || !g.popup.isFocused())) {
      this.revealPoppedWindow(g);
    }
    return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
  }

  goBack(sessionId: string): import('../../shared/webBrowser').WebWriteAck {
    const g = this.groups.get(sessionId);
    if (!g) return { ok: false, sessionId, reason: 'missing' };
    const tab = this.activeTab(g);
    const nav = isTabActionAllowed(tab, this.secretRegistry) ? tab.view?.webContents.navigationHistory : undefined;
    if (nav?.canGoBack()) {
      tab.pendingUrl = undefined;
      nav.goBack();
      return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
    }
    return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
  }

  goForward(sessionId: string): import('../../shared/webBrowser').WebWriteAck {
    const g = this.groups.get(sessionId);
    if (!g) return { ok: false, sessionId, reason: 'missing' };
    const tab = this.activeTab(g);
    const nav = isTabActionAllowed(tab, this.secretRegistry) ? tab.view?.webContents.navigationHistory : undefined;
    if (nav?.canGoForward()) {
      tab.pendingUrl = undefined;
      nav.goForward();
      return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
    }
    return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
  }

  reload(sessionId: string, hard: boolean): import('../../shared/webBrowser').WebWriteAck {
    const g = this.groups.get(sessionId);
    if (!g) return { ok: false, sessionId, reason: 'missing' };
    const tab = this.activeTab(g);
    if (isTabTainted(tab, this.secretRegistry)) return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
    if (tab.dead) {
      this.recreateTab(g, tab);
      return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
    }
    if (tab.frozen) return this.activateTab(sessionId, tab.id);
    const wc = tab.view?.webContents;
    if (!wc) return { ok: false, sessionId, epoch: g.epoch, tabId: tab.id, reason: 'unavailable' };
    reloadActiveWebContents({
      g,
      tab,
      wc,
      hard,
      loadTabUrl: (group, t, url) => this.loadTabUrl(group, t, url),
    });
    return { ok: true, sessionId, epoch: g.epoch, tabId: tab.id };
  }

  close(sessionId: string): void {
    this.tabRestore.removeGroup(sessionId);
    this.pendingViewports.delete(sessionId);
    const g = this.groups.get(sessionId);
    if (!g) return;
    this.destroyGroup(g);
    this.pushOff(sessionId);
  }

  /** 依据页面/客窗 sender webContents 反查归属会话 id（防密码/权限请求伪造跨会话身份）。 */
  sessionIdForWebContents(wc: WebContents): string | undefined {
    return this.groupForWebContents(wc)?.g.sessionId;
  }

  /** 密码 IPC 发送方统一纵深鉴权：放行普通用户页/普通 SSO 客窗，硬拒隔离/tainted/未知 sender。 */
  resolvePasswordSender(sender: WebContents): { sessionId: string; tabId?: string; secretContextId?: string } | null {
    return resolveAllowedPasswordSender(
      this.groups.values(),
      sender,
      (p) => this.sessionFor(p),
      this.secretRegistry,
    );
  }

  isPasswordPendingBlocked(requestId?: string): boolean {
    return isPasswordPendingEntryBlocked(
      this.passwords.pendingContextInfo(requestId),
      this.groups,
      this.secretRegistry,
    );
  }

  private destroyGroup(g: WebGroup, opts?: { preserveLastFailure?: boolean }): void {
    this.relay.cancelSession(g.sessionId);
    this.passwords.cancelForSession(g.sessionId);
    this.annotator.clearDebugWatchers(g.sessionId);
    this.agentCertTrust.clearGroup(g);
    this.bridge.clearSessionState(g.sessionId, opts);
    destroyGroupImpl(this.tabLifecycleHost(), g);
  }

  private closeTransientGroup(g: WebGroup, opts?: { preserveLastFailure?: boolean }): void {
    if (this.groups.get(g.sessionId) !== g) return;
    this.destroyGroup(g, opts);
    this.pushOff(g.sessionId);
  }

  /** LRU：常驻组数超限销毁最久未用的：实现在 webTabLifecycle.ts。 */
  private evictLru(keepSessionId: string): void {
    evictLruImpl(this.tabLifecycleHost(), keepSessionId);
  }

  /** 会话切换 bump LRU 使用序（Map 尾部 = 最近用）。 */
  touch(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    this.groups.delete(sessionId);
    this.groups.set(sessionId, g);
  }

  // ---------- bounds / 可见性（airspace §3.2） ----------

  /**
   * 主窗当前界面缩放（dock 布局换算用；窗口销毁/异常时按 1 算）。
   *
   * 渲染层 `visibleRectOf()` 交上来的是 `getBoundingClientRect()` 的 **CSS px**，
   * 而 `view.setBounds()` 收的是 **DIP**。两者仅在 zoom=1 时相等：
   * 2026-09-29 实测 zoom=1.5 下同一元素 rect 仍报 400，视觉上却占 600 DIP ——
   * 原样传会让原生 view 偏 50 DIP、窄 200 DIP（网页右侧留白、与宿主元素错位）。
   */
  private mainZoom(): number {
    try {
      if (this.win && !this.win.isDestroyed()) return this.win.webContents.getZoomFactor() || 1;
    } catch { /* 窗口销毁竞态：按 1 算 */ }
    return 1;
  }

  setBounds(sessionId: string, rect: Electron.Rectangle | null): void {
    const g = this.groups.get(sessionId);
    if (!g) {
      log.warn('web.bounds', 'setBounds for unknown session (no view)', { sessionId });
      return;
    }
    if (g.popped) return; // 弹出中：view 挂在 popup 窗口，dock 布局同步不适用
    const tab = this.activeTab(g);
    const r = resolveLiveDockDipRect(this.win, rect, this.mainZoom());
    if (!rect || !r || isTabTainted(tab, this.secretRegistry)) {
      this.clearAndHideDocked(g, true);
      return;
    }
    this.touch(sessionId);
    bumpFreezeSeq(g);
    // 单可见不变量：仅在真正展示某会话时才归零其余会话，避免旧会话迟到的 null 误关新会话；
    // 同时清 dockRect/dockCssRect（保留 lastKnownDockCssRect），防止后台切 tab / 重建 view 时按旧矩形重弹。
    for (const other of this.groups.values()) {
      if (other.sessionId !== sessionId) this.clearAndHideDocked(other);
    }
    // 渲染层给的是 CSS px（getBoundingClientRect），setBounds 要 DIP：在此单点换算
    // （纯函数 cssPxToDip，与弹出窗 chrome 让位同口径）。
    // 同时留一份**原始 CSS 矩形**：缩放变化时渲染层不会重报（zoom 不触发 RO/resize），
    // 只能靠这份原值按新 zoom 重算 —— 存 DIP 再除新 zoom 是错的（旧 zoom 已丢失）。
    g.dockCssRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    g.lastKnownDockCssRect = g.dockCssRect;
    g.dockRect = r;
    g.visible = true;
    if (tab.frozen) {
      g.narrowViewport = r.width < WEB_NARROW_VIEWPORT_PX;
      this.activateTab(sessionId, tab.id);
      this.evictLru(sessionId);
      return;
    }
    applyDockedGroupBounds(this.win, g, tab.view, r, WEB_NARROW_VIEWPORT_PX, () => this.pushState(g));
    this.maybeEmitAgentViewReady(g);
    log.debug('web.bounds', 'setBounds', { sessionId, ...r });
    this.applyViewport(g);
  }

  private clearAndHideDocked(g: WebGroup, logHidden = false): void {
    if (g.popped) return;
    bumpFreezeSeq(g);
    const tab = this.activeTab(g);
    const hidden = clearDockedGroupBounds(
      g,
      tab.view,
      OFF,
      logHidden ? () => log.debug('web.bounds', 'view hidden', { sessionId: g.sessionId }) : undefined,
    );
    if (hidden) this.bridge.reapplyTabAgentViewport(g, tab);
  }

  hideAll(): void {
    for (const g of this.groups.values()) {
      this.clearAndHideDocked(g);
    }
  }

  // ---------- 弹出模式（V1b §3.3）：活动 tab 的 WCV 在主窗 dock 与独立窗口间迁移 ----------

  private popupSaveTimer: ReturnType<typeof setTimeout> | null = null;

  popToggle(sessionId: string, title?: string, root = ''): void {
    const g = this.ensureGroup(sessionId, root);
    const tab = this.activeTab(g);
    if (!isTabActionAllowed(tab, this.secretRegistry)) return;
    if (!g.popped && tab.frozen) this.activateTab(sessionId, tab.id);
    if (g.popped) this.popIn(g);
    else this.popOut(g, title);
  }

  /** 弹出窗置顶 pin（V1.5 §3.3）：状态存 BrowserWindow 实例（isAlwaysOnTop），默认关、
   *  随 popup 关闭即丢、不落 settings。返回切换后的置顶态（无视图/未弹出恒 false）。 */
  popupPin(sessionId: string): boolean {
    const popup = this.groups.get(sessionId)?.popup;
    if (!popup || popup.isDestroyed()) return false;
    const next = !popup.isAlwaysOnTop();
    popup.setAlwaysOnTop(next);
    log.info('web.pop', 'always-on-top toggled', { sessionId, on: next });
    return next;
  }

  /** 把窗口唤回前台：最小化先 restore、隐藏再 show，最后置顶并 focus（兼容异步 WM restore）。 */
  private bringToFront(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const raise = (): void => {
      if (win.isDestroyed()) return;
      if (typeof win.moveTop === 'function') win.moveTop();
      win.focus();
    };
    if (win.isMinimized()) {
      let restoredSync = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer) { clearTimeout(timer); timer = null; }
        win.off('restore', onRestore);
        win.off('closed', cleanup);
      };
      // 真实 OS 窗口管理器（X11/Win32）的 restore 异步完成：同步阶段窗口可能尚未
      // 解除最小化/映射，提前调的 moveTop/focus 易被 WM 吞掉；待 restore 完成再补一拍。
      const onRestore = (): void => {
        cleanup();
        if (!restoredSync) raise();
      };
      win.once('restore', onRestore);
      win.once('closed', cleanup);
      timer = setTimeout(cleanup, 1000);
      timer.unref?.();
      win.restore();
      restoredSync = false;
      if (!win.isVisible()) win.show();
      raise();
      return;
    }
    if (!win.isVisible()) win.show();
    raise();
  }

  /** 弹出态下从主窗发起打开/导航时把独立窗口唤回最前；若独立窗已意外失效则回嵌自愈。 */
  private revealPoppedWindow(g: WebGroup): void {
    if (!g.popped) return;
    if (g.popup && !g.popup.isDestroyed()) {
      this.bringToFront(g.popup);
      log.info('web.pop', 'popup brought to front', { sessionId: g.sessionId });
      return;
    }
    this.popIn(g, true);
  }

  /** 把主窗唤回前台：popup 回嵌 / 下载抽屉 / 发送报错确认框需要用户在主窗操作。 */
  private focusMainWindow(): void {
    if (this.win) this.bringToFront(this.win);
  }

  /** 弹出窗「激活窗口」（V1.5 §3.3）：把独立窗口唤回前台 —— 开窗太多或已被
   *  最小化时，主窗面板给一个确定性的找回入口，不必去任务栏翻。
   *  未弹出静默 no-op；若弹出窗意外失效则同步回嵌自愈。 */
  popupFocus(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (g) this.revealPoppedWindow(g);
  }

  /** 激活主窗并定位到指定会话（popup 顶部会话微胶囊点击）。 */
  focusSession(sessionId: string): void {
    this.focusMainWindow();
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC.sessionActivate, sessionId);
    }
  }

  /** 主题联动（主窗 App 每次 themeSync 都会同步调用）：
   *  已弹出的 BrowserWindow 原生标题栏 overlay + 自绘 chrome 条一起切主题。 */
  syncTheme(mode: ResolvedMode): void {
    for (const g of this.groups.values()) {
      const popup = g.popup;
      if (!popup || popup.isDestroyed()) continue;
      applyWindowTheme(popup, { mode }, POPUP_TABSTRIP_H);
      popup.webContents.send(IPC.webTheme, mode);
    }
    this.annotator.syncThemeToAll(mode);
  }

  /**
   * popup 自绘 chrome 条在**当前缩放下的实际 DIP 高度**。
   *
   * chrome 条高度在 popup.html 里是 CSS px（页签 36 + 工具条 38 = 74），而主进程给
   * WebContentsView 让位用的是 DIP。zoom ≠ 1 时两者不再相等：74 CSS px 在 zoom=1.5 下
   * 实际占 111 DIP（2026-09-29 实测）。故这里按 popup 自己的 zoomFactor 换算，
   * 页面才不会被 chrome 压住（实测压 37 DIP）。
   *
   * zoom 的三条来路（探针 zoom-chrome-check 实证）：
   *  ① 出生时可能继承（Chromium 按 origin 持久化 zoom，profile 里有记录就带上来）；
   *  ② 设置页改缩放会经 setZoomFactor 广播到 getAllWindows()，把已开着的 popup 一起改；
   *  ③ zoom 变化**不发任何事件**（zoom-changed / resize 均不触发），故没有被动重算的
   *     时机，必须由写入方主动调 refitPopups()。
   */
  private popupChromeDip(popup: BrowserWindow): number {
    let zoom = 1;
    try { zoom = popup.webContents.getZoomFactor() || 1; } catch { /* 窗口销毁竞态：按 1 算 */ }
    syncPopupChromeVars(popup, zoom);
    return Math.round((POPUP_CHROME_TOTAL_H + this.bookmarkHost.popupBarExtraCssHeight()) * zoom);
  }

  authContext(): HostAuthContext {
    return {
      getMainWin: () => this.win,
      getGroup: (id) => this.groups.get(id),
      listGroups: () => this.groups.values(),
    };
  }

  setPopupLayoutInsets(sessionId: string, insets: PopupLayoutInsets): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    g.popupLayoutInsets = insets;
    if (g.popped && g.popup && !g.popup.isDestroyed()) this.fitPopup(g);
  }

  /** popup 内 view 铺满 chrome 以下区域（自绘 chrome 条 = 页签 + 工具条 + 停靠槽让位）。 */
  private fitPopup(g: WebGroup): void {
    const popup = g.popup;
    const view = viewIfTabNotTainted(this.activeTab(g), this.secretRegistry);
    if (!isLiveReadyPopup(popup) || !view) return;
    const b = popup.getContentBounds();
    const chrome = this.popupChromeDip(popup);
    if (hasActivePopupInsets(g.popupLayoutInsets)) {
      view.setBounds(resolvePopupLayout({
        contentWidthDip: b.width,
        contentHeightDip: b.height,
        zoom: safePopupZoom(popup),
        baseChromeCssH: POPUP_CHROME_TOTAL_H + this.bookmarkHost.popupBarExtraCssHeight(),
        insets: g.popupLayoutInsets,
      }).viewBounds);
    } else {
      view.setBounds(popupViewBounds(b, chrome));
    }
    this.applyViewport(g);
    this.maybeEmitAgentViewReady(g);
    sendPopupZoomOnReady(popup, (p, pl) => sendToRenderer(p, IPC.webZoom, pl, { mode: 'coalesce-latest' }));
  }

  /** 权限/停靠浮层 Agent 可见阻断标记（不改变 WCV 可视几何，保持零白屏）。 */
  private setPopupOverlay(g: WebGroup, open: boolean, reason: 'permission' | 'bookmarks' = 'permission'): void {
    const nextOpen = applyPopupOverlayReason(g, reason, open);
    if (g.popupOverlayOpen === nextOpen) return;
    g.popupOverlayOpen = nextOpen;
    this.agentTargetsNotify?.();
  }

  /**
   * 界面缩放变化后让所有已挂载的网页 view 按新 zoom 重新让位。
   *
   * 两条路径都要管（都是 CSS px / DIP 口径分叉的受害者）：
   *  - **弹出窗**：chrome 条 74 CSS px，view 从 74×zoom DIP 处开始铺；
   *  - **dock 内嵌**：渲染层上报的是 CSS px，而渲染层此刻**不会**重报
   *    （zoom 变化不触发 ResizeObserver / resize，面板矩形也没动），
   *    故必须在这里按缓存的 CSS 矩形重算 —— 否则内嵌网页会一直停在旧 zoom 的摆位上。
   *
   * 由 windowState 的缩放落地回调（index.ts 注入）在三条写入路径后统一调用。
   */
  refitPopups(): void {
    for (const g of this.groups.values()) {
      if (g.popped) {
        if (g.popup && !g.popup.isDestroyed()) this.fitPopup(g);
        continue;
      }
      // dock 内嵌：用**原始 CSS 矩形**经 resolveValidDockDipRect 单源按新 zoom 重算（渲染层不会重报）
      const view = this.activeTab(g).view;
      if (!view || !g.visible || !g.dockCssRect) continue;
      const next = resolveLiveDockDipRect(this.win, g.dockCssRect, this.mainZoom());
      if (!next) {
        this.clearAndHideDocked(g, true);
        continue;
      }
      applyDockedGroupBounds(this.win, g, view, next, WEB_NARROW_VIEWPORT_PX, () => this.pushState(g));
      this.applyViewport(g);
    }
  }

  syncPopupChromeSettings(): void {
    const mode = resolveMode(this.settings.get().themeMode);
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    for (const group of this.groups.values()) {
      const popup = group.popup;
      if (!popup || popup.isDestroyed()) continue;
      applyWindowTheme(popup, { mode }, POPUP_TABSTRIP_H);
      popup.webContents.send(IPC.webTheme, mode);
      popup.webContents.send(IPC.webChromeLocale, lang);
    }
  }

  freezeFrame(sessionId: string): Promise<string | null> {
    return captureFreezeFrameAndHide({
      group: this.groups.get(sessionId),
      win: this.win,
      activeTab: (g) => this.activeTab(g),
      hideView: () => this.setBounds(sessionId, null),
      secretRegistry: this.secretRegistry,
    });
  }

  private popOut(g: WebGroup, title?: string): void {
    const tab = this.activeTab(g);
    if (g.popped || !isTabViewOpAllowed(tab, this.secretRegistry) || !this.win || this.win.isDestroyed()) return;
    const view = tab.view;
    bumpFreezeSeq(g);
    // 新弹出的窗口不得继承上一次弹出期间的权限浮层隐藏态与停靠让位。
    g.popupOverlayReasons?.clear();
    g.popupOverlayOpen = false;
    g.popupLayoutInsets = undefined;
    // 位置记忆 + 落位（§3.3）：返回矩形恒满足「顶部页签条可抓 + 尺寸落进工作区」——
    // 页签条是 titleBarStyle:'hidden' 下唯一的拖拽手柄，顶边出屏 = 窗口再也挪不动
    // （2026-09-17 实测：保存位置 y 为负时旧校验判「可见」原样复用，顶部悬空）；
    // 尺寸不夹则在小工作区上弹出比屏幕还大的窗，看着像全屏且右侧工具钮点不到
    // （2026-09-29 实测，见 popupPlacement 文件头）。avoid 传入同屏既存弹出窗：
    // popupBounds 是全局单值，不避让会让第二个弹出窗 1:1 盖住第一个。
    const placed = resolvePopupBounds(this.cfg().popupBounds, this.displaySnapshot(), this.existingPopupRects());
    // 会话标题（渲染层随 popOut 传入的 meta.title）先落到组上：建窗初值与
    // page-title-updated 拦截共用 popupTitle 单一实现拼 OS 层标题。
    const sessionTitle = title?.trim() || '';
    g.sessionTitle = sessionTitle;
    // chrome 工具条页参数：语言/主题取设置快照（chrome 页内置小字典，不走渲染层 i18n）
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    const mode = resolveMode(this.settings.get().themeMode);
    const chrome = chromeFor({ mode });
    const popup = new BrowserWindow({
      ...placed,
      minWidth: POPUP_MIN_WINDOW_DIP.width,
      minHeight: POPUP_MIN_WINDOW_DIP.height,
      autoHideMenuBar: true,
      backgroundColor: chrome.bg,
      icon: appIconPath(),
      // 与主窗一致：隐藏系统标题栏，右上角原生窗口控制按钮区背景全透明交给页面
      // （顶部 36px 自绘页签条已按 env(titlebar-area-x/width) 双侧让位并自绘同色底）。
      // Linux 不用 WCO（三键由渲染层自绘，见 usesNativeWindowControls，契约 144）。
      // macOS 走原生红绿灯，也不用 WCO titleBarOverlay（usesWcoOverlay 仅 win32 返回 true）。
      titleBarStyle: 'hidden',
      ...(usesWcoOverlay()
        ? { titleBarOverlay: { color: WCO_OVERLAY_COLOR, symbolColor: chrome.symbol, height: POPUP_TABSTRIP_H } }
        : {}),
      ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 14, y: 11 } } : {}),
      title: this.popupTitle(g, tab),
      show: false,
      webPreferences: {
        // 与主窗同款 preload / 隔离配置：chrome 页直接用 window.cyberslots.* 既有 API
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        // 首帧主题与缩放：preload 会在页面脚本前挂 <html data-theme> 与 `--cs-zoom`，
        // 避免 popup.html 默认深色占位与 macOS 红绿灯安全区跳帧。
        zoomFactor: clampZoom(this.settings.get().zoomFactor),
        additionalArguments: [`--cs-theme=${mode}`, `--cs-zoom=${clampZoom(this.settings.get().zoomFactor)}`],
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try { popup.setIcon(appIconPath()); } catch { /* noop */ }
    applyZoom(popup, this.settings);
    attachZoomShortcuts(popup, this.settings);
    applyWindowTheme(popup, { mode }, POPUP_TABSTRIP_H);
    attachWindowChromeState(popup);
    attachPopupNavigationGuards(popup, {
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      popupHtmlPath: join(import.meta.dirname, '../renderer/popup.html'),
      openExternal: (u) => { void shell.openExternal(u); },
    });
    // 标题钉住：popup.html 自带静态 <title>CyberSlots Browser</title>，chrome 页一提交
    // 就会经 page-title-updated 把窗口标题（任务栏 / Alt+Tab / 窗口列表）覆盖成那句
    // 通用串 —— 两个弹出窗在任务栏完全同名，分不清哪个是哪个对话。
    // 这里拦下事件并恒定回写 popupTitle（对话标题在首位），让 OS 层与页签条最左的
    // 会话胶囊同源；此后活动页面换标题由 pushState → syncPopupTitle 继续跟随。
    popup.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      this.syncPopupTitle(g);
    });
    detachChildView(this.win, view);
    // P19/P20 实证：view 挂进「自身页面未提交」的 popup，chrome 页提交重建合成器表面时
    // 有概率连带 view 不再出新帧（弹窗全黑）。故先摘出待命，等 chrome 页 did-finish-load
    // 后再挂入 + show；800ms 兜底直接挂（宁可冒黑屏险也不永隐）。
    let fitTimer: ReturnType<typeof setTimeout> | null = null;
    const clearFitTimer = (): void => {
      untrackPopupTimer(popup, fitTimer);
      fitTimer = null;
    };
    const fit = (): void => this.fitPopup(g);
    // X11 WM 异步最大化/还原时，resize 事件瞬间 getContentBounds() 可能仍滞后在旧尺寸，
    // 约 10ms 后才落定且不再补发 resize，故补一拍短延时收口。
    const scheduleFit = (): void => {
      if (!isLivePopup(popup)) return;
      fit();
      clearFitTimer();
      fitTimer = setTimeout(() => {
        fitTimer = null;
        if (g.popped && g.popup === popup && isLivePopup(popup)) fit();
      }, 50);
      trackPopupTimer(popup, fitTimer);
    };
    g.popped = true;
    g.popup = popup;
    markPopupPending(popup);
    g.dockRect = null;
    g.dockCssRect = null;
    g.visible = false;
    const query: Record<string, string> = {
      sessionId: g.sessionId,
      lang,
      theme: mode,
      ...(sessionTitle ? { sessionTitle } : {}),
    };
    if (process.env.ELECTRON_RENDERER_URL) {
      void popup.loadURL(`${process.env.ELECTRON_RENDERER_URL}/popup.html?${new URLSearchParams(query).toString()}`);
    } else {
      void popup.loadFile(join(import.meta.dirname, '../renderer/popup.html'), { query });
    }
    let attached = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const attachAndShow = (fromFallback: boolean): void => {
      if (attached || popup.isDestroyed() || !g.popped || g.popup !== popup) return;
      attached = attachPopupActiveViewOnReady(
        popup,
        viewIfTabNotTainted(this.activeTab(g), this.secretRegistry),
        attachChildView,
        fit,
        { isFallback: fromFallback, onFailed: () => this.popIn(g) },
      );
      if (attached) {
        untrackPopupTimer(popup, fallbackTimer);
        fallbackTimer = null;
        showAndMaximizePopup(popup);
      }
    };
    const onFirstLoad = (): void => attachAndShow(false);
    popup.webContents.once('did-finish-load', onFirstLoad);
    addPopupCleanup(popup, () => popup.webContents.removeListener('did-finish-load', onFirstLoad));
    popup.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      clearFitTimer();
      g.popupLayoutInsets = undefined;
      this.setPopupOverlay(g, false, 'bookmarks');
      if (attached && g.popped && g.popup === popup && isLivePopup(popup)) fit();
    });
    popup.webContents.on('did-finish-load', () => {
      applyZoom(popup, this.settings);
      syncPopupChromeOnLoad(popup, clampZoom(this.settings.get().zoomFactor));
      this.syncPopupChromeSettings();
      this.syncPopupOverlaysOnReady(g, popup);
      sendPopupZoomOnReady(popup, (p, pl) => sendToRenderer(p, IPC.webZoom, pl, { mode: 'coalesce-latest' }));
    });
    attachPopupFullscreenSync(popup);
    fallbackTimer = setTimeout(() => {
      attachAndShow(true);
      this.syncPopupOverlaysOnReady(g, popup);
    }, 800);
    trackPopupTimer(popup, fallbackTimer);
    popup.on('resize', () => { scheduleFit(); this.savePopupBounds(popup); });
    popup.on('maximize', scheduleFit);
    popup.on('unmaximize', scheduleFit);
    popup.on('minimize', () => { clearFitTimer(); this.applyViewport(g); this.agentTargetsNotify?.(); });
    popup.on('restore', () => { scheduleFit(); this.applyViewport(g); this.agentTargetsNotify?.(); });
    popup.on('move', () => this.savePopupBounds(popup));
    // 用户点 X 关 popup = 回嵌 dock（不销毁页面）；destroy() 不触发 close（destroyGroup 路径）
    popup.on('close', () => { cleanupPopupLifecycle(popup); this.popIn(g, true); });
    popup.on('closed', () => { cleanupPopupLifecycle(popup); if (g.popup === popup) g.popup = null; });
    this.pushState(g);
    log.info('web.pop', 'popped out', { sessionId: g.sessionId });
  }

  /** 回嵌：view 迁回主窗归零待命，渲染层占位 div 复位后重新上报 bounds（closing=true = 由 popup 的 close 事件触发，窗口自身正在关闭无需再毁）。 */
  private popIn(g: WebGroup, closing = false): void {
    if (!g.popped) return;
    const popup = g.popup;
    cleanupPopupLifecycle(popup);
    this.relay.cancelSession(g.sessionId);
    // 权限确认仍挂在弹出窗上时回嵌：先按拒绝兑现（否则请求会一直挂到 60s
    // 超时，模态也随 popup 一起消失）。
    if (this.permPending?.g === g) this.settlePermPending(null, 'deny');
    const tab = this.activeTab(g);
    const view = tab.view;
    g.popped = false;
    g.popup = null;
    // 回嵌后不再有 popup chrome 上的权限浮层；防止下次弹出继承陈旧隐藏态。
    g.popupOverlayReasons?.clear();
    g.popupOverlayOpen = false;
    g.popupLayoutInsets = undefined;
    g.dockRect = null;
    g.dockCssRect = null;
    popInViews(popup, this.win, g.tabs, view, OFF);
    g.visible = false;
    this.bridge.reapplyTabAgentViewport(g, tab);
    if (popup && !popup.isDestroyed() && !closing) popup.destroy();
    // 先把待决密码保存请求迁回主窗（store 再同步给主窗），再 pushState，保证 onWebEvent
    // 同步读取 hasPendingPw 时能立即切回 'web' 面板展示 WebPasswordSaveDialog。
    this.passwords.migrateSession(g.sessionId);
    this.pushState(g);
    this.focusMainWindow();
    log.info('web.pop', 'docked back', { sessionId: g.sessionId });
  }

  /** 位置记忆：拖拽/缩放后 600ms 防抖落盘（§3.3 settings.browser.popupBounds；最大化/全屏/最小化不覆盖正常态）。 */
  private savePopupBounds(popup: BrowserWindow): void {
    if (this.popupSaveTimer) clearTimeout(this.popupSaveTimer);
    this.popupSaveTimer = setTimeout(() => {
      this.popupSaveTimer = null;
      if (popup.isDestroyed() || popup.isMinimized() || popup.isMaximized() || popup.isFullScreen()) return;
      this.settings.set({ browser: { ...this.cfg(), popupBounds: popup.getNormalBounds() } });
    }, 600);
    this.popupSaveTimer.unref?.();
  }

  // ---------- 视口档位（§8.3；组级设置，作用于活动 tab 的 view） ----------

  setViewport(sessionId: string, preset: WebViewportPreset): void {
    const g = this.groups.get(sessionId);
    if (!g) {
      this.pendingViewports.set(sessionId, preset);
      this.pushOff(sessionId);
      return;
    }
    g.viewportPreset = preset;
    this.pushState(g);
    this.applyViewport(g);
  }

  private applyViewport(g: WebGroup): void {
    const tab = this.activeTab(g);
    const view = tab?.view;
    if (!view) return;
    // 原生崩溃红线（P13 实证，Electron 33 / Windows）：页面从未提交过文档时
    // enable/disableDeviceEmulation 直接崩主进程。首载前跳过，did-stop-loading 补应用。
    if (!view.webContents.getURL()) return;
    if (this.bridge.hasPinnedViewport(tab)) {
      this.bridge.reapplyTabAgentViewport(g, tab);
      return;
    }
    if (tab.owner === 'agent' && !this.bridge.isTabVisible(g, tab)) {
      this.bridge.reapplyTabAgentViewport(g, tab);
      return;
    }
    const spec = WEB_VIEWPORT_PRESETS.find((p) => p.id === g.viewportPreset);
    if (!spec) {
      this.bridge.clearForegroundAgentOverride(tab);
      return;
    }
    const b = view.getBounds();
    if (b.width === 0 || b.height === 0) return; // 隐藏时不设，等下次 setBounds
    view.webContents.enableDeviceEmulation({
      screenPosition: spec.mobile ? 'mobile' : 'desktop',
      screenSize: { width: spec.width, height: spec.height },
      viewSize: { width: Math.min(b.width, spec.width), height: Math.min(b.height, spec.height) },
      deviceScaleFactor: spec.deviceScaleFactor,
      viewPosition: { x: 0, y: 0 },
      scale: 1,
    });
  }

  /** 当前生效的视口 DIP 尺寸（Agent 钉死视口与固定预设模拟均按对应模拟尺寸返回，避免裁图错位）。 */
  private effectiveViewportSize(g: WebGroup, tab: WebTab): { width: number; height: number } | null {
    const view = tab.view;
    if (!view) return null;
    const b = view.getBounds();
    if (b.width <= 0 || b.height <= 0) return null;
    if (this.bridge.hasPinnedViewport(tab) && tab.agentViewport) {
      return { width: tab.agentViewport.width, height: tab.agentViewport.height };
    }
    const spec = WEB_VIEWPORT_PRESETS.find((p) => p.id === g.viewportPreset);
    if (!spec) return { width: b.width, height: b.height };
    return { width: Math.min(b.width, spec.width), height: Math.min(b.height, spec.height) };
  }

  // ---------- DevTools / 查找 ----------

  /** 页内查找（Ctrl+F）：view 聚焦时由主进程 before-input-event 拦下后调用。 */
  findInPage(sessionId: string, text: string, findNext = false): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    const wc = isTabViewOpAllowed(tab, this.secretRegistry) ? tab.view?.webContents : undefined;
    if (!wc) return;
    if (!text.trim()) {
      wc.stopFindInPage('clearSelection');
      return;
    }
    wc.findInPage(text, { forward: true, findNext });
  }

  stopFind(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    this.activeTab(g).view?.webContents.stopFindInPage('clearSelection');
  }

  toggleDevtools(sessionId: string, root = ''): void {
    const g = this.ensureGroup(sessionId, root);
    const tab = this.activeTab(g);
    const wc = isTabViewOpAllowed(tab, this.secretRegistry) ? tab.view?.webContents : undefined;
    if (!wc) return;
    if (wc.isDevToolsOpened()) { wc.closeDevTools(); tab.devtoolsOpen = false; }
    else {
      wc.openDevTools({ mode: this.cfg().devtoolsMode });
      tab.devtoolsOpen = true;
    }
    this.pushState(g);
  }

  /** Chrome 式 DevTools 位置选择：底部 / 右侧 / 独立窗口。
   *  模式写回 settings（后续打开沿用），若当前已打开则关掉按新模式重开。 */
  setDevtoolsMode(sessionId: string, mode: WebBrowserSettings['devtoolsMode']): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    if (mode !== 'detach' && mode !== 'bottom' && mode !== 'right') return;
    if (this.cfg().devtoolsMode !== mode) {
      this.settings.set({ browser: { ...this.cfg(), devtoolsMode: mode } });
    }
    const tab = this.activeTab(g);
    const wc = isTabViewOpAllowed(tab, this.secretRegistry) ? tab.view?.webContents : undefined;
    if (wc?.isDevToolsOpened()) {
      wc.closeDevTools();
      wc.openDevTools({ mode });
      tab.devtoolsOpen = true;
    }
    this.pushState(g);
  }

  /** 弹出窗工具条「DevTools 位置」按钮：原生 Menu.popup，避免被 WCV airspace 盖住。 */
  devtoolsModeMenu(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const modes: WebBrowserSettings['devtoolsMode'][] = ['bottom', 'right', 'detach'];
    const menu = Menu.buildFromTemplate(modes.map((mode) => ({
      label: mode === 'bottom' ? L('底部停靠', 'Dock to bottom') : mode === 'right' ? L('右侧停靠', 'Dock to right') : L('独立窗口', 'Detached window'),
      type: 'radio' as const,
      checked: this.cfg().devtoolsMode === mode,
      click: () => this.setDevtoolsMode(sessionId, mode),
    })));
    menu.popup({ window: g.popup && !g.popup.isDestroyed() ? g.popup : this.win ?? undefined });
  }

  /**
   * 页面右键菜单（契约 415）：条目分流在纯函数 buildWebContextMenuEntries，
   * 这里只做 params 快照拍平 + Menu.popup（宿主窗口跟随 view 当前宿主：
   * 嵌入 = 主窗，弹出 = popup）。
   */
  private showWebContextMenu(g: WebGroup, tab: WebTab, wc: WebContents, params: ContextMenuParams): void {
    if (isTabIsolatedOrTainted(tab, this.secretRegistry)) return;
    const entries = buildWebContextMenuEntries({
      linkURL: params.linkURL,
      mediaType: params.mediaType === 'image' || params.mediaType === 'audio' || params.mediaType === 'video'
        ? params.mediaType
        : null,
      srcURL: params.srcURL,
      // 图片是否真有内容：404 / 懒加载未取到 / 被 CSP 拦掉的 <img> 也是 'image'
      // 且 srcURL 非空，copyImageAt 那时取不到位图、会静默失败（契约 415 复核）。
      hasImageContents: params.hasImageContents,
      isEditable: params.isEditable,
      hasSelection: params.selectionText.trim().length > 0,
      editFlags: {
        canUndo: params.editFlags.canUndo,
        canRedo: params.editFlags.canRedo,
        canCut: params.editFlags.canCut,
        canCopy: params.editFlags.canCopy,
        canPaste: params.editFlags.canPaste,
        canSelectAll: params.editFlags.canSelectAll,
      },
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      // 页签满时「在新页签打开」置灰：newTab 超限只记 warn 返回 null，常亮即纯空转
      // （与页签栏「+」的 disabled 同口径）。
      canOpenInTab: g.tabs.length < this.tabLimit(),
    });
    const menu = Menu.buildFromTemplate(entries.map((entry) =>
      entry === 'separator'
        ? { type: 'separator' as const }
        : {
            label: L(entry.zh, entry.en),
            enabled: entry.enabled,
            click: () => this.runWebContextMenuAction(g, tab, wc, params, entry.action),
          },
    ));
    // 只记形态摘要：linkURL/srcURL/selectionText 可能携带 SSO token 或隐私正文，绝不进日志。
    log.debug('web.ctxmenu', 'popup', { sessionId: g.sessionId, tabId: tab.id, items: entries.length });
    menu.popup({ window: g.popup && !g.popup.isDestroyed() ? g.popup : this.win ?? undefined });
  }

  /** 右键菜单动作执行入口：动作 → 目标方法 + 实参的唯一真源在
   *  webContextMenu.executeWebContextMenuAction；这里只保留宿主存活守卫，并把
   *  宿主副作用接成 effects。编辑类走显式 webContents 方法（不用 Menu role ——
   *  主窗 / 嵌入 view / 弹出窗多 webContents 并存，role 按焦点派发有歧义）。 */
  private runWebContextMenuAction(g: WebGroup, tab: WebTab, wc: WebContents, params: ContextMenuParams, action: WebContextMenuAction): void {
    // 菜单是异步弹出的（Menu.popup 立即返回，click 与 wc 生命周期无关）：弹出期间
    // tab 可能被销毁 / 冻结后重建 / 组被注销（远端归档 → syncSessions → destroyGroup）。
    // 不校验就会对已销毁的 webContents 调方法（抛 Object has been destroyed，被
    // uncaughtException 吞成一条日志 = 用户侧「点了没反应」），或在已注销的组上
    // newTab 建出无人挂载、永不回收的孤儿 view。只判 wc.isDestroyed() 不够：
    // 组已注销时 wc 往往还活着，故必须同时比对注册表与 tab 当前 view。
    if (wc.isDestroyed() || this.groups.get(g.sessionId) !== g || !g.tabs.includes(tab) || isTabTainted(tab, this.secretRegistry)) return;
    if (tab.view?.webContents !== wc) return;
    executeWebContextMenuAction(action, wc, params, {
      openNewTab: (url) => { this.newTab(g, url); },
      openExternal: (url) => { void shell.openExternal(url); },
      writeClipboard: (text) => { void clipboard.writeText(text); },
      devtoolsMode: () => this.cfg().devtoolsMode,
      markDevtoolsOpen: () => { tab.devtoolsOpen = true; this.pushState(g); },
      logOpenExternal: () => { log.info('web.ctxmenu', 'open link external', { sessionId: g.sessionId, tabId: tab.id }); },
    });
  }

  // ---------- 证书 / 数据清理 ----------

  /** 当前调用方 agent tab 的证书错误（origin 精确匹配，含非默认端口）。 */
  agentCertificateError(sessionId: string, origin: string, identity: AgentTabIdentity): AgentCertificateError | undefined {
    return this.agentCertTrust.errorFor(this.groups.get(this.bridge.resolveGroupSessionId(sessionId)), sessionId, origin, identity);
  }

  /** 当前调用方 agent tab 或本会话是否已信任该精确 origin + 指纹。 */
  agentIsCertificateTrusted(sessionId: string, origin: string, fingerprint: string, identity?: AgentTabIdentity): boolean {
    return this.agentCertTrust.isTrustedForCaller(
      this.groups.get(this.bridge.resolveGroupSessionId(sessionId)),
      sessionId,
      origin,
      fingerprint,
      identity,
    );
  }

  /** 审批后登记当前 agent tab（及可选会话级）的临时证书信任；不得写全局 trustedCerts。 */
  agentTrustCertificate(
    sessionId: string,
    origin: string,
    fingerprint: string,
    identity: AgentTabIdentity,
    opts?: { sessionScope?: boolean },
  ) {
    return this.agentCertTrust.trust(
      this.groups.get(this.bridge.resolveGroupSessionId(sessionId)),
      sessionId,
      origin,
      fingerprint,
      identity,
      opts,
    );
  }

  /** 清理某会话的纯内存会话级临时证书信任。 */
  agentClearSessionCertificates(sessionId: string): void {
    this.agentCertTrust.clearSession(sessionId);
  }

  /** 清空全部会话级临时证书信任（BrowserService.stop 等全局关停对齐用）。 */
  agentClearAllSessionCertificates(): void {
    this.agentCertTrust.clearAll();
  }

  /** 当前会话所属内置浏览器组的证书生命周期令牌（组销毁/重建/全局清零即变化，用于作废在途 new_page 证书审批）。 */
  agentCertGroupToken(sessionId: string): string {
    const gid = this.bridge.resolveGroupSessionId(sessionId);
    return this.agentCertTrust.groupStateToken(gid, this.groups.get(gid));
  }

  /** 「信任此站点」：当前 certError 的 host+fingerprint 写入白名单并硬重载（隔离/tainted 页签出生即硬拒写全局信任库）。 */
  trustCert(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    const cert = trustableCertOfTab(tab, this.secretRegistry);
    if (!cert) return;
    const list = [...(this.cfg().trustedCerts ?? []), cert];
    this.settings.set({ browser: { ...this.cfg(), trustedCerts: list } });
    tab.certError = undefined;
    tab.status = 'loading';
    this.pushState(g);
    tab.view?.webContents.reloadIgnoringCache();
  }

  async clearData(sessionId: string, keepCookies: boolean, rootFallback: string): Promise<void> {
    const g = this.groups.get(sessionId);
    await clearPartitionData(this.sessionFor(g ? g.partition : this.partitionFor(sessionId, rootFallback)), keepCookies);
  }

  /** 设置页「清理全部」（V1.5 §9）：现存视图的 partition + 渲染层按会话列表上送的
   *  roots/sessionIds 复原出的 partition 全清（两种 scope 命名都覆盖；磁盘上从未
   *  落盘的分区跳过——fromPartition 不会为空会话建目录，不制造垃圾目录）。 */
  async clearAllData(roots: string[], sessionIds: string[], keepCookies: boolean): Promise<void> {
    await clearAllPartitionsData({
      groups: this.groups.values(),
      roots,
      sessionIds,
      keepCookies,
      getSession: (partition) => this.sessionFor(partition),
    });
  }

  // ---------- 会话清单对账（§4：删除/归档/root 变更即整组销毁） ----------

  syncSessions(alive: WebSessionInfo[]): void {
    const map = new Map(alive.map((s) => [s.id, s]));
    for (const [id, g] of [...this.groups]) {
      const meta = map.get(id);
      if (!meta || meta.archived || meta.root !== g.root) {
        this.tabRestore.removeGroup(id);
        this.pendingViewports.delete(id);
        this.destroyGroup(g);
        this.pushOff(id);
      }
    }
    for (const id of [...this.pendingViewports.keys()]) {
      const meta = map.get(id);
      if (!meta || meta.archived) this.pendingViewports.delete(id);
    }
    const existing = new Set(this.groups.keys());
    this.hydrateRestoredGroups(alive, existing);
    if (this.rendererNeedsSync) {
      this.rendererNeedsSync = false;
      for (const [id, g] of this.groups) {
        if (existing.has(id)) this.pushState(g);
      }
    }
  }

  private hydrateRestoredGroups(alive: WebSessionInfo[], existing: ReadonlySet<string>): void {
    const list = this.tabRestore.pendingForSync(alive, this.cfg().restoreTabs !== false, this.tabLimit(), existing);
    if (list.length === 0) return;
    const rules = this.cfg().ownershipRules;
    const defaultViewport = this.cfg().viewportDefault;
    this.restoringGroups = true;
    try {
      for (const saved of list) {
        const g = buildRestoredGroup({
          saved,
          partition: this.partitionFor(saved.sessionId, saved.root),
          epoch: ++this.groupSeq,
          defaultViewport,
          ownershipRules: rules,
        });
        if (!g) continue;
        this.groups.set(g.sessionId, g);
        this.pushState(g);
      }
    } finally {
      this.restoringGroups = false;
    }
  }

  urlPool(root: string): { url: string; lastSeen: number }[] {
    return poolListUrls(root);
  }

  urlRemove(root: string, url: string): { url: string; lastSeen: number }[] {
    return poolRemoveUrl(root, url);
  }

  // ---------- Chrome 数据导入 / 内置浏览器书签（V1 极简书签条） ----------

  chromeProfiles(): WebChromeProfile[] {
    return listChromeProfiles();
  }

  async importChrome(req: WebChromeImportRequest): Promise<WebChromeImportResult> {
    const res = await importChromeData(req);
    if (res.bookmarksImported > 0 || res.bookmarksChanged) this.bookmarkHost.broadcastSnapshot();
    return res;
  }

  chromeHistory(): WebChromeHistoryEntry[] {
    return listChromeHistory();
  }

  chromeHistoryRemove(url: string): WebChromeHistoryEntry[] {
    return removeChromeHistory(url);
  }

  bookmarks(): WebBookmark[] {
    return this.bookmarkHost.listLegacy();
  }

  bookmarkAdd(url: string, title: string): WebBookmark[] {
    return this.bookmarkHost.addLegacy(url, title);
  }

  bookmarkRemove(id: string): WebBookmark[] {
    return this.bookmarkHost.removeLegacy(id);
  }

  bookmarkSnapshot(): WebBookmarkSnapshot {
    return this.bookmarkHost.snapshot();
  }

  bookmarkCreate(input: WebBookmarkCreateInput): WebBookmarkMutationResult {
    return this.bookmarkHost.create(input);
  }

  bookmarkUpdate(input: WebBookmarkUpdateInput): WebBookmarkMutationResult {
    return this.bookmarkHost.update(input);
  }

  bookmarkDelete(id: string): WebBookmarkMutationResult {
    return this.bookmarkHost.remove(id);
  }

  bookmarkFolderCreate(input: WebBookmarkFolderCreateInput): WebBookmarkMutationResult {
    return this.bookmarkHost.createFolder(input);
  }

  bookmarkFolderUpdate(input: WebBookmarkFolderUpdateInput): WebBookmarkMutationResult {
    return this.bookmarkHost.updateFolder(input);
  }

  bookmarkFolderDelete(id: string): WebBookmarkMutationResult {
    return this.bookmarkHost.removeFolder(id);
  }

  bookmarkMove(input: WebBookmarkMoveInput): WebBookmarkMutationResult {
    return this.bookmarkHost.move(input);
  }

  bookmarkSetBarVisible(visible: boolean): WebBookmarkSnapshot {
    return this.bookmarkHost.setBarVisible(visible);
  }

  bookmarkOpenAll(sessionId: string, folderId: string, root = ''): { opened: number; total: number } {
    return this.bookmarkHost.openAll(sessionId, folderId, root);
  }

  bookmarkExportHtml(parent?: BrowserWindow | null): Promise<WebBookmarkHtmlExportResult> {
    return this.bookmarkHost.exportHtml(parent);
  }

  bookmarkImportHtml(parent?: BrowserWindow | null): Promise<WebBookmarkHtmlImportResult> {
    return this.bookmarkHost.importHtml(parent);
  }

  popupOverlay(sessionId: string, open: boolean): void {
    this.bookmarkHost.setOverlay(sessionId, open);
  }

  popupBookmarkMenu(req: WebPopupBookmarkMenuRequest): void {
    this.bookmarkHost.popupMenu(req);
  }

  urlProbe(url: string): Promise<boolean> {
    return probeAllowedUrl(url, (u, init) => net.fetch(u, init));
  }

  /** 一键反馈报错：活动 tab（或指定 epoch+tabId）页面上下文 + console/网络错误缓冲快照（渲染层组装消息）。 */
  errorReport(sessionId: string, tabId?: string, epoch?: number): WebErrorReport | null {
    const g = this.groups.get(sessionId);
    if (!g) return null;
    const tab = resolveTargetRecordTab(g.tabs, this.activeTab(g), tabId, g.epoch, epoch);
    if (!isTabViewOpAllowed(tab, this.secretRegistry)) return null;
    const b = tab!.view!.getBounds();
    return {
      url: tab!.url,
      title: tab!.title,
      ownership: tab!.ownership,
      viewport: { width: b.width, height: b.height },
      consoleErrors: currentDocumentErrorTexts(tab!.consoleErrorEntries, tab!.consoleErrors, tab!.debugDocumentSeq),
      netErrors: currentDocumentErrorTexts(tab!.netErrorEntries, tab!.netErrors, tab!.debugDocumentSeq),
    };
  }

  // ---------- 批注（§5） ----------

  /** 采集/批注 debugger 就绪闸门（阶段序列在 captureDebugger 叶子，§5.6）：
   *  就绪 = debugger 仍 attached && isCaptureReady 四真（只看 isAttached 会永久残废）；
   *  frame 失败下次续跑。单飞/等待/超时换代语义全在 `ensureCaptureInit`（多等待者共享一代，
   *  契约见该函数）；isReady/start/invalidate 的组装在 `createCaptureInitDriver`（可直测）。 */
  private async ensureDebugger(g: WebGroup, tab: WebTab): Promise<Electron.Debugger> {
    const driver = createCaptureInitDriver(tab, {
      flags: () => this.captureFlags(tab),
      init: (epoch) => this.initDebugger(g, tab, epoch),
      debugger: () => tab.dbg ?? tab.view?.webContents.debugger ?? null,
      extraReady: () => isTabGuardReadyForCapture(tab),
      onInvalidated: () => this.agentTargetsNotify?.(),
    });
    await ensureCaptureInit(tab, driver);
    const dbg = tab.dbg;
    if (!driver.isReady() || !dbg) throw new Error(L('debugger 未就绪', 'Debugger is not ready'));
    return dbg;
  }

  /** CaptureFlags 视图（读时从 tab 派生 = 无第二份状态）。 */
  private captureFlags(tab: WebTab): CaptureFlags {
    return captureFlagsOf(tab);
  }

  /** 跑阶段序列（调用方已做单飞与早退判定）。派生/回写走 captureDebugger 的
   *  共享 seam `initCaptureForTab`（测试与生产同一函数，禁止手工复刻）。 */
  private async initDebugger(g: WebGroup, tab: WebTab, epoch: number): Promise<void> {
    const view = tab.view;
    if (!view) throw new Error('tab view destroyed');
    const dbg = view.webContents.debugger;
    await initCaptureForTab(dbg, tab, {
      bindEvents: (d) => {
        const real = d as Electron.Debugger;
        tab.dbg = real;
        this.bindDebuggerEvents(g, tab, real);
      },
      onFrameReady: (mainFrameId) => {
        // getFrameTree 期间可能已被 detach/换 debugger（DevTools 抢占/renderer 崩溃）
        // 或已被新代 init 取代：旧钩子不得把已作废的目标重新暴露。
        if (tab.dbg !== dbg || tab.captureEpoch !== epoch) return;
        // 立刻落 tab：桥的 diff 下一拍就读 tab 字段，晚一拍目标要等下一次 pushState。
        Object.assign(tab, { mainFrameId, frameReady: true });
        if (isTabGuardReadyForCapture(tab)) this.agentTargetsNotify?.();
      },
      onStageError: (stage, err) => log.warn('web.debug', 'capture stage failed', { sessionId: g.sessionId, tabId: tab.id, stage }, err),
      stageTimeoutMs: CAPTURE_STAGE_TIMEOUT_MS,
      // 总预算 ≥ 串行阶段预算和（CAPTURE_INIT_TOTAL_MS 的构造保证），每条命令再取
      // min(阶段上限, 剩余总预算)：慢成功不再被 12s 总预算整代判死。
      totalTimeoutMs: CAPTURE_INIT_TOTAL_MS,
    }, (flags) => {
      if (flags.captureReady) tab.debuggerDeferred = false;
    }, () => tab.captureEpoch === epoch);
    try {
      await armIsolatedClipboardGuard(tab, dbg, this.secretRegistry, () => tab.captureEpoch === epoch);
    } finally {
      this.agentTargetsNotify?.();
    }
  }

  /** message / detach 监听绑定（同一 debugger 只绑一次）。 */
  private bindDebuggerEvents(g: WebGroup, tab: WebTab, dbg: Electron.Debugger): void {
    if (DEBUGGER_BOUND.has(dbg)) return;
    DEBUGGER_BOUND.add(dbg);
    dbg.on('message', (_e, method, params, sessionId) =>
      this.bridge.onDebuggerMessage(g, tab, method, params as Record<string, unknown>, sessionId));
    dbg.on('detach', (_e, reason) => {
      // 四标志 + mainFrameId 同清：只清 captureReady 会让 frameReady 残留为真。
      tab.dbg = null;
      tab.clipboardGuardReady = false;
      tab.screencastActive = false;
      tab.screencastFallbackInFlight = false;
      tab.captureEpoch++;
      Object.assign(tab, clearedCaptureState());
      tab.captureWarmup = null;
      tab.netSessions.clear(); // 会话随 detach 作废：留着会让后续事件回解出失效 sessionId
      tab.netDisabledSessions.clear();
      tab.isoContextId = null;
      tab.layerContexts.clear();
      this.bridge.onDebuggerDetach(g, tab, reason);
    });
  }

  private maybeEmitAgentViewReady(g: WebGroup): void { this.bridge.maybeEmitAgentViewReady(g); }
  private sweepRecordCrops(tab: WebTab | undefined): void { this.annotator.sweepRecordCrops(tab); }

  // ---------- agent CDP 桥 / 调试捕获（委托 WebAgentBridgeHost） ----------

  setAgentTargetsListener(fn: (() => void) | null): void { this.bridge.setAgentTargetsListener(fn); }
  setAgentGroupResolver(fn: AgentSessionGroupResolver | null): void { this.bridge.setGroupResolver(fn); }
  agentViewReady(sessionId: string): boolean { return this.bridge.agentViewReady(sessionId); }
  onAgentViewReady(sessionId: string, cb: () => void): () => void { return this.bridge.onAgentViewReady(sessionId, cb); }
  agentListTargets(): ReturnType<WebAgentBridgeHost['agentListTargets']> { return this.bridge.agentListTargets(); }
  agentListTabs(sessionId: string, opts?: { includeFrozen?: boolean }): ReturnType<WebAgentBridgeHost['agentListTabs']> { return this.bridge.agentListTabs(sessionId, opts); }
  agentTabQuota(sessionId: string): ReturnType<WebAgentBridgeHost['agentTabQuota']> { return this.bridge.agentTabQuota(sessionId); }
  agentLastKnownViewport(sessionId: string): ReturnType<WebAgentBridgeHost['agentLastKnownViewport']> { return this.bridge.agentLastKnownViewport(sessionId); }
  agentEnsureActiveTab(sessionId: string, root: string): ReturnType<WebAgentBridgeHost['agentEnsureActiveTab']> { return this.bridge.agentEnsureActiveTab(sessionId, root); }
  agentCdpSend(webContentsId: number, method: string, params: Record<string, unknown>, targetSessionId?: string): Promise<unknown> { return this.bridge.agentCdpSend(webContentsId, method, params, targetSessionId); }
  agentIsDebuggerAttached(webContentsId: number): boolean { return this.bridge.agentIsDebuggerAttached(webContentsId); }
  agentCdpOn(webContentsId: number, cb: (method: string, params: unknown) => void): () => void { return this.bridge.agentCdpOn(webContentsId, cb); }
  agentGetExecutionContexts(webContentsId: number, targetSessionId?: string): ReturnType<WebAgentBridgeHost['agentGetExecutionContexts']> { return this.bridge.agentGetExecutionContexts(webContentsId, targetSessionId); }
  agentListOopifTargets(webContentsId: number): ReturnType<WebAgentBridgeHost['agentListOopifTargets']> { return this.bridge.agentListOopifTargets(webContentsId); }
  agentOopifOn(webContentsId: number, cb: Parameters<WebAgentBridgeHost['agentOopifOn']>[1]): () => void { return this.bridge.agentOopifOn(webContentsId, cb); }
  agentCaptureJpeg(webContentsId: number, qualityOrOpts: number | AgentCaptureOptions): Promise<string> { return this.bridge.agentCaptureJpeg(webContentsId, qualityOrOpts); }
  agentCaptureDiagnostics(sessionId: string, tabId: string): ReturnType<WebAgentBridgeHost['agentCaptureDiagnostics']> { return this.bridge.agentCaptureDiagnostics(sessionId, tabId); }
  /** 截图重拍前对目标 WCV 的非侵入合成器刷新。 */
  agentInvalidate(sessionId: string, tabId: string): boolean {
    return invalidateAgentTab(this.groups.get(this.bridge.resolveGroupSessionId(sessionId)), sessionId, tabId);
  }
  agentNewTab(
    sessionId: string,
    root: string,
    opts?: { isolatedContext?: boolean | string; keepAlive?: boolean },
  ): ReturnType<WebAgentBridgeHost['agentNewTab']> {
    return opts && (opts.isolatedContext !== undefined || opts.keepAlive !== undefined)
      ? this.bridge.agentNewTab(sessionId, root, opts)
      : this.bridge.agentNewTab(sessionId, root);
  }
  agentCloseTab(sessionId: string, tabId: string): Promise<boolean> { return this.bridge.agentCloseTab(sessionId, tabId); }
  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void {
    this.bridge.closeAgentTabs(sessionId, opts);
  }
  agentMountZeroBounds(sessionId: string, tabId: string): void { this.bridge.agentMountZeroBounds(sessionId, tabId); }
  agentSetBackgroundViewport(sessionId: string, tabId: string, width: number, height: number, opts?: AgentViewportOptions): void { this.bridge.agentSetBackgroundViewport(sessionId, tabId, width, height, opts); }
  agentClearBackgroundViewport(sessionId: string, tabId: string): void {
    if (this.bridge.agentClearBackgroundViewport(sessionId, tabId)) {
      const g = this.groups.get(this.bridge.resolveGroupSessionId(sessionId));
      if (g) this.applyViewport(g);
    }
  }
  agentActivateTab(sessionId: string, tabId: string, opts?: { focus?: boolean }): ReturnType<WebAgentBridgeHost['agentActivateTab']> {
    return this.bridge.agentActivateTab(sessionId, tabId, opts);
  }
  agentThawTab(sessionId: string, tabId: string): boolean {
    return thawTabInBackgroundImpl(
      this.tabLifecycleHost(),
      this.bridge.resolveGroupSessionId(sessionId),
      tabId,
      sessionId,
      (sid, tid) => this.bridge.agentMountZeroBounds(sid, tid),
    );
  }
  agentSetTabKeepAlive(sessionId: string, tabId: string, keepAlive: boolean): boolean {
    return setTabKeepAliveImpl(
      this.tabLifecycleHost(),
      this.bridge.resolveGroupSessionId(sessionId),
      tabId,
      keepAlive,
      sessionId,
    );
  }
  agentClearDebug(sessionId: string, tabId: string, target?: 'console' | 'network' | 'all', upToTs?: number): boolean { return this.bridge.agentClearDebug(sessionId, tabId, target, upToTs); }
  agentEvidenceProjection(sessionId: string, epoch: number, tabId: string): ReturnType<WebAgentBridgeHost['agentEvidenceProjection']> { return this.bridge.agentEvidenceProjection(sessionId, epoch, tabId); }
  agentAdvanceDocumentSeq(sessionId: string, epoch: number, tabId: string, phase?: 'begin' | 'commit' | 'abort'): number | undefined { return this.bridge.agentAdvanceDocumentSeq(sessionId, epoch, tabId, phase); }
  agentDebugSnapshot(sessionId: string, tabId: string): ReturnType<WebAgentBridgeHost['agentDebugSnapshot']> { return this.bridge.agentDebugSnapshot(sessionId, tabId); }
  agentNetworkBodies(sessionId: string, tabId: string, ids: string[], opts?: NetBodyFetchOptions): ReturnType<WebAgentBridgeHost['agentNetworkBodies']> { return this.bridge.agentNetworkBodies(sessionId, tabId, ids, opts); }
  agentStorageSnapshot(
    sessionId: string,
    tabId: string,
    values: boolean,
    keys?: string[],
    prefix?: string,
    storageType?: 'local' | 'session' | 'cookies',
  ): ReturnType<WebAgentBridgeHost['agentStorageSnapshot']> {
    return storageType && storageType !== 'local'
      ? this.bridge.agentStorageSnapshot(sessionId, tabId, values, keys, prefix, storageType)
      : this.bridge.agentStorageSnapshot(sessionId, tabId, values, keys, prefix);
  }
  ownsWebContents(webContentsId: number): boolean { return this.bridge.ownsWebContents(webContentsId); }
  debugClear(sessionId: string): ReturnType<WebAgentBridgeHost['debugClear']> { return this.bridge.debugClear(sessionId); }
  debugDrawerToggle(sessionId: string): void { this.bridge.debugDrawerToggle(sessionId); }

  // ---------- 下载（委托 WebDownloadHost） ----------

  downloadSnapshot(sessionId: string): WebDownloadItem[] { return this.downloadHost.downloadSnapshot(sessionId); }
  agentDownloadSnapshot(sessionId: string, originTabKey?: string): Promise<AgentDownloadSnapshotItem[]> {
    return this.downloadHost.agentDownloadSnapshot(sessionId, originTabKey);
  }
  agentDownloadVerify(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadVerifyResult> {
    return this.downloadHost.agentDownloadVerify(sessionId, id, originTabKey);
  }
  agentDownloadRead(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadReadResult> {
    return this.downloadHost.agentDownloadRead(sessionId, id, originTabKey);
  }
  downloadMarkRead(sessionId: string): void { this.downloadHost.downloadMarkRead(sessionId); }
  downloadClear(sessionId: string): WebDownloadItem[] { return this.downloadHost.downloadClear(sessionId); }
  downloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): boolean { return this.downloadHost.downloadCmd(sessionId, id, cmd); }
  downloadDrawerToggle(sessionId: string): void {
    this.downloadHost.downloadDrawerToggle(sessionId);
  }
  downloadOpenFolder(): boolean { return this.downloadHost.downloadOpenFolder(); }

  // ---------- 批注与录制（委托 WebAnnotationRecorder） ----------

  recordReviewOpen(sessionId: string): void { this.annotator.recordReviewOpen(sessionId); }
  errorReportSend(sessionId: string): void { this.annotator.errorReportSend(sessionId); }
  debugSnapshot(sessionId: string): Promise<WebDebugSnapshot> { return this.annotator.debugSnapshot(sessionId); }
  debugWatch(sessionId: string, on: boolean, preserve?: boolean, watcherId?: number, sender?: WebContents): Promise<void> {
    return this.annotator.debugWatch(sessionId, on, preserve, watcherId, sender);
  }
  localStorageEntries(sessionId: string): ReturnType<WebAnnotationRecorder['localStorageEntries']> { return this.annotator.localStorageEntries(sessionId); }
  annotate(sessionId: string, active: boolean): Promise<void> { return this.annotator.annotate(sessionId, active); }
  annotationsSnapshot(sessionId: string): ReturnType<WebAnnotationRecorder['annotationsSnapshot']> { return this.annotator.annotationsSnapshot(sessionId); }
  annotationUpdate(sessionId: string, annotationId: string, instruction: string): void { this.annotator.annotationUpdate(sessionId, annotationId, instruction); }
  annotationRemove(sessionId: string, annotationId: string): void { this.annotator.annotationRemove(sessionId, annotationId); }
  annotationClear(sessionId: string, ids?: string[]): void { this.annotator.annotationClear(sessionId, ids); }
  annotateListToggle(sessionId: string): Promise<void> { return this.annotator.annotateListToggle(sessionId); }
  setRecord(sessionId: string, active: boolean, pause?: boolean): Promise<void> { return this.annotator.setRecord(sessionId, active, pause); }
  recordSnapshot(sessionId: string, tabId?: string, epoch?: number): WebRecordingSnapshot {
    return this.annotator.recordSnapshot(sessionId, tabId, epoch);
  }
  recordClear(sessionId: string, keepCrops = false, tabId?: string, epoch?: number): Promise<void> {
    return this.annotator.recordClear(sessionId, keepCrops, tabId, epoch);
  }
  recordRemoveStep(sessionId: string, stepId: string, tabId?: string, epoch?: number): void {
    this.annotator.recordRemoveStep(sessionId, stepId, tabId, epoch);
  }
  recordMoveStep(sessionId: string, stepId: string, delta: number, tabId?: string, epoch?: number): void {
    this.annotator.recordMoveStep(sessionId, stepId, delta, tabId, epoch);
  }
  recordAttach(sessionId: string, stepIds: string[], includeNetwork = false, tabId?: string, epoch?: number): Promise<WebRecordingAttachResult> {
    return this.annotator.recordAttach(sessionId, stepIds, includeNetwork, tabId, epoch);
  }
  annotateProbe(sessionId: string, selector: string, framePath?: string[], shadowPath?: string[]): Promise<boolean> { return this.annotator.annotateProbe(sessionId, selector, framePath, shadowPath); }
  recapture(sessionId: string, req: WebRecaptureRequest): Promise<WebRecaptureResult> { return this.annotator.recapture(sessionId, req); }

  reclaimMemory(severe = false): WebMemoryReclaimResult {
    return reclaimWebGroupsMemory(this.groups.values(), severe);
  }

  dispose(): void {
    this.mainWinUnsub?.();
    this.mainWinUnsub = undefined;
    clearTimeout(this.popupSaveTimer ?? undefined);
    this.popupSaveTimer = null;
    this.tabRestore.flush(this.groups.values(), this.cfg().restoreTabs !== false);
    this.agentCertTrust.clearAll();
    this.relay.dispose();
    this.settingsUnsub?.();
    this.settingsUnsub = undefined;
    this.secretTaintUnsub?.();
    this.secretTaintUnsub = undefined;
    try { this.screenLockUnsub?.(); } catch { /* noop */ }
    this.screenLockUnsub = undefined;
    this.passwords.dispose();
    this.bridge.clearAll();
    this.downloadHost.clearAll();
    for (const g of [...this.groups.values()]) this.destroyGroup(g);
    this.groups.clear();
    void this.partitionLifecycle.retryFailedClears({
      groups: this.groups,
      clearData: (p) => clearPartitionData(this.sessionFor(p), false),
      registry: this.secretRegistry,
    });
    this.win = null;
  }
}

export { registerWebBrowserIpc } from './webBrowserIpc';
