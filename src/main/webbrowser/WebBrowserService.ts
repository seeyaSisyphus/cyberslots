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
  app, BrowserWindow, clipboard, Menu, net, shell, WebContentsView,
} from 'electron';
import type { ContextMenuParams, WebContents } from 'electron';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type {
  WebBookmark, WebBrowserSettings, WebChromeHistoryEntry, WebChromeImportRequest,
  WebChromeImportResult, WebChromeProfile, WebDebugSnapshot, WebDownloadCmd, WebDownloadItem,
  WebErrorReport, WebPermission, WebPermissionAsk, WebPermissionDecision, WebRecaptureRequest,
  WebRecaptureResult, WebSessionInfo, WebViewState, WebViewportPreset, WebRecordingAttachResult,
  WebRecordingSnapshot,
} from '../../shared/webBrowser';
import { WEB_NARROW_VIEWPORT_PX, WEB_VIEW_OFF, WEB_VIEWPORT_PRESETS } from '../../shared/webBrowser';
import type { ResolvedMode } from '../../shared/types';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { L } from '../i18n';
import { WCO_OVERLAY_COLOR, appIconPath, applyWindowTheme, attachWindowChromeState, chromeFor, resolveMode, usesNativeWindowControls } from '../windowTheme';
import { normalizeAddressBarInput, normalizeNavUrl } from './urlClassify';
import {
  FILE_NAV_BLOCKED_ERROR_CODE, fileNavBlockedReason, fileNavExt, isBlockedFileNavigation,
} from './fileNavGuard';
import { type WindowOpenDecision } from './windowOpenPolicy';
import { POPUP_TABSTRIP_H, resolvePopupBounds, type PopupDisplay } from './popupPlacement';
import { popupViewBounds } from './popupOverlay';
import { cssPxToDip } from '../windowPlacement';
// 导航日志脱敏（契约 415「地址绝不进日志」的端到端兑现）：复用 browser use 的
// 数据出口唯一真源 —— 敏感 query 参数打码（token/auth/secret…）、hash 剥除。
// 本地日志允许保留非敏感 query 以免导航可观测性退化，故不用 stripUrlSensitive。
import { redactUrlForTool } from '../util/urlRedact';
import { freezeEvidenceOnCrash } from './recordEvidence';
import { sweepNetFiles } from './recordArtifacts';
import { listUrls as poolListUrls, noteUrl as poolNoteUrl, removeUrl as poolRemoveUrl } from './urlPool';
import { pickLruVictim, shouldEvictGroup } from './webLru';
import { addBookmark, listBookmarks as bookmarkList, removeBookmark } from './bookmarks';
import { importChromeData, listChromeHistory, listChromeProfiles } from './chromeImport';
import { removeChromeHistory } from './chromeHistoryStore';
import { WebPasswordStore } from './passwordStore';
import { lookupProtocolName, schemeOfExternalUrl } from './protocolName';
import { clearNetBuffers } from './netCapture';
import type { NetBodyFetchOptions } from './netBodyFetch';
import { CAPTURE_INIT_TOTAL_MS, CAPTURE_STAGE_TIMEOUT_MS, captureFlagsOf, clearedCaptureState, createCaptureInitDriver, ensureCaptureInit, initCaptureForTab, isCaptureReady, isCurrentCaptureWarmup, type CaptureFlags } from './captureDebugger';
import { stripWrapperTokens } from './userAgent';
import { sleep } from '../util/async';
import { currentDocumentErrorTexts } from '../util/documentEvidence';
import {
  buildWebContextMenuEntries,
  executeWebContextMenuAction,
  type WebContextMenuAction,
} from './webContextMenu';
import { CAPTURE_WARMUP_MAX_MS, DEBUGGER_BOUND, OFF, POPUP_CHROME_TOTAL_H, type WebGroup, type WebTab } from './webBrowserTypes';
import { WebDownloadHost } from './webDownloadHost';
import { WebAgentBridgeHost, type AgentCaptureOptions, type AgentViewportOptions } from './webAgentBridgeHost';
import { WebAnnotationRecorder } from './webAnnotationRecorder';
import {
  applyLocalFileScrollbar, clearAllPartitionsData, clearPartitionData, confirmFallbackPermission,
  dispatchWindowOpen, displaySnapshot, ensurePartitionSession, executeWindowOpen, existingPopupRects,
  handleBeforeInputEvent, handleCertificateError, handleConsoleMessage, handleDidFailNavigation, handleDidNavigate, handleDidStartNavigation,
  partitionFor, projectPartition, syncTabNavigation, trackGuestPopup,
} from './webSessionPartition';

export class WebBrowserService {
  private win: BrowserWindow | null = null;
  private groups = new Map<string, WebGroup>();
  /** 组代次自增器（服务级单调）：组重建不复用旧代次，供 agent 桥的 `(epoch, tabId)` 键。 */
  private groupSeq = 0;
  /** 密码管理器（V2）：捕获/填充/确认闸全在里面；send 复用主窗推送，开关跟 settings 走。 */
  readonly passwords = new WebPasswordStore({
    send: (channel, payload) => this.send(channel, payload),
    enabled: () => this.cfg().passwordManager,
  });
  private readonly downloadHost = new WebDownloadHost({
    groups: this.groups,
    activeTab: (g) => this.activeTab(g),
    send: (channel, payload) => this.send(channel, payload),
    pushState: (g) => this.pushState(g),
    findTabByWc: (wcId) => this.bridge.findTabByWc(wcId),
  });
  private readonly bridge = new WebAgentBridgeHost({
    groups: this.groups,
    getWin: () => this.win,
    tabLimit: () => this.tabLimit(),
    activeTab: (g) => this.activeTab(g),
    createGroup: (sessionId, url, root) => this.createGroup(sessionId, url, root),
    activateTab: (sessionId, tabId) => this.activateTab(sessionId, tabId),
    tabClose: (sessionId, tabId) => this.tabClose(sessionId, tabId),
    recreateTab: (g, tab) => this.recreateTab(g, tab),
    buildView: (g, tab, deferred) => this.buildView(g, tab, deferred),
    ensureDebugger: (g, tab) => this.ensureDebugger(g, tab),
    captureFlags: (tab) => this.captureFlags(tab),
    markAgentInput: (tab, method) => this.annotator.markAgentInput(tab, method),
    onLayerMessage: (g, tab, payload, executionContextId) => this.annotator.onLayerMessage(g, tab, payload, executionContextId),
    onNotifyMessage: (g, tab, payload) => this.annotator.onNotifyMessage(g, tab, payload),
    pushState: (g) => this.pushState(g),
    send: (channel, payload) => this.send(channel, payload),
  });
  private readonly annotator = new WebAnnotationRecorder({
    groups: this.groups,
    activeTab: (g) => this.activeTab(g),
    annotateSupported: (g) => {
      const tab = this.activeTab(g);
      return /^https?:/.test(tab.url) && !tab.dead && !tab.frozen;
    },
    lang: () => (this.settings.get().language === 'en' ? 'en' : 'zh'),
    theme: () => resolveMode(this.settings.get().themeMode),
    cfg: () => this.cfg(),
    ensureDebugger: (g, tab) => this.ensureDebugger(g, tab),
    ensureCapture: (g, tab) => this.ensureCapture(g, tab),
    focusMainWindow: () => this.focusMainWindow(),
    pushState: (g) => this.pushState(g),
    send: (channel, payload) => this.send(channel, payload),
  });

  private get agentTargetsNotify(): (() => void) | null {
    return () => this.bridge.notifyTargetsChanged();
  }

  constructor(private settings: SettingsStore) {}

  attach(win: BrowserWindow): void { this.win = win; }

