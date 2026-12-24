/**
 * 内置浏览器 partition/session 配置、客窗 window.open、本地文件滚动条与 WebContents 事件处理器
 * （从 WebBrowserService 拆出以收窄文件体量，无循环依赖）。
 */
import { BrowserWindow, dialog, screen, session, shell } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';
import {
  matchWebReloadShortcut,
  type WebBrowserSettings, type WebConsoleEntry, type WebOwnershipRule, type WebPermission, type WebShortcutEvent,
} from '../../shared/webBrowser';
import { SCROLLBAR_INK_PROBE, appScrollbarCss, isLocalFileUrl, sanitizeScrollbarInk } from '@shared/appScrollbar';
import { cutDetachedText, detachDisplayText } from '@shared/text';
import { log } from '../log/logger';
import { L } from '../i18n';
import { redactAndCutDetached, redactUrlForTool, stripUrlSensitive } from '../util/urlRedact';
import { dropPreviousDocumentNetBodies } from './netCapture';
import { classifyWebUrl } from './urlClassify';
import { decideWindowOpen, POPUP_LIMIT, type WindowOpenDecision } from './windowOpenPolicy';
import type { PopupDisplay } from './popupPlacement';
import { currentDocumentErrorTexts, eventNavigationId } from '../util/documentEvidence';
import { noteRecordSignal } from './recordEvidence';
import { schemeOfExternalUrl } from './protocolName';
import { noteUrl as poolNoteUrl } from './urlPool';
import type { WebGroup, WebTab } from './webBrowserTypes';

export interface PartitionSessionEnv {
  groups: Map<string, WebGroup>;
  cfg: () => WebBrowserSettings;
  userAgent: () => string;
  gatePermission: (
    wc: Electron.WebContents,
    perm: string,
    cb: (ok: boolean) => void,
    details: unknown,
  ) => Promise<void>;
  trackDownload: (item: Electron.DownloadItem, wc: Electron.WebContents | undefined) => void;
  pushState: (g: WebGroup) => void;
  isWebContentsVisible?: (wc: Electron.WebContents) => boolean;
  lookupPermissionDecision?: (wc: Electron.WebContents, perm: string) => 'allow' | 'deny' | undefined;
}

export function isClipboardPermission(perm: string): boolean {
  return (
    perm === 'clipboard-read' ||
    perm === 'clipboard-sanitized-write' ||
    perm === 'deprecated-sync-clipboard-read'
  );
}

export function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** 工程级 partition 名（persist:browser-<sha1(root) 前 16 位>）；空 root 归 global 桶。 */
export function projectPartition(root: string): string {
  const h = createHash('sha1').update(root || 'global').digest('hex').slice(0, 16);
  return `persist:browser-${h}`;
}

export function partitionFor(sessionId: string, root: string, scope: WebBrowserSettings['partitionScope']): string {
  if (scope === 'session') return `persist:browser-s-${sessionId}`;
  return projectPartition(root);
}