  private send(channel: string, payload: unknown): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, payload);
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
      trackDownload: (item, wc) => this.downloadHost.trackDownload(item, wc),
      pushState: (g) => this.pushState(g),
    });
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
    timer: NodeJS.Timeout;
  } | null = null;

  /** 发起 webContents → 组路由：tab view 命中 = 普通页；popupGuests 命中 = SSO 客窗。 */
  private groupForWebContents(wc: Electron.WebContents): { g: WebGroup; guest: boolean } | null {
    for (const g of this.groups.values()) {
      for (const t of g.tabs) {
        if (t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === wc.id) return { g, guest: false };
      }
      for (const win of g.popupGuests) {
        if (!win.isDestroyed() && win.webContents.id === wc.id) return { g, guest: true };
      }
    }
    return null;
  }

  /** 统一权限闸口（全权限类型）：全局策略 allow/deny 先行；组记忆（本对话×权限类型，
   *  openExternal 为本对话×协议）命中秒回；否则推送自绘确认（主窗 React / 弹出窗原生 TS，
   *  按 popped 路由；SSO 客窗同样路由到所属组的窗口）。组外窗口（罕见竞态）回退原生框。
   *  红线：openExternal 的完整 externalURL 可能携带 SSO token，只进界面展示，绝不进日志。 */
  private async gatePermission(wc: Electron.WebContents, perm: string, cb: (ok: boolean) => void, details: unknown): Promise<void> {
    const policy = this.cfg().permissions[perm as WebPermission] ?? 'ask';
    if (policy === 'allow') { cb(true); return; }
    if (policy === 'deny') { cb(false); return; }
    const hit = this.groupForWebContents(wc);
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
    this.permPending = { requestId, g, memKey, cb, timer };
    const appName = scheme ? await lookupProtocolName(scheme) : null;
    // await 期间被顶替 / destroyGroup 了结：pending 已易主，不再推送。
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
    if (g.popped && g.popup && !g.popup.isDestroyed()) {
      // 弹出窗里页面 view 恒在 chrome 页之上：先归零隐藏，权限模态才可见。
      this.setPopupOverlay(g, true);
      g.popup.webContents.send(IPC.webPermissionAsk, ask);
    } else {
      this.send(IPC.webPermissionAsk, ask);
    }
    log.info('web.perm', 'permission asked', { sessionId: g.sessionId, key: memKey, origin, guest: hit.guest });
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
      this.setPopupOverlay(p.g, false);
    } else {
      p.g.popupOverlayOpen = false;
    }
    p.cb(allow);
  }

  // ---------- 状态推送 ----------

  /** 活动 tab（不变量：组存活期间 tabs 恒非空——最后一个 tab 关闭 = 组销毁）。 */
  private activeTab(g: WebGroup): WebTab {
    const tab = g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0];
    if (!tab) throw new Error('web group without tabs');
    return tab;
  }

  /** 全量状态 = 活动 tab 的同名状态 + 组内 tab 摘要列表（rail 数据源）。 */
  private buildState(g: WebGroup): WebViewState {
    const tab = this.activeTab(g);
    const nav = tab.view?.webContents.navigationHistory;
    const dc = this.downloadHost.counts(g.sessionId);
    return {
      sessionId: g.sessionId,
      status: tab.status,
      url: tab.url,
      title: tab.title,
      canBack: nav?.canGoBack() ?? false,
      canForward: nav?.canGoForward() ?? false,
      errorCode: tab.errorCode,
      errorText: tab.errorText,
      certError: tab.certError,
      annotating: tab.annotating,
      recording: { active: tab.recording, paused: tab.recordPaused, stepCount: tab.recordSteps.length },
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
      annotateSupported: /^https?:/.test(tab.url) && !tab.dead && !tab.frozen,
      tabs: g.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, frozen: t.frozen, keepAlive: t.keepAlive, owner: t.owner, sessionId: t.sessionId })),
      activeTabId: g.activeTabId,
      tabLimit: this.cfg().tabLimit || 8,
      devtoolsOpen: tab.devtoolsOpen,
      devtoolsMode: this.cfg().devtoolsMode,
    };
  }

  private pushState(g: WebGroup): void {
    const state = this.buildState(g);
    this.send(IPC.webEvent, state);
    // 弹出态：chrome 工具条页订阅同一份状态（地址栏/导航钮/批注钮同步）
    if (g.popup && !g.popup.isDestroyed()) {
      g.popup.webContents.send(IPC.webEvent, state);
      this.syncPopupTitle(g);
    }
    this.agentTargetsNotify?.(); // agent CDP 桥：活动 tab 集/标题/URL 可能已变（桥侧 diff，廉价幂等）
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
    const parts: string[] = [];
    const session = (g.sessionTitle ?? '').split(' · ')[0]?.trim() ?? '';
    if (session) parts.push(session);
    const page = tab.title.trim();
    if (page && page !== session) parts.push(page);
    else if (!page && tab.url) {
      try { parts.push(new URL(tab.url).host); } catch { /* about:blank 等非 URL：跳过 */ }
    }
    return parts.join(' · ') || 'CyberSlots Browser';
  }

  private pushOff(sessionId: string): void {
    this.send(IPC.webEvent, { ...WEB_VIEW_OFF, sessionId });
    this.agentTargetsNotify?.(); // 组销毁 → 桥侧摘目标
  }

  // ---------- group / tab 生命周期 ----------

  private createGroup(sessionId: string, url: string, root: string, manualInput = false): WebGroup {
    const partition = this.partitionFor(sessionId, root);
    const g: WebGroup = {
      sessionId, root, partition, epoch: ++this.groupSeq,
      tabs: [], activeTabId: '', tabSeq: 0,
      dockRect: null, dockCssRect: null, visible: false, narrowViewport: false,
      viewportPreset: this.cfg().viewportDefault,
      debugWatchWanted: false, popped: false, popup: null,
      popupOverlayOpen: false,
      popupGuests: new Set(),
      permDecisions: new Map(),
    };
    this.groups.set(sessionId, g);
    this.newTab(g, url, manualInput);
    log.info('web.view', 'group created', { sessionId, partition, url: redactUrlForTool(url) });
    return g;
  }

  /** 建 tab 的 WebContentsView（出生即隐藏，等挂载 + 渲染层报 bounds）。
   *  initDebugger=false 用于空白 tab：空 WCV 尚无 renderer 时 Page.enable 等
   *  CDP 命令会永久挂起；这类 tab 的 debugger 由 agentEnsureActiveTab 在
   *  about:blank 落盘后、或首次 loadTabUrl 前按需初始化，避免悬死命令占住
   *  Electron debugger 命令队列。 */
  private buildView(g: WebGroup, tab: WebTab, initDebugger = true): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        session: this.sessionFor(tab.partitionOverride ?? g.partition),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: true,
        // 密码管理器（V2）独立 preload 通道：只做表单字段捕获/填充，不读页面内容。
        // external 站点同样生效（企业 SSO 多在 external）——与批注的「external
        // 收紧」（仅框选截图）不冲突：那是内容采集，本通道只碰 input 值。
        // 沙箱渲染进程不支持 ESM preload，故用 CJS 产物（electron.vite.config 双格式输出）。
        preload: join(import.meta.dirname, '../preload/webview.cjs'),
      },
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

  /**
   * 本地文件导航闸门（loadTabUrl / will-navigate / window.open 三处唯一副作用出口）。
   * 命中 = 该 file: URL 内置浏览器渲染不了（纯文本/代码/json/pdf/目录/未知扩展名）。
   * 记日志只记扩展名，绝不落完整路径；有 tab 上下文时把 tab 置错误态并 pushState，
   * 面板随即进 blocking 占位（标题「页面加载失败」+ errorText 原因）。返回 true 供
   * 调用方拒绝动作（不导航 / preventDefault / deny window.open）。
   */
  private blockFileNavigation(g: WebGroup, url: string, tab?: WebTab): boolean {
    if (!isBlockedFileNavigation(url)) return false;
    log.info('web.nav', 'file navigation blocked', {
      sessionId: g.sessionId, tabId: tab?.id, ext: fileNavExt(url),
    });
    if (tab) {
      tab.status = 'error';
      tab.errorCode = FILE_NAV_BLOCKED_ERROR_CODE;
      tab.errorText = fileNavBlockedReason();
      tab.certError = undefined;
      this.pushState(g);
    }
    return true;
  }

  /**
   * 采集预热（**首次导航前的硬闸门**）：页面 target 的 Network 域只能在渲染进程存在之后
   * 才 enable，而渲染进程正是由导航创建的 —— 所以「不预热就导航」等于把首个页面的全部
   * 请求交给一个不可回收的窗口（CDP 不回放已起飞的请求；真机探针实测：网络域 ack 落在
   * +380ms，整页 6 条请求 6/6 全丢，含 document 本身）。
   *
   * 做法：先 `loadURL('about:blank')` 把 renderer 起起来（空 view 上 CDP 命令会永久挂起，
   * 实测 3s 超时 —— 所以「先 enable 再导航」这条路根本不通，必须先有 renderer），再
   * `await ensureDebugger`（Page/Runtime/DOM/Network 四条 enable 落地），之后导航目标页。
   * 预热成本实测 ~100ms，且 about:blank 不产生 HTTP 请求、也不建 Network 条目。
   * 预热失败不阻塞导航（退化成旧的 fire-and-forget 行为，总比用户点不动强）。
   */
  private warmUpCapture(g: WebGroup, tab: WebTab): Promise<void> {
    if (tab.captureWarmup) return tab.captureWarmup; // 同 tab 多次导航共享一条预热
    const warm = (async () => {
      const view = tab.view;
      if (!view || tab.dead) return;
      try {
        // 只有**空 view**（尚无已提交页面）才需要 about:blank 把 renderer 起起来：
        // CDP 命令挂起只发生在空 view（探针实测 3s 超时）。已有页面的活 view 上再预热
        // 会把正在展示的页面刷成白页（可见白闪 + 多一次导航），而 renderer 本来就在。
        if (!view.webContents.getURL()) {
          await view.webContents.loadURL('about:blank');
          // 记下白页这一条的下标（此刻它是活跃项）：稍后只摘这一条，不按 URL 猜
          try { tab.blankNavIndexes.push(view.webContents.navigationHistory.getActiveIndex()); } catch { /* 历史 API 不可用 */ }
        }
        await this.ensureDebugger(g, tab);
      } catch (err) {
        log.warn('web.debug', 'capture warmup failed', { sessionId: g.sessionId, tabId: tab.id }, err);
      }
    })();
    // 上限兜底：CDP 病态挂起时不能永久拦住首次导航。**warm 落定后必须清缓存**（C9）：
    // 否则预热失败后闸门看到「已 resolve 的 race」，之后每次导航都放行、再不重试。
    // 清缓存必须身份比对：destroyView 置 null 后旧 warm 迟到落定，不得清掉新 warm。
    const raced = Promise.race([warm, sleep(CAPTURE_WARMUP_MAX_MS)]);
    const clearWarmup = (): void => {
      if (isCurrentCaptureWarmup(tab.captureWarmup, raced)) tab.captureWarmup = null;
    };
    // warm 与 raced 任一落定都清缓存：warm 永久悬挂时 raced 超时后必须允许重试。
    void warm.then(clearWarmup, clearWarmup);
    void raced.then(clearWarmup, clearWarmup);
    tab.captureWarmup = raced;
    return raced;
  }

  /** 确保采集域就绪（抽屉/增量的按需补挂）：已导航的 tab 直接补挂 debugger；
   *  还没导航过的空白 tab 不能直接补挂 —— 此刻没有 renderer，CDP 命令会永久挂起，
   *  必须先走预热把 renderer 起起来。 */
  private async ensureCapture(g: WebGroup, tab: WebTab): Promise<void> {
    if (isCaptureReady(this.captureFlags(tab))) return;
    if (!tab.url) {
      await this.warmUpCapture(g, tab);
      return;
    }
    await this.ensureDebugger(g, tab);
  }

  /** 摘掉预热那一步留下的 about:blank 历史项：后退键不该退到一张白页。
   *  只能在真实导航 commit 之后调用（`removeEntryAtIndex` 不能删当前活跃项）。
   *  **只删自己记录的那一条**：下标取自预热那一刻的活跃项，删前再核对 URL 仍是 about:blank ——
   *  按「找第一个 about:blank」会误删用户页面自己停在白页的历史项（popup / SSO 回跳常见）。 */
  private dropBlankHistoryEntry(tab: WebTab): void {
    const idxs = tab.blankNavIndexes.splice(0).sort((a, b) => b - a); // 倒序：删高位不挪低位
    if (!idxs.length) return;
    const nav = tab.view?.webContents.navigationHistory;
    if (!nav) return;
    try {
      const entries = nav.getAllEntries();
      for (const i of idxs) {
        if (entries[i]?.url !== 'about:blank') continue; // 索引漂移/已被顶替：宁可不删
        nav.removeEntryAtIndex(i);
      }
    } catch { /* 历史 API 不可用：白页项留在栈里，不影响采集 */ }
  }

  /** 指定 tab 加载 URL（面板导航 / 新 tab 首载 / 冻结重建 / window.open 回退共用）。 */
  private loadTabUrl(g: WebGroup, tab: WebTab, rawUrl: string, manualInput = false): void {
    // manualInput 只由地址栏导航传入：允许裸本地路径；其余入口保持严格协议判定。
    const target = manualInput ? normalizeAddressBarInput(rawUrl) : normalizeNavUrl(rawUrl);
    if (!target || !tab.view || tab.dead) return;
    // 地址栏主动输入 / tab 首载 / 冻结重建同一条闸门：不可渲染的本地文件不导航。
    if (this.blockFileNavigation(g, target, tab)) return;
    tab.status = 'loading';
    tab.errorCode = undefined; tab.errorText = undefined; tab.certError = undefined;
    this.pushState(g);
    log.info('web.nav', 'loadURL', { sessionId: g.sessionId, tabId: tab.id, target: redactUrlForTool(target) });
    const seq = ++tab.navSeq;
    void (async () => {
      // 采集闸门：view 刚建 / 冻结重建后 Network 域尚未 enable，先预热再导航。
      if (!tab.captureReady) {
        await this.warmUpCapture(g, tab);
        // 预热期间可能又来了一次导航（地址栏连续输入 / window.open 竞速）：让最新那次落地。
        if (seq !== tab.navSeq || tab.dead) return;
      }
      const wc = tab.view?.webContents;
      if (!wc || tab.dead || seq !== tab.navSeq) return;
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
          log.warn('web.nav', 'loadURL rejected', { sessionId: g.sessionId, tabId: tab.id, target: redactUrlForTool(target) }, err);
        });
    })();
  }

  /** 组内页签上限（tabLimit 未配置时默认 8）：newTab / agent tab / window.open
   *  策略 / 右键菜单置灰共用同一口径 —— 各写一份 `|| 8` 会在改默认值时漂移。 */
  private tabLimit(): number {
    return this.cfg().tabLimit || 8;
  }

  /** 新建 tab 并激活（「+」/ window.open 同源 / 建组首个 tab）。超限（tabLimit）返回 null。 */
  private newTab(g: WebGroup, url: string, manualInput = false): WebTab | null {
    if (g.tabs.length >= this.tabLimit()) {
      log.warn('web.tab', 'tab limit reached', { sessionId: g.sessionId, limit: this.cfg().tabLimit });
      return null;
    }
    const tab: WebTab = {
        id: `tab-${++g.tabSeq}`, owner: 'user', sessionId: g.sessionId, view: null, frozen: false, keepAlive: true, zeroMounted: false,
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
      domPickPending: null, domPickTimer: null,
      dead: false, devtoolsOpen: false, lastActiveAt: Date.now(),
      dbg: null, debuggerDeferred: false, mainFrameId: null, isoContextId: null,
      layerContexts: new Map(),
    };
    g.tabs.push(tab);
    tab.view = this.buildView(g, tab, !!url);
    log.info('web.tab', 'tab created', { sessionId: g.sessionId, tabId: tab.id, url: redactUrlForTool(url) });
    this.activateTab(g.sessionId, tab.id); // 内含挂载 / enforceTabLru / pushState
    if (url) this.loadTabUrl(g, tab, url, manualInput);
    return tab;
  }

  /**
   * 激活 tab：旧 view removeChildView → 新 view addChildView 并重放 dockRect/popup fit
   * （§4 多 tab：一个时刻只挂载活动 tab 的 view）。冻结 tab 先惰性重建 view 并加载
   * 记录的 url。切出 tab 的批注模式直接取消（最简单语义），debugWatch 跟随新 tab。
   */
  activateTab(sessionId: string, tabId: string): void {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return;
    if (tab.id === g.activeTabId && !tab.frozen) return;
    const prev = this.activeTab(g);
    if (prev && prev.id !== tab.id) {
      if (prev.annotating) {
        prev.annotating = false;
        void this.annotator.evalInLayer(g, prev, 'window.__cyberAnnotate && window.__cyberAnnotate.setActive(false)').catch(() => undefined);
      }
      // 录制**刻意偏离**批注的「切走即取消」语义：取消 = 丢数据，不可接受。
      // 步骤归属各自 tab，切走只卸监听（暂停捕获），切回续录——页内条随新 tab 隐藏。
      if (prev.recording) {
        void this.annotator.evalInLayer(
          g, prev, 'window.__cyberAnnotate && window.__cyberAnnotate.setRecord(false)',
        ).catch(() => undefined);
      }
      this.resolveDomPick(prev, null); // 挂起中的 DOM 拾取随切 tab 兑现 null
      prev.debugWatch = false;
      prev.debugPending = { console: [], network: [] };
      if (prev.debugFlushTimer) { clearTimeout(prev.debugFlushTimer); prev.debugFlushTimer = null; }
      this.unmountTab(g, prev);
    }
    g.activeTabId = tab.id;
    tab.lastActiveAt = Date.now();
    if (tab.frozen) {
      // 冻结重建：view 已销毁，惰性重建并加载记录的 url（§4 后台 tab 冻结恢复）
      tab.frozen = false;
      // 手动休眠过的 tab 被重新激活 = 用户又要它活着：恢复默认保活态。
      tab.keepAlive = true;
      tab.status = 'ready';
      tab.view = this.buildView(g, tab, !!tab.url);
      this.mountTab(g, tab);
      if (tab.url) this.loadTabUrl(g, tab, tab.url);
    } else {
      this.mountTab(g, tab);
    }
    tab.debugWatch = g.debugWatchWanted;
    this.enforceTabLru(g);
    // 切回录制的 tab：重新装上录制监听（计数/计时续接，不丢已录步骤）
    if (tab.recording && tab.id === g.activeTabId) void this.annotator.applyRecordState(g, tab, {});
    this.pushState(g);
    log.info('web.tab', 'tab activated', { sessionId, tabId: tab.id });
  }

  /** 切到相邻 tab（冻结/关闭活动 tab 前用）：优先右侧，其次左侧。 */
  private activateNeighbor(g: WebGroup, tab: WebTab): void {
    const i = g.tabs.findIndex((t) => t.id === tab.id);
    const next = g.tabs[i + 1] ?? g.tabs[i - 1];
    if (next) this.activateTab(g.sessionId, next.id);
  }

  /** 新建 tab（webTabNew；url 缺省 = 空白 tab 等地址栏输入）。 */
  tabNew(sessionId: string, url?: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    this.newTab(g, url ?? '');
  }

  /** 关闭 tab（webTabClose）：关活动 tab 先切相邻；最后一个 = 视图回 off（等同原 destroyView 效果）。 */
  tabClose(sessionId: string, tabId: string): void {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return;
    if (g.tabs.length <= 1) { this.close(sessionId); return; }
    if (tab.id === g.activeTabId) this.activateNeighbor(g, tab);
    // 关 tab = 该 tab 的录制清单随之消失：未交付的裁图登记一并回收
    // （登记按 tab 分账后，组销毁之外的这条路必须自己收口，否则永久残留）。
    this.sweepRecordCrops(tab);
    this.destroyView(g, tab);
    g.tabs = g.tabs.filter((t) => t.id !== tabId);
    if (
      tab.ephemeralPartition &&
      tab.partitionOverride &&
      !g.tabs.some((t) => t.partitionOverride === tab.partitionOverride)
    ) {
      void clearPartitionData(this.sessionFor(tab.partitionOverride), false).catch(() => undefined);
    }
    this.pushState(g);
    log.info('web.tab', 'tab closed', { sessionId, tabId });
  }

  /** 冻结/解冻 tab（webTabFreeze）：冻结 = 销毁 view 保留 tab（记 url/title），激活时惰性重建；
   *  解冻 = 激活（走惰性重建路径）。冻结活动 tab 先切相邻 tab；单 tab 拒绝（≈ 关闭视图）。
   *
   *  **默认保活**后的语义：这是**手动休眠**入口 —— 用户主动点雪花表示「这个页面我不要了、
   *  可以释放」，故冻结时把 `keepAlive` 置回 false（此后可被 LRU 回收）；解冻（激活）时
   *  恢复 `keepAlive = true`（回到默认保活态）。 */
  setTabFrozen(sessionId: string, tabId: string, frozen: boolean): void {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return;
      // agent tab 禁止 freeze（后台 WCV 必须对象存活，CDP 才有附着点）。
      if (tab.owner === 'agent') return;
    if (!frozen) { this.activateTab(sessionId, tabId); return; }
    if (tab.frozen) return;
    if (tab.id === g.activeTabId) {
      if (g.tabs.length < 2) return;
      this.activateNeighbor(g, tab);
    }
    tab.keepAlive = false; // 手动休眠 = 放弃保活，允许后续 LRU 回收
    this.freezeTab(g, tab);
    this.pushState(g);
  }

  /** 销毁 view 保留 tab 条目（url/title 留作 rail 展示与重建加载）。永不冻活动 tab、
   *  agent tab 与 keepAlive（保活）tab。 */
  private freezeTab(g: WebGroup, tab: WebTab): void {
    if (tab.id === g.activeTabId || tab.frozen || tab.owner === 'agent' || tab.keepAlive) return;
    tab.annotating = false;
    tab.devtoolsOpen = false;
    tab.dead = false;
    this.destroyView(g, tab);
    tab.frozen = true;
    log.info('web.tab', 'tab frozen', { sessionId: g.sessionId, tabId: tab.id });
  }

  /** 组内 LRU（§4 资源纪律）：存活（非冻结）view 数 ≤ viewLruLimit，
   *  超出自动冻结最久未活动的后台 tab。
   *
   *  **默认保活后本 LRU 实际不再触发**：user tab 出生即 keepAlive=true，而
   *  `pickLruVictim` 排除 keepAlive（webLru.ts）—— 这是用户明确选择的取舍
   *  （「默认一律保活」，切走仍收消息）。释放内存靠**手动**：页签雪花按钮休眠
   *  （setTabFrozen 会置 keepAlive=false，此后本 LRU 才可能回收它）。
   *  每组的硬上界仍是 tabLimit（默认 8），故内存按「打开的会话数 × 8」有界增长。 */
  private enforceTabLru(g: WebGroup): void {
    const limit = this.cfg().viewLruLimit || 3;
    for (;;) {
      const victim = pickLruVictim(g.tabs, limit, g.activeTabId);
      if (!victim) return;
      this.freezeTab(g, victim);
    }
  }

  /** 挂载 tab 的 view 到当前宿主（主窗 dock 或 popup）并重放布局。 */
  private mountTab(g: WebGroup, tab: WebTab): void {
    const view = tab.view;
    if (!view) return;
    if (tab.zeroMounted) {
      try { if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view); } catch { /* noop */ }
      try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
      tab.zeroMounted = false;
    }
    if (g.popped && g.popup && !g.popup.isDestroyed()) {
      g.popup.contentView.addChildView(view);
      this.fitPopup(g); // P3 实证①：迁移后必须立即 setBounds
    } else if (this.win && !this.win.isDestroyed()) {
      this.win.contentView.addChildView(view);
      view.setBounds(g.dockRect ?? OFF);
      g.visible = g.dockRect !== null;
      this.maybeEmitAgentViewReady(g);
    } else {
      g.visible = false;
    }
    view.webContents.setBackgroundThrottling(!tab.keepAlive);
    this.applyViewport(g);
  }

  /** 卸载 tab 的 view。**保活 tab 不真卸载**：改挂零 bounds（保留 attached +
   *  不节流），让后台页继续跑（收消息/发通知）。非保活才真正摘挂载 + 限流。
   *  零 bounds 挂载形态复用 agentMountZeroBounds（后台 agent tab 同款）。
   *
   *  **宿主必须与 mountTab 同源**（弹窗态挂 popup、否则主窗）：只认主窗会把弹出窗里
   *  的页面搬回主窗零 bounds —— 表现为「弹窗切 tab 时旧页消失」。 */
  private unmountTab(g: WebGroup, tab: WebTab): void {
    const view = tab.view;
    if (!view) return;
    const popupHost = g.popped && g.popup && !g.popup.isDestroyed() ? g.popup : null;
    const mainHost = this.win && !this.win.isDestroyed() ? this.win : null;
    const host = popupHost ?? mainHost;
    if ((tab.keepAlive || tab.owner === 'agent') && host && !view.webContents.isDestroyed()) {
      // 保活：换宿主到零 bounds（先摘两个宿主再挂回，避免重复 addChildView）。
      try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
      try { if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view); } catch { /* noop */ }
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
    try { if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view); } catch { /* noop */ }
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
    view.webContents.setBackgroundThrottling(!tab.keepAlive);
    tab.zeroMounted = false;
  }

  /** 销毁 tab 的 view（冻结/关 tab/崩溃重建/组销毁共用）：
   *  CDP detach、定时器清、挂起拾取兑现 null、摘挂载、关 webContents。 */
  private destroyView(g: WebGroup, tab: WebTab): void {
    const wcId = tab.view?.webContents.id;
    try { if (tab.dbg?.isAttached()) tab.dbg.detach(); } catch { /* noop */ }
    tab.dbg = null; tab.isoContextId = null;
    tab.captureEpoch++;
    // 采集就绪随 view 一起作废：冻结重建后首次导航要重新预热（否则首个页面请求全丢）。
    // frame/layer 标志同清：它们描述的是已销毁 view 的阶段进度。
    Object.assign(tab, clearedCaptureState());
    tab.captureWarmup = null;
    // 旧 view 的 init 可能永久悬挂（空 view 上 Page.enable 不回包）：清单飞缓存，
    // 否则下一次 ensureDebugger 会一直 await 这条旧 promise（net 阶段无超时）。
    tab.initPromise = null;
    if (wcId !== undefined) this.bridge.clearCdpSub(wcId); // 桥的页面会话订阅随 view 销毁
    if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    tab.debugPending = { console: [], network: [] };
    clearNetBuffers(tab);
    tab.netSessions.clear(); tab.netDisabledSessions.clear(); tab.blankNavIndexes.length = 0; // 子 target 登记与白页下标随 view 一起丢（重建后是全新 target）
    this.resolveDomPick(tab, null); // 挂起中的 DOM 拾取随视图销毁兑现 null
    const view = tab.view;
    tab.view = null;
    tab.zeroMounted = false;
    if (!view) return;
    try { view.webContents.close(); } catch { /* noop */ }
    try { if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view); } catch { /* noop */ }
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.contentView.removeChildView(view); } catch { /* noop */ }
  }

  /** 崩溃/unresponsive 后原地重建：销毁 view 重开，保留 URL（活动 tab 重挂载）。 */
  private recreateTab(g: WebGroup, tab: WebTab): void {
    const url = tab.url;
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
    log.info('web.view', 'tab recreated after crash', { sessionId: g.sessionId, tabId: tab.id, url: redactUrlForTool(url) });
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
      if (this.blockFileNavigation(g, details.url, tab)) details.preventDefault();
    });
    wc.on('did-start-loading', () => {
      tab.status = 'loading';
      tab.errorCode = undefined; tab.errorText = undefined; tab.certError = undefined;
      this.pushState(g);
    });
    wc.on('did-stop-loading', () => {
      if (tab.status === 'loading') tab.status = 'ready';
      syncNav();
      if (tab.id === g.activeTabId) this.applyViewport(g);
      this.bridge.reapplyTabAgentViewport(g, tab);
      if (tab.annotating) void this.annotator.rearmAnnotation(g, tab);
      if (tab.recording && tab.id === g.activeTabId) void this.annotator.applyRecordState(g, tab, {});
    });
    wc.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      handleDidStartNavigation(id, tab, isMainFrame, (ch, payload) => this.send(ch, payload), details.isSameDocument || isInPlace);
    });
    wc.on('did-navigate', () => {
      handleDidNavigate(id, tab, true, (ch, payload) => this.send(ch, payload));
      syncNav();
      this.bridge.reapplyTabAgentViewport(g, tab);
    });
    wc.on('did-navigate-in-page', syncNav);
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      this.pushState(g);
    });
    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      handleDidFailNavigation(tab, isMainFrame);
      if (!isMainFrame || code === -3) return;
      log.warn('web.nav', 'did-fail-load', { sessionId: id, code, desc });
      tab.status = 'error';
      tab.errorCode = code;
      tab.errorText = desc;
      this.pushState(g);
    });
    wc.on('did-finish-load', () => log.info('web.nav', 'did-finish-load', { sessionId: id, url: redactUrlForTool(wc.getURL()) }));
    wc.on('dom-ready', () => {
      void this.applyLocalFileScrollbar(g, tab, wc);
      void this.annotator.ensureNotifyInjected(g, tab).catch(() => undefined);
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
        g, tab, event, url, error, fingerprint: certificate.fingerprint,
        callback, isMainFrame, pushState: (grp) => this.pushState(grp),
      });
    });

    wc.on('preload-error', (_e, preloadPath, error) => {
      log.error('web.preload', 'preload failed', { sessionId: id, preloadPath }, error);
    });

    wc.on('console-message', (details) => {
      handleConsoleMessage({
        g, tab, level: details.level, message: details.message,
        sourceId: details.sourceId, lineNumber: details.lineNumber,
        debugPush: (grp, t, kind, entry) => this.bridge.debugPush(grp, t, kind, entry),
        pushState: (grp) => this.pushState(grp),
      });
    });

    wc.setWindowOpenHandler((details) =>
      dispatchWindowOpen({
        g, details, openerUrl: wc.getURL(), tab,
        rules: this.cfg().ownershipRules,
        tabLimit: this.tabLimit(),
        blockFileNavigation: (grp, url, t) => this.blockFileNavigation(grp, url, t),
        executeWindowOpen: (grp, d, t, gw) => this.executeWindowOpen(grp, d, t, gw),
      }));
    wc.on('did-create-window', (win) => this.trackGuestPopup(g, win));

    wc.on('before-input-event', (event, input) => {
      handleBeforeInputEvent({
        id, tab, event, input,
        send: (ch, payload) => this.send(ch, payload),
        toggleDevtools: (sid) => this.toggleDevtools(sid),
        annotate: (sid, active) => this.annotate(sid, active),
        setRecord: (sid, active) => this.setRecord(sid, active),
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

  private executeWindowOpen(g: WebGroup, d: WindowOpenDecision, tab?: WebTab, guestWin?: BrowserWindow): Electron.WindowOpenHandlerResponse {
    return executeWindowOpen({
      g, d, tab, guestWin,
      loadTabUrl: (grp, t, target) => this.loadTabUrl(grp, t, target),
      newTab: (grp, target) => this.newTab(grp, target),
      sessionFor: (partition) => this.sessionFor(partition),
    });
  }

  private trackGuestPopup(g: WebGroup, win: BrowserWindow): void {
    trackGuestPopup({
      g, win,
      activeTab: (grp) => this.activeTab(grp),
      cfg: () => this.cfg(),
      tabLimit: () => this.tabLimit(),
      blockFileNavigation: (grp, url) => this.blockFileNavigation(grp, url),
      executeWindowOpen: (grp, d, gw) => this.executeWindowOpen(grp, d, undefined, gw),
    });
  }

  // ---------- 公开操作 ----------

  getState(sessionId: string): WebViewState {
    const g = this.groups.get(sessionId);
    return g ? this.buildState(g) : { ...WEB_VIEW_OFF, sessionId };
  }

  noteUrl(root: string, url: string, sessionId?: string): void { poolNoteUrl(root, url, sessionId); }

  async open(sessionId: string, url: string, root: string): Promise<void> {
    const existing = this.groups.get(sessionId);
    if (existing) {
      // 程序化打开（聊天链接 / 终端 URL / 通知）：严格归一化，不享受地址栏的裸路径放宽。
      if (url) this.navigateExisting(existing, url);
      this.pushState(existing);
      return;
    }
    this.createGroup(sessionId, url, root);
    this.evictLru(sessionId);
  }

  /**
   * 地址栏导航（手动输入）= 活动 tab 导航；组尚未建立时按地址栏语义就地建组。
   * **唯一**允许裸本地路径（`/…`、`C:\…`、`\\host\share\…`）的入口，见
   * `normalizeAddressBarInput`。程序化打开走 `navigateExisting` / `loadTabUrl` 默认严格档。
   */
  navigate(sessionId: string, url: string, root = ''): void {
    const g = this.groups.get(sessionId);
    if (!g) {
      if (!url.trim()) return;
      this.createGroup(sessionId, url, root, true);
      this.evictLru(sessionId);
      return;
    }
    const tab = this.activeTab(g);
    if (tab.dead || tab.frozen) return;
    this.loadTabUrl(g, tab, url, true);
  }

  /** 程序化 URL 导航（非地址栏）：严格只认显式协议。 */
  private navigateExisting(g: WebGroup, url: string): void {
    const tab = this.activeTab(g);
    if (tab.dead || tab.frozen) return;
    this.loadTabUrl(g, tab, url);
  }

  goBack(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (g) this.activeTab(g).view?.webContents.navigationHistory.goBack();
  }

  goForward(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (g) this.activeTab(g).view?.webContents.navigationHistory.goForward();
  }

  reload(sessionId: string, hard: boolean): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    if (tab.dead) { this.recreateTab(g, tab); return; }
    const wc = tab.view?.webContents;
    if (!wc) return;
    if (hard) void wc.session.clearCache().finally(() => wc.reloadIgnoringCache());
    else wc.reload();
  }

  close(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    this.destroyGroup(g);
    this.pushOff(sessionId);
  }

  private destroyGroup(g: WebGroup): void {
    // 挂起的权限闸属于本组：按拒了结并收弹窗（须先于 popup 销毁）。
    if (this.permPending?.g === g) this.settlePermPending(null, 'deny');
    // 录制中途销毁（归档/删除会话/切走 LRU）：未交付的裁图中转区必须回收
    // （已交付确认的目录早已脱离登记，不影响消息里已引用的附件）。
    for (const tab of g.tabs) this.sweepRecordCrops(tab);
    sweepNetFiles();
    // 弹出态：destroy 销毁 popup（连带其 child view），不触发 close 回嵌
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.destroy(); g.popup = null; } catch { /* noop */ }
    // window.open 客窗随组销毁（outlivesOpener 解了 opener 连坐，此处统一兜底防孤儿）
    for (const p of g.popupGuests) { try { if (!p.isDestroyed()) p.destroy(); } catch { /* noop */ } }
    g.popupGuests.clear();
    const isoPartitions = new Set<string>();
    for (const tab of g.tabs) {
      if (tab.partitionOverride && !tab.partitionOverride.startsWith('persist:')) {
        isoPartitions.add(tab.partitionOverride);
      }
      this.destroyView(g, tab);
    }
    g.tabs = [];
    for (const part of isoPartitions) {
      void clearPartitionData(this.sessionFor(part), false).catch(() => undefined);
    }
    this.bridge.clearViewReadySubs(g.sessionId);
    this.downloadHost.clearCountsCache(g.sessionId);
    this.groups.delete(g.sessionId);
  }

  /** LRU：常驻组数超限销毁最久未用的（Map 插入序 ≈ 使用序，touch 时 bump 到尾部）。
   *  **含保活 tab 的组受保护**（否则切去别的会话就把挂着的页面连组销毁了）；
   *  安全阀：若全受保护导致无法收敛，按序销毁「无保活 tab 的组」，实在没有就接受超限
   *  并留痕（宁可多占内存，也不静默杀掉用户明确要保活的页面）。 */
  private evictLru(keepSessionId: string): void {
    const limit = this.cfg().viewLruLimit || 3;
    let overLimitLogged = false;
    for (const [id, g] of [...this.groups]) {
      if (this.groups.size <= limit) break;
      if (id === keepSessionId) continue;
      if (!shouldEvictGroup(g.tabs)) continue; // 含保活 tab → 整组受保护
      this.destroyGroup(g);
      this.pushOff(id);
    }
    if (this.groups.size > limit && !overLimitLogged) {
      overLimitLogged = true;
      log.warn('web.lru', 'groups over limit (all remaining protected by keep-alive)', {
        size: this.groups.size, limit,
      });
    }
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
    // 单可见不变量：给某会话设界 → 其余全部归零
    for (const other of this.groups.values()) {
      if (other.sessionId !== sessionId && other.visible) {
        this.activeTab(other).view?.setBounds(OFF);
        other.visible = false;
      }
    }
    const tab = this.activeTab(g);
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      g.dockRect = null;
      g.dockCssRect = null;
      tab.view?.setBounds(OFF);
      if (g.visible) log.debug('web.bounds', 'view hidden', { sessionId });
      g.visible = false;
      this.bridge.reapplyTabAgentViewport(g, tab);
      return;
    }
    // 渲染层给的是 CSS px（getBoundingClientRect），setBounds 要 DIP：在此单点换算
    // （纯函数 cssPxToDip，与弹出窗 chrome 让位同口径）。
    // 同时留一份**原始 CSS 矩形**：缩放变化时渲染层不会重报（zoom 不触发 RO/resize），
    // 只能靠这份原值按新 zoom 重算 —— 存 DIP 再除新 zoom 是错的（旧 zoom 已丢失）。
    g.dockCssRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    g.lastKnownDockCssRect = g.dockCssRect;
    const r = cssPxToDip(rect, this.mainZoom());
    g.dockRect = r;
    tab.view?.setBounds(r);
    g.visible = true;
    this.maybeEmitAgentViewReady(g);
    log.debug('web.bounds', 'setBounds', { sessionId, ...r });
    const narrow = r.width < WEB_NARROW_VIEWPORT_PX;
    if (narrow !== g.narrowViewport) { g.narrowViewport = narrow; this.pushState(g); }
    this.applyViewport(g);
  }

  hideAll(): void {
    for (const g of this.groups.values()) {
      if (g.visible) { this.activeTab(g).view?.setBounds(OFF); g.visible = false; }
    }
  }

  // ---------- 弹出模式（V1b §3.3）：活动 tab 的 WCV 在主窗 dock 与独立窗口间迁移 ----------

  private popupSaveTimer: ReturnType<typeof setTimeout> | null = null;

  popToggle(sessionId: string, title?: string): void {
    const g = this.groups.get(sessionId);
    if (!g || this.activeTab(g).dead) return;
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

  /** 把窗口唤回前台：隐藏先 show、最小化先 restore，再 focus。 */
  private bringToFront(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  }

  /** 把主窗唤回前台：popup 回嵌 / 发送报错确认框需要用户在主窗操作。 */
  private focusMainWindow(): void {
    if (this.win) this.bringToFront(this.win);
  }

  /** 弹出窗「激活窗口」（V1.5 §3.3）：把独立窗口唤回前台 —— 开窗太多或已被
   *  最小化时，主窗面板给一个确定性的找回入口，不必去任务栏翻。
   *  未弹出 / 窗口已销毁静默 no-op（按钮侧靠 popped 禁用，这里兜底）。 */
  popupFocus(sessionId: string): void {
    const popup = this.groups.get(sessionId)?.popup;
    if (!popup || popup.isDestroyed()) return;
    this.bringToFront(popup);
    log.info('web.pop', 'popup brought to front', { sessionId });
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
    return Math.round(POPUP_CHROME_TOTAL_H * zoom);
  }

  /** popup 内 view 铺满 chrome 以下区域（自绘 chrome 条 = 页签 + 工具条，按缩放换算 DIP）。 */
  private fitPopup(g: WebGroup): void {
    const popup = g.popup;
    const view = this.activeTab(g)?.view;
    if (!popup || popup.isDestroyed() || !view) return;
    const b = popup.getContentBounds();
    const chrome = this.popupChromeDip(popup);
    view.setBounds(popupViewBounds(b, chrome, g.popupOverlayOpen));
    // 权限确认隐藏期间 applyViewport 会因 0×0 早退；恢复时由这里重放当前预设，
    // 避免「隐藏期间改了缩放/视口，恢复后仍是旧模拟」的陈旧态。
    this.applyViewport(g);
    this.maybeEmitAgentViewReady(g);
  }

  /** 权限确认浮层开/关：置标志并立即重排 popup 内页面 view（隐藏/恢复）。 */
  private setPopupOverlay(g: WebGroup, open: boolean): void {
    if (g.popupOverlayOpen === open) return;
    g.popupOverlayOpen = open;
    if (g.popped && g.popup && !g.popup.isDestroyed()) this.fitPopup(g);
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
      // dock 内嵌：用**原始 CSS 矩形**按新 zoom 重算（渲染层不会重报，见 setBounds 注释）
      const view = this.activeTab(g).view;
      if (!view || !g.visible || !g.dockCssRect) continue;
      const next = cssPxToDip(g.dockCssRect, this.mainZoom());
      view.setBounds(next);
      g.dockRect = next;
    }
  }

  private popOut(g: WebGroup, title?: string): void {
    const tab = this.activeTab(g);
    const view = tab.view;
    if (g.popped || !view || !this.win || this.win.isDestroyed()) return;
    // 新弹出的窗口不得继承上一次弹出期间的权限浮层隐藏态。
    g.popupOverlayOpen = false;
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
      autoHideMenuBar: true,
      backgroundColor: chrome.bg,
      icon: appIconPath(),
      // 与主窗一致：隐藏系统标题栏，右上角原生窗口控制按钮区背景全透明交给页面
      // （顶部 36px 自绘页签条已按 env(titlebar-area-x/width) 双侧让位并自绘同色底）。
      // Linux 不用 WCO（三键由渲染层自绘，见 usesNativeWindowControls，契约 144）。
      titleBarStyle: 'hidden',
      ...(usesNativeWindowControls()
        ? { titleBarOverlay: { color: WCO_OVERLAY_COLOR, symbolColor: chrome.symbol, height: POPUP_TABSTRIP_H } }
        : {}),
      title: this.popupTitle(g, tab),
      show: false,
      webPreferences: {
        // 与主窗同款 preload / 隔离配置：chrome 页直接用 window.cyberslots.* 既有 API
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        // 首帧主题：preload 会在页面脚本前挂 <html data-theme>，避免 popup.html
        // 默认深色占位在浅色/白色主题下闪一帧。
        additionalArguments: [`--cs-theme=${mode}`],
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try { popup.setIcon(appIconPath()); } catch { /* noop */ }
    applyWindowTheme(popup, { mode }, POPUP_TABSTRIP_H);
    attachWindowChromeState(popup);
    // 标题钉住：popup.html 自带静态 <title>CyberSlots Browser</title>，chrome 页一提交
    // 就会经 page-title-updated 把窗口标题（任务栏 / Alt+Tab / 窗口列表）覆盖成那句
    // 通用串 —— 两个弹出窗在任务栏完全同名，分不清哪个是哪个对话。
    // 这里拦下事件并恒定回写 popupTitle（对话标题在首位），让 OS 层与页签条最左的
    // 会话胶囊同源；此后活动页面换标题由 pushState → syncPopupTitle 继续跟随。
    popup.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      this.syncPopupTitle(g);
    });
    this.win.contentView.removeChildView(view);
    // P19/P20 实证：view 挂进「自身页面未提交」的 popup，chrome 页提交重建合成器表面时
    // 有概率连带 view 不再出新帧（弹窗全黑）。故先摘出待命，等 chrome 页 did-finish-load
    // 后再挂入 + show；800ms 兜底直接挂（宁可冒黑屏险也不永隐）。
    const fit = (): void => this.fitPopup(g);
    g.popped = true;
    g.popup = popup;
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
    const attachAndShow = (): void => {
      if (attached || popup.isDestroyed()) return;
      attached = true;
      // 兜底窗口内若已切 tab（本 view 被卸载），挂载权归 mountTab，这里只负责 show
      if (this.activeTab(g)?.view === view) {
        try { popup.contentView.addChildView(view); } catch { /* noop */ }
        fit(); // P3 实证①：迁移后 bounds 冻结在旧值，必须立即 setBounds 填满新宿主
      }
      popup.show();
    };
    popup.webContents.once('did-finish-load', attachAndShow);
    setTimeout(attachAndShow, 800);
    popup.on('resize', () => { fit(); this.savePopupBounds(popup); });
    popup.on('move', () => this.savePopupBounds(popup));
    // 用户点 X 关 popup = 回嵌 dock（不销毁页面）；destroy() 不触发 close（destroyGroup 路径）
    popup.on('close', () => this.popIn(g, true));
    popup.on('closed', () => { if (g.popup === popup) g.popup = null; });
    this.pushState(g);
    log.info('web.pop', 'popped out', { sessionId: g.sessionId });
  }

  /** 回嵌：view 迁回主窗归零待命，渲染层占位 div 复位后重新上报 bounds（closing=true = 由 popup 的 close 事件触发，窗口自身正在关闭无需再毁）。 */
  private popIn(g: WebGroup, closing = false): void {
    if (!g.popped) return;
    // 权限确认仍挂在弹出窗上时回嵌：先按拒绝兑现（否则请求会一直挂到 60s
    // 超时，模态也随 popup 一起消失）。
    if (this.permPending?.g === g) this.settlePermPending(null, 'deny');
    const popup = g.popup;
    const view = this.activeTab(g).view;
    g.popped = false;
    g.popup = null;
    // 回嵌后不再有 popup chrome 上的权限浮层；防止下次弹出继承陈旧隐藏态。
    g.popupOverlayOpen = false;
    if (view) {
      try { if (popup && !popup.isDestroyed()) popup.contentView.removeChildView(view); } catch { /* noop */ }
      if (this.win && !this.win.isDestroyed()) this.win.contentView.addChildView(view);
      view.setBounds(OFF);
    }
    g.visible = false;
    if (popup && !popup.isDestroyed() && !closing) popup.destroy();
    this.pushState(g);
    this.focusMainWindow();
    log.info('web.pop', 'docked back', { sessionId: g.sessionId });
  }

  /** 位置记忆：拖拽/缩放后 600ms 防抖落盘（§3.3 settings.browser.popupBounds）。 */
  private savePopupBounds(popup: BrowserWindow): void {
    if (this.popupSaveTimer) clearTimeout(this.popupSaveTimer);
    this.popupSaveTimer = setTimeout(() => {
      this.popupSaveTimer = null;
      if (popup.isDestroyed() || popup.isMinimized()) return;
      this.settings.set({ browser: { ...this.cfg(), popupBounds: popup.getNormalBounds() } });
    }, 600);
  }

  // ---------- 视口档位（§8.3；组级设置，作用于活动 tab 的 view） ----------

  setViewport(sessionId: string, preset: WebViewportPreset): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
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
    const spec = WEB_VIEWPORT_PRESETS.find((p) => p.id === g.viewportPreset);
    if (!spec) { view.webContents.disableDeviceEmulation(); return; }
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

  // ---------- DevTools / 查找 ----------

  /** 页内查找（Ctrl+F）：view 聚焦时由主进程 before-input-event 拦下后调用。 */
  findInPage(sessionId: string, text: string, findNext = false): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const wc = this.activeTab(g).view?.webContents;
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

  toggleDevtools(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    const wc = tab.view?.webContents;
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
    const wc = tab.view?.webContents;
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
    if (wc.isDestroyed() || this.groups.get(g.sessionId) !== g || !g.tabs.includes(tab)) return;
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

  /** 「信任此站点」：当前 certError 的 host+fingerprint 写入白名单并硬重载 */
  trustCert(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    if (!tab.certError) return;
    const list = [...(this.cfg().trustedCerts ?? []), tab.certError];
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
        this.destroyGroup(g);
        this.pushOff(id);
      }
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

  importChrome(req: WebChromeImportRequest): Promise<WebChromeImportResult> {
    return importChromeData(req);
  }

  chromeHistory(): WebChromeHistoryEntry[] {
    return listChromeHistory();
  }

  chromeHistoryRemove(url: string): WebChromeHistoryEntry[] {
    return removeChromeHistory(url);
  }

  bookmarks(): WebBookmark[] {
    return bookmarkList();
  }

  bookmarkAdd(url: string, title: string): WebBookmark[] {
    return addBookmark(url, title);
  }

  bookmarkRemove(id: string): WebBookmark[] {
    return removeBookmark(id);
  }

  async urlProbe(url: string): Promise<boolean> {
    try {
      const res = await net.fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(1500) });
      return res.status < 500;
    } catch { return false; }
  }

  /** 一键反馈报错：活动 tab 页面上下文 + console/网络错误缓冲快照（渲染层组装消息）。 */
  errorReport(sessionId: string): WebErrorReport | null {
    const g = this.groups.get(sessionId);
    if (!g) return null;
    const tab = this.activeTab(g);
    if (tab.dead || !tab.view) return null;
    const b = tab.view.getBounds();
    return {
      url: tab.url,
      title: tab.title,
      ownership: tab.ownership,
      viewport: { width: b.width, height: b.height },
      consoleErrors: currentDocumentErrorTexts(tab.consoleErrorEntries, tab.consoleErrors, tab.debugDocumentSeq),
      netErrors: currentDocumentErrorTexts(tab.netErrorEntries, tab.netErrors, tab.debugDocumentSeq),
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
      onInvalidated: () => this.agentTargetsNotify?.(),
    });
    await ensureCaptureInit(tab, driver);
    const dbg = tab.dbg;
    if (!driver.isReady() || !dbg) throw new Error('debugger 未就绪');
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
        this.agentTargetsNotify?.();
      },
      onStageError: (stage, err) => log.warn('web.debug', 'capture stage failed', { sessionId: g.sessionId, tabId: tab.id, stage }, err),
      stageTimeoutMs: CAPTURE_STAGE_TIMEOUT_MS,
      // 总预算 ≥ 串行阶段预算和（CAPTURE_INIT_TOTAL_MS 的构造保证），每条命令再取
      // min(阶段上限, 剩余总预算)：慢成功不再被 12s 总预算整代判死。
      totalTimeoutMs: CAPTURE_INIT_TOTAL_MS,
    }, (flags) => {
      if (flags.captureReady) tab.debuggerDeferred = false;
    }, () => tab.captureEpoch === epoch);
  }

  /** message / detach 监听绑定（同一 debugger 只绑一次）。 */
  private bindDebuggerEvents(g: WebGroup, tab: WebTab, dbg: Electron.Debugger): void {
    if (DEBUGGER_BOUND.has(dbg)) return;
    DEBUGGER_BOUND.add(dbg);
    dbg.on('message', (_e, method, params, sessionId) =>
      this.bridge.onDebuggerMessage(g, tab, method, params as Record<string, unknown>, sessionId));
    dbg.on('detach', () => {
      // 四标志 + mainFrameId 同清：只清 captureReady 会让 frameReady 残留为真。
      tab.dbg = null;
      tab.captureEpoch++;
      Object.assign(tab, clearedCaptureState());
      tab.captureWarmup = null;
      tab.netSessions.clear(); // 会话随 detach 作废：留着会让后续事件回解出失效 sessionId
      tab.netDisabledSessions.clear();
      tab.isoContextId = null;
      tab.layerContexts.clear();
      this.bridge.onDebuggerDetach(tab);
    });
  }

  private maybeEmitAgentViewReady(g: WebGroup): void { this.bridge.maybeEmitAgentViewReady(g); }
  private resolveDomPick(tab: WebTab, r: Parameters<WebAnnotationRecorder['resolveDomPick']>[1]): void { this.annotator.resolveDomPick(tab, r); }
  private sweepRecordCrops(tab: WebTab | undefined): void { this.annotator.sweepRecordCrops(tab); }

  // ---------- agent CDP 桥 / 调试捕获（委托 WebAgentBridgeHost） ----------

  setAgentTargetsListener(fn: (() => void) | null): void { this.bridge.setAgentTargetsListener(fn); }
  agentViewReady(sessionId: string): boolean { return this.bridge.agentViewReady(sessionId); }
  onAgentViewReady(sessionId: string, cb: () => void): () => void { return this.bridge.onAgentViewReady(sessionId, cb); }
  agentListTargets(): ReturnType<WebAgentBridgeHost['agentListTargets']> { return this.bridge.agentListTargets(); }
  agentListTabs(sessionId: string, opts?: { includeFrozen?: boolean }): ReturnType<WebAgentBridgeHost['agentListTabs']> { return this.bridge.agentListTabs(sessionId, opts); }
  agentLastKnownViewport(sessionId: string): ReturnType<WebAgentBridgeHost['agentLastKnownViewport']> { return this.bridge.agentLastKnownViewport(sessionId); }
  agentEnsureActiveTab(sessionId: string, root: string): ReturnType<WebAgentBridgeHost['agentEnsureActiveTab']> { return this.bridge.agentEnsureActiveTab(sessionId, root); }
  agentCdpSend(webContentsId: number, method: string, params: Record<string, unknown>, targetSessionId?: string): Promise<unknown> { return this.bridge.agentCdpSend(webContentsId, method, params, targetSessionId); }
  agentCdpOn(webContentsId: number, cb: (method: string, params: unknown) => void): () => void { return this.bridge.agentCdpOn(webContentsId, cb); }
  agentGetExecutionContexts(webContentsId: number): ReturnType<WebAgentBridgeHost['agentGetExecutionContexts']> { return this.bridge.agentGetExecutionContexts(webContentsId); }
  agentListOopifTargets(webContentsId: number): ReturnType<WebAgentBridgeHost['agentListOopifTargets']> { return this.bridge.agentListOopifTargets(webContentsId); }
  agentOopifOn(webContentsId: number, cb: Parameters<WebAgentBridgeHost['agentOopifOn']>[1]): () => void { return this.bridge.agentOopifOn(webContentsId, cb); }
  agentCaptureJpeg(webContentsId: number, qualityOrOpts: number | AgentCaptureOptions): Promise<string> { return this.bridge.agentCaptureJpeg(webContentsId, qualityOrOpts); }
  agentNewTab(
    sessionId: string,
    root: string,
    opts?: { isolatedContext?: boolean | string },
  ): ReturnType<WebAgentBridgeHost['agentNewTab']> {
    return opts?.isolatedContext !== undefined
      ? this.bridge.agentNewTab(sessionId, root, opts)
      : this.bridge.agentNewTab(sessionId, root);
  }
  agentCloseTab(sessionId: string, tabId: string): Promise<boolean> { return this.bridge.agentCloseTab(sessionId, tabId); }
  closeAgentTabs(sessionId: string): void { this.bridge.closeAgentTabs(sessionId); }
  agentMountZeroBounds(sessionId: string, tabId: string): void { this.bridge.agentMountZeroBounds(sessionId, tabId); }
  agentSetBackgroundViewport(sessionId: string, tabId: string, width: number, height: number, opts?: AgentViewportOptions): void { this.bridge.agentSetBackgroundViewport(sessionId, tabId, width, height, opts); }
  agentClearBackgroundViewport(sessionId: string, tabId: string): void {
    if (this.bridge.agentClearBackgroundViewport(sessionId, tabId)) {
      const g = this.groups.get(sessionId);
      if (g) this.applyViewport(g);
    }
  }
  agentActivateTab(sessionId: string, tabId: string): ReturnType<WebAgentBridgeHost['agentActivateTab']> { return this.bridge.agentActivateTab(sessionId, tabId); }
  agentClearDebug(sessionId: string, tabId: string, target?: 'console' | 'network' | 'all', upToTs?: number): boolean { return this.bridge.agentClearDebug(sessionId, tabId, target, upToTs); }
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
  debugClear(sessionId: string): void { this.bridge.debugClear(sessionId); }
  debugDrawerToggle(sessionId: string): void { this.bridge.debugDrawerToggle(sessionId); }

  // ---------- 下载（委托 WebDownloadHost） ----------

  downloadSnapshot(sessionId: string): WebDownloadItem[] { return this.downloadHost.downloadSnapshot(sessionId); }
  downloadMarkRead(sessionId: string): void { this.downloadHost.downloadMarkRead(sessionId); }
  downloadClear(sessionId: string): WebDownloadItem[] { return this.downloadHost.downloadClear(sessionId); }
  downloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): boolean { return this.downloadHost.downloadCmd(sessionId, id, cmd); }
  downloadDrawerToggle(sessionId: string): void { this.downloadHost.downloadDrawerToggle(sessionId); }
  downloadOpenFolder(): boolean { return this.downloadHost.downloadOpenFolder(); }

  // ---------- 批注与录制（委托 WebAnnotationRecorder） ----------

  recordReviewOpen(sessionId: string): void { this.annotator.recordReviewOpen(sessionId); }
  errorReportSend(sessionId: string): void { this.annotator.errorReportSend(sessionId); }
  debugSnapshot(sessionId: string): Promise<WebDebugSnapshot> { return this.annotator.debugSnapshot(sessionId); }
  debugWatch(sessionId: string, on: boolean, preserve?: boolean): Promise<void> { return this.annotator.debugWatch(sessionId, on, preserve); }
  localStorageEntries(sessionId: string): ReturnType<WebAnnotationRecorder['localStorageEntries']> { return this.annotator.localStorageEntries(sessionId); }
  domPick(sessionId: string): ReturnType<WebAnnotationRecorder['domPick']> { return this.annotator.domPick(sessionId); }
  annotate(sessionId: string, active: boolean): Promise<void> { return this.annotator.annotate(sessionId, active); }
  setRecord(sessionId: string, active: boolean, pause?: boolean): Promise<void> { return this.annotator.setRecord(sessionId, active, pause); }
  recordSnapshot(sessionId: string): WebRecordingSnapshot { return this.annotator.recordSnapshot(sessionId); }
  recordClear(sessionId: string, keepCrops = false): Promise<void> { return this.annotator.recordClear(sessionId, keepCrops); }
  recordRemoveStep(sessionId: string, stepId: string): void { this.annotator.recordRemoveStep(sessionId, stepId); }
  recordMoveStep(sessionId: string, stepId: string, delta: number): void { this.annotator.recordMoveStep(sessionId, stepId, delta); }
  recordAttach(sessionId: string, stepIds: string[], includeNetwork = false): Promise<WebRecordingAttachResult> { return this.annotator.recordAttach(sessionId, stepIds, includeNetwork); }
  annotateProbe(sessionId: string, selector: string, framePath?: string[], shadowPath?: string[]): Promise<boolean> { return this.annotator.annotateProbe(sessionId, selector, framePath, shadowPath); }
  recapture(sessionId: string, req: WebRecaptureRequest): Promise<WebRecaptureResult> { return this.annotator.recapture(sessionId, req); }

  dispose(): void {
    this.passwords.dispose();
    this.bridge.clearAll();
    this.downloadHost.clearAll();
    for (const g of [...this.groups.values()]) this.destroyGroup(g);
    this.groups.clear();
  }
}

export { registerWebBrowserIpc } from './webBrowserIpc';