/** 取或初始化 Electron partition session（UA + 权限闸 + 下载 + 网络错误捕获）。 */
export function ensurePartitionSession(partition: string, env: PartitionSessionEnv): Electron.Session {
  const ses = session.fromPartition(partition);
  const ua = env.userAgent();
  if (ses.getUserAgent() !== ua) ses.setUserAgent(ua);
  const anyS = ses as unknown as { __csPermBound?: boolean; __csNetBound?: boolean; __csDownloadBound?: boolean };
  if (!anyS.__csPermBound) {
    anyS.__csPermBound = true;
    const policyOf = (perm: string): WebBrowserSettings['permissions'][WebPermission] =>
      env.cfg().permissions[perm as WebPermission] ?? 'ask';
    ses.setPermissionRequestHandler((wc, perm, cb, details) => {
      void env.gatePermission(wc, perm, cb, details);
    });
    ses.setPermissionCheckHandler((wc, perm) => {
      const policy = policyOf(perm);
      if (policy === 'deny') return false;
      if (wc && env.lookupPermissionDecision?.(wc, perm) === 'deny') return false;
      if (
        policy !== 'allow' &&
        isClipboardPermission(perm) &&
        (!wc || !env.isWebContentsVisible || !env.isWebContentsVisible(wc))
      ) {
        return false;
      }
      return true;
    });
    ses.setDevicePermissionHandler(() => policyOf('media') !== 'deny');
  }
  if (!anyS.__csDownloadBound) {
    anyS.__csDownloadBound = true;
    ses.on('will-download', (_event, item, wc) => env.trackDownload(item, wc));
  }
  if (!anyS.__csNetBound) {
    anyS.__csNetBound = true;
    const record = (
      webContentsId: number | undefined,
      entry: string,
      meta?: { method?: string; url?: string; status?: number | string },
      requestId?: string,
    ): void => {
      if (!webContentsId) return;
      for (const g of env.groups.values()) {
        const tab = g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === webContentsId);
        if (!tab) continue;
        const tsList = (tab.netErrorEntries ??= []);
        const netEntry = requestId ? tab.netLog.find((n) => n.id === requestId) : undefined;
        tsList.push({
          text: entry,
          ts: Date.now(),
          ...meta,
          ...(netEntry?.initiatorType ? { initiatorType: netEntry.initiatorType } : {}),
          ...(netEntry?.initiatorUrl ? { initiatorUrl: netEntry.initiatorUrl } : {}),
          navigationId: requestId ? tab.netRequestDocuments?.get(requestId) ?? 0 : eventNavigationId(tab),
        });
        if (tsList.length > 100) tsList.shift();
        if (tab.netErrors[tab.netErrors.length - 1] !== entry) {
          tab.netErrors.push(entry);
          if (tab.netErrors.length > 20) tab.netErrors.shift();
        }
        env.pushState(g);
        return;
      }
    };
    const fmt = (method: string, url: string, why: string): { text: string; cleanUrl: string } | null => {
      const m = url.match(/^(https?:\/\/[^/?#]+)([^?#]*)/);
      if (!m) return null;
      const cleanUrl = `${m[1]}${m[2] || '/'}`;
      return { text: cutDetachedText(`${method} ${cleanUrl} — ${why}`, 500), cleanUrl: detachDisplayText(cleanUrl) };
    };
    ses.webRequest.onErrorOccurred((d) => {
      if (d.error === 'net::ERR_ABORTED') return;
      const formatted = fmt(d.method, d.url, d.error);
      if (formatted) record(d.webContentsId, formatted.text, { method: d.method, url: formatted.cleanUrl, status: d.error }, String(d.id));
    });
    ses.webRequest.onCompleted((d) => {
      if (d.statusCode < 400) return;
      const formatted = fmt(d.method, d.url, String(d.statusCode));
      if (formatted) record(d.webContentsId, formatted.text, { method: d.method, url: formatted.cleanUrl, status: d.statusCode }, String(d.id));
    });
  }
  return ses;
}

/** 组外窗口（罕见竞态）的原生确认框兜底。 */
export function confirmFallbackPermission(
  wc: Electron.WebContents,
  perm: WebPermission,
  winFallback: BrowserWindow | null,
  cfg: WebBrowserSettings,
  cb: (ok: boolean) => void,
): void {
  const policy = cfg.permissions[perm] ?? 'ask';
  if (policy === 'allow') { cb(true); return; }
  if (policy === 'deny') { cb(false); return; }
  const win = BrowserWindow.fromWebContents(wc) ?? winFallback ?? undefined;
  const msg = perm === 'geolocation' ? L('此网页想要获取你的位置信息', 'This page wants to know your location')
    : perm === 'notifications' ? L('此网页想要发送通知', 'This page wants to send notifications')
    : perm === 'media' ? L('此网页想要使用摄像头/麦克风', 'This page wants to use camera/microphone')
    : perm === 'pointerLock' ? L('此网页想要锁定鼠标指针', 'This page wants to lock the pointer')
    : perm === 'fullscreen' ? L('此网页想要进入全屏', 'This page wants to enter fullscreen')
    : isClipboardPermission(perm) ? L('此网页想要访问剪贴板', 'This page wants to access the clipboard')
    : perm === 'openExternal' ? L('此网页想要打开外部应用', 'This page wants to open an external application')
    : L(`此网页请求权限：${perm}`, `This page requests permission: ${perm}`);
  const opts = {
    type: 'question' as const,
    title: 'CyberSlots',
    message: msg,
    buttons: [L('允许', 'Allow'), L('拒绝', 'Deny')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  void (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
    .then((r) => cb(r.response === 0))
    .catch(() => cb(false));
}

export async function clearPartitionData(ses: Electron.Session, keepCookies: boolean): Promise<void> {
  await ses.clearCache();
  await ses.clearCodeCaches({});
  if (!keepCookies) {
    await ses.clearStorageData();
  } else {
    await ses.clearStorageData({
      storages: ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage'],
    });
  }
}

export async function clearAllPartitionsData(params: {
  groups: Iterable<WebGroup>;
  roots: string[];
  sessionIds: string[];
  keepCookies: boolean;
  getSession: (partition: string) => Electron.Session;
}): Promise<void> {
  const partitions = new Set<string>();
  for (const g of params.groups) partitions.add(g.partition);
  for (const root of params.roots) partitions.add(projectPartition(root));
  for (const id of params.sessionIds) partitions.add(`persist:browser-s-${id}`);
  let cleared = 0;
  for (const p of partitions) {
    const storagePath = params.getSession(p).getStoragePath();
    if (storagePath && !existsSync(storagePath)) continue;
    await clearPartitionData(params.getSession(p), params.keepCookies);
    cleared += 1;
  }
  log.info('web.data', 'clearAllData done', { partitions: cleared, keepCookies: params.keepCookies });
}

export async function applyLocalFileScrollbar(g: WebGroup, tab: WebTab, wc: Electron.WebContents): Promise<void> {
  try {
    const url = wc.getURL() || tab.url;
    if (!isLocalFileUrl(url)) return;

    const staleKey = tab.scrollbarCssKey;
    tab.scrollbarCssKey = undefined;
    if (staleKey) {
      try { await wc.removeInsertedCSS(staleKey); } catch { /* noop */ }
      const liveAfterRemove = tab.view?.webContents;
      if (!liveAfterRemove || liveAfterRemove.isDestroyed() || liveAfterRemove !== wc) return;
    }

    let ink: string | null = null;
    try { ink = sanitizeScrollbarInk(await wc.executeJavaScript(SCROLLBAR_INK_PROBE, true)); } catch { ink = null; }

    const liveBeforeInsert = tab.view?.webContents;
    if (!liveBeforeInsert || liveBeforeInsert.isDestroyed() || liveBeforeInsert !== wc) return;

    const key = await wc.insertCSS(appScrollbarCss(ink), { cssOrigin: 'user' });
    const liveAfterInsert = tab.view?.webContents;
    if (!liveAfterInsert || liveAfterInsert.isDestroyed() || liveAfterInsert !== wc) {
      try { await wc.removeInsertedCSS(key); } catch { /* noop */ }
      return;
    }
    tab.scrollbarCssKey = key;
  } catch (err) {
    log.warn('web.scrollbar', 'local file scrollbar injection failed', { sessionId: g.sessionId, tabId: tab.id }, err);
  }
}

export function displaySnapshot(): PopupDisplay[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({ workArea: d.workArea, primary: d.id === primaryId }));
}

export function existingPopupRects(groups: Iterable<WebGroup>): Array<{ x: number; y: number; width: number; height: number }> {
  const out: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const g of groups) {
    const popup = g.popup;
    if (!popup || popup.isDestroyed() || popup.isMinimized()) continue;
    out.push(popup.getNormalBounds());
  }
  return out;
}

export function popupWindowOptions(
  _g: WebGroup,
  d: Extract<WindowOpenDecision, { kind: 'allow-popup' }>,
  ses: Electron.Session,
  optsOverride?: { show?: boolean },
): Electron.BrowserWindowConstructorOptions {
  const wa = screen.getDisplayNearestPoint({ x: d.x ?? 0, y: d.y ?? 0 }).workArea;
  const width = Math.min(d.width, wa.width);
  const height = Math.min(d.height, wa.height);
  const opts: Electron.BrowserWindowConstructorOptions = {
    width,
    height,
    autoHideMenuBar: true,
    ...(optsOverride?.show === false ? { show: false } : {}),
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      focusOnNavigation: false,
      preload: join(import.meta.dirname, '../preload/webview.cjs'),
    },
  };
  if (d.x !== undefined && d.y !== undefined) {
    opts.x = Math.min(Math.max(d.x, wa.x), wa.x + wa.width - width);
    opts.y = Math.min(Math.max(d.y, wa.y), wa.y + wa.height - height);
  }
  return opts;
}

export function executeWindowOpen(params: {
  g: WebGroup;
  d: WindowOpenDecision;
  tab?: WebTab;
  guestWin?: BrowserWindow;
  loadTabUrl: (g: WebGroup, tab: WebTab, target: string) => void;
  newTab: (g: WebGroup, target: string) => WebTab | null;
  focusOpenedTab?: (g: WebGroup, tab: WebTab) => void;
  sessionFor: (partition: string) => Electron.Session;
}): Electron.WindowOpenHandlerResponse {
  const { g, d, tab, guestWin } = params;
  const openerWc = tab?.view?.webContents;
  const openerActive = tab
    ? Boolean(openerWc && !openerWc.isDestroyed() && typeof openerWc.isFocused === 'function' && openerWc.isFocused())
    : Boolean(guestWin && !guestWin.isDestroyed() && guestWin.isFocused());
  const navCurrent = (target: string): void => {
    if (tab) params.loadTabUrl(g, tab, target);
    else if (guestWin && !guestWin.isDestroyed()) void guestWin.webContents.loadURL(target).catch(() => undefined);
  };
  switch (d.kind) {
    case 'allow-popup': {
      const backgroundPopup = !openerActive;
      log.info('web.pop', 'window.open → popup guest', { sessionId: g.sessionId, sso: d.sso, width: d.width, height: d.height, background: backgroundPopup });
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: popupWindowOptions(
          g,
          d,
          params.sessionFor(g.partition),
          backgroundPopup ? { show: false } : undefined,
        ),
      };
    }
    case 'new-tab': {
      log.info('web.pop', 'window.open → new tab', { sessionId: g.sessionId, target: redactUrlForTool(d.target) });
      const opened = params.newTab(g, d.target);
      if (!opened) navCurrent(d.target);
      else if (openerActive) {
        if (params.focusOpenedTab) params.focusOpenedTab(g, opened);
        else if (opened.view && !opened.view.webContents.isDestroyed()) opened.view.webContents.focus();
      }
      return { action: 'deny' };
    }
    case 'navigate-current':
      log.info('web.pop', 'window.open → current tab', { sessionId: g.sessionId, target: redactUrlForTool(d.target) });
      navCurrent(d.target);
      return { action: 'deny' };
    case 'open-external': {
      const scheme = schemeOfExternalUrl(d.url);
      if (scheme && g.permDecisions.get(`ext:${scheme}`) === 'deny') {
        log.info('web.pop', 'window.open → external suppressed by remembered deny', { sessionId: g.sessionId, scheme });
        return { action: 'deny' };
      }
      log.info('web.pop', 'window.open → external', { sessionId: g.sessionId, url: redactUrlForTool(d.url) });
      void shell.openExternal(d.url);
      return { action: 'deny' };
    }
    default:
      log.warn('web.pop', 'window.open denied', { sessionId: g.sessionId, reason: d.kind === 'deny' ? d.reason : 'unknown' });
      return { action: 'deny' };
  }
}

export function dispatchWindowOpen(params: {
  g: WebGroup;
  details: { url: string; features: string; disposition: string; postBody?: unknown };
  openerUrl: string;
  tab?: WebTab;
  guestWin?: BrowserWindow;
  rules: WebOwnershipRule[];
  tabLimit: number;
  blockFileNavigation: (g: WebGroup, url: string, tab?: WebTab) => boolean;
  executeWindowOpen: (g: WebGroup, d: WindowOpenDecision, tab?: WebTab, guestWin?: BrowserWindow) => Electron.WindowOpenHandlerResponse;
}): Electron.WindowOpenHandlerResponse {
  if (params.blockFileNavigation(params.g, params.details.url, params.tab)) return { action: 'deny' };
  const decision = decideWindowOpen({
    url: params.details.url,
    features: params.details.features,
    disposition: params.details.disposition,
    hasPostBody: params.details.postBody != null,
    openerUrl: params.openerUrl,
    root: params.g.root,
    rules: params.rules,
    tabFull: params.g.tabs.length >= params.tabLimit,
    popupFull: params.g.popupGuests.size >= POPUP_LIMIT,
  });
  return params.executeWindowOpen(params.g, decision, params.tab, params.guestWin);
}

export function trackGuestPopup(params: {
  g: WebGroup;
  win: BrowserWindow;
  activeTab: (g: WebGroup) => WebTab;
  cfg: () => WebBrowserSettings;
  tabLimit: () => number;
  blockFileNavigation: (g: WebGroup, url: string) => boolean;
  executeWindowOpen: (g: WebGroup, d: WindowOpenDecision, guestWin: BrowserWindow) => Electron.WindowOpenHandlerResponse;
}): void {
  const { g, win } = params;
  noteRecordSignal(params.activeTab(g), 'popup', 'window.open');
  if (win.isDestroyed()) return;
  // 后台弹窗为防抢焦以 show:false 建窗；纳入管理后改用 showInactive() 显窗且不夺焦，
  // 确保用户可见且可自行关闭（避免黑洞窗长期占用并泄漏 POPUP_LIMIT 配额）。
  if (!win.isVisible() && typeof win.showInactive === 'function') {
    try {
      win.showInactive();
    } catch {
      /* best-effort non-focusing show */
    }
  }
  g.popupGuests.add(win);
  const gwc = win.webContents;
  log.info('web.pop', 'guest popup created', { sessionId: g.sessionId, count: g.popupGuests.size });
  gwc.setWindowOpenHandler((details) =>
    dispatchWindowOpen({
      g,
      details,
      openerUrl: gwc.getURL(),
      guestWin: win,
      rules: params.cfg().ownershipRules,
      tabLimit: params.tabLimit(),
      blockFileNavigation: (grp, url) => params.blockFileNavigation(grp, url),
      executeWindowOpen: (grp, d, _tab, gw) => params.executeWindowOpen(grp, d, gw!),
    }));
  gwc.on('will-navigate', (details) => {
    if (params.blockFileNavigation(g, details.url)) details.preventDefault();
  });
  gwc.on('did-create-window', (child) => trackGuestPopup({ ...params, win: child }));
  win.on('closed', () => {
    g.popupGuests.delete(win);
    log.info('web.pop', 'guest popup closed', { sessionId: g.sessionId, count: g.popupGuests.size });
  });
  gwc.on('render-process-gone', (_e, details) => {
    log.warn('web.pop', 'guest popup render gone', { sessionId: g.sessionId, reason: details.reason });
  });
}

export function syncTabNavigation(
  g: WebGroup,
  tab: WebTab,
  wc: Electron.WebContents,
  rules: WebOwnershipRule[],
  hooks: {
    pushState: (g: WebGroup) => void;
    pushAnnotateMode: (g: WebGroup, tab: WebTab) => void;
    onRecordNavigate: (g: WebGroup, tab: WebTab, url: string) => Promise<void>;
  },
): void {
  const prevUrl = tab.url;
  tab.url = wc.getURL();
  if (/^https?:\/\//i.test(tab.url) && !tab.url.toLowerCase().startsWith('chrome-error://')) {
    tab.lastValidUrl = tab.url;
  }
  if (tab.url && !tab.url.toLowerCase().startsWith('chrome-error://')) {
    tab.pendingUrl = undefined;
  }
  tab.title = wc.getTitle();
  const prevOwnership = tab.ownership;
  tab.ownership = classifyWebUrl(tab.url, g.root, rules);
  hooks.pushState(g);
  if (tab.annotating && tab.ownership !== prevOwnership) hooks.pushAnnotateMode(g, tab);
  if (tab.url) poolNoteUrl(g.root, tab.url, g.sessionId);
  if (tab.id === g.activeTabId && tab.recording && !tab.recordPaused && tab.url && tab.url !== prevUrl) {
    void hooks.onRecordNavigate(g, tab, tab.url);
  }
}

function reclassifyPendingDocument(tab: WebTab): void {
  const pending = tab.debugPendingDocumentSeq;
  if (pending === undefined) return;
  const unknown = (entry: { navigationId?: number }): void => {
    if (entry.navigationId === pending) entry.navigationId = 0;
  };
  for (const entry of tab.consoleLog) unknown(entry);
  for (const entry of tab.consoleErrorEntries ?? []) unknown(entry);
  for (const entry of tab.netLog) unknown(entry);
  for (const entry of tab.netErrorEntries ?? []) unknown(entry);
  for (const entry of tab.debugPending?.console ?? []) unknown(entry);
  for (const entry of tab.debugPending?.network ?? []) unknown(entry);
  for (const [id, navigationId] of tab.netRequestDocuments ?? []) {
    if (navigationId === pending) tab.netRequestDocuments!.set(id, 0);
  }
}

export function handleDidStartNavigation(
  _id: string,
  tab: WebTab,
  isMainFrame: boolean,
  _send: (channel: string, payload: unknown) => void,
  isSameDocument = false,
): void {
  if (!isMainFrame || isSameDocument) return;
  reclassifyPendingDocument(tab);
  tab.debugPendingDocumentSeq = (tab.debugDocumentSeq ?? 0) + 1;
  tab.netNavPending = true;
}

export function handleDidNavigate(
  id: string,
  tab: WebTab,
  isMainFrame: boolean,
  send: (channel: string, payload: unknown) => void,
  epoch?: number,
): void {
  if (!isMainFrame || tab.debugPendingDocumentSeq === undefined) return;
  const current = tab.debugPendingDocumentSeq;
  tab.debugDocumentSeq = current;
  tab.debugPendingDocumentSeq = undefined;
  tab.recentConsoleFingerprints?.clear();
  if (!tab.debugPreserve && !tab.recording) {
    dropPreviousDocumentNetBodies(tab, current);
  }
  if (tab.debugPreserve || tab.owner === 'agent') return;
  tab.consoleClearVersion = (tab.consoleClearVersion ?? 0) + 1;
  tab.consoleLastPartialClearCutoff = undefined;
  tab.consoleLog = tab.consoleLog.filter((entry) => entry.navigationId === current);
  tab.consoleErrorEntries = (tab.consoleErrorEntries ?? []).filter((entry) => entry.navigationId === current);
  tab.consoleErrors = currentDocumentErrorTexts(tab.consoleErrorEntries, [], current).slice(-20);
  tab.netErrors = currentDocumentErrorTexts(tab.netErrorEntries, tab.netErrors, current).slice(-20);
  tab.debugPending = {
    console: tab.debugPending.console.filter((entry) => entry.navigationId === current),
    network: tab.debugPending.network.filter((entry) => entry.navigationId === current),
  };
  if (tab.debugWatch) {
    send(IPC.webDebugEvent, {
      sessionId: id,
      ...(epoch !== undefined ? { epoch } : {}),
      tabId: tab.id,
      console: [],
      network: [],
      reset: true,
    });
  }
}

export function handleDidFailNavigation(tab: WebTab, isMainFrame: boolean): void {
  if (!isMainFrame || tab.debugPendingDocumentSeq === undefined) return;
  reclassifyPendingDocument(tab);
  tab.debugPendingDocumentSeq = undefined;
  tab.netNavPending = false;
}

export function handleCertificateError(params: {
  trustedCerts: WebBrowserSettings['trustedCerts'] | undefined;
  /** 当前 agent tab 经显式审批的 origin+fingerprint 临时信任。 */
  agentTrusted?: boolean;
  g: WebGroup;
  tab: WebTab;
  event: Electron.Event;
  url: string;
  error: string;
  fingerprint: string;
  callback: (ok: boolean) => void;
  isMainFrame: boolean;
  pushState: (g: WebGroup) => void;
}): void {
  params.event.preventDefault();
  const host = safeHost(params.url);
  const trusted = params.trustedCerts ?? [];
  const hit = trusted.find((t) => t.host === host && t.fingerprint === params.fingerprint);
  if (hit || params.agentTrusted === true) { params.callback(true); return; }
  params.callback(false);
  if (!params.isMainFrame) return;
  params.tab.status = 'error';
  params.tab.errorText = params.error;
  params.tab.certError = { host, fingerprint: params.fingerprint };
  params.pushState(params.g);
}

const CONSOLE_CROSS_CHANNEL_DEDUP_MS = 1_500;
const CONSOLE_FINGERPRINT_CAP = 50;

export interface AgentNewTabFailure {
  readonly reason: 'tab-limit' | 'view-unavailable' | 'init-failed';
  readonly limit: number;
  readonly current: number;
  readonly agentCount: number;
  readonly userCount: number;
}

export interface AgentTabQuotaInfo {
  readonly current: number;
  readonly limit: number;
  readonly remaining: number;
  readonly agentCount: number;
  readonly userCount: number;
  readonly lastFailure?: AgentNewTabFailure;
}

export function noteAgentTabFailure(
  failures: Map<string, AgentNewTabFailure>,
  sessionId: string,
  g: WebGroup | undefined,
  limit: number,
  reason: AgentNewTabFailure['reason'],
): void {
  const tabs = g?.tabs ?? [];
  const agentCount = tabs.filter((t) => t.owner === 'agent').length;
  failures.set(sessionId, {
    reason,
    limit,
    current: tabs.length,
    agentCount,
    userCount: tabs.length - agentCount,
  });
}

export function computeAgentTabQuota(
  g: WebGroup | undefined,
  failures: Map<string, AgentNewTabFailure>,
  limit: number,
  sessionId: string,
): AgentTabQuotaInfo {
  const tabs = g?.tabs ?? [];
  const agentCount = tabs.filter((t) => t.owner === 'agent').length;
  const lastFailure = failures.get(sessionId);
  return {
    current: tabs.length,
    limit,
    remaining: Math.max(0, limit - tabs.length),
    agentCount,
    userCount: tabs.length - agentCount,
    ...(lastFailure ? { lastFailure } : {}),
  };
}

function isCrossChannelDuplicateConsole(
  tab: WebTab,
  level: string,
  rawMsg: string,
  channel: 'wc' | 'cdp',
  now: number,
): boolean {
  const nl = rawMsg.indexOf('\n');
  const firstLine = nl >= 0 && nl < 1024 ? rawMsg.slice(0, nl) : rawMsg.slice(0, 1024);
  const norm = cutDetachedText(
    firstLine
      .replace(/\r$/, '')
      .replace(/^(\[(?:oopif|worker|sw)\]\s*)?(Uncaught(?:\s+\(in promise\))?\s+)?/i, '')
      .trim()
      .toLowerCase(),
    160,
  );
  if (!norm) return false;
  const map = (tab.recentConsoleFingerprints ??= new Map());
  const oppositeKey = `${channel === 'wc' ? 'cdp' : 'wc'}:${level}:${norm}`;
  const oppositeTimes = map.get(oppositeKey);
  if (oppositeTimes) {
    while (oppositeTimes.length > 0 && now - oppositeTimes[0]! > CONSOLE_CROSS_CHANNEL_DEDUP_MS) {
      oppositeTimes.shift();
    }
    if (oppositeTimes.length > 0) {
      oppositeTimes.shift();
      if (oppositeTimes.length === 0) map.delete(oppositeKey);
      return true;
    }
    map.delete(oppositeKey);
  }
  const selfKey = `${channel}:${level}:${norm}`;
  const selfTimes = map.get(selfKey) ?? [];
  while (selfTimes.length > 0 && now - selfTimes[0]! > CONSOLE_CROSS_CHANNEL_DEDUP_MS) {
    selfTimes.shift();
  }
  selfTimes.push(now);
  if (selfTimes.length > 16) selfTimes.shift();
  map.delete(selfKey);
  map.set(selfKey, selfTimes);
  if (map.size > CONSOLE_FINGERPRINT_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return false;
}

export function handleConsoleMessage(params: {
  g: WebGroup;
  tab: WebTab;
  level: Electron.WebContentsConsoleMessageEventParams['level'];
  message: string;
  sourceId: string;
  lineNumber: number;
  channel?: 'wc' | 'cdp';
  debugPush: (g: WebGroup, tab: WebTab, kind: 'console', entry: WebConsoleEntry) => void;
  pushState: (g: WebGroup) => void;
}): void {
  const level = params.level === 'warning' ? 'warn' : params.level;
  const rawMsg = String(params.message);
  const now = Date.now();
  if (params.channel && isCrossChannelDuplicateConsole(params.tab, level, rawMsg, params.channel, now)) {
    return;
  }
  // 先有界预截断并脱敏再切片剥离父串：避免超长日志截掉闭合引号泄漏或 SlicedString 钉住父串（B2）。
  const consoleText = redactAndCutDetached(rawMsg, 1024, 'full').text;
  const redactedSourceId = params.sourceId ? cutDetachedText(redactUrlForTool(params.sourceId), 512) : '';
  const entry: WebConsoleEntry & { navigationId?: number } = {
    id: ++params.tab.consoleSeq,
    level,
    text: consoleText,
    source: redactedSourceId ? `${redactedSourceId}:${params.lineNumber}` : undefined,
    ts: now,
    navigationId: eventNavigationId(params.tab),
  };
  params.tab.consoleLog.push(entry);
  if (params.tab.consoleLog.length > 300) params.tab.consoleLog.shift();
  params.debugPush(params.g, params.tab, 'console', entry);
  if (level !== 'error') return;
  const errMsgMasked = redactAndCutDetached(rawMsg, 500, 'error').text;
  const errSourceMasked = params.sourceId
    ? `${cutDetachedText(stripUrlSensitive(params.sourceId), 256)}:${params.lineNumber}`
    : '';
  const maskedErr = errSourceMasked ? `${errMsgMasked} (${errSourceMasked})` : errMsgMasked;
  const errText = cutDetachedText(maskedErr, 500);
  params.tab.consoleErrors.push(errText);
  if (params.tab.consoleErrors.length > 20) params.tab.consoleErrors.shift();
  const tsList = (params.tab.consoleErrorEntries ??= []);
  tsList.push({
    seq: (params.tab.consoleErrorSeq = (params.tab.consoleErrorSeq ?? 0) + 1),
    text: errText,
    ts: entry.ts,
    navigationId: entry.navigationId,
    ...(entry.source ? { source: entry.source } : {}),
  });
  if (tsList.length > 100) {
    tsList.shift();
    params.tab.consoleEvictedSeq = (params.tab.consoleEvictedSeq ?? 0) + 1;
  }
  params.pushState(params.g);
}

/** 补录主帧/OOPIF 经 CDP Runtime.exceptionThrown 与 Log.entryAdded 上报的 console 事件。 */
export function recordFrameCdpConsole(params: {
  g: WebGroup;
  tab: WebTab;
  method: string;
  cdpParams: Record<string, unknown>;
  isOopif?: boolean;
  debugPush: (g: WebGroup, tab: WebTab, kind: 'console', entry: WebConsoleEntry) => void;
  pushState: (g: WebGroup) => void;
}): void {
  const { method, cdpParams, isOopif } = params;
  if (method !== 'Runtime.exceptionThrown' && method !== 'Log.entryAdded') return;
  const prefix = isOopif ? '[oopif] ' : '';
  let level: Electron.WebContentsConsoleMessageEventParams['level'] | null = null;
  let message = '';
  let sourceId = '';
  let lineNumber = 0;
  if (method === 'Runtime.exceptionThrown') {
    const det = cdpParams.exceptionDetails as {
      text?: string;
      url?: string;
      lineNumber?: number;
      exception?: { description?: string; value?: unknown };
    } | undefined;
    level = 'error';
    const excDesc =
      det?.exception?.description ||
      (det?.exception?.value !== undefined ? String(det.exception.value) : undefined) ||
      det?.text ||
      'Uncaught exception';
    message = `${prefix}${excDesc}`;
    sourceId = String(det?.url ?? '');
    lineNumber = typeof det?.lineNumber === 'number' ? det.lineNumber : 0;
  } else {
    const entry = cdpParams.entry as { level?: string; text?: string; url?: string; lineNumber?: number } | undefined;
    if (!entry) return;
    if (entry.level === 'error') level = 'error';
    else if (entry.level === 'warning') level = 'warning';
    else if (entry.level === 'info') level = 'info';
    else return;
    message = `${prefix}${String(entry.text ?? '')}`;
    sourceId = String(entry.url ?? '');
    lineNumber = typeof entry.lineNumber === 'number' ? entry.lineNumber : 0;
  }
  if (!message.trim()) return;
  handleConsoleMessage({
    g: params.g,
    tab: params.tab,
    level,
    message,
    sourceId,
    lineNumber,
    channel: 'cdp',
    debugPush: params.debugPush,
    pushState: params.pushState,
  });
}

export function handleBeforeInputEvent(params: {
  id: string;
  tab: WebTab;
  event: Electron.Event;
  input: Electron.Input;
  send: (channel: string, payload: unknown) => void;
  toggleDevtools: (id: string) => void;
  annotate: (id: string, active: boolean) => Promise<void>;
  setRecord: (id: string, active: boolean) => Promise<void>;
  reload?: (id: string, hard: boolean) => void;
}): void {
  const { id, tab, event, input } = params;
  if (input.type !== 'keyDown') return;
  const reloadHit = matchWebReloadShortcut({
    key: input.key,
    ctrlKey: input.control,
    metaKey: input.meta,
    shiftKey: input.shift,
    altKey: input.alt,
    isComposing: input.isComposing,
  });
  if (reloadHit) {
    event.preventDefault();
    if (!input.isAutoRepeat) params.reload?.(id, reloadHit.hard);
    return;
  }
  const mod = input.control || input.meta;
  const key = input.key.toLowerCase();
  if (mod) log.debug('web.key', 'mod keydown', { sessionId: id, key, shift: !!input.shift });
  const emit = (k: WebShortcutEvent['key']): void => {
    params.send(IPC.webShortcut, { sessionId: id, key: k });
  };
  if (mod && input.shift && key === 'i') { event.preventDefault(); params.toggleDevtools(id); return; }
  if (mod && input.shift && key === 'a') { event.preventDefault(); void params.annotate(id, !tab.annotating); return; }
  if (mod && input.shift && key === 'e') {
    event.preventDefault();
    if (!tab.recording && tab.recordSteps.length > 0) { emit('record-review'); return; }
    void params.setRecord(id, !tab.recording);
    return;
  }
  if (mod && key === 'l') { event.preventDefault(); emit('addressbar'); return; }
  if (mod && !input.shift && !input.alt && key === 'd') { event.preventDefault(); emit('bookmark-add'); return; }
  if (mod && input.shift && !input.alt && key === 'b') { event.preventDefault(); emit('bookmark-bar-toggle'); return; }
  if (mod && input.shift && !input.alt && key === 'o') { event.preventDefault(); emit('bookmark-manager'); return; }
  if (mod && !input.shift && key === 'f') { event.preventDefault(); emit('find'); return; }
  if (mod && !input.shift && key === ',') { event.preventDefault(); emit('settings'); return; }
}

/**
 * 重载当前激活 WebContents：若停在 chrome-error 错误页且记录有 pendingUrl，则重新加载原目标 URL。
 */
export function reloadActiveWebContents(params: {
  g: WebGroup;
  tab: WebTab;
  wc: Electron.WebContents;
  hard: boolean;
  loadTabUrl: (g: WebGroup, tab: WebTab, url: string) => void;
}): void {
  const { g, tab, wc, hard, loadTabUrl } = params;
  const wcUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
  const shouldRetryPending =
    tab.status === 'error'
    && Boolean(tab.pendingUrl)
    && (!wcUrl || wcUrl.toLowerCase().startsWith('chrome-error://'));
  const target = shouldRetryPending ? tab.pendingUrl : undefined;
  const run = (): void => {
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
    if (target) {
      loadTabUrl(g, tab, target);
    } else if (hard) {
      wc.reloadIgnoringCache();
    } else {
      wc.reload();
    }
  };
  if (hard) {
    void wc.session.clearCache().finally(run);
  } else {
    run();
  }
}
