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
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, screen, session, shell,
  WebContentsView,
} from 'electron';
import type { ContextMenuParams, WebContents } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type {
  WebAnnotation, WebAnnotationEvent, WebBookmark, WebBrowserSettings, WebChromeHistoryEntry, WebChromeImportRequest,
  WebChromeImportResult, WebChromeProfile, WebConsoleEntry, WebDebugSnapshot, WebDownloadCmd, WebDownloadEvent,
  WebDownloadItem, WebDownloadState, WebPermission,
  WebDomPickResult, WebErrorReport, WebNetworkEntry, WebPasswordCapture, WebPasswordSaveDecision, WebPermissionAsk, WebPermissionDecision, WebRecaptureRequest, WebRecaptureResult, WebSessionInfo,
  WebShortcutEvent, WebTabOwner, WebTrustedCert, WebUrlOwnership, WebViewState, WebViewportPreset,
  WebRecordingEvent, WebRecordingSnapshot, WebRecordingStep,
} from '../../shared/webBrowser';
import { WEB_NARROW_VIEWPORT_PX, WEB_VIEW_OFF, WEB_VIEWPORT_PRESETS } from '../../shared/webBrowser';
import type { ResolvedMode } from '../../shared/types';
import { SCROLLBAR_INK_PROBE, appScrollbarCss, isLocalFileUrl, sanitizeScrollbarInk } from '@shared/appScrollbar';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { handleIpc as handle } from '../util/ipcHandle';
import { L } from '../i18n';
import { saveTempAttachment } from '../fs/fsService';
import { WCO_OVERLAY_COLOR, appIconPath, applyWindowTheme, attachWindowChromeState, chromeFor, resolveMode, usesNativeWindowControls } from '../windowTheme';
import { classifyWebUrl, normalizeAddressBarInput, normalizeNavUrl } from './urlClassify';
import {
  FILE_NAV_BLOCKED_ERROR_CODE, fileNavBlockedReason, fileNavExt, isBlockedFileNavigation,
} from './fileNavGuard';
import { decideWindowOpen, POPUP_LIMIT, type WindowOpenDecision } from './windowOpenPolicy';
import { POPUP_TABSTRIP_H, resolvePopupBounds, type PopupDisplay } from './popupPlacement';
import { popupViewBounds } from './popupOverlay';
import { cssPxToDip } from '../windowPlacement';
// 导航日志脱敏（契约 415「地址绝不进日志」的端到端兑现）：复用 browser use 的
// 数据出口唯一真源 —— 敏感 query 参数打码（token/auth/secret…）、hash 剥除。
// 本地日志允许保留非敏感 query 以免导航可观测性退化，故不用 stripUrlSensitive。
import { redactUrlForTool } from '../browser/policy';
import { listUrls as poolListUrls, noteUrl as poolNoteUrl, removeUrl as poolRemoveUrl } from './urlPool';
import { ANNOTATION_LAYER_SRC } from './annotationLayer';
import { WEB_NOTIFY_LAYER_SRC } from './webNotifyLayer';
import { parseWebNotifyPayload } from './webNotifyPayload';
import { pickLruVictim, shouldEvictGroup } from './webLru';
import { addBookmark, listBookmarks as bookmarkList, removeBookmark } from './bookmarks';
import { importChromeData, listChromeHistory, listChromeProfiles } from './chromeImport';
import { removeChromeHistory } from './chromeHistoryStore';
import { WebDownloadStore, isTerminal, uniqueTargetPath, type DownloadRecord } from './downloadStore';
import { WebPasswordStore } from './passwordStore';
import { lookupProtocolName, schemeOfExternalUrl } from './protocolName';
import { wsClosedText, wsFrameErrorText, wsFrameText } from './wsFrameFormat';
import { appendBodyLine, applyResponseBody, trimNetBuffer } from './netBuffer';
import { stripWrapperTokens } from './userAgent';
import {
  buildWebContextMenuEntries,
  executeWebContextMenuAction,
  type WebContextMenuAction,
} from './webContextMenu';

/** 单 tab（§4 多 tab 数据模型落地）：一个 WebContentsView 实例 + 全部 per-view 状态。
 *  frozen=true 时 view 已销毁（null）只留 url/title，激活时惰性重建并加载 url。 */
interface WebTab {
  id: string;
  /** tab 归属：user = 用户手动打开（agent 永不触碰）；agent = builtin browser use 创建（随会话回收）。 */
  owner: WebTabOwner;
  /** 创建/归属会话 id（组内所有 tab 与 g.sessionId 同源；保留字段便于将来跨组投影）。 */
  sessionId: string;
  view: WebContentsView | null;
  frozen: boolean;
  /** 页面保活（**默认 true**）：置真则该 tab 不被组内 LRU 自动冻结、后台不节流
   *  —— 用户开着网页（IM/邮箱/看板）切走后仍能收消息、发通知。用户主动点雪花
   *  休眠（setTabFrozen）会把它置回 false。**与网页通知无因果关系**：通知是被动
   *  输出，绝不触发/改变本字段。 */
  keepAlive: boolean;
  /** 保活降级：后台 agent tab 被挂到零 bounds 视口区（区别于用户可视挂载）。 */
  zeroMounted: boolean;
  status: WebViewState['status'];
  url: string;
  title: string;
  errorCode?: number;
  errorText?: string;
  certError?: WebTrustedCert;
  ownership: WebUrlOwnership;
  annotating: boolean;
  /** 操作录制进行中（与 annotating 互斥，见 setRecord）。 */
  recording: boolean;
  /** 录制已暂停（步骤仍归属本 tab，切走/切回不丢）。 */
  recordPaused: boolean;
  /** 录制权威清单（**主进程 SSOT**：切 tab / 跨导航重挂均以它为准，渲染层只是镜像）。 */
  recordSteps: WebRecordingStep[];
  /** 起录时刻（页内条计时基准；重挂时回灌续接）。 */
  recordStartedAt: number;
  /** 暂停计时基准：暂停起点时间戳（0 = 未在暂停）。 */
  recordPausedAt: number;
  /** 累计暂停毫秒（elapsed 只计未暂停时长，口径与页内条一致）。 */
  recordPausedMs: number;
  /** 暂停/停录收口窗截止时刻：窗口内收口步不套 paused/recording 闸。 */
  recordDrainUntil: number;
  /** 本 tab **未交付**的录制裁图目录（交付确认即脱离登记；丢弃/切走销毁回收）。
   *  登记**按 tab 分账**：组级登记会让一个 tab 的丢弃/交付误伤另一个 tab 的裁图。 */
  recordCropDirs: Set<string>;
  /** 录制中 AI 注入步骤的打标时间窗（agentCdpSend 的输入类命令置位，见 markAgentInput）。 */
  agentInputUntil: number;
  /** 内存态 console error 环形缓冲（最多 20 条） */
  consoleErrors: string[];
  /** 内存态网络错误环形缓冲（最多 20 条；4xx/5xx/连接失败，URL 已剥 query/hash） */
  netErrors: string[];
  /** 全级别 console 环形缓冲（最多 300 条，text 截 1KB；调试抽屉数据源） */
  consoleLog: WebConsoleEntry[];
  /** console 条目 id 自增器 */
  consoleSeq: number;
  /** CDP Network 捕获环形缓冲（最多 100 条；调试抽屉数据源） */
  netLog: WebNetworkEntry[];
  /** requestId → mimeType（responseReceived 暂存，loadingFinished 判文本类后删除） */
  netMime: Map<string, string>;
  /** requestId → ExtraInfo 头（**可能在 requestWillBeSent 之前到达**，故先暂存、建条目时合并）。
   *  Cookie / Sec-Fetch-* / Accept-* / Host / Connection 这些由网络栈后加的头只在这里下发。 */
  netExtra: Map<string, { req?: Record<string, string>; res?: Record<string, string> }>;
  /** 已挂载的子 target：sessionId → target 类型（worker / iframe …，用于条目归属标注）。 */
  netSessions: Map<string, string>;
  /** 正文总量（字节）：与 NET_BODY_BUDGET 对账，超预算丢最旧条目的正文。 */
  netBodyBytes: number;
  /** 下一次建条目时打「导航开始」分隔标记（preserve 开时不再无痕断档，见 did-start-navigation）。 */
  netNavPending: boolean;
  /** 预热那一步 about:blank 的历史项下标**列表**（只认自己造的；按 URL 找「第一个 about:blank」
   *  会误删用户页面自己停在白页的历史项）。用列表是因为「预热中途 detach → 下次闸门再预热」
   *  会在同一 view 上留下两条白页，只记一个下标会让前一条永久留在历史栈里。 */
  blankNavIndexes: number[];
  /** 调试抽屉增量推送开关（渲染层打开抽屉时置真；切 tab 跟随到新的活动 tab） */
  debugWatch: boolean;
  /** F12 preserve log：true = 导航不清 console/network 缓冲；false = 主帧导航时清空。 */
  debugPreserve: boolean;
  /** 调试事件增量待发缓冲（300ms 节流 flush 成 webDebugEvent） */
  debugPending: { console: WebConsoleEntry[]; network: WebNetworkEntry[] };
  debugFlushTimer: ReturnType<typeof setTimeout> | null;
  /** 采集就绪：`ensureDebugger` 跑完（Network 域已 enable）置真。**首次导航前的闸门判据**——
   *  未就绪就导航 = 首个页面的请求进不可回收窗口（CDP 不回放已起飞的请求）。 */
  captureReady: boolean;
  /** 进行中的 renderer 预热（about:blank → enable）；同 tab 的多次导航共享同一条，
   *  避免地址栏连续输入时并发开两次预热。 */
  captureWarmup: Promise<void> | null;
  /** 导航序号：预热期间又来新导航时，旧的一次作废（只让最新一次落地）。 */
  navSeq: number;
  /** DOM 拾取挂起中的 promise（webDomPick；注入层回包/取消/超时/销毁时兑现） */
  domPickPending: { resolve: (r: WebDomPickResult | null) => void } | null;
  domPickTimer: ReturnType<typeof setTimeout> | null;
  dead: boolean;
  devtoolsOpen: boolean;
  /** 最近激活时刻（组内 LRU 自动冻结的受害序；永不冻活动 tab） */
  lastActiveAt: number;
  /* CDP 批注管线 */
  dbg: Electron.Debugger | null;
  /** 空白 tab 建组时未初始化 debugger，首次成功导航后补挂。 */
  debuggerDeferred: boolean;
  mainFrameId: string | null;
  isoContextId: number | null;
  /** frameId → cyber-annotate isolated world executionContextId（含 iframe）。 */
  layerContexts: Map<string, number>;
  /** 本地文件页注入的应用滚动条样式 key（重新导航/重建 view 前先摘掉，防重复叠加） */
  scrollbarCssKey?: string;
}

/** 会话级视图组：一组 tab + 挂载/弹出/布局状态。一个时刻只挂载活动 tab 的 view。 */
interface WebGroup {
  sessionId: string;
  root: string;
  partition: string;
  tabs: WebTab[];
  activeTabId: string;
  /** tab id 自增器 */
  tabSeq: number;
  /** dock 区最近上报的布局矩形（切 tab/冻结重建时重放给新挂载的 view） */
  dockRect: Electron.Rectangle | null;
  /**
   * 最近上报的**原始 CSS px 矩形**（渲染层 getBoundingClientRect 原值）。
   * 缩放变化时渲染层不会重报（zoom 不触发 ResizeObserver / window resize），
   * 只能靠这份原值按新 zoom 重算；存 DIP 再反解是错的（旧 zoom 已丢失）。
   */
  dockCssRect: Electron.Rectangle | null;
  /** 活动 view 当前可见（dockRect 非空且未弹出） */
  visible: boolean;
  narrowViewport: boolean;
  viewportPreset: WebViewportPreset;
  /** 调试抽屉开关心愿（切 tab 时把 debugWatch 迁移到新活动 tab） */
  debugWatchWanted: boolean;
  /** 弹出态：活动 tab 的 view 迁挂在 popup BrowserWindow 上（dock bounds 同步暂停）。
   *  多 tab × popup：popup 自绘页签条承载组内全部 tab，切/关/新建均走同一套
   *  activateTab / tabClose / newTab 路径（挂载目标由本标志决定）。 */
  popped: boolean;
  popup: BrowserWindow | null;
  /** 权限确认浮层正显示在 popup chrome 页上：期间页面 view 归零隐藏
   *  （WebContentsView 恒在 chrome 页之上，HTML z-index 盖不住）。 */
  popupOverlayOpen: boolean;
  sessionTitle?: string;
  /** window.open 放行的真实 popup 客窗集合（区别于上面 dock 弹出态的 popup）。
   *  did-create-window 入组、closed 摘除；destroyGroup 统一销毁防孤儿。 */
  popupGuests: Set<BrowserWindow>;
  /** 网页权限记忆决策（键：`perm:<name>`；openExternal 为 `ext:<scheme>`）：纯内存，组销毁即失效 = 「本对话内」。 */
  permDecisions: Map<string, 'allow' | 'deny'>;
}

const OFF = { x: 0, y: 0, width: 0, height: 0 };
/**
 * AI 注入步骤打标时间窗（ms）。页面事件经 binding **异步**上报，与主进程置窗时刻
 * 无法严格对齐：给窗口留出 CDP 命令 → 页面派发 → 事件回传的往返余量。
 *
 * 刻意**不追求 100% 精确**：漏判表现为一个 AI 步骤未被标记（用户可在清单里删掉），
 * 误判表现为一个用户步骤被标红（用户也可删掉）。相比「录制期硬性丢弃 AI 步骤」
 * 造成的**带洞流程**（3 → 7 之间没有任何痕迹，AI 会照着有洞的流程改代码），
 * 带标噪声是安全得多的一侧。事后删除即是设计的一部分，不是妥协。
 */
const AGENT_INPUT_WINDOW_MS = 1200;
/** 录制裁图临时根（交付前的中转区；**交付确认**才脱离登记，丢弃/销毁时整体回收）。 */
const REC_CROPS_ROOT = join(tmpdir(), 'cyberslots-rec');
/** 暂停/停录收口采信窗：页面侧收口步先于 evaluate 响应抵达，极端乱序时窗内仍采信
 *  （窗口内页面侧已无新监听，不可能再产出用户步骤，见 onRecordStep 闸口）。 */
const REC_FLUSH_DRAIN_MS = 600;
/** 采集预热上限：超过即放行导航（预热本身继续跑，成功照样把 captureReady 置真）。 */
const CAPTURE_WARMUP_MAX_MS = 5000;

/** 条目 id：页面会话用裸 requestId；子 target（OOPIF/Worker）加 sessionId 前缀防跨 session 撞号
 *  （sessionId 是 CDP 侧的不透明串，不含 ':'，故 split(':') 反解安全）。 */
const netEntryId = (sessionId: string | undefined, requestId: string): string =>
  sessionId ? `${sessionId}:${requestId}` : requestId;

/** 复合 id 反解（CDP 调用要回原始 requestId + sessionId）。netSessions 里没有的前缀视为
 *  请求 id 自身（防陈旧条目/异常形状被切错）。 */
function splitNetEntryId(id: string, sessions: Map<string, string>): { requestId: string; sessionId?: string } {
  const i = id.indexOf(':');
  if (i < 0) return { requestId: id };
  const sid = id.slice(0, i);
  return sessions.has(sid) ? { requestId: id.slice(i + 1), sessionId: sid } : { requestId: id };
}

/** 子 target 条目的归属标注（面板据此把 OOPIF/Worker 的请求与页面请求区分开）。 */
function entryScope(tab: WebTab, id: string): { sessionId?: string; targetKind?: string } {
  const { sessionId } = splitNetEntryId(id, tab.netSessions);
  return sessionId ? { sessionId, targetKind: tab.netSessions.get(sessionId) } : {};
}

/** WebSocket/SSE 单条目正文缓冲上限：完整保存最新数据，超限丢最旧。 */
const STREAM_BODY_MAX = 2 * 1024 * 1024;
/** 已绑定 message/detach 监听器的 debugger（WeakSet 防重复绑定）。 */
const DEBUGGER_BOUND = new WeakSet<Electron.Debugger>();
/** 弹出窗自绘工具条（chrome toolbar）高度（DIP）：位于页签条下方，包含前进后退刷新与胶囊地址栏。 */
const POPUP_TOOLBAR_H = 38;
/** 下载进度推送节流（ms）：DownloadItem 'updated' 触发极频，合并到此间隔再推明细事件。 */
const DOWNLOAD_PUSH_MS = 200;
/** chrome 总高 = 页签条 + 工具条：popup 内 WebContentsView 铺在这条线以下。 */
const POPUP_CHROME_TOTAL_H = POPUP_TABSTRIP_H + POPUP_TOOLBAR_H;

/** Page.getFrameTree 平铺用 frame 节点。 */
interface LayerFrameNode { id: string; parentId?: string; url?: string; children?: LayerFrameNode[] }

export class WebBrowserService {
  private win: BrowserWindow | null = null;
  private groups = new Map<string, WebGroup>();
  /** agent CDP 桥的目标集变化回调（BuiltinBrowserHost 注册；null = 桥未启动）。 */
  private agentTargetsNotify: (() => void) | null = null;
  /** agent CDP 事件订阅（webContentsId → 回调集；桥每页面会话一条，扇出转发）。 */
  private readonly agentCdpSubs = new Map<number, Set<(method: string, params: unknown) => void>>();
  /** 「视图变可见」一次性订阅（sessionId → 回调集；活动 tab bounds 零→非零时兑现并清空）。 */
  private readonly agentViewReadySubs = new Map<string, Set<() => void>>();
  /** 密码管理器（V2）：捕获/填充/确认闸全在里面；send 复用主窗推送，开关跟 settings 走。 */
  readonly passwords = new WebPasswordStore({
    send: (channel, payload) => this.send(channel, payload),
    enabled: () => this.cfg().passwordManager,
  });
  /** 下载记录真源（SSOT：状态机 + 环形缓冲；落盘路径只在这里与 live 表里出现）。 */
  private readonly downloads = new WebDownloadStore();
  /** 在途下载的 Electron DownloadItem（pause/resume/cancel 要拿活的句柄；终态即摘）。 */
  private readonly liveDownloads = new Map<string, Electron.DownloadItem>();
  /** 进度事件节流时间戳（updated 触发极频，按 DOWNLOAD_PUSH_MS 合并推送）。 */
  private readonly dlTick = new Map<string, number>();
  /** 上次推送的计数签名（计数变化才 pushState，防逐帧全量广播）。 */
  private readonly dlCountsCache = new Map<string, string>();

  constructor(private settings: SettingsStore) {}

  attach(win: BrowserWindow): void { this.win = win; }

  private send(channel: string, payload: unknown): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(channel, payload);
  }

  private cfg(): WebBrowserSettings { return this.settings.get().browser; }

  // ---------- partition / session ----------

  /** 工程级 partition 名（persist:browser-<sha1(root) 前 16 位>）；空 root 归 global 桶。 */
  private projectPartition(root: string): string {
    const h = createHash('sha1').update(root || 'global').digest('hex').slice(0, 16);
    return `persist:browser-${h}`;
  }

  private partitionFor(sessionId: string, root: string): string {
    if (this.cfg().partitionScope === 'session') return `persist:browser-s-${sessionId}`;
    return this.projectPartition(root);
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
    const ses = session.fromPartition(partition);
    // 网络身份：唯一 UA 策略源（「为什么只剥封装标记、不伪造能力」见 userAgent.ts）。
    // **必须在本 session 供任何 WebContents 使用之前设好** —— Electron 33 文档原文：
    // session 级 UA「doesn't affect existing WebContents」，只对之后创建的 wc 生效
    // （真机探针 scripts/_ua-probe.cjs 实测复现：覆写前建的 wc 保持 Electron UA 不变）。
    // 建内容出口的两处调用（buildView 的 tab view、popupWindowOptions 的 SSO 客窗）都是
    // 先求值 session 再 new，顺序天然满足；新增加载外站内容的出口必须同样走 sessionFor
    // （不要另建 session），否则 UA 从这里漏给外站。
    // 注意 popOut 弹出窗不在此列：它只载本地 popup.html chrome 页（webPreferences 不设
    // session，走默认 session），外部内容在被迁移的那个 tab view 里，UA 随 view 走。
    // 只设一次（getUserAgent 回读比对）：避免每个新 tab 都重设，也把「省略
    // acceptLanguages 是否清空 navigator.languages」的不确定性收敛到单次调用。
    const ua = this.browserUserAgent();
    if (ses.getUserAgent() !== ua) ses.setUserAgent(ua);
    const anyS = ses as unknown as { __csPermBound?: boolean; __csNetBound?: boolean; __csDownloadBound?: boolean };
    if (!anyS.__csPermBound) {
      anyS.__csPermBound = true;
      // §7.4 权限 API：按 settings.browser.permissions 执行 allow/deny/ask。
      // ask 统一走自绘确认闸（gatePermission，覆盖全部权限类型）；仅组外窗口回退原生确认框。
      const policyOf = (perm: string): WebBrowserSettings['permissions'][WebPermission] =>
        this.cfg().permissions[perm as WebPermission] ?? 'ask';
      ses.setPermissionRequestHandler((wc, perm, cb, details) => {
        void this.gatePermission(wc, perm, cb, details);
      });
      ses.setPermissionCheckHandler((_wc, perm) => policyOf(perm) !== 'deny');
      ses.setDevicePermissionHandler(() => policyOf('media') !== 'deny');
    }
    if (!anyS.__csDownloadBound) {
      anyS.__csDownloadBound = true;
      // 下载：统一落到 Downloads/CyberSlots；同名文件加时间戳，不覆盖已有文件。
      // 状态机 / 环形缓冲 / 投影在 downloadStore（纯模块），这里只做 Electron 事件接线。
      ses.on('will-download', (_event, item, wc) => this.trackDownload(item, wc));
    }
    if (!anyS.__csNetBound) {
      anyS.__csNetBound = true;
      // 网络错误捕获：partition 级挂一次，按 webContentsId 路由到对应 tab。
      // 只进内存环形缓冲（一键反馈给 agent 用），不落盘不进日志。
      const record = (webContentsId: number | undefined, entry: string): void => {
        if (!webContentsId) return;
        for (const g of this.groups.values()) {
          const tab = g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === webContentsId);
          if (!tab) continue;
          if (tab.netErrors[tab.netErrors.length - 1] === entry) return; // 连续重试去重
          tab.netErrors.push(entry);
          if (tab.netErrors.length > 20) tab.netErrors.shift();
          this.pushState(g);
          return;
        }
      };
      const fmt = (method: string, url: string, why: string): string | null => {
        const m = url.match(/^(https?:\/\/[^/?#]+)([^?#]*)/);
        if (!m) return null; // 只记 http(s)；ws/data 等跳过
        return `${method} ${m[1]}${m[2] || '/'} — ${why}`.slice(0, 500);
      };
      ses.webRequest.onErrorOccurred((d) => {
        if (d.error === 'net::ERR_ABORTED') return; // 主动取消/导航覆盖，非错误
        const entry = fmt(d.method, d.url, d.error);
        if (entry) record(d.webContentsId, entry);
      });
      ses.webRequest.onCompleted((d) => {
        if (d.statusCode < 400) return;
        const entry = fmt(d.method, d.url, String(d.statusCode));
        if (entry) record(d.webContentsId, entry);
      });
    }
    return ses;
  }

  /** 组外窗口（罕见竞态）的原生确认框兜底：权限请求找不到所属 WebGroup 时只能
   *  贴着发起窗口弹系统框；组内请求（含 SSO 客窗）一律走自绘闸（gatePermission）。 */
  private confirmPermission(wc: Electron.WebContents, perm: WebPermission, cb: (ok: boolean) => void): void {
    const policy = this.cfg().permissions[perm] ?? 'ask';
    if (policy === 'allow') { cb(true); return; }
    if (policy === 'deny') { cb(false); return; }
    const win = BrowserWindow.fromWebContents(wc) ?? this.win ?? undefined;
    const msg = perm === 'geolocation' ? L('此网页想要获取你的位置信息', 'This page wants to know your location')
      : perm === 'notifications' ? L('此网页想要发送通知', 'This page wants to send notifications')
      : perm === 'media' ? L('此网页想要使用摄像头/麦克风', 'This page wants to use camera/microphone')
      : perm === 'pointerLock' ? L('此网页想要锁定鼠标指针', 'This page wants to lock the pointer')
      : perm === 'fullscreen' ? L('此网页想要进入全屏', 'This page wants to enter fullscreen')
      : L('此网页想要打开外部应用', 'This page wants to open an external application');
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
    const dc = this.downloads.counts(g.sessionId);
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
      consoleErrorCount: tab.consoleErrors.length,
      netErrorCount: tab.netErrors.length,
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
      sessionId, root, partition,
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
        session: this.sessionFor(g.partition),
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
    // 上限兜底：CDP 命令病态挂起时，闸门不能把首次导航永久拦住 —— 宁可少采一段也要能打开页面
    // （竞速用的 promise 不取消底层动作：预热若最终成功，captureReady 仍会置真）。
    tab.captureWarmup = Promise.race([
      warm,
      new Promise<void>((resolve) => setTimeout(resolve, CAPTURE_WARMUP_MAX_MS)),
    ]);
    return tab.captureWarmup;
  }

  /** 确保采集域就绪（抽屉/增量的按需补挂）：已导航的 tab 直接补挂 debugger；
   *  还没导航过的空白 tab 不能直接补挂 —— 此刻没有 renderer，CDP 命令会永久挂起，
   *  必须先走预热把 renderer 起起来。 */
  private async ensureCapture(g: WebGroup, tab: WebTab): Promise<void> {
    if (tab.captureReady) return;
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
          // 兜底：预热真失败过时（captureReady 仍假），此刻页面已提交、renderer 已在，
          // 直接补挂即可 —— 判据必须是 captureReady 而不是 debuggerDeferred：普通新 tab
          // 的 debuggerDeferred 恒为 false，用它当判据等于兜底从未生效（该 tab 采集静默死亡，
          // 直到用户打开抽屉才自愈，此前整段浏览的请求全丢）。
          if (tab.captureReady) return;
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
      recordSteps: [], recordStartedAt: 0, recordPausedAt: 0, recordPausedMs: 0, recordDrainUntil: 0,
      recordCropDirs: new Set(),
      agentInputUntil: 0,
      consoleErrors: [], netErrors: [],
      consoleLog: [], consoleSeq: 0, netLog: [], netMime: new Map(), netExtra: new Map(), netSessions: new Map(), netBodyBytes: 0, netNavPending: false, blankNavIndexes: [],
      debugWatch: false, debugPreserve: false,
      debugPending: { console: [], network: [] }, debugFlushTimer: null,
      captureReady: false, captureWarmup: null, navSeq: 0,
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
        void this.evalInLayer(g, prev, 'window.__cyberAnnotate && window.__cyberAnnotate.setActive(false)').catch(() => undefined);
      }
      // 录制**刻意偏离**批注的「切走即取消」语义：取消 = 丢数据，不可接受。
      // 步骤归属各自 tab，切走只卸监听（暂停捕获），切回续录——页内条随新 tab 隐藏。
      if (prev.recording) {
        void this.evalInLayer(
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
    if (tab.recording && tab.id === g.activeTabId) void this.applyRecordState(g, tab, {});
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
    if (tab.keepAlive && host && !view.webContents.isDestroyed()) {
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
    tab.dbg = null; tab.mainFrameId = null; tab.isoContextId = null;
    // 采集就绪随 view 一起作废：冻结重建后首次导航要重新预热（否则首个页面请求全丢）。
    tab.captureReady = false; tab.captureWarmup = null;
    if (wcId !== undefined) this.agentCdpSubs.delete(wcId); // 桥的页面会话订阅随 view 销毁
    if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    tab.debugPending = { console: [], network: [] };
    this.clearNetBuffers(tab);
    tab.netSessions.clear(); tab.blankNavIndexes.length = 0; // 子 target 登记与白页下标随 view 一起丢（重建后是全新 target）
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
      const prevUrl = tab.url;
      tab.url = wc.getURL();
      tab.title = wc.getTitle();
      const prevOwnership = tab.ownership;
      tab.ownership = classifyWebUrl(tab.url, g.root, this.cfg().ownershipRules);
      this.pushState(g);
      // 外部站点注入收紧（V1.5 二档）：归属翻转时给常驻注入层重发模式标志（regionOnly），
      // 不整页重载；跨文档导航的上下文重建由 did-stop-loading 的 rearmAnnotation 兜底。
      if (tab.annotating && tab.ownership !== prevOwnership) this.pushAnnotateMode(g, tab);
      if (tab.url) poolNoteUrl(g.root, tab.url, id);
      // 录制：导航边沿（含 SPA 路由）即一步 navigate。URL 未变则不记（did-navigate-in-page
      // 可能因 hash 之外的原地变化重复触发）；**仅活动 tab** —— 后台 tab 的自动跳转/
      // 刷新不是用户演示的步骤，记进去会污染流程（切回由 activateTab 重挂续录）。
      if (tab.id === g.activeTabId && tab.recording && !tab.recordPaused && tab.url && tab.url !== prevUrl) {
        void this.onRecordStep(g, tab, { action: 'navigate', url: tab.url });
      }
    };

    // 本地文件闸门：页面自身发起的顶层导航（<a href="file://…">、相对链接、window.location、
    // 以及把文件拖到 view 上）命中不可渲染类型时直接 preventDefault，绝不放行 Chromium。
    // will-navigate 不覆盖 in-page（#hash）与程序化 loadURL，http(s) 导航同样不受影响。
    //
    // Electron 35 起 will-navigate 改推 Event<WebContentsWillNavigateEventParams>（details.url），
    // 旧的位置参数 (event, url, isInPlace, isMainFrame) 已标 @deprecated。与 console-message
    // 同批迁移：旧参数当下仍被填充，但一旦移除，url 会变 undefined，本闸门会**静默失效**
    // （不再拦 file: 导航）—— 这类失效不抛错，故必须提前收敛到新形态。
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
      // 首载前被 applyViewport 红线守卫跳过的设备模拟，此处补应用（仅活动 tab 有效）
      if (tab.id === g.activeTabId) this.applyViewport(g);
      if (tab.annotating) void this.rearmAnnotation(g, tab);
      // 录制跨导航续挂：注入层跨文档存活但上下文重建需重激活，且必须回灌
      // 计数/计时/暂停态——否则断录且页内条归零（用户以为白录了）。仅活动 tab：
      // 后台页面重挂监听 = 采信其程序化事件（切走已卸监听），切回由 activateTab 回灌。
      if (tab.recording && tab.id === g.activeTabId) void this.applyRecordState(g, tab, {});
    });
    wc.on('did-start-navigation', (_e, _url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      if (tab.debugPreserve) {
        // preserve 开：不清空 —— 但要给新页面画一条分隔（F12 的 document 分隔线口径），
        // 否则两页的请求混在一起读不出边界。标记挂在导航后的第一条条目上，由面板渲染。
        tab.netNavPending = true;
        return;
      }
      {
        // F12 preserve log 未开：新导航开始即清空旧页数据；之后到达的 document/子资源
        // 都属于新页面，避免在 did-navigate 清空把新页首个 document 请求一起抹掉。
        tab.consoleLog = [];
        this.clearNetBuffers(tab);
        tab.debugPending = { console: [], network: [] };
        if (tab.debugWatch) {
          // 抽屉开着时主动推 reset，渲染层立即清空，不必等下次快照。
          this.send(IPC.webDebugEvent, { sessionId: id, console: [], network: [], reset: true });
        }
      }
    });
    wc.on('did-navigate', syncNav);
    wc.on('did-navigate-in-page', syncNav);
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      // 页面标题变化也走 pushState 出口：弹出态下它顺带刷新 popup 的 OS 层标题
      // （活动 tab 换标题 → 后缀跟随），无需在此重复接线 setTitle。
      this.pushState(g);
    });
    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3 = ERR_ABORTED（用户主动停/跳转覆盖）
      log.warn('web.nav', 'did-fail-load', { sessionId: id, code, desc });
      tab.status = 'error';
      tab.errorCode = code;
      tab.errorText = desc;
      this.pushState(g);
    });
    wc.on('did-finish-load', () => log.info('web.nav', 'did-finish-load', { sessionId: id, url: redactUrlForTool(wc.getURL()) }));
    // 本地文件页滚动条视觉：dom-ready = 新文档 DOM 就绪，逐文档重新注入（每 view 只挂一次，
    // 与 HTML 预览沙箱共用 @shared/appScrollbar 真源；详见 applyLocalFileScrollbar）。
    wc.on('dom-ready', () => {
      void this.applyLocalFileScrollbar(g, tab, wc);
      // 网页通知层补注入：`Page.addScriptToEvaluateOnNewDocument` 只对**新文档**生效，
      // 而 debugger 可能是页面加载后才挂的（那时当前文档没有注入层）。ensureDebugger
      // 已覆盖后续文档，这里补当前文档。注入层自带幂等守卫，重复无害。
      void this.ensureNotifyInjected(g, tab).catch(() => undefined);
    });

    wc.on('render-process-gone', (_e, details) => {
      tab.dead = true;
      tab.annotating = false;
      tab.status = 'crashed';
      tab.errorText = `render-process-gone: ${details.reason}`;
      this.pushState(g);
    });
    wc.on('unresponsive', () => { tab.status = 'unresponsive'; this.pushState(g); });
    wc.on('responsive', () => {
      if (tab.status === 'unresponsive') { tab.status = 'ready'; this.pushState(g); }
    });

    // 证书错误：host+fingerprint pin 命中才放行；否则展示证书错误占位（§6.4）
    wc.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => {
      event.preventDefault();
      const host = safeHost(url);
      const trusted = this.cfg().trustedCerts ?? [];
      const hit = trusted.find((t) => t.host === host && t.fingerprint === certificate.fingerprint);
      if (hit) { callback(true); return; }
      callback(false);
      if (!isMainFrame) return;
      tab.status = 'error';
      tab.errorText = error;
      tab.certError = { host, fingerprint: certificate.fingerprint };
      this.pushState(g);
    });

    // preload 加载失败（沙箱下 require 相对 chunk、语法错误等）通常不会出现在
    // console-message 里；显式落主进程日志，否则密码管理器这类静默失效无从排查。
    wc.on('preload-error', (_e, preloadPath, error) => {
      log.error('web.preload', 'preload failed', { sessionId: id, preloadPath }, error);
    });

    // Electron 35 起 console-message 改推 Event<WebContentsConsoleMessageEventParams>
    // （details.level 为字符串 'info'|'warning'|'error'|'debug'，对应旧数字档
    // verbose/info/warning/error），旧的位置参数 (level:number, message, line,
    // sourceId) 已标记 deprecated 并会发告警，故直接改用新形态。渲染层消费的
    // WebConsoleEntry.level 仍是 5 档短名，此处只把 Electron 的 'warning' 收敛为
    // 既有的 'warn'（WebDebugDrawer 的筛选与配色按 'warn' 建键），其余同名直传。
    wc.on('console-message', (details) => {
      const level = details.level === 'warning' ? 'warn' : details.level;
      const entry: WebConsoleEntry = {
        id: ++tab.consoleSeq,
        level,
        text: String(details.message).slice(0, 1024),
        source: details.sourceId ? `${details.sourceId}:${details.lineNumber}` : undefined,
        ts: Date.now(),
      };
      tab.consoleLog.push(entry);
      if (tab.consoleLog.length > 300) tab.consoleLog.shift();
      this.debugPush(g, tab, 'console', entry);
      if (level !== 'error') return; // 以下保持原 error 级缓冲逻辑不变
      tab.consoleErrors.push(`${details.message} (${details.sourceId}:${details.lineNumber})`.slice(0, 500));
      if (tab.consoleErrors.length > 20) tab.consoleErrors.shift();
      this.pushState(g);
    });

    // window.open / target=_blank（§8.1 扩展）：纯函数 windowOpenPolicy 出决策
    // （真实 popup 客窗 / 新 tab / 当前 tab 导航 / 交系统），这里只执行副作用。
    wc.setWindowOpenHandler((details) => {
      // file: 闸门跑在策略之前：blocked 的本地文件既不新开内置 tab / 真实 popup，
      // 也不落进策略层的 open-external 分支甩给系统浏览器（策略模块语义保持不动）。
      if (this.blockFileNavigation(g, details.url, tab)) return { action: 'deny' };
      const decision = decideWindowOpen({
        url: details.url, features: details.features, disposition: details.disposition,
        hasPostBody: details.postBody != null,
        openerUrl: wc.getURL(), root: g.root, rules: this.cfg().ownershipRules,
        tabFull: g.tabs.length >= this.tabLimit(),
        popupFull: g.popupGuests.size >= POPUP_LIMIT,
      });
      return this.executeWindowOpen(g, decision, tab);
    });
    // 放行的真实 popup 客窗入组跟踪（关闭摘除、嵌套弹窗递归、组销毁统一收）。
    wc.on('did-create-window', (win) => this.trackGuestPopup(g, win));

    // 键盘白名单（§8.2）：view 获焦时渲染层快捷键全失效，主进程 before-input-event 拦
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const mod = input.control || input.meta;
      const key = input.key.toLowerCase();
      if (mod) log.debug('web.key', 'mod keydown', { sessionId: id, key, shift: !!input.shift });
      const emit = (k: WebShortcutEvent['key']): void => {
        this.send(IPC.webShortcut, { sessionId: id, key: k });
      };
      if (mod && input.shift && key === 'i') { event.preventDefault(); this.toggleDevtools(id); return; }
      if (mod && input.shift && key === 'a') { event.preventDefault(); void this.annotate(id, !tab.annotating); return; }
      // Ctrl+Shift+E = 操作录制。刻意**不占用 Ctrl+Shift+R**：那是浏览器「硬刷新」的
      // 行业肌肉记忆，而应用内 webHardReload（清缓存）正是该键的合法归属（尚未绑键）。
      // 用户录制时正在浏览器里操作、会真的去按组合键，抢这个键等于制造误操作。
      if (mod && input.shift && key === 'e') {
        event.preventDefault();
        // 停录未交付时再按 = 打开复核弹层（绝不静默起录：起录会作废旧清单并回收
        // 未交付裁图）。起/停语义与工具栏一致，复核层里丢弃后才能开新一轮。
        if (!tab.recording && tab.recordSteps.length > 0) { emit('record-review'); return; }
        void this.setRecord(id, !tab.recording);
        return;
      }
      if (mod && key === 'l') { event.preventDefault(); emit('addressbar'); return; }
      if (mod && !input.shift && key === 'f') { event.preventDefault(); emit('find'); return; }
      if (mod && !input.shift && key === ',') { event.preventDefault(); emit('settings'); return; }
    });

    // 页面右键菜单（契约 415）：Electron webContents 无自带右键菜单，必须监听
    // context-menu 自行 Menu.popup（原生菜单 —— 页面内容是 WebContentsView，渲染层
    // HTML 菜单会被 airspace 盖住，与 devtoolsModeMenu 同一约束）。页面
    // preventDefault(contextmenu) 时 Chromium 不上报本事件（网页自定义菜单天然
    // 优先）；批注/拾取模式的注入层 block（preventDefault）同理天然压住本菜单。
    wc.on('context-menu', (_e, params) => {
      this.showWebContextMenu(g, tab, wc, params);
    });
  }

  /**
   * 本地文件页（file:）应用滚动条注入：与 HTML 预览沙箱共用 `@shared/appScrollbar`
   * 视觉真源（4px 纤细胶囊 + 透明轨道 + 无箭头按钮 + thumb 三态墨色），消除 Chromium
   * 默认粗边滚动条与主程序视觉的割裂。
   *
   * 契约：
   *  - 只覆盖 file: —— http(s)/about:blank 等站点自带设计语言，一律不碰；
   *  - 注入走 `cssOrigin: 'user'`（user normal 级低于 author normal 级）：页面作者
   *    自己写的 `::-webkit-scrollbar` 仍然优先，只有没设计滚动条的本地文件才收敛到主程序视觉；
   *  - 每次导航都是全新文档：旧 key 先摘再注入（防重复叠加）；导航/重建竞态下已插入的
   *    样式 best-effort 摘除；
   *  - 全程静默：任何一步失败只 warn 日志，绝不抛出、绝不阻断导航。
   */
  private async applyLocalFileScrollbar(g: WebGroup, tab: WebTab, wc: Electron.WebContents): Promise<void> {
    try {
      const url = wc.getURL() || tab.url;
      if (!isLocalFileUrl(url)) return;

      // 先清字段再摘旧样式：旧 key 属于上一份文档，导航后已无意义（摘除失败忽略）。
      const staleKey = tab.scrollbarCssKey;
      tab.scrollbarCssKey = undefined;
      if (staleKey) {
        try { await wc.removeInsertedCSS(staleKey); } catch { /* noop */ }
        // await 期间 view 可能已被换掉/销毁：重新校验后才继续。
        const liveAfterRemove = tab.view?.webContents;
        if (!liveAfterRemove || liveAfterRemove.isDestroyed() || liveAfterRemove !== wc) return;
      }

      // 页面画布明度探测：亮底暗墨 / 暗底亮墨；探不到（null）时样式表回落 currentColor。
      let ink: string | null = null;
      try { ink = sanitizeScrollbarInk(await wc.executeJavaScript(SCROLLBAR_INK_PROBE, true)); } catch { ink = null; }

      // 注入前再校验一次（探测 await 期间 view 同样可能被换掉/销毁）。
      const liveBeforeInsert = tab.view?.webContents;
      if (!liveBeforeInsert || liveBeforeInsert.isDestroyed() || liveBeforeInsert !== wc) return;

      const key = await wc.insertCSS(appScrollbarCss(ink), { cssOrigin: 'user' });
      const liveAfterInsert = tab.view?.webContents;
      if (!liveAfterInsert || liveAfterInsert.isDestroyed() || liveAfterInsert !== wc) {
        // await 期间 view 已被换掉/销毁：刚插入的 key 立即 best-effort 摘除，字段不写。
        try { await wc.removeInsertedCSS(key); } catch { /* noop */ }
        return;
      }
      tab.scrollbarCssKey = key;
    } catch (err) {
      log.warn('web.scrollbar', 'local file scrollbar injection failed', { sessionId: g.sessionId, tabId: tab.id }, err);
    }
  }

  /** 显示器快照（落位纯函数用；每次现取，热插拔后立即生效）。 */
  private displaySnapshot(): PopupDisplay[] {
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d) => ({ workArea: d.workArea, primary: d.id === primaryId }));
  }

  /** 当前已存在的弹出窗矩形（同屏多开级联错开用；跳过已销毁与最小化窗口）。 */
  private existingPopupRects(): Array<{ x: number; y: number; width: number; height: number }> {
    const out: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (const g of this.groups.values()) {
      const popup = g.popup;
      if (!popup || popup.isDestroyed() || popup.isMinimized()) continue;
      out.push(popup.getNormalBounds());
    }
    return out;
  }

  /** popup 客窗窗口参数：同 partition session + 沙箱 preload（密码捕获同 SSO 旧分支），
   *  尺寸按决策并 clamp 到最近显示器工作区。 */
  private popupWindowOptions(g: WebGroup, d: Extract<WindowOpenDecision, { kind: 'allow-popup' }>): Electron.BrowserWindowConstructorOptions {
    const wa = screen.getDisplayNearestPoint({ x: d.x ?? 0, y: d.y ?? 0 }).workArea;
    const width = Math.min(d.width, wa.width);
    const height = Math.min(d.height, wa.height);
    const opts: Electron.BrowserWindowConstructorOptions = {
      width, height,
      autoHideMenuBar: true,
      webPreferences: {
        session: this.sessionFor(g.partition), sandbox: true, contextIsolation: true,
        preload: join(import.meta.dirname, '../preload/webview.cjs'),
      },
    };
    if (d.x !== undefined && d.y !== undefined) {
      opts.x = Math.min(Math.max(d.x, wa.x), wa.x + wa.width - width);
      opts.y = Math.min(Math.max(d.y, wa.y), wa.y + wa.height - height);
    }
    return opts;
  }

  /** windowOpenPolicy 决策的副作用执行（tab 的 handler 与客窗递归 handler 共用）。
   *  navigate-current：tab 上下文走 loadTabUrl；客窗上下文降级为客窗就地导航。 */
  private executeWindowOpen(g: WebGroup, d: WindowOpenDecision, tab?: WebTab, guestWin?: BrowserWindow): Electron.WindowOpenHandlerResponse {
    const navCurrent = (target: string): void => {
      if (tab) this.loadTabUrl(g, tab, target);
      else if (guestWin && !guestWin.isDestroyed()) void guestWin.webContents.loadURL(target).catch(() => undefined);
    };
    switch (d.kind) {
      case 'allow-popup':
        log.info('web.pop', 'window.open → popup guest', { sessionId: g.sessionId, sso: d.sso, width: d.width, height: d.height });
        return {
          action: 'allow',
          // opener（tab view）关闭/冻结销毁不连坐客窗；组销毁由 destroyGroup 统一收。
          outlivesOpener: true,
          overrideBrowserWindowOptions: this.popupWindowOptions(g, d),
        };
      case 'new-tab':
        log.info('web.pop', 'window.open → new tab', { sessionId: g.sessionId, target: redactUrlForTool(d.target) });
        // 决策已按 tabFull 分流，超限理论不可达；兜底回退当前上下文导航。
        if (!this.newTab(g, d.target)) navCurrent(d.target);
        return { action: 'deny' };
      case 'navigate-current':
        log.info('web.pop', 'window.open → current tab', { sessionId: g.sessionId, target: redactUrlForTool(d.target) });
        navCurrent(d.target);
        return { action: 'deny' };
      case 'open-external': {
        // 组记忆（本对话×协议）deny：window.open 直交系统的路径同样收口，不再拉起。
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

  /** 真实 popup 客窗接管：入组计数、嵌套弹窗递归同一决策、关闭摘除、崩溃留痕。 */
  private trackGuestPopup(g: WebGroup, win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    g.popupGuests.add(win);
    const gwc = win.webContents;
    log.info('web.pop', 'guest popup created', { sessionId: g.sessionId, count: g.popupGuests.size });
    gwc.setWindowOpenHandler((details) => {
      // 客窗递归开窗同样过闸（客窗无 tab 上下文：只拒绝 + 日志）。
      if (this.blockFileNavigation(g, details.url)) return { action: 'deny' };
      const decision = decideWindowOpen({
        url: details.url, features: details.features, disposition: details.disposition,
        hasPostBody: details.postBody != null,
        openerUrl: gwc.getURL(), root: g.root, rules: this.cfg().ownershipRules,
        tabFull: g.tabs.length >= this.tabLimit(),
        popupFull: g.popupGuests.size >= POPUP_LIMIT,
      });
      return this.executeWindowOpen(g, decision, undefined, win);
    });
    // 客窗再开客窗同样入组（did-create-window 挂在 opener 的 webContents 上）。
    // 客窗顶层导航（含 SSO 之后由页面改 location）同一不变量：不可渲染的本地文件一律
    // 拒绝；客窗没有错误占位 UI，命中只落日志不导航。
    // 同 tab：走 Electron 35+ 的 details 形态（见上方 will-navigate 注释）。
    gwc.on('will-navigate', (details) => {
      if (this.blockFileNavigation(g, details.url)) details.preventDefault();
    });
    gwc.on('did-create-window', (child) => this.trackGuestPopup(g, child));
    win.on('closed', () => {
      g.popupGuests.delete(win);
      log.info('web.pop', 'guest popup closed', { sessionId: g.sessionId, count: g.popupGuests.size });
    });
    gwc.on('render-process-gone', (_e, details) => {
      log.warn('web.pop', 'guest popup render gone', { sessionId: g.sessionId, reason: details.reason });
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
    // 弹出态：destroy 销毁 popup（连带其 child view），不触发 close 回嵌
    try { if (g.popup && !g.popup.isDestroyed()) g.popup.destroy(); g.popup = null; } catch { /* noop */ }
    // window.open 客窗随组销毁（outlivesOpener 解了 opener 连坐，此处统一兜底防孤儿）
    for (const p of g.popupGuests) { try { if (!p.isDestroyed()) p.destroy(); } catch { /* noop */ } }
    g.popupGuests.clear();
    for (const tab of g.tabs) this.destroyView(g, tab);
    g.tabs = [];
    this.agentViewReadySubs.delete(g.sessionId);
    this.dlCountsCache.delete(g.sessionId);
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
      return;
    }
    // 渲染层给的是 CSS px（getBoundingClientRect），setBounds 要 DIP：在此单点换算
    // （纯函数 cssPxToDip，与弹出窗 chrome 让位同口径）。
    // 同时留一份**原始 CSS 矩形**：缩放变化时渲染层不会重报（zoom 不触发 RO/resize），
    // 只能靠这份原值按新 zoom 重算 —— 存 DIP 再除新 zoom 是错的（旧 zoom 已丢失）。
    g.dockCssRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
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
    const view = this.activeTab(g)?.view;
    if (!view) return;
    // 原生崩溃红线（P13 实证，Electron 33 / Windows）：页面从未提交过文档时
    // enable/disableDeviceEmulation 直接崩主进程。首载前跳过，did-stop-loading 补应用。
    if (!view.webContents.getURL()) return;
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
    await this.clearPartitionData(g ? g.partition : this.partitionFor(sessionId, rootFallback), keepCookies);
  }

  /** 单 partition 清数据：缓存 + 代码缓存全清；keepCookies=true 时保留 cookies（登录态）。 */
  private async clearPartitionData(partition: string, keepCookies: boolean): Promise<void> {
    const ses = this.sessionFor(partition);
    await ses.clearCache();
    await ses.clearCodeCaches({});
    if (!keepCookies) {
      await ses.clearStorageData();
    } else {
      await ses.clearStorageData({
        // Electron 43 起 storages 联合类型不再含 'websql'（WebSQL 功能本身早在
        // Electron 31 就被 Chromium 上游移除），继续传会被类型闸口拒绝且运行期无效，
        // 故剔除。集差恰为 {websql}，无其他 storage 被顺手丢掉。
        storages: ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage'],
      });
    }
  }

  /** 设置页「清理全部」（V1.5 §9）：现存视图的 partition + 渲染层按会话列表上送的
   *  roots/sessionIds 复原出的 partition 全清（两种 scope 命名都覆盖；磁盘上从未
   *  落盘的分区跳过——fromPartition 不会为空会话建目录，不制造垃圾目录）。 */
  async clearAllData(roots: string[], sessionIds: string[], keepCookies: boolean): Promise<void> {
    const partitions = new Set<string>();
    for (const g of this.groups.values()) partitions.add(g.partition);
    for (const root of roots) partitions.add(this.projectPartition(root));
    for (const id of sessionIds) partitions.add(`persist:browser-s-${id}`);
    let cleared = 0;
    for (const p of partitions) {
      const storagePath = this.sessionFor(p).getStoragePath();
      if (storagePath && !existsSync(storagePath)) continue; // 无落盘数据可清
      await this.clearPartitionData(p, keepCookies);
      cleared += 1;
    }
    log.info('web.data', 'clearAllData done', { partitions: cleared, keepCookies });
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
      consoleErrors: [...tab.consoleErrors],
      netErrors: [...tab.netErrors],
    };
  }

  // ---------- 批注（§5） ----------

  private async ensureDebugger(g: WebGroup, tab: WebTab): Promise<Electron.Debugger> {
    // 已就绪：直接复用。**注意必须带 captureReady 判断** —— 若上次 init 在 attach 成功后
    // 于 Page.enable 等处抛错，`tab.dbg` 已置且 attached，若无条件 early return，后续所有调用
    // （闸门预热 / 抽屉兜底 / ensureCapture）都不会再补跑 init 序列，该 tab 采集永久残废。
    if (tab.dbg?.isAttached() && tab.captureReady) return tab.dbg;
    const view = tab.view;
    if (!view) throw new Error('tab view destroyed');
    const dbg = view.webContents.debugger;
    if (dbg.isAttached()) {
      // 半初始化残留：摘掉重来（detach 回调会一并清 captureReady/子 target 登记）
      try { dbg.detach(); } catch { /* noop */ }
      tab.dbg = null;
    }
    dbg.attach('1.3');
    tab.dbg = dbg;
    // 先绑 message 监听器再发 Network.enable：否则并发 loadURL 时，
    // responseReceived 等事件会早于监听器注册而丢失（表现为只有请求没有状态码）。
    if (!DEBUGGER_BOUND.has(dbg)) {
      DEBUGGER_BOUND.add(dbg);
      // 第 4 参 sessionId：子 target（OOPIF / Worker）的事件靠它区分归属（页面会话为空）。
      dbg.on('message', (_e, method, params, sessionId) =>
        this.onDebuggerMessage(g, tab, method, params as Record<string, unknown>, sessionId));
      // detach（renderer 崩、view 重建、DevTools 抢占后退让）：采集就绪随之作废 ——
      // 重建后的首次导航必须重新过预热闸门，否则又是「首个页面请求全丢」。
      dbg.on('detach', () => {
        tab.dbg = null;
        tab.captureReady = false;
        tab.captureWarmup = null;
        tab.netSessions.clear(); // 会话随 detach 作废：留着会让后续事件回解出失效 sessionId
        tab.isoContextId = null;
        tab.layerContexts.clear();
      });
    }
    await dbg.sendCommand('Page.enable');
    await dbg.sendCommand('Runtime.enable');
    // iframe 深度穿透需要 DOM.getFrameOwner/getBoxModel/describeNode。
    await dbg.sendCommand('DOM.enable');
    // Network 捕获（调试抽屉）：与批注共用同一 debugger；失败静默，不影响批注链路。
    try { await dbg.sendCommand('Network.enable'); } catch { /* noop */ }
    // 子 target 自动挂载（OOPIF / Worker）：它们各自是独立 target，不挂进来就采不到其内部请求。
    // `waitForDebuggerOnStart: true` 让子 target **在跑第一个脚本前暂停**，我们先把它的
    // Network 域 enable 再放行 —— 与页面侧的「预热」同一个道理：不暂停就必然丢首个请求。
    // 放行是硬要求（onAttachedToTarget 的 finally 无条件 runIfWaitingForDebugger），
    // 漏放行会让 worker / iframe 永久卡死，所以那里不用 try 吞掉就算完。
    try {
      await dbg.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } catch { /* 不支持该域（旧版）：子 target 采集降级为不采，不影响页面侧 */ }
    // 走到这里 Network 域已生效：标记采集就绪，首次导航的闸门此后不再拦（见 warmUpCapture）。
    tab.captureReady = true;
    tab.debuggerDeferred = false;
    const tree = await dbg.sendCommand('Page.getFrameTree') as { frameTree: { frame: { id: string } } };
    tab.mainFrameId = tree.frameTree.frame.id;
    // mainFrameId null→值 的唯一落点（已加载页面补挂 debugger 时不会再有
    // frameNavigated 事件，下方 onDebuggerMessage 的变更通知覆盖不到）：必须立刻
    // 让桥重 diff 广播 attachedToTarget，否则 playwright 永远看不到该目标 ——
    // 实测「内置浏览器标签页接入超时」连挂 5 次就是这个缺口（pushState 通知全都
    // 早于 mainFrameId 落盘，diff 恒为空；p22 探针阴性对照复现）。
    this.agentTargetsNotify?.();
    await dbg.sendCommand('Runtime.addBinding', { name: '__cyberAnnotateSend', executionContextName: 'cyber-annotate' });
    await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: ANNOTATION_LAYER_SRC,
      worldName: 'cyber-annotate',
    });
    // 网页通知层：**主世界**注入（不带 worldName）—— 要 hook 页面的 window.Notification
    // 与 navigator.setAppBadge，isolated world 改不动页面全局。binding 也不带
    // executionContextName（覆盖主世界），与批注的 __cyberAnnotateSend 并存互不影响。
    // 失败静默：通知层缺席只等于「网页通知看不到」，不影响批注/采集/导航主链路。
    try {
      await dbg.sendCommand('Runtime.addBinding', { name: '__cyberNotifySend' });
      await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: WEB_NOTIFY_LAYER_SRC });
    } catch { /* 通知层降级：无网页通知 */ }
    return dbg;
  }

  private onDebuggerMessage(g: WebGroup, tab: WebTab, method: string, params: Record<string, unknown>, sessionId?: string): void {
    // agent CDP 桥扇出先行：桥的页面会话订阅按 webContentsId 路由，事件透传
    // （agent 通道的闸口在 BrowserService policy 层，与下方调试抽屉采集互不干扰）。
    //
    // **收窄口径（子 target 采集引入）**：只透传「页面会话」的非 Target.* 事件。
    // 理由：桥的 attachTarget 会把收到的每个方法原样 send 给 playwright 会话
    // （builtinCdpBridge.attachTarget），而桥自己的目标集是**自建自播**的
    // （Target.setAutoAttach 应答后重放自造 attachedToTarget）。于是：
    //   · 抽屉为采子 target 打开的 auto-attach 会送来真 Target.attachedToTarget
    //     —— 透传下去会让 playwright 收到它没申请过的会话（且带的是 Electron 侧 sessionId）；
    //   · 子 target 的 Network 事件透传后会被标成「页面会话」的事件 —— 归属错乱。
    // 这两类事件在本改动之前根本不存在，收窄即「桥的输入与改动前完全一致」。
    const wcId = tab.view?.webContents.id;
    if (wcId !== undefined && !sessionId && !method.startsWith('Target.')) {
      const subs = this.agentCdpSubs.get(wcId);
      if (subs) for (const cb of subs) cb(method, params);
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
        tab.isoContextId = null; // 等 executionContextCreated 重建
        // 主 frame id 变化（跨进程换 renderer）= 桥 targetId 变了：立刻触发目标集
        // 重 diff（旧 target detached/新 target attached，等价真实 Chrome 的跨进程
        // target swap），不等下一次 pushState 消除时序窗。
        if (tab.mainFrameId !== prevMainFrameId) this.agentTargetsNotify?.();
      }
      return;
    }
    if (method === 'Runtime.bindingCalled') {
      const p = params as { name?: string; payload?: string; executionContextId?: number };
      if (p.name === '__cyberAnnotateSend' && typeof p.payload === 'string') {
        void this.onLayerMessage(g, tab, p.payload, p.executionContextId);
      } else if (p.name === '__cyberNotifySend' && typeof p.payload === 'string') {
        this.onNotifyMessage(g, tab, p.payload);
      }
      return;
    }
    // 子 target（OOPIF / Worker）：页面会话上开 auto-attach 后它们作为独立 target 挂进来，
    // 内部子资源不再进页面的 Network 流（真机探针实测：iframe 内 2 条、worker 内 1 条静默丢失）。
    if (method === 'Target.attachedToTarget') { void this.onAttachedToTarget(tab, params); return; }
    if (method === 'Target.detachedFromTarget') {
      tab.netSessions.delete((params as { sessionId?: string }).sessionId ?? '');
      return;
    }
    // 子 target 的事件带 sessionId：其 requestId 只在各自 session 内唯一，跨 session 必须加前缀
    // （页面上两个 target 的 requestId 都是 "1234.5" 这种短号，混用会撞条目）。
    if (sessionId && method.startsWith('Network.')) {
      params = { ...params, requestId: netEntryId(sessionId, String((params as { requestId?: unknown }).requestId ?? '')) };
    }
    // 调试抽屉 Network 捕获（条目只进内存缓冲，不落日志），不按 ownership 区分。
    // ExtraInfo：Cookie / Sec-Fetch-* / Accept-* / Host / Connection / Set-Cookie 只在这里下发
    // （requestWillBeSent 只带 UA 等少数头）——不订阅就永远看不到这些头。
    if (method === 'Network.requestWillBeSentExtraInfo') { this.onNetExtraInfo(g, tab, params, 'req'); return; }
    if (method === 'Network.responseReceivedExtraInfo') { this.onNetExtraInfo(g, tab, params, 'res'); return; }
    if (method === 'Network.requestWillBeSent') { this.onNetRequest(g, tab, params); return; }
    if (method === 'Network.responseReceived') { this.onNetResponse(g, tab, params); return; }
    if (method === 'Network.loadingFinished') { void this.onNetFinished(g, tab, params); return; }
    if (method === 'Network.loadingFailed') { this.onNetFailed(g, tab, params); return; }
    // WebSocket：不会走普通 request/response 生命周期，单独建条目并摘要握手与帧。
    if (method === 'Network.webSocketCreated') { this.onNetWebSocketCreated(g, tab, params); return; }
    if (method === 'Network.webSocketWillSendHandshakeRequest') { this.onNetWebSocketHandshakeRequest(g, tab, params); return; }
    if (method === 'Network.webSocketHandshakeResponseReceived') { this.onNetWebSocketHandshakeResponse(g, tab, params); return; }
    if (method === 'Network.webSocketFrameSent') { this.onNetWebSocketFrame(g, tab, params, 'sent'); return; }
    if (method === 'Network.webSocketFrameReceived') { this.onNetWebSocketFrame(g, tab, params, 'received'); return; }
    if (method === 'Network.webSocketFrameError') { this.onNetWebSocketFrameError(g, tab, params); return; }
    if (method === 'Network.webSocketClosed') { this.onNetWebSocketClosed(g, tab, params); return; }
    // SSE：普通请求条目之外，把流式 event 摘要追加到 body。
    if (method === 'Network.eventSourceMessageReceived') { this.onNetEventSourceMessage(g, tab, params); return; }
  }

  // ---------- agent CDP 桥后端（V2「agent 操作内置浏览器」，browserUseMode='builtin'） ----------
  //
  // 安全红线（prompt-injection 威胁评估落点）：本组方法是 agent 触达「持有用户
  // 企业登录态」页面的唯一通道 —— 只提供协议转发/事件订阅/截图原语，自身不做
  // 内容脱敏；工具返回值的脱敏纪律在 BrowserService/snapshot.ts（password value
  // 剥离、AX 属性白名单、上下文预算截断）。本组任何方法的返回值/事件都不得携带
  // cookie、localStorage、密码字段内容（passwordStore 的凭据永不进 CDP 面）。

  /** 桥注册/摘除目标集变化回调（BuiltinBrowserHost ensure/stop 时调用）。 */
  setAgentTargetsListener(fn: (() => void) | null): void {
    this.agentTargetsNotify = fn;
  }

  /** agent 视图就绪判定：活动 tab 的 view bounds 非零（dock 展开 / popup 弹出均算；
   *  overlay 打开时渲染层上报 null → bounds OFF → false）。view 0×0 时截图拦截层
   *  报「视图不可见」、导航提交也会被后台节流拖慢 —— builtin 会话页解析前先等
   *  本判定通过，顺带请求展开面板让用户能看到 agent 在操作什么。 */
  agentViewReady(sessionId: string): boolean {
    const g = this.groups.get(sessionId);
    const tab = g && (g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0]);
    const b = tab?.view?.getBounds();
    return !!b && b.width > 0 && b.height > 0;
  }

  /** 订阅「活动 tab view bounds 由零变非零」（视图变可见）：一次性，兑现即摘；
   *  返回退订函数（等待超时/会话回收路径必须退订防泄；组销毁统一丢弃）。 */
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

  /** bounds 零→非零挂点（setBounds/mountTab/fitPopup）统一走这里：确有等待方
   *  且视图真就绪才兑现（防 tab.view 缺位时的假唤醒）。 */
  private maybeEmitAgentViewReady(g: WebGroup): void {
    const set = this.agentViewReadySubs.get(g.sessionId);
    if (!set?.size || !this.agentViewReady(g.sessionId)) return;
    this.agentViewReadySubs.delete(g.sessionId);
    for (const cb of set) cb();
  }

  /** 当前暴露给 agent 的 CDP 目标集：该会话全部 agent tabs + 当前用户活动 tab
   *  （view 存活 + mainFrameId 就绪才暴露）。agent tab 不入用户活动 tab 展示
   *  焦点，但用户点击 rail 后它就是活动 tab（active=true）。 */
  agentListTargets(): Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; title: string; tabId: string; owner: WebTabOwner; active: boolean }> {
    const out: Array<{ targetId: string; sessionId: string; webContentsId: number; url: string; title: string; tabId: string; owner: WebTabOwner; active: boolean }> = [];
    for (const g of this.groups.values()) {
      for (const tab of g.tabs) {
        if (tab.owner !== 'agent' && tab.id !== g.activeTabId) continue;
        const wc = tab.view?.webContents;
        if (!wc || wc.isDestroyed() || !tab.mainFrameId) continue;
        out.push({
          targetId: tab.mainFrameId,
          sessionId: g.sessionId,
          webContentsId: wc.id,
          url: tab.url,
          title: tab.title,
          tabId: tab.id,
          owner: tab.owner,
          active: tab.id === g.activeTabId,
        });
      }
    }
    return out;
  }

  /** BrowserService 多页桶视角：仅该会话目标（agent tabs + 用户活动 tab）。 */
  agentListTabs(sessionId: string): ReturnType<WebBrowserService['agentListTargets']> {
    return this.agentListTargets().filter((t) => t.sessionId === sessionId);
  }
  /** agent 目标 tab 就位：无组 → 按 root 建组（空白 tab）；活动 tab 冻结 → 惰性
   *  重建；崩溃 → 原地重建。空白 tab（从未导航 → 无 renderer 进程/主 frame）必须
   *  先导航 about:blank —— 无 renderer 时 debugger 页面级命令挂死不回包（实测
   *  Page.enable 永久 pending），buildView 悬死的 ensureDebugger 初始化也要
   *  detach 后重跑（批注绑定/脚本注入只在 init 序列里装）。返回 null = 建不了。 */
  async agentEnsureActiveTab(sessionId: string, root: string): Promise<{ targetId: string; webContentsId: number; tabId: string } | null> {
    let g = this.groups.get(sessionId);
    if (!g) g = this.createGroup(sessionId, '', root);
    let tab = this.activeTab(g);
    if (tab.frozen) {
      this.activateTab(sessionId, tab.id); // 内含惰性重建 + 挂载
      tab = this.activeTab(g);
    }
    if (tab.dead) this.recreateTab(g, tab);
    if (!tab.url && tab.view) {
      try {
        await tab.view.webContents.loadURL('about:blank');
      } catch {
        /* 已销毁/竞态：后续命令会得到可诊断错误 */
      }
      try {
        tab.dbg?.detach(); // 'detach' 事件回调清 tab.dbg → 下方 ensureDebugger 全新重跑
      } catch {
        /* 已断开 */
      }
      tab.debuggerDeferred = false;
      await this.ensureDebugger(g, tab).catch(() => undefined);
    }
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    // 桥 targetId = 真实主 frame CDP id（playwright 的 targetId==frameId 硬性要求，
    // 见 agentListTargets 注释）。mainFrameId 缺失 = debugger 尚未初始化（空白 tab
    // 延后/初始化在途），补上并短轮询等在途初始化落盘；仍拿不到说明 tab 真的坏了。
    if (!tab.mainFrameId) {
      await this.ensureDebugger(g, tab).catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (!tab.mainFrameId && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    }
    if (!tab.mainFrameId) {
      log.warn('web.view', 'agentEnsureActiveTab: main frame id unavailable', { sessionId, tabId: tab.id });
      return null;
    }
    return { targetId: tab.mainFrameId, webContentsId: wc.id, tabId: tab.id };
  }

  /** 桥命令转发：目标 tab 的共享 debugger 通道（与批注/调试捕获同一条 tab.dbg）。 */
  async agentCdpSend(webContentsId: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    const hit = this.findTabByWc(webContentsId);
    if (!hit) throw new Error('目标标签页不存在或已切换（活动 tab 已变更）');
    const dbg = await this.ensureDebugger(hit.g, hit.tab);
    // 录制期人机区分唯一可靠点：页面侧 isTrusted 恒 true（探针实测），只能在主进程
    // 按**单条 CDP 命令**置窗（不可用 ActingLedger 的工具级窗口，会把用户手动步骤一并吞掉）。
    this.markAgentInput(hit.tab, method);
    return dbg.sendCommand(method, params);
  }

  /** 桥事件订阅：按 webContentsId 挂到该 tab 的 debugger 事件扇出；返回摘订阅函数。 */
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

  /** 桥截图原语：整视口 JPEG（base64）。CDP Page.captureScreenshot 在 WCV 上挂起
   *  不回包（探针 p12 实测），故桥层统一拦截改走本方法；视图隐藏（bounds 归零 =
   *  后台会话/overlay 打开）时抛错快速失败 —— 0×0 视口截不出有效帧。 */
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
    // capturePage 输出设备像素（2x 屏 = 2x 图），重采样回 CSS 尺寸对齐 CDP 语义（同 cropElement）
    const size = img.getSize();
    const dsf = size.width / b.width;
    const out = dsf > 1.01 ? img.resize({ width: b.width, height: Math.round(size.height / dsf), quality: 'good' }) : img;
    return out.toJPEG(Math.max(0, Math.min(100, Math.round(quality)))).toString('base64');
  }

  /** 新建后台 agent tab：WCV 对象存活但不挂载（不抢用户焦点）。先 about:blank
   *  激活 renderer 并挂 debugger；可选 URL 由 BrowserService 用 Playwright goto。 */
  async agentNewTab(sessionId: string, root: string): Promise<{ targetId: string; tabId: string } | null> {
    let g = this.groups.get(sessionId);
    if (!g) g = this.createGroup(sessionId, '', root);
    const tab = this.createAgentTab(g);
    if (!tab) return null;
    try {
      const view = tab.view;
      if (view) await view.webContents.loadURL('about:blank');
      tab.debuggerDeferred = false;
      await this.ensureDebugger(g, tab);
    } catch (err) {
      log.warn('web.view', 'agentNewTab: background tab renderer/debugger init failed', { sessionId, tabId: tab.id }, err);
    }
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed() || !tab.mainFrameId) {
      log.warn('web.view', 'agentNewTab: main frame id unavailable', { sessionId, tabId: tab.id });
      return null;
    }
    this.pushState(g);
    return { targetId: tab.mainFrameId, tabId: tab.id };
  }

  /** 创建 agent tab（不激活、不挂载、不入用户焦点；rail 可见）。 */
  private createAgentTab(g: WebGroup): WebTab | null {
    if (g.tabs.length >= this.tabLimit()) {
      log.warn('web.tab', 'tab limit reached (agent tab)', { sessionId: g.sessionId, limit: this.cfg().tabLimit });
      return null;
    }
    const tab: WebTab = {
      id: `tab-${++g.tabSeq}`, owner: 'agent', sessionId: g.sessionId, view: null, frozen: false, keepAlive: false, zeroMounted: false,
      status: 'ready', url: '', title: '', ownership: 'external',
      annotating: false, recording: false, recordPaused: false,
      recordSteps: [], recordStartedAt: 0, recordPausedAt: 0, recordPausedMs: 0, recordDrainUntil: 0,
      recordCropDirs: new Set(),
      agentInputUntil: 0,
      consoleErrors: [], netErrors: [],
      consoleLog: [], consoleSeq: 0, netLog: [], netMime: new Map(), netExtra: new Map(), netSessions: new Map(), netBodyBytes: 0, netNavPending: false, blankNavIndexes: [],
      debugWatch: false, debugPreserve: false,
      debugPending: { console: [], network: [] }, debugFlushTimer: null,
      captureReady: false, captureWarmup: null, navSeq: 0,
      domPickPending: null, domPickTimer: null,
      dead: false, devtoolsOpen: false, lastActiveAt: Date.now(),
      dbg: null, debuggerDeferred: true, mainFrameId: null, isoContextId: null,
      layerContexts: new Map(),
    };
    g.tabs.push(tab);
    tab.view = this.buildView(g, tab, false);
    log.info('web.tab', 'agent tab created', { sessionId: g.sessionId, tabId: tab.id });
    this.pushState(g);
    return tab;
  }

  /** 关闭 agent tab（用户 tab 恒拒）。 */
  async agentCloseTab(sessionId: string, tabId: string): Promise<boolean> {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || tab.owner !== 'agent') return false;
    this.tabClose(sessionId, tabId);
    return true;
  }

  /** 会话回收/回合结束：关闭该会话全部 agent tab（用户 tab 永不触碰）。 */
  closeAgentTabs(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const agentTabs = g.tabs.filter((t) => t.owner === 'agent');
    let closed = 0;
    for (const tab of agentTabs) {
      if (!g.tabs.includes(tab)) continue;
      this.tabClose(sessionId, tab.id);
      closed++;
    }
    if (closed > 0) log.info('web.tab', 'agent tabs closed for session', { sessionId, closed });
  }

  /** 后台 tab 保活降级：未挂载的 WCV 挂到零 bounds 视口区（不改变可视活动 tab）。 */
  agentMountZeroBounds(sessionId: string, tabId: string): void {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    const view = tab?.view;
    if (!g || !tab || !view || tab.id === g.activeTabId || tab.zeroMounted) return;
    try {
      if (this.win && !this.win.isDestroyed() && !view.webContents.isDestroyed()) {
        this.win.contentView.addChildView(view);
        view.setBounds(OFF);
        view.webContents.setBackgroundThrottling(false);
        tab.zeroMounted = true;
      }
    } catch (err) {
      log.warn('web.view', 'agentMountZeroBounds failed', { sessionId, tabId }, err);
    }
  }

  /** 后台 agent tab 的虚拟布局视口：WCV 保持 0×0 不可见，但页面按正常桌面尺寸
   *  布局（否则 innerWidth=0，响应式/懒加载/元素点击都失真）。须已有已提交文档
   *  （P13：首载前 enableDeviceEmulation 会崩主进程），调用点保证 agent tab 已
   *  load about:blank。 */
  agentSetBackgroundViewport(sessionId: string, tabId: string, width: number, height: number): void {
    const g = this.groups.get(sessionId);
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

  /** agent 数据工具只读出口：指定 tab 的采集缓冲快照（原样返回，脱敏在 BrowserService）。 */
  async agentDebugSnapshot(sessionId: string, tabId: string): Promise<{
    url: string;
    title: string;
    consoleErrors: string[];
    netErrors: string[];
    console: WebConsoleEntry[];
    network: WebNetworkEntry[];
  } | null> {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab) return null;
    try {
      if (tab.view && !tab.dead) await this.ensureDebugger(g, tab);
    } catch {
      /* 返回已捕获缓冲 */
    }
    return {
      url: tab.url,
      title: tab.title,
      consoleErrors: [...tab.consoleErrors],
      netErrors: [...tab.netErrors],
      console: [...tab.consoleLog],
      network: tab.netLog.map((e) => ({ ...e })),
    };
  }

  /** includeBody 现取：仅在缓冲窗口内可调（requestId 已滑出时 BrowserService 明示取不到）。 */
  async agentNetworkBody(sessionId: string, tabId: string, requestId: string): Promise<{ body: string; base64Encoded: boolean } | null> {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || !tab.netLog.some((e) => e.id === requestId)) return null;
    const dbg = await this.ensureDebugger(g, tab);
    const res = await dbg.sendCommand('Network.getResponseBody', { requestId }) as { body?: string; base64Encoded?: boolean } | undefined;
    if (typeof res?.body !== 'string') return null;
    return { body: res.body, base64Encoded: res.base64Encoded === true };
  }

  /** localStorage 读取走 CDP DOMStorage 域（按当前页 origin）。values=false 时不返回 value。 */
  async agentStorageSnapshot(sessionId: string, tabId: string, values: boolean, keys?: string[]): Promise<{
    origin: string;
    entries: Array<[key: string, value: string, chars: number]>;
  } | null> {
    const g = this.groups.get(sessionId);
    const tab = g?.tabs.find((t) => t.id === tabId);
    if (!g || !tab || tab.dead || !tab.view || !/^https?:/.test(tab.url)) return null;
    try {
      const dbg = await this.ensureDebugger(g, tab);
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
  }  /** 该 webContents 是否属于内置浏览器（mTLS/证书等 app 级事件过滤用）。 */
  ownsWebContents(webContentsId: number): boolean {
    for (const g of this.groups.values()) {
      for (const tab of g.tabs) {
        if (tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.id === webContentsId) return true;
      }
    }
    return false;
  }

  /** webContentsId → (group, tab) 反查（桥路由键 → 内部结构）。 */
  private findTabByWc(webContentsId: number): { g: WebGroup; tab: WebTab } | null {
    for (const g of this.groups.values()) {
      for (const tab of g.tabs) {
        const wc = tab.view?.webContents;
        if (wc && !wc.isDestroyed() && wc.id === webContentsId) return { g, tab };
      }
    }
    return null;
  }

  // ---------- 调试捕获（console/network 缓冲 + 增量推送 + localStorage + DOM 拾取） ----------

  private onNetRequest(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as {
      requestId?: string;
      type?: string;
      redirectResponse?: { status?: number; headers?: Record<string, string> };
      request?: { method?: string; url?: string; headers?: Record<string, string>; postData?: string };
    };
    if (!p.requestId || !p.request?.url) return;
    const existing = tab.netLog.find((e) => e.id === p.requestId);
    if (existing) {
      // redirectResponse 场景：同 requestId 续发新一跳，更新原条目请求侧信息；
      // 同时把上一跳的状态/响应头记录下来（有的重定向不会再单独给 responseReceived）。
      const redirect = p.redirectResponse as { status?: number; headers?: Record<string, string> } | undefined;
      existing.method = p.request.method ?? existing.method;
      existing.url = p.request.url;
      if (p.type) existing.type = p.type;
      existing.reqHeaders = p.request.headers ?? {};
      // 续跳整幅覆盖后要把**本跳**早到的 ExtraInfo 重放回来，否则重定向链第二跳起
      // Cookie / Sec-Fetch-* 会概率性丢失（ExtraInfo 先于本跳 requestWillBeSent 到达时）。
      this.takePendingExtra(tab, existing);
      delete existing.partial; // 续跳带来了真方法/真头，stub 的「未采集」标记不再成立
      if (typeof p.request.postData === 'string') existing.postData = p.request.postData.slice(0, 8192);
      if (redirect?.status !== undefined && existing.status === undefined) existing.status = redirect.status;
      if (redirect?.headers) existing.resHeaders = { ...(existing.resHeaders ?? {}), ...redirect.headers };
      existing.ts = Date.now();
      this.debugPush(g, tab, 'network', { ...existing });
      return;
    }
    const entry: WebNetworkEntry = {
      id: p.requestId,
      method: p.request.method ?? 'GET',
      url: p.request.url,
      type: p.type ?? '',
      reqHeaders: p.request.headers ?? {},
      postData: typeof p.request.postData === 'string' ? p.request.postData.slice(0, 8192) : undefined,
      ts: Date.now(),
      navStart: this.takeNavMark(tab),
      ...entryScope(tab, p.requestId),
    };
    // ExtraInfo 可能早于本次事件到达：建条目时把暂存的头并进来（Cookie/Sec-Fetch-* 在那边）。
    this.takePendingExtra(tab, entry);
    tab.netLog.push(entry);
    this.trimNetLog(tab);
    this.debugPush(g, tab, 'network', { ...entry });
  }

  /**
   * ExtraInfo 头合并（缺陷：「请求头里永远没有 Cookie」的根因）。
   *
   * CDP 的 `requestWillBeSent.request.headers` 只带 UA 等少数头，**Cookie、Sec-Fetch-*、
   * Accept-*、Host、Connection、Priority 这些由网络栈后加的头只在 ExtraInfo 里**，
   * 响应侧的 Set-Cookie 同理只在 `responseReceivedExtraInfo`。而且 ExtraInfo **可能早于**
   * requestWillBeSent 到达（真机实测：先来的那一条 requestId 还没建条目），所以两侧都要兜：
   * 条目不在就暂存进 `tab.netExtra`，建条目时由 `takePendingExtra` 合并；条目在就直接并。
   * 合并不做去重丢弃：ExtraInfo 是网络栈真发的头，同名覆盖 requestWillBeSent 的近似值。
   */
  private onNetExtraInfo(g: WebGroup, tab: WebTab, params: Record<string, unknown>, side: 'req' | 'res'): void {
    const p = params as { requestId?: string; headers?: Record<string, string> };
    if (!p.requestId || !p.headers) return;
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e) {
      // 暂存定界：ExtraInfo 到了但 requestWillBeSent 永不来（条目已被淘汰 / 请求被取消）时
      // 这些键没有任何后续清理，preserve 长挂会单调涨。超上限丢最旧（Map 保持插入序）。
      if (tab.netExtra.size >= 256 && !tab.netExtra.has(p.requestId)) {
        const oldest = tab.netExtra.keys().next();
        if (!oldest.done) tab.netExtra.delete(oldest.value);
      }
      const pend = tab.netExtra.get(p.requestId) ?? {};
      pend[side] = { ...(pend[side] ?? {}), ...p.headers };
      tab.netExtra.set(p.requestId, pend);
      return;
    }
    if (side === 'req') e.reqHeaders = { ...e.reqHeaders, ...p.headers };
    else e.resHeaders = { ...(e.resHeaders ?? {}), ...p.headers };
    this.debugPush(g, tab, 'network', { ...e });
  }

  /**
   * 子 target 挂载（OOPIF / Worker）：给它 enable Network 域，然后**无条件放行**。
   * 因为 `Target.setAutoAttach` 带了 `waitForDebuggerOnStart`，此刻子 target 正暂停在
   * 第一个脚本之前；只 enable 不放行 = worker/iframe 永久卡死（页面直接坏掉），
   * 所以放行放在 finally，且失败也要继续尝试放行。
   * `Runtime.runIfWaitingForDebugger` 对未暂停的 target 是 no-op，重复调用安全。
   */
  private async onAttachedToTarget(tab: WebTab, params: Record<string, unknown>): Promise<void> {
    const p = params as { sessionId?: string; targetInfo?: { type?: string } };
    if (!p.sessionId) return;
    tab.netSessions.set(p.sessionId, p.targetInfo?.type ?? 'unknown');
    const dbg = tab.dbg;
    if (!dbg) return;
    try {
      await dbg.sendCommand('Network.enable', {}, p.sessionId);
    } catch { /* 该 target 无 Network 域（如 pure worker 的某些类型）：仍然要放行 */ }
    finally {
      try { await dbg.sendCommand('Runtime.runIfWaitingForDebugger', {}, p.sessionId); } catch { /* 未暂停：no-op */ }
    }
  }

  /** 网络缓冲淘汰（策略见 netBuffer 纯模块）：条目数超上限丢最旧 + 正文超预算只丢正文。 */
  private trimNetLog(tab: WebTab): void {
    const r = trimNetBuffer(tab.netLog, tab.netBodyBytes);
    for (const id of r.evicted) {
      tab.netMime.delete(id);
      tab.netExtra.delete(id);
    }
    tab.netBodyBytes = r.bodyBytes;
  }

  /** 清网络缓冲：条目、mime 暂存、ExtraInfo 暂存、**正文字节记账**一起清。
   *  三处调用点（导航清空 / 抽屉清空 / 视图销毁）都必须走这里 —— 漏清 netBodyBytes 会让
   *  正文预算永久误判（陈旧字节没有对应条目可扣），之后每条响应都被当成超预算丢掉。
   *  `netSessions`（子 target 登记）**不在此列**：清的是条目缓冲，不是存活 target 的登记。 */
  private clearNetBuffers(tab: WebTab): void {
    tab.netLog = [];
    tab.netBodyBytes = 0;
    tab.netMime.clear();
    tab.netExtra.clear();
  }

  /** 消费「导航开始」标记：只挂在导航后的第一条条目上（页面自己的 document 请求）。 */
  private takeNavMark(tab: WebTab): boolean | undefined {
    if (!tab.netNavPending) return undefined;
    tab.netNavPending = false;
    return true;
  }

  /** 建条目时收编暂存的 ExtraInfo（并清掉暂存键，避免 Map 随导航无限长）。 */
  private takePendingExtra(tab: WebTab, entry: WebNetworkEntry): void {
    const pend = tab.netExtra.get(entry.id);
    if (!pend) return;
    tab.netExtra.delete(entry.id);
    if (pend.req) entry.reqHeaders = { ...entry.reqHeaders, ...pend.req };
    if (pend.res) entry.resHeaders = { ...(entry.resHeaders ?? {}), ...pend.res };
  }

  private onNetResponse(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as {
      requestId?: string;
      type?: string;
      response?: { url?: string; status?: number; headers?: Record<string, string>; mimeType?: string };
    };
    if (!p.requestId || !p.response) return;
    let e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e && p.response.url) {
      // 兜底：极端时序下 responseReceived 先于 requestWillBeSent 被收到
      // （或 request 事件漏采）——用响应侧信息建一条 stub，避免状态码/响应头永久缺失。
      // partial 标记让面板能如实说明「请求头未采集」，而不是让用户以为抓包失效。
      e = {
        id: p.requestId,
        method: '?',
        url: p.response.url,
        type: p.type ?? '',
        status: p.response.status,
        resHeaders: p.response.headers,
        reqHeaders: {},
        partial: true,
        ts: Date.now(),
        navStart: this.takeNavMark(tab),
        ...entryScope(tab, p.requestId),
      };
      this.takePendingExtra(tab, e);
      tab.netLog.push(e);
      this.trimNetLog(tab);
    }
    if (!e) return;
    if (p.response.status !== undefined) e.status = p.response.status;
    if (p.response.headers) e.resHeaders = p.response.headers;
    if (p.type) e.type = p.type;
    if (p.requestId && typeof p.response.mimeType === 'string') tab.netMime.set(p.requestId, p.response.mimeType);
    this.debugPush(g, tab, 'network', { ...e });
  }

  private async onNetFinished(g: WebGroup, tab: WebTab, params: Record<string, unknown>): Promise<void> {
    const p = params as { requestId?: string };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    // CDP 的 requestWillBeSent 未必带 postData：非 GET 请求在此兜底补拉一次。
    if (!e.postData && e.method !== 'GET') {
      try {
        const rq = splitNetEntryId(p.requestId, tab.netSessions);
        const pd = await tab.dbg?.sendCommand('Network.getRequestPostData', { requestId: rq.requestId }, rq.sessionId) as
          { postData?: string } | undefined;
        if (typeof pd?.postData === 'string') {
          e.postData = pd.postData.slice(0, 8192);
          this.debugPush(g, tab, 'network', { ...e });
        }
      } catch { /* 请求体已不可取 */ }
    }
    const mime = tab.netMime.get(p.requestId) ?? '';
    tab.netMime.delete(p.requestId);
    // XHR/Fetch/Document/CSS/JS 取 body；图片/字体/音视频等二进制不取。
    if (!['XHR', 'Fetch', 'Document', 'Stylesheet', 'Script'].includes(e.type)) return;
    // XHR/Fetch 即使 mime 缺失也尝试（responseReceived 漏采时仍可能拿到 body）；
    // 其余类型仅文本类 mime 才拉，避免把图片/字体当文本存。
    if (e.type !== 'XHR' && e.type !== 'Fetch' && !/(json|text|html|xml|javascript|css)/i.test(mime)) return;
    try {
      const rb = splitNetEntryId(p.requestId, tab.netSessions);
      const res = await tab.dbg?.sendCommand('Network.getResponseBody', { requestId: rb.requestId }, rb.sessionId) as
        { body?: string; base64Encoded?: boolean } | undefined;
      if (typeof res?.body !== 'string') return;
      // **取体是异步的**：await 期间条目可能已被淘汰（>1000 条 churn）或被清空
      // （主帧导航 / 抽屉清空 / view 销毁 —— 「页面还在加载时用户点链接」是日常动作）。
      // 此时再写 netBodyBytes 就是对着一份不存在的正文加减：清空场景净虚增（最多 64KB/次）、
      // 淘汰场景双向漂移，且陈旧字节没有条目可扣 → 永久虚高 → 累计越过预算后该 tab
      // 所有后续正文都被误判超预算丢掉。所以触摸字节计数前必须先确认条目还在缓冲里。
      const text = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body;
      // 守卫内建在 applyResponseBody 里（stillBuffered=false 时一个字节都不动）。
      tab.netBodyBytes = applyResponseBody(e, text, tab.netBodyBytes, 65536, tab.netLog.includes(e));
      if (!tab.netLog.includes(e)) return; // 条目已消失：不推事件（快照口径里它已经不该存在）
      this.trimNetLog(tab);
      this.debugPush(g, tab, 'network', { ...e });
    } catch { /* body 已不可取（缓存淘汰/导航）静默 */ }
  }

  private onNetFailed(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; errorText?: string };
    if (p.errorText === 'net::ERR_ABORTED') return; // 主动取消/导航覆盖，非错误
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    tab.netMime.delete(p.requestId);
    e.error = p.errorText ?? 'failed';
    this.debugPush(g, tab, 'network', { ...e });
  }

  // ---------- WebSocket / SSE 摘要捕获 ----------

  private pushNetEntry(g: WebGroup, tab: WebTab, entry: WebNetworkEntry): void {
    tab.netLog.push(entry);
    this.trimNetLog(tab);
    this.debugPush(g, tab, 'network', { ...entry });
  }

  /** WS 建连：创建 type=WebSocket 的条目；后续握手/帧事件按 requestId 更新。 */
  private onNetWebSocketCreated(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; url?: string };
    if (!p.requestId || !p.url) return;
    const entry: WebNetworkEntry = {
      id: p.requestId,
      method: 'WS',
      url: p.url,
      type: 'WebSocket',
      reqHeaders: {},
      ts: Date.now(),
      navStart: this.takeNavMark(tab),
      ...entryScope(tab, p.requestId),
    };
    this.pushNetEntry(g, tab, entry);
  }

  private onNetWebSocketHandshakeRequest(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; request?: { headers?: Record<string, string> } };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    e.reqHeaders = p.request?.headers ?? {};
    this.debugPush(g, tab, 'network', { ...e });
  }

  private onNetWebSocketHandshakeResponse(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; response?: { status?: number; headers?: Record<string, string> } };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    e.status = p.response?.status;
    e.resHeaders = p.response?.headers;
    this.debugPush(g, tab, 'network', { ...e });
  }

  /** WS/SSE 完整正文追加：单帧/单事件不截断；单条缓冲 2MB 上限，超限丢最旧、保留最新
   *  （Chrome 同样保留完整帧，只是有总量上限）。**tab 必填**：漏传会让字节记账与真实正文脱钩。 */
  private appendStreamBody(e: WebNetworkEntry, line: string, tab: WebTab): void {
    tab.netBodyBytes = appendBodyLine(e, line, tab.netBodyBytes, STREAM_BODY_MAX);
    this.trimNetLog(tab);
  }

  /** WS 帧：完整 payload 追加进正文（格式规则见 wsFrameFormat：Text/Binary/Ping/Pong/Close 标签、
   *  二进制按解码后字节数标注 base64、Close 帧解出状态码与原因）。 */
  private onNetWebSocketFrame(g: WebGroup, tab: WebTab, params: Record<string, unknown>, dir: 'sent' | 'received'): void {
    const p = params as { requestId?: string; response?: { opcode?: number; payloadData?: string } };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    this.appendStreamBody(e, wsFrameText(dir, p.response?.opcode, p.response?.payloadData ?? ''), tab);
    this.debugPush(g, tab, 'network', { ...e });
  }

  /** WS 帧错误（协议/分片错误）：补一行错误，**不动 status/error** —— 那是连接级失败的口径，
   *  帧错误对齐 Chrome：行仍显示 101，错误只在 Frames/流里呈现。 */
  private onNetWebSocketFrameError(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; errorMessage?: string };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    this.appendStreamBody(e, wsFrameErrorText(p.errorMessage), tab);
    this.debugPush(g, tab, 'network', { ...e });
  }

  /** WS 关闭：CDP 该事件只给 requestId/timestamp（关闭码在 Close 帧里，已由帧行呈现），
   *  这里补一行存活时长，让"什么时候断的"在流里有落点。 */
  private onNetWebSocketClosed(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    this.appendStreamBody(e, wsClosedText(Date.now() - e.ts), tab);
    this.debugPush(g, tab, 'network', { ...e });
  }

  /** SSE 事件：完整 event + data。 */
  private onNetEventSourceMessage(g: WebGroup, tab: WebTab, params: Record<string, unknown>): void {
    const p = params as { requestId?: string; eventName?: string; data?: string };
    const e = tab.netLog.find((x) => x.id === p.requestId);
    if (!e || !p.requestId) return;
    const name = p.eventName || 'message';
    this.appendStreamBody(e, `SSE ${name}\n${String(p.data ?? '')}`, tab);
    this.debugPush(g, tab, 'network', { ...e });
  }

  /** 增量推送：debugWatch 开时条目进待发缓冲，300ms 节流 flush 给主窗（network 同 id 合并）。 */
  private debugPush(g: WebGroup, tab: WebTab, kind: 'console' | 'network', entry: WebConsoleEntry | WebNetworkEntry): void {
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

  private flushDebug(g: WebGroup, tab: WebTab): void {
    const pending = tab.debugPending;
    if (!pending.console.length && !pending.network.length) return;
    tab.debugPending = { console: [], network: [] };
    if (this.groups.get(g.sessionId) !== g) return; // 组已销毁
    this.send(IPC.webDebugEvent, { sessionId: g.sessionId, console: pending.console, network: pending.network });
  }

  /** F12 清空按钮：只清当前会话活动 tab 的 console/network 缓冲；其他 tab 不动。 */
  debugClear(sessionId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    tab.consoleLog = [];
    this.clearNetBuffers(tab);
    tab.debugPending = { console: [], network: [] };
    if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    // 抽屉开着时主动推 reset，渲染层同步清空。
    this.send(IPC.webDebugEvent, { sessionId, console: [], network: [], reset: true });
  }

  /** 弹出窗工具条：请求主窗渲染层开/关调试抽屉（经 webShortcut 镜像转发）。 */
  debugDrawerToggle(sessionId: string): void {
    this.send(IPC.webShortcut, { sessionId, key: 'debugdrawer' });
  }

  // ---------- 下载 ----------

  /** will-download 接线：登记记录 → 钉死落盘路径 → 节流推进度 → 终态收口。 */
  private trackDownload(item: Electron.DownloadItem, wc: Electron.WebContents | undefined): void {
    const g = this.ownerGroupOfWc(wc);
    const sessionId = g?.sessionId ?? '';
    const url = item.getURL();
    const dir = join(app.getPath('downloads'), 'CyberSlots');
    try { mkdirSync(dir, { recursive: true }); } catch { /* 目录不可写时让 Electron 走默认路径 */ }
    const name = item.getFilename() || `download-${Date.now()}`;
    const target = uniqueTargetPath(dir, name, existsSync);
    item.setSavePath(target);
    const rec = this.downloads.add({
      sessionId,
      filename: name,
      host: safeHost(url),
      url,
      savePath: target,
      totalBytes: item.getTotalBytes(),
      wcId: wc && !wc.isDestroyed() ? wc.id : 0,
      startedAt: Date.now(),
    });
    this.liveDownloads.set(rec.id, item);
    // 进度：updated 触发极频 → 节流推送；状态流转（暂停 / 可续传能力变化）恒推。
    item.on('updated', () => {
      const cur = this.downloads.get(rec.id);
      // 终态守卫：done 之后迟到的 updated 不得把终态改回在途（否则该行永远不可移除、
      // downloadActive 永远 +1，且不可自愈）。
      if (!cur || isTerminal(cur.state)) return;
      const total = item.getTotalBytes();
      // 状态取值以 Electron 为准（getState 给 progressing/interrupted），
      // 暂停态由 isPaused 叠加 —— 不用布尔硬算，否则「暂停中被中断」会闪回 progressing。
      const state: WebDownloadState = item.getState() === 'interrupted'
        ? 'interrupted'
        : item.isPaused() ? 'paused' : 'progressing';
      const resumable = item.canResume();
      const changed = state !== cur.state || resumable !== cur.resumable;
      this.downloads.patch(rec.id, {
        receivedBytes: item.getReceivedBytes(),
        totalBytes: total > 0 ? total : cur.totalBytes,
        state,
        resumable,
      });
      const now = Date.now();
      if (!changed && now - (this.dlTick.get(rec.id) ?? 0) < DOWNLOAD_PUSH_MS) return;
      this.dlTick.set(rec.id, now);
      const next = this.downloads.get(rec.id);
      if (next) this.emitDownload(sessionId, next);
      if (changed) this.syncDownloadCounts(sessionId);
    });
    item.once('done', (_e, state) => {
      this.liveDownloads.delete(rec.id);
      this.dlTick.delete(rec.id);
      const terminal = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted';
      const done = this.downloads.finish(rec.id, terminal, Date.now());
      log.info('web.download', 'download finished', { path: target, state });
      if (!done) return;
      this.emitDownload(sessionId, done);
      this.syncDownloadCounts(sessionId);
    });
    this.emitDownload(sessionId, rec);
    this.syncDownloadCounts(sessionId);
    log.info('web.download', 'download started', { sessionId, host: rec.host, totalBytes: rec.totalBytes });
  }

  /** 下载发起方 → 所属组：先查组内 tab 的 view，再查原生客窗（都找不到 = 无归属）。 */
  private ownerGroupOfWc(wc: Electron.WebContents | undefined): WebGroup | null {
    if (!wc || wc.isDestroyed()) return null;
    const id = wc.id;
    for (const g of this.groups.values()) {
      const tab = g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === id);
      if (tab) return g;
      for (const guest of g.popupGuests) {
        if (!guest.isDestroyed() && guest.webContents.id === id) return g;
      }
    }
    return null;
  }

  /** 下载明细推送（主窗 + 弹出窗同源，与 pushState 同一扇出口径）。 */
  private emitDownload(sessionId: string, rec: DownloadRecord): void {
    if (!sessionId) return;
    this.emitDownloadEvent(sessionId, { sessionId, item: this.downloads.toView(rec) });
  }

  private emitDownloadRemoved(sessionId: string, ids: string[]): void {
    if (!sessionId || ids.length === 0) return;
    this.emitDownloadEvent(sessionId, { sessionId, removed: ids });
  }

  private emitDownloadEvent(sessionId: string, evt: WebDownloadEvent): void {
    this.send(IPC.webDownloadEvent, evt);
    const g = this.groups.get(sessionId);
    if (g?.popup && !g.popup.isDestroyed()) g.popup.webContents.send(IPC.webDownloadEvent, evt);
  }

  /** 计数变化才 pushState：进度事件只走明细通道，避免逐帧全量广播。 */
  private syncDownloadCounts(sessionId: string): void {
    if (!sessionId) return;
    const g = this.groups.get(sessionId);
    if (!g) return;
    const c = this.downloads.counts(sessionId);
    const sig = `${c.active}|${c.unread}|${c.failed}`;
    if (this.dlCountsCache.get(sessionId) === sig) return;
    this.dlCountsCache.set(sessionId, sig);
    this.pushState(g);
  }

  /** 下载明细快照（新的在前）。 */
  downloadSnapshot(sessionId: string): WebDownloadItem[] {
    return this.downloads.list(sessionId).map((r) => this.downloads.toView(r));
  }

  /** 打开下载抽屉 = 已读（清零工具条徽标未读计数）。 */
  downloadMarkRead(sessionId: string): void {
    if (this.downloads.markRead(sessionId)) this.syncDownloadCounts(sessionId);
  }

  /** 清空该会话的终态下载记录（在途保留）；返回清空后的列表。 */
  downloadClear(sessionId: string): WebDownloadItem[] {
    this.emitDownloadRemoved(sessionId, this.downloads.clearTerminal(sessionId));
    this.syncDownloadCounts(sessionId);
    return this.downloadSnapshot(sessionId);
  }

  /**
   * 单条下载动作（渲染层只给 id）。
   * 返回是否生效 —— 渲染层据此给「文件已不存在 / 无法重试」等就地反馈，
   * 不生效时一条记录也不动（避免「点了没反应还丢了行」）。
   */
  downloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): boolean {
    const rec = this.downloads.get(id);
    if (!rec || rec.sessionId !== sessionId) return false; // 跨会话越权操作直接拒
    switch (cmd) {
      case 'open': return this.openDownloaded(rec);
      case 'reveal': return this.revealDownloaded(rec);
      case 'pause': return this.pauseDownload(rec);
      case 'resume': return this.resumeDownload(rec);
      case 'cancel': {
        const live = this.liveDownloads.get(id);
        if (!live || isTerminal(rec.state)) return false;
        live.cancel(); // 终态由 done 事件收口（'cancelled'）
        return true;
      }
      case 'retry': return this.retryDownload(rec);
      case 'remove': {
        if (!this.downloads.remove(id)) return false;
        this.emitDownloadRemoved(sessionId, [id]);
        this.syncDownloadCounts(sessionId);
        return true;
      }
      default: return false;
    }
  }

  /** 「打开」：仅已完成的存活文件（路径由主进程查表，渲染层碰不到）。 */
  private openDownloaded(rec: DownloadRecord): boolean {
    if (rec.state !== 'completed' || !existsSync(rec.savePath)) return false;
    void shell.openPath(rec.savePath);
    return true;
  }

  /** 「在文件夹中显示」：中断/取消的记录也允许（文件可能已部分落盘）。 */
  private revealDownloaded(rec: DownloadRecord): boolean {
    if (!existsSync(rec.savePath)) return false;
    shell.showItemInFolder(rec.savePath);
    return true;
  }

  private pauseDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || live.isPaused() || !live.canResume()) return false;
    live.pause();
    this.applyLiveDownload(rec, 'paused');
    return true;
  }

  private resumeDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || !live.isPaused()) return false;
    live.resume();
    this.applyLiveDownload(rec, 'progressing');
    return true;
  }

  /** 暂停/继续立刻改状态并推送（updated 事件随后会再确认一次，幂等）。 */
  private applyLiveDownload(rec: DownloadRecord, state: WebDownloadState): void {
    const next = this.downloads.patch(rec.id, { state });
    if (!next) return;
    this.emitDownload(rec.sessionId, next);
    this.syncDownloadCounts(rec.sessionId);
  }

  /**
   * 断点重试：回到原页面重新发起（原 webContents 已销毁则退到该组活动 tab）。
   * 发起成功即摘掉旧记录 —— 新的 will-download 会登记一条替换它（Chrome 心智：
   * 重试 = 那行重来，不是多出一行）。
   */
  private retryDownload(rec: DownloadRecord): boolean {
    if (!isTerminal(rec.state) || !rec.url) return false;
    const g = this.groups.get(rec.sessionId);
    const wc = this.retryWebContents(rec, g);
    if (!wc) return false;
    // 先发起、后摘行：downloadURL 同步抛错（如 blob: 文档已销毁）时记录原样保留，
    // 不会出现「点了重试，行消失、新下载也没起来」的静默丢失。
    try {
      wc.downloadURL(rec.url);
    } catch {
      return false;
    }
    this.downloads.remove(rec.id);
    this.emitDownloadRemoved(rec.sessionId, [rec.id]);
    this.syncDownloadCounts(rec.sessionId);
    return true;
  }

  private retryWebContents(rec: DownloadRecord, g: WebGroup | undefined): Electron.WebContents | null {
    if (!g) return null;
    const origin = rec.wcId
      ? g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === rec.wcId)
      : undefined;
    const tab = origin ?? this.activeTab(g);
    if (tab?.view && !tab.view.webContents.isDestroyed()) return tab.view.webContents;
    for (const guest of g.popupGuests) if (!guest.isDestroyed()) return guest.webContents;
    return null;
  }

  /** 弹出窗工具条「下载」：抽屉只住主窗「网页」面板，经 webShortcut 转发
   *  （与调试数据同款分工；不抢焦点 —— 主窗该不该前置由用户决定）。 */
  downloadDrawerToggle(sessionId: string): void {
    this.send(IPC.webShortcut, { sessionId, key: 'downloaddrawer' });
  }

  /** 打开浏览器默认下载目录（Downloads/CyberSlots；路径不出主进程）。 */
  downloadOpenFolder(): boolean {
    const dir = join(app.getPath('downloads'), 'CyberSlots');
    try { mkdirSync(dir, { recursive: true }); } catch { /* noop */ }
    void shell.openPath(dir);
    return true;
  }

  /** 弹出窗工具条「复核录制」：复核层住在主窗面板（弹出态页面不回嵌），经 webShortcut 转发。
   *  主窗渲染层据此展开「网页」面板并弹出复核层（与 debugdrawer 同一布局口径）。 */
  recordReviewOpen(sessionId: string): void {
    this.send(IPC.webShortcut, { sessionId, key: 'record-review' });
  }

  /** 弹出窗工具条：请求主窗渲染层执行「一键反馈报错」。 */
  errorReportSend(sessionId: string): void {
    const g = this.groups.get(sessionId);
    const tab = g ? this.activeTab(g) : undefined;
    if (!tab || (tab.consoleErrors.length === 0 && tab.netErrors.length === 0)) return;
    // 确认闸/发送结果都在主窗渲染层：先把主窗唤到前台，避免弹窗挡在 popup 后面像「没反应」。
    this.focusMainWindow();
    this.send(IPC.webShortcut, { sessionId, key: 'weberrorreport' });
  }

  /** 调试抽屉：活动 tab console/network 全量缓冲快照。先确保 debugger/Network 域已挂，
   *  避免「面板打开但 Network.enable 从未生效」导致 network 一直为空。 */
  async debugSnapshot(sessionId: string): Promise<WebDebugSnapshot> {
    const g = this.groups.get(sessionId);
    if (!g) return { console: [], network: [] };
    const tab = this.activeTab(g);
    try {
      if (tab.view && !tab.dead) await this.ensureCapture(g, tab);
    } catch {
      /* debugger 不可用：返回已捕获缓冲（可能为空） */
    }
    return { console: [...tab.consoleLog], network: tab.netLog.map((e) => ({ ...e })) };
  }

  /** 调试增量推送开关（关时清待发，防重开抽屉补发旧账）。作用于活动 tab；
   *  心愿记 group.debugWatchWanted，切 tab 时跟随迁移。 */
  async debugWatch(sessionId: string, on: boolean, preserve?: boolean): Promise<void> {
    const g = this.groups.get(sessionId);
    if (!g) return;
    g.debugWatchWanted = on;
    const tab = this.activeTab(g);
    if (typeof preserve === 'boolean') tab.debugPreserve = preserve;
    tab.debugWatch = on;
    if (on) {
      // 打开抽屉时兜底重挂/补发 Network.enable（初次创建 view 时可能尚在异步竞态中）。
      try {
        if (tab.view && !tab.dead) {
          await this.ensureCapture(g, tab);
          await tab.dbg?.sendCommand('Network.enable');
        }
      } catch { /* 采集保持 best-effort，失败不阻塞 UI */ }
    }
    if (!on) {
      tab.debugPending = { console: [], network: [] };
      if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    }
  }

  /** 活动 tab 当前页 localStorage 快照（value 截 8KB；非 http 页/异常返回 null）。 */
  async localStorageEntries(sessionId: string): Promise<{ entries: [string, string][] } | null> {
    const g = this.groups.get(sessionId);
    if (!g) return null;
    const tab = this.activeTab(g);
    if (tab.dead || !tab.view || !/^https?:/.test(tab.url)) return null;
    try {
      const raw = await tab.view.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage))', true);
      if (typeof raw !== 'string') return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return null;
      const entries = parsed.map((p) => [String(p[0]), String(p[1]).slice(0, 8192)] as [string, string]);
      log.info('web.debug', 'localStorage snapshot', { sessionId, count: entries.length });
      return { entries };
    } catch { return null; }
  }

  /** DOM 拾取：确保注入层在 → isolated world 里 startDomPick()；挂起等回包，5 分钟超时。
   *  外部站点收紧：拒绝（不对外站页面注入拾取探针）。 */
  async domPick(sessionId: string): Promise<WebDomPickResult | null> {
    const g = this.groups.get(sessionId);
    if (!g) return null;
    const tab = this.activeTab(g);
    if (tab.dead || tab.ownership === 'external' || !this.buildState(g).annotateSupported) return null;
    this.resolveDomPick(tab, null); // 上一次未完成的拾取先取消
    try {
      await this.ensureLayerWorld(g, tab);
      const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
      const theme = resolveMode(this.settings.get().themeMode);
      const started = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate && typeof window.__cyberAnnotate.startDomPick === 'function'`
        + ` ? (window.__cyberAnnotate.startDomPick(${JSON.stringify({ lang, theme })}), true) : false`,
      );
      if (started !== true) return null;
    } catch (err) {
      log.warn('web.dompick', 'start failed', { sessionId }, err);
      return null;
    }
    log.info('web.dompick', 'pick started', { sessionId });
    return new Promise<WebDomPickResult | null>((resolve) => {
      tab.domPickPending = { resolve };
      tab.domPickTimer = setTimeout(() => {
        log.warn('web.dompick', 'pick timeout', { sessionId });
        this.resolveDomPick(tab, null);
      }, 5 * 60 * 1000);
    });
  }

  /** 兑现挂起中的 DOM 拾取（回包/取消/超时/切 tab/视图销毁共用）。 */
  private resolveDomPick(tab: WebTab, r: WebDomPickResult | null): void {
    if (tab.domPickTimer) { clearTimeout(tab.domPickTimer); tab.domPickTimer = null; }
    const p = tab.domPickPending;
    tab.domPickPending = null;
    p?.resolve(r);
  }

  private async evalInLayer(g: WebGroup, tab: WebTab, expression: string): Promise<unknown> {
    const dbg = await this.ensureDebugger(g, tab);
    if (!tab.isoContextId) await new Promise((r) => setTimeout(r, 150)); // 老文档 context 可能未建好
    const call = async (contextId?: number): Promise<unknown> => {
      const res = await dbg.sendCommand('Runtime.evaluate', {
        expression, contextId, returnByValue: true, awaitPromise: true,
      }) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (res.exceptionDetails) throw new Error('layer eval failed');
      return res.result?.value;
    };
    if (tab.isoContextId) return call(tab.isoContextId);
    return call(undefined); // 主世界兜底（注入层缺席时功能降级可用）
  }

  /**
   * 确保当前文档的批注隔离世界已建好（批注 / DOM 拾取共用链路）：
   * 懒挂 debugger → 无隔离世界时 Page.createIsolatedWorld + 注入 ANNOTATION_LAYER_SRC
   * + binding 按 id 补注册。
   */
  private async ensureLayerWorld(g: WebGroup, tab: WebTab): Promise<void> {
    const dbg = await this.ensureDebugger(g, tab);
    if (tab.isoContextId || !tab.mainFrameId) return;
    const { executionContextId } = await dbg.sendCommand('Page.createIsolatedWorld', {
      frameId: tab.mainFrameId, worldName: 'cyber-annotate', grantUniveralAccess: true,
    }) as { executionContextId: number };
    tab.isoContextId = executionContextId;
    // 名字匹配的 addBinding 不保证补发给「之后手工创建」的世界（提交会无声
    // 丢失，实测踩坑）——按 id 显式补注册；若名字注册其实已生效则报重复，忽略。
    try {
      await dbg.sendCommand('Runtime.addBinding', { name: '__cyberAnnotateSend', executionContextId });
    } catch { /* binding 已存在 */ }
    await dbg.sendCommand('Runtime.evaluate', { expression: ANNOTATION_LAYER_SRC, contextId: executionContextId });
  }

  /**
   * 为**当前文档**补注入网页通知层（主世界）。
   *
   * 与批注层（`ensureLayerWorld` 建 isolated world）的关键差异：通知层必须在
   * **主世界**才能 hook 页面的 `window.Notification`，故 `Runtime.evaluate` 不带
   * contextId（主世界执行，见 evalInLayer 的兜底口径）。注入层自带幂等守卫
   * （`window.__cyberNotifyInstalled`），重复注入无害。
   *
   * 失败静默：只等于「本页网页通知看不到」，不影响其它功能。
   */
  private async ensureNotifyInjected(g: WebGroup, tab: WebTab): Promise<void> {
    if (tab.dead || !tab.view || tab.view.webContents.isDestroyed()) return;
    // 只在 debugger 已就绪时补当前文档：未就绪说明预热闸门还没跑（首次导航前）或
    // debugger 被 DevTools 抢占。此时**不**在此触发整段 ensureDebugger（Page/Runtime/
    // DOM/Network enable + setAutoAttach 全串）—— 那会让每次 dom-ready 都付一次重挂
    // 成本。后续文档由 ensureDebugger 里的 addScriptToEvaluateOnNewDocument 覆盖。
    if (!tab.captureReady) return;
    const dbg = await this.ensureDebugger(g, tab);
    await dbg.sendCommand('Runtime.evaluate', { expression: WEB_NOTIFY_LAYER_SRC });
  }

  /** 批注模式开关（活动 tab）。失败（注入层缺席/页面不支持）= 状态不变。 */
  async annotate(sessionId: string, active: boolean): Promise<void> {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    if (tab.dead || !this.buildState(g).annotateSupported) return;
    if (active === tab.annotating) return;
    // 与录制互斥（**对称**于 setRecord 起录时先关批注）：录制中点批注会让注入层把
    // mode 切成 annotate 却不卸录制监听 —— 用户之后的每次批注点击都被录成步骤。
    // 先停录（已录步骤保留，可继续交付）再激活批注。
    if (active && tab.recording) await this.setRecord(sessionId, false);
    try {
      // addScriptToEvaluateOnNewDocument 只对新文档生效——若 debugger 是页面加载后
      // 才挂的，当前文档没有注入层也没有隔离世界，需为当前文档显式建世界并注入，
      // 否则 window.__cyberAnnotate 永远 undefined、开关静默无效（实测踩坑）。
      await this.ensureLayerWorld(g, tab);
      const ok = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate ? window.__cyberAnnotate.setActive(${active}, ${JSON.stringify(this.annotateOpts(tab))}) : false`,
      );
      if (ok !== true) {
        log.warn('web.annotate', 'layer activation rejected', { sessionId, active });
        return;
      }
      tab.annotating = active;
      this.pushState(g);
    } catch (err) {
      log.warn('web.annotate', 'activate failed', { sessionId, active }, err);
    }
  }

  /* ------------------------------------------------------------ 操作录制 */

  /**
   * 录制开关（活动 tab）。三态：`pause` 缺省 = 起/停；显式布尔 = 暂停/继续。
   *
   * 与批注的**关键差异**：切 tab 时录制不取消（取消 = 丢数据），改为归属 tab 持有、
   * 切走暂停捕获、切回续录（见 activateTab）。跨导航由 did-stop-loading 重挂续接。
   */
  async setRecord(sessionId: string, active: boolean, pause?: boolean): Promise<void> {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    if (tab.dead || !this.buildState(g).annotateSupported) return;
    if (typeof pause === 'boolean') {
      if (!tab.recording) return; // 未录制时暂停无意义
      if (pause === tab.recordPaused) return;
      await this.applyRecordState(g, tab, { paused: pause });
      return;
    }
    if (active === tab.recording) return;
    if (active) {
      // 与批注互斥：录制的监听集与批注的拦截集不能共存于同一注入层实例
      if (tab.annotating) await this.annotate(sessionId, false);
      // 组内录制互斥：同组只允许一个 tab 在录。否则在 B 起录后切回 A，A 那条挂起
      // 的录制会被 activateTab 重新挂上监听「静默复活」（页内条再现、清单换成 A 的），
      // 用户以为早已停录；交付对象也会随活动 tab 漂移。清单按 tab 保留，切回仍可交付。
      for (const other of g.tabs) {
        if (other.id !== tab.id && other.recording) await this.applyRecordState(g, other, { recording: false });
      }
      // 起录 = 旧清单作废：它的未交付裁图登记一并回收（防永久孤儿）
      this.sweepRecordCrops(tab);
      tab.recordSteps = [];
      tab.recordPaused = false;
      tab.recordStartedAt = Date.now();
      tab.recordPausedAt = 0;
      tab.recordPausedMs = 0;
    }
    await this.applyRecordState(g, tab, { recording: active });
  }

  /** 把录制态推给注入层（装配/卸下监听 + 回灌计数与计时）。
   *
   *  **时序契约**：页面侧在暂停/停录前会先 flush 在途 fill（`setRecordState` /
   *  `disableRecord`），该收口步经 binding 在 evaluate 内同步发出、先于响应抵达 ——
   *  权威标志的翻转必须放在 evaluate **之后**，否则收口步会被 `recordPaused` /
   *  `!recording` 闸吞掉（用户最后一段输入整句丢失，不是丢 600ms 窗口）。
   *  drain 窗为 CDP 事件/回执的极端乱序兜底（见 onRecordStep 闸口）。
   */
  private async applyRecordState(
    g: WebGroup, tab: WebTab,
    next: { recording?: boolean; paused?: boolean },
  ): Promise<void> {
    const targetRecording = typeof next.recording === 'boolean' ? next.recording : tab.recording;
    const targetPaused = typeof next.paused === 'boolean' ? next.paused : tab.recordPaused;
    if (targetPaused || !targetRecording) tab.recordDrainUntil = Date.now() + REC_FLUSH_DRAIN_MS;
    try {
      await this.ensureLayerWorld(g, tab);
      const state = {
        count: tab.recordSteps.length,
        elapsed: this.recordElapsedSec(tab),
        paused: targetPaused,
      };
      const ok = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate && window.__cyberAnnotate.setRecord(${targetRecording}, ${JSON.stringify({
          lang: this.settings.get().language === 'en' ? 'en' : 'zh',
          theme: resolveMode(this.settings.get().themeMode),
        })}, ${JSON.stringify(state)})`,
      );
      if (ok !== true && targetRecording) {
        log.warn('web.record', 'record activation rejected', { sessionId: g.sessionId });
        tab.recording = false;
        tab.recordPaused = false;
        tab.recordPausedAt = 0;
      } else {
        this.commitRecordState(tab, targetRecording, targetPaused);
      }
    } catch (err) {
      log.warn('web.record', 'activate failed', { sessionId: g.sessionId, on: targetRecording }, err);
      // 停录失败同样收敛（否则清单已清而 recording 仍为真：页内条继续灌步骤、
      // 渲染层清完又冒新步）；起录失败回滚为未录制（旧语义）。
      if (next.recording === true) tab.recording = false;
      else if (next.recording === false) this.commitRecordState(tab, false, false);
    }
    this.pushState(g);
  }

  /** 录制权威态提交（标志 + 暂停计时基准；起录时计时归零，暂停/继续不重置）。
   *  页内条发起的暂停经 record-paused binding 也走这里，口径唯一。 */
  private commitRecordState(tab: WebTab, recording: boolean, paused: boolean): void {
    const now = Date.now();
    if (recording && !tab.recording) {
      tab.recordStartedAt = now;
      tab.recordPausedMs = 0;
      tab.recordPausedAt = 0;
    }
    const p = recording && paused;
    if (p && tab.recordPausedAt === 0) tab.recordPausedAt = now;
    else if (!p && tab.recordPausedAt !== 0) {
      tab.recordPausedMs += now - tab.recordPausedAt;
      tab.recordPausedAt = 0;
    }
    tab.recording = recording;
    tab.recordPaused = p;
  }

  /** 页内条同口径计时（秒）：扣掉累计暂停与当前暂停段 —— 主进程若按墙钟算，
   *  每次跨导航/切 tab 回灌都会把暂停时长灌回页内条（实测跳变）。 */
  private recordElapsedSec(tab: WebTab): number {
    if (!tab.recordStartedAt) return 0;
    const now = Date.now();
    const inPause = tab.recordPausedAt ? now - tab.recordPausedAt : 0;
    return Math.max(0, Math.floor((now - tab.recordStartedAt - tab.recordPausedMs - inPause) / 1000));
  }

  /** 录制快照（渲染层切会话/面板重挂时恢复清单）。 */
  recordSnapshot(sessionId: string): WebRecordingSnapshot {
    const g = this.groups.get(sessionId);
    const tab = g ? this.activeTab(g) : null;
    return {
      sessionId,
      active: tab?.recording ?? false,
      paused: tab?.recordPaused ?? false,
      startedAt: tab?.recordStartedAt ?? 0,
      steps: tab ? [...tab.recordSteps] : [],
    };
  }

  /** 清空录制清单（丢弃 / 交付后）。停止录制并复位页内条。
   *
   *  **顺序关键**：先停录再清清单 —— 停录 evaluate 会触发页面侧收口在途 fill，
   *  收口步在 evaluate 内抵达并入账；反序会让它落在已清空的清单里成为幽灵步骤。
   *
   *  `keepCrops` = 交付确认：附件已被消息/输入框引用，目录**脱离登记**永久保留
   *  （回收会让用户回看时图裂）；否则整批裁图无人引用，立即回收。 */
  async recordClear(sessionId: string, keepCrops = false): Promise<void> {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    if (tab.recording) await this.applyRecordState(g, tab, { recording: false });
    tab.recordSteps = [];
    tab.recordStartedAt = 0;
    tab.recordPaused = false;
    tab.recordPausedAt = 0;
    tab.recordPausedMs = 0;
    if (keepCrops) tab.recordCropDirs.clear();
    else this.sweepRecordCrops(tab);
    this.pushState(g);
  }

  /** 摘除单步（主进程权威清单；渲染层镜像同调，防快照拉齐时复活/顺序错位）。
   *  该步已生成的全分辨率裁图随步骤作废 —— 未交付登记的目录直接回收，不留孤儿。 */
  recordRemoveStep(sessionId: string, stepId: string): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    const step = tab.recordSteps.find((s) => s.id === stepId);
    if (!step) return;
    tab.recordSteps = tab.recordSteps.filter((s) => s.id !== stepId);
    if (step.attachmentPath) {
      const dir = dirname(step.attachmentPath);
      // 只回收**未交付登记**目录：已交付确认的裁图可能被消息引用，不可删
      if (tab.recordCropDirs.delete(dir)) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 占用/权限：交给 OS 清理 */ }
      }
    }
    this.pushState(g);
  }

  /** 重排单步（delta = ±1，与渲染层上/下移同语义；越界不动）。交付顺序以主进程
   *  清单为准（recordAttach 按它过滤返回），镜像必须同源，否则用户排序在交付时失效。 */
  recordMoveStep(sessionId: string, stepId: string, delta: number): void {
    const g = this.groups.get(sessionId);
    if (!g) return;
    const tab = this.activeTab(g);
    const i = tab.recordSteps.findIndex((s) => s.id === stepId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= tab.recordSteps.length) return;
    const list = [...tab.recordSteps];
    const a = list[i];
    const b = list[j];
    if (!a || !b) return;
    list[i] = b;
    list[j] = a;
    tab.recordSteps = list;
    this.pushState(g);
  }

  /**
   * 录制中的 AI 注入打标时间窗。
   *
   * **为什么必须在此打标**：探针实测 CDP `Input.dispatchMouseEvent` / `insertText` /
   * `sendInputEvent` 注入的事件 `isTrusted` **恒为 true** —— 页面侧拿不到任何
   * 「谁点的」信号，人机区分只能在主进程做。`agentCdpSend` 是 browser use 桥的
   * 唯一命令出口，但**粒度必须是单条 CDP 命令**而非整个工具调用：`ActingLedger`
   * 的窗口覆盖一次 `snapshot`+点击序列的全过程，用它打标会把用户在该窗口内的
   * 手动步骤一并吞掉。
   */
  private markAgentInput(tab: WebTab, method: string): void {
    if (!tab.recording || tab.recordPaused) return;
    // 只有会改页面状态的输入类命令才置窗；snapshot/eval/截图等只读命令绝不置窗
    if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent' || method === 'Input.insertText') {
      tab.agentInputUntil = Date.now() + AGENT_INPUT_WINDOW_MS;
    }
  }

  /** 单步入账：补全页面上下文 → 打 AI 注入标 → 缩略图 → 推渲染层。 */
  private async onRecordStep(
    g: WebGroup, tab: WebTab, raw: Record<string, unknown>, executionContextId?: number,
  ): Promise<void> {
    // 暂停/停录的**收口步**必须放行：页面侧先 flush 在途 fill 再翻转标志，该步先于
    // evaluate 响应抵达（正常时序下此处标志尚未提交）；drain 窗兜住极端乱序 ——
    // 窗口内页面侧监听已卸/已无输入，不可能再产出新的用户步骤。
    const draining = Date.now() <= tab.recordDrainUntil;
    if (!draining && (!tab.recording || tab.recordPaused)) return;
    const action = raw.action as WebRecordingStep['action'];
    if (action !== 'click' && action !== 'dblclick' && action !== 'fill' && action !== 'select' && action !== 'press' && action !== 'navigate') return;
    let box = raw.box as WebRecordingStep['box'];
    const step: WebRecordingStep = {
      id: `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      action,
      selector: typeof raw.selector === 'string' && raw.selector ? raw.selector : undefined,
      shadowPath: Array.isArray(raw.shadowPath)
        ? (raw.shadowPath as unknown[]).filter((x): x is string => typeof x === 'string')
        : undefined,
      componentPath: typeof raw.componentPath === 'string' && raw.componentPath ? raw.componentPath : undefined,
      componentSource: typeof raw.componentSource === 'string' && raw.componentSource
        ? this.normalizeSourcePath(raw.componentSource, g.root) : undefined,
      elementText: typeof raw.elementText === 'string' && raw.elementText ? raw.elementText : undefined,
      role: typeof raw.role === 'string' && raw.role ? raw.role : undefined,
      accessibleName: typeof raw.accessibleName === 'string' && raw.accessibleName ? raw.accessibleName : undefined,
      value: typeof raw.value === 'string' ? raw.value : undefined,
      redacted: raw.redacted === true ? true : undefined,
      box: box && box.width > 0 && box.height > 0 ? box : undefined,
      // 每步都带站点 URL：navigate 步是目标 URL（页面侧上报），其余步取当前顶层站点
      // （外站录制里「哪个站」是唯一能定位对象的信息；序列化的 Site 行由它折叠）。
      url: typeof raw.url === 'string' && raw.url ? raw.url : (tab.url || undefined),
      title: tab.title,
      byAgent: Date.now() < tab.agentInputUntil ? true : undefined,
      ownership: tab.ownership,
      createdAt: Date.now(),
    };
    // **先入账再补细节**：iframe 穿透要多次 CDP 往返（layerFrameLocation），若等它
    // 回来才 push，期间到达的 pause / stop / clear 会把入账顺序打乱（丢弃后还冒幽灵
    // 步）；对象按引用在后续原地补 framePath/box，推渲染层的事件仍在补完之后才发。
    tab.recordSteps.push(step);
    // iframe 深度穿透：binding 的 executionContextId → frameId → root→leaf 路径 + 坐标偏移
    // （与批注 onLayerMessage 同口径，回放时才能在正确的 frame 内重定位）。
    if (executionContextId !== undefined) {
      const frameId = [...tab.layerContexts.entries()].find(([, ctx]) => ctx === executionContextId)?.[0];
      if (frameId && frameId !== tab.mainFrameId) {
        const loc = await this.layerFrameLocation(tab, frameId).catch(() => ({ path: [] as string[], offset: { x: 0, y: 0 } }));
        if (loc.path.length) step.framePath = loc.path;
        if (box) {
          box = { ...box, x: box.x + loc.offset.x, y: box.y + loc.offset.y };
          step.box = box.width > 0 && box.height > 0 ? box : undefined;
        }
      }
    }
    // 缩略图：小尺寸、**不落盘**（批注的 cropElement 每步 mkdtemp + 全分辨率 PNG 是
    // 离散场景的量级，录制每步都截会放大 N 倍；全图仅在交付时按需生成）
    if (step.box) step.thumbDataUrl = await this.recordThumb(tab, step.box).catch(() => undefined);
    // 入账后又被丢弃/清空/单步删除（都可能发生在上面几个 await 期间）→ 不再推事件，
    // 杜绝「丢弃后幽灵步」回到渲染层镜像。
    const index = tab.recordSteps.indexOf(step);
    if (index < 0) return;
    const evt: WebRecordingEvent = {
      sessionId: g.sessionId, tabId: tab.id, step, index, total: tab.recordSteps.length,
    };
    this.send(IPC.webRecordingEvent, evt);
    this.pushState(g);
  }

  /** 交付用：给选中步骤补齐全分辨率裁图附件（仅在用户真要发送时调用）。
   *
   *  **返回全量权威清单**（`stepIds` 只决定给哪些步骤补图）：调用方用返回值生成交付
   *  文本，若只回子集，无 box 的步骤（navigate / document 级 press）会在交付时整类
   *  消失（面板看得见、消息里没有）。
   *
   *  裁图**保持登记**直到交付确认（`recordClear(keepCrops=true)`）——生成即脱离登记
   *  会让「脱敏确认闸取消 / 面板收起 / 只带走首图」的路径留下永久孤儿文件；
   *  未确认的裁图仍可被下次交付复用，或随丢弃 / 组销毁回收。 */
  async recordAttach(sessionId: string, stepIds: string[]): Promise<WebRecordingStep[]> {
    const g = this.groups.get(sessionId);
    if (!g) return [];
    const tab = this.activeTab(g);
    // 交付前先让页面侧收口在途聚合（fill 600ms / click 240ms 窗）：否则「刚输入完
    // 就点交付」的最后一步不在清单里。收口步经 binding 在 evaluate 内同步入账，
    // 因此本次读取到的清单已含该步（补图按调用方给的 id 集合，缺图不阻塞交付）。
    await this.evalInLayer(
      g, tab,
      'window.__cyberAnnotate && window.__cyberAnnotate.flushPending ? window.__cyberAnnotate.flushPending() : false',
    ).catch(() => undefined);
    const want = new Set(stepIds);
    for (const step of tab.recordSteps) {
      // 已生成且文件仍在 → 复用；被回收/清空过 → 重裁（否则交付文本带着死路径）。
      if (!want.has(step.id) || !step.box) continue;
      if (step.attachmentPath && existsSync(step.attachmentPath)) continue;
      try {
        const p = await this.cropRecordingStep(tab, step.box);
        if (p) step.attachmentPath = p;
      } catch { /* 截图失败不阻塞交付 */ }
    }
    // **返回全量权威清单**（不是被请求的子集）：调用方用返回值直接生成交付文本，
    // 只回子集会让无 box 的步骤（navigate / document 级 press）在交付时整类消失。
    return [...tab.recordSteps];
  }

  /** 步骤缩略图：最长边 ≤200px 的 data URL，不落盘（清单展示用）。 */
  private async recordThumb(tab: WebTab, box: WebAnnotation['box']): Promise<string | undefined> {
    const img = await this.captureElementCrop(tab, box, 16);
    if (!img) return undefined;
    const size = img.getSize();
    const scale = 200 / Math.max(size.width, size.height, 1);
    const small = scale < 1
      ? img.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'good' })
      : img;
    return small.toDataURL();
  }

  /** 注入层激活 opts（语言/主题/主按钮 + regionOnly 收紧标志），annotate/rearm/模式重发共用。 */
  private annotateOpts(tab: WebTab): { lang: string; primary: WebBrowserSettings['annotateDefaultAction']; theme: string; regionOnly: boolean } {
    return {
      lang: this.settings.get().language === 'en' ? 'en' : 'zh',
      primary: this.cfg().annotateDefaultAction,
      theme: resolveMode(this.settings.get().themeMode),
      regionOnly: tab.ownership === 'external', // 外部站点收紧：仅自由框选截图批注
    };
  }

  /** 归属翻转时给常驻注入层重发模式标志（regionOnly 切换，不整页重载）。
   *  仅对同文档（in-page 导航）生效：跨文档导航时隔离世界尚未建好，evaluate 落空，
   *  由 did-stop-loading 的 rearmAnnotation 以新 opts 兜底。 */
  private pushAnnotateMode(g: WebGroup, tab: WebTab): void {
    void this.evalInLayer(
      g, tab,
      `window.__cyberAnnotate && window.__cyberAnnotate.setActive(true, ${JSON.stringify(this.annotateOpts(tab))})`,
    ).catch(() => { /* 隔离世界未建好：rearmAnnotation 兜底 */ });
  }

  /** 导航/HMR 全量刷新后重挂（§5.4：注入层跨导航存活，但上下文重建需重激活） */
  private async rearmAnnotation(g: WebGroup, tab: WebTab): Promise<void> {
    const wasOn = tab.annotating;
    tab.annotating = false;
    if (!wasOn) return;
    try {
      const ok = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate ? window.__cyberAnnotate.setActive(true, ${JSON.stringify(this.annotateOpts(tab))}) : false`,
      );
      tab.annotating = ok === true;
    } catch { tab.annotating = false; }
    this.pushState(g);
  }

  /**
   * 框架源码定位路径归一化（注入层透传原始值）：统一斜杠、剥 dev 工具协议前缀
   * （webpack-internal:///、webpack://<ns>、file:// 等），绝对路径位于工程根之
   * 下（大小写不敏感）则转工程相对；尾部 :行(:列) 原样保留。
   */
  private normalizeSourcePath(raw: string, root: string): string {
    let p = String(raw ?? '').trim().replace(/\\/g, '/');
    if (!p) return '';
    p = p.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, ''); // 协议前缀（webpack-internal:///、webpack://<ns> 等）
    p = p.replace(/^\/+(?=[a-zA-Z]:\/)/, ''); // file:///D:/ 形式的多余前导斜杠
    const r = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (r && p.toLowerCase().startsWith(r.toLowerCase() + '/')) p = p.slice(r.length + 1);
    p = p.replace(/^\/+(?=\.\/)/, '').replace(/^(\.\/)+/, ''); // webpack 残留的 /./ 或 ./ 前缀
    return p;
  }

  /** Page.getFrameTree → 平铺 frame 列表。 */
  private async listLayerFrames(tab: WebTab): Promise<LayerFrameNode[]> {
    const tree = await tab.dbg?.sendCommand('Page.getFrameTree') as
      { frameTree?: { frame?: LayerFrameNode } } | undefined;
    const out: LayerFrameNode[] = [];
    const walk = (f?: LayerFrameNode): void => {
      if (!f) return;
      out.push(f);
      for (const c of f.children ?? []) walk(c);
    };
    walk(tree?.frameTree?.frame);
    return out;
  }

  /** 子 frame 在父文档中的 iframe 元素 selector + 内容盒。 */
  private async layerFrameOwner(tab: WebTab, childFrameId: string): Promise<{ selector: string; box: { x: number; y: number; width: number; height: number } } | null> {
    const dbg = tab.dbg;
    if (!dbg) return null;
    try {
      const owner = await dbg.sendCommand('DOM.getFrameOwner', { frameId: childFrameId }) as { backendNodeId?: number };
      if (!owner.backendNodeId) return null;
      const resolved = await dbg.sendCommand('DOM.resolveNode', { backendNodeId: owner.backendNodeId }) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (!objectId) return null;
      const sel = await dbg.sendCommand('Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(){
          const el = this;
          const esc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : v.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
          if (el.id) return '#' + esc(el.id);
          for (const attr of ['data-testid','data-cy','data-test']) {
            const v = el.getAttribute && el.getAttribute(attr);
            if (v) return '[' + attr + '="' + v.replace(/"/g, '\\"') + '"]';
          }
          const parts = [];
          let cur = el;
          for (let d = 0; cur && cur.nodeType === 1 && d < 6; d++) {
            let part = cur.localName || cur.tagName.toLowerCase();
            if (cur.id) { part += '#' + esc(cur.id); parts.unshift(part); break; }
            const parent = cur.parentElement;
            if (parent) {
              const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
            }
            parts.unshift(part);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        }`,
      }) as { result?: { value?: unknown } };
      const box = await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }) as
        { model?: { content?: number[] } } | undefined;
      const c = box?.model?.content;
      if (!c || c.length < 8) return null;
      return {
        selector: typeof sel.result?.value === 'string' && sel.result.value ? sel.result.value : `iframe[data-frame="${childFrameId}"]`,
        box: { x: c[0]!, y: c[1]!, width: c[2]! - c[0]!, height: c[7]! - c[1]! },
      };
    } catch {
      return null;
    }
  }

  /** 目标 frame 的 root→leaf iframe selector 路径与累计偏移（CSS px，顶层视口坐标）。 */
  private async layerFrameLocation(tab: WebTab, targetFrameId: string): Promise<{ path: string[]; offset: { x: number; y: number } }> {
    const frames = await this.listLayerFrames(tab);
    const byId = new Map(frames.map((f) => [f.id, f]));
    const chain: LayerFrameNode[] = [];
    let cur = byId.get(targetFrameId);
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    const path: string[] = [];
    const offset = { x: 0, y: 0 };
    for (let i = 1; i < chain.length; i++) {
      const owner = await this.layerFrameOwner(tab, chain[i]!.id);
      if (!owner) return { path, offset };
      path.push(owner.selector);
      offset.x += owner.box.x;
      offset.y += owner.box.y;
    }
    return { path, offset };
  }

  /**
   * 网页通知 binding 回包（主世界注入层 → 主进程）。payload 是**不可信页面数据**：
   * 形状校验/截断走纯函数 `parseWebNotifyPayload`；日志只记长度摘要，**绝不落
   * title/body 原文**（同批注层的隐私红线）。
   *
   * 只转发「保活 tab 或当前活动 tab」的通知：休眠（frozen）tab 不会产生通知，
   * 但注入层可能在被冻结前的窗口里回包，过滤掉避免陈旧通知混入。
   */
  private onNotifyMessage(g: WebGroup, tab: WebTab, payload: string): void {
    const parsed = parseWebNotifyPayload(payload);
    if (!parsed) return;
    if (parsed.type === 'badge') {
      // 角标：仅留痕（应用级角标展示不在本次范围；注入层已 hook 住，避免它走
      // native 路径）。**只记数量，不记任何页面内容**。
      log.info('web.notify', 'badge', { sessionId: g.sessionId, tabId: tab.id, count: parsed.count });
      return;
    }
    if (!tab.keepAlive && tab.id !== g.activeTabId) return;
    // 设置闸：用户关掉「抓取网页通知」后不再推送（注入层仍 hook 住以免走 OS toast）。
    if (!this.cfg().pageNotifications) return;
    log.info('web.notify', 'notification', {
      sessionId: g.sessionId, tabId: tab.id, titleLen: parsed.title.length, bodyLen: parsed.body.length,
    });
    this.send(IPC.webNotify, {
      sessionId: g.sessionId,
      tabId: tab.id,
      title: parsed.title,
      body: parsed.body,
      tag: parsed.tag,
      ts: parsed.ts,
    });
  }

  private async onLayerMessage(g: WebGroup, tab: WebTab, payload: string, executionContextId?: number): Promise<void> {
    let data: Record<string, unknown>;
    try { data = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    log.info('web.annotate', 'layer message', { sessionId: g.sessionId, type: String(data.type ?? '?') });
    if (data.type === 'exit') {
      tab.annotating = false;
      this.pushState(g);
      return;
    }
    // DOM 拾取回包：componentSource 在此统一归一化，并补元素裁剪图；
    // 取消/兜底都兑现挂起的 promise。
    if (data.type === 'dom-pick') {
      // 注入层字段平铺在消息顶层；info/payload 键是防御旧版负载的兜底
      const info = (data.info ?? data.payload ?? data) as Record<string, unknown>;
      const box = info.box && typeof info.box === 'object' ? info.box as WebAnnotation['box'] : undefined;
      const result: WebDomPickResult = {
        selector: String(info.selector ?? ''),
        componentPath: typeof info.componentPath === 'string' && info.componentPath ? info.componentPath : undefined,
        componentSource: typeof info.componentSource === 'string' && info.componentSource
          ? this.normalizeSourcePath(info.componentSource, g.root) : undefined,
        elementText: typeof info.elementText === 'string' && info.elementText ? info.elementText : undefined,
        box: box && box.width > 0 && box.height > 0 ? box : undefined,
        styleSummary: typeof info.styleSummary === 'string' && info.styleSummary ? info.styleSummary : undefined,
        html: String(info.html ?? ''),
        truncated: info.truncated === true,
      };
      if (result.box) {
        try {
          // DOM pick 要求精确元素截图（与 Orca design mode 同语义），0 padding。
          const img = await this.captureElementCrop(tab, result.box, 0);
          if (img) result.screenshotDataUrl = img.toDataURL();
        } catch { /* 截图失败不阻塞拾取 */ }
      }
      this.resolveDomPick(tab, result);
      return;
    }
    if (data.type === 'dom-pick-cancel') {
      this.resolveDomPick(tab, null);
      return;
    }
    if (data.type === 'record-step') {
      await this.onRecordStep(g, tab, (data.step ?? {}) as Record<string, unknown>, executionContextId);
      return;
    }
    if (data.type === 'record-paused') {
      if (tab.recording) {
        // 页内条发起的暂停/继续：同一提交口维护暂停计时基准（elapsed 口径唯一）
        this.commitRecordState(tab, true, data.paused === true);
        this.pushState(g);
      }
      return;
    }
    if (data.type === 'record-stop') {
      // 页内条「完成/丢弃」：完成 = 保留清单（交付由渲染层发起）；丢弃 = 主进程清空
      if (data.discard === true) void this.recordClear(g.sessionId);
      else void this.applyRecordState(g, tab, { recording: false });
      return;
    }
    if (data.type !== 'submit') return;
    const info = (data.info ?? {}) as Record<string, unknown>;
    const action = data.action === 'collect' ? 'collect' : data.action === 'tochat' ? 'tochat' : 'send';
    // iframe 深度穿透：binding 的 executionContextId → frameId → root→leaf 路径 + 坐标偏移。
    let framePath: string[] | undefined;
    let box = (info.box as WebAnnotation['box']) ?? { x: 0, y: 0, width: 0, height: 0 };
    if (executionContextId !== undefined) {
      const frameId = [...tab.layerContexts.entries()].find(([, ctx]) => ctx === executionContextId)?.[0];
      if (frameId && frameId !== tab.mainFrameId) {
        const loc = await this.layerFrameLocation(tab, frameId).catch(() => ({ path: [] as string[], offset: { x: 0, y: 0 } }));
        if (loc.path.length) framePath = loc.path;
        box = { ...box, x: box.x + loc.offset.x, y: box.y + loc.offset.y };
      }
    }
    const shadowPath = Array.isArray(info.shadowPath)
      ? (info.shadowPath as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined;
    // 「附带定位信息」勾选（缺省 true：旧版注入层无此字段时行为不变）；
    // 不勾 = 只发指令+截图+页面上下文，selector/组件/样式等解析信息全部剥掉。
    const withDom = data.includeDomInfo !== false;
    const ann: WebAnnotation = {
      id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      url: tab.url,
      title: tab.title,
      ownership: tab.ownership,
      selector: withDom ? String(info.selector ?? '') : '',
      framePath: withDom ? framePath : undefined,
      shadowPath: withDom && shadowPath?.length ? shadowPath : undefined,
      componentPath: withDom && typeof info.componentPath === 'string' && info.componentPath ? info.componentPath : undefined,
      microApp: withDom && info.microApp && typeof info.microApp === 'object'
        ? {
            name: String((info.microApp as Record<string, unknown>).name ?? ''),
            url: String((info.microApp as Record<string, unknown>).url ?? ''),
          }
        : undefined,
      // 框架源码定位单独成字段（不再 join 进 componentPath），路径在此统一归一化
      componentSource: withDom && typeof info.componentSource === 'string' && info.componentSource
        ? this.normalizeSourcePath(info.componentSource, g.root) : undefined,
      elementText: withDom && typeof info.elementText === 'string' ? info.elementText : undefined,
      box,
      styleSummary: withDom && typeof info.styleSummary === 'string' ? info.styleSummary : undefined,
      viewport: (info.viewport as WebAnnotation['viewport']) ?? { width: 0, height: 0, dpr: 1 },
      scroll: (info.scroll as WebAnnotation['scroll']) ?? { x: 0, y: 0 },
      instruction: String(data.instruction ?? ''),
      // 外部站点收紧：不附带 console 缓冲（注入层 regionOnly 下已隐藏该勾选，此处双保险）
      consoleErrors: data.includeConsoleErrors === true && tab.ownership !== 'external' ? [...tab.consoleErrors] : undefined,
      region: info.region === true ? true : undefined,
      frameStale: typeof data.frameHash === 'string' && data.frameHash !== data.enableHash,
      createdAt: Date.now(),
    };
    // 批注卡片里粘贴的图片：解码校验后落 userData/pasted，路径挂 ann.pastedPaths 随批注事件
    // 下发（渲染层当消息附件发送）。整段 try/catch —— 单张非法只跳过该项，任何失败都不阻断
    // 批注提交，也不影响下面的元素裁剪。
    try {
      const rawImages = Array.isArray(data.images) ? (data.images as unknown[]) : [];
      const pastedPaths: string[] = [];
      for (const item of rawImages.slice(0, 4)) {
        const dataUrl = item && typeof item === 'object' && typeof (item as { dataUrl?: unknown }).dataUrl === 'string'
          ? (item as { dataUrl: string }).dataUrl
          : '';
        // 只认注入层 FileReader 产出的四类图片 data URL；载荷体必须整体是合法 base64（不符即跳过）
        const m = /^data:image[/](png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
        if (!m) continue;
        const bytes = Buffer.from(m[2]!, 'base64');
        if (!bytes.length || bytes.length > 6 * 1024 * 1024) continue;
        // jpeg → jpg（与 saveTempAttachment 的白名单扩展名同口径）
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1]!;
        pastedPaths.push(saveTempAttachment(bytes, ext));
      }
      if (pastedPaths.length) ann.pastedPaths = pastedPaths;
    } catch { /* 粘贴图落盘失败不阻断批注 */ }
    // 元素裁剪图（§5.4：box ±16px，region 框选批注用 0 = 用户框的就是精确区域；
    // 附录 E/P4 实测 capturePage 输出恒乘 DSF → 重采样回 1x）
    try {
      const crop = await this.cropElement(tab, ann.box, ann.region === true ? 0 : 16);
      if (crop) { ann.attachmentPath = crop.path; ann.thumbDataUrl = crop.dataUrl; }
    } catch { /* 截图失败不阻塞批注 */ }
    const evt: WebAnnotationEvent = { sessionId: g.sessionId, action, annotation: ann };
    this.send(IPC.webAnnotation, evt);
    if (action === 'collect' && tab.annotating) {
      // 回拨序号徽章：清单计数由渲染层维护，这里只闪一个确认点
      void this.evalInLayer(g, tab, `window.__cyberAnnotate && window.__cyberAnnotate.flashBadge(1, ${JSON.stringify(ann.box)})`).catch(() => undefined);
    }
    if (action === 'send') {
      tab.annotating = false;
      this.pushState(g);
    }
  }

  /** 元素/区域裁剪：capturePage(clip) 并按 DSF 归一化到 1x。
   *  DOM pick 只需要 data URL 预览，批注需要同时落盘附件，故拆成两段。 */
  private async captureElementCrop(tab: WebTab, box: WebAnnotation['box'], pad = 16): Promise<Electron.NativeImage | null> {
    const view = tab.view;
    if (!view) return null;
    const b = view.getBounds();
    if (b.width === 0 || b.height === 0) return null;
    const clip = {
      x: Math.max(0, Math.round(box.x - pad)),
      y: Math.max(0, Math.round(box.y - pad)),
      width: Math.min(b.width, Math.round(box.width + pad * 2)),
      height: Math.min(b.height, Math.round(box.height + pad * 2)),
    };
    if (clip.width <= 0 || clip.height <= 0) return null;
    const img = await view.webContents.capturePage(clip);
    if (img.isEmpty()) return null;
    const dsf = img.getSize().width / clip.width; // 实测缩放（displayScaleFactor）
    return dsf > 1.01 ? img.resize({ width: clip.width, height: clip.height, quality: 'good' }) : img;
  }

  private async cropElement(tab: WebTab, box: WebAnnotation['box'], pad = 16): Promise<{ path: string; dataUrl: string } | null> {
    const out = await this.captureElementCrop(tab, box, pad);
    if (!out) return null;
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-ann-'));
    const p = join(dir, `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    writeFileSync(p, out.toPNG());
    return { path: p, dataUrl: out.toDataURL() };
  }

  /**
   * 录制交付裁图：与 `cropElement` 同源，但落在**登记过的**临时目录里。
   *
   * 清理策略刻意保守——只有「从未确认交付」的录制裁图会被回收：
   *  - 交付确认（`recordClear(keepCrops=true)`）→ 目录**脱离登记**，永久保留。附件已被
   *    消息/输入框引用，回收会让用户回看时图裂（批注现有行为即如此，不为此改动已有语义）；
   *  - 交付前取消（脱敏确认闸取消、面板收起、只带走首图）→ 仍在登记，可被下次交付复用，
   *    或随丢弃回收（生成即脱离登记会留下永久孤儿文件）；
   *  - 丢弃/替换、组销毁（`recordClear` / `sweepRecordCrops`）→ 该批裁图无人引用，立即回收。
   * 这样 N 步录制不会在系统临时目录留下 N 份无人认领的全分辨率 PNG。
   */
  private async cropRecordingStep(tab: WebTab, box: WebAnnotation['box']): Promise<string | undefined> {
    const out = await this.captureElementCrop(tab, box, 16);
    if (!out) return undefined;
    mkdirSync(REC_CROPS_ROOT, { recursive: true });
    const dir = mkdtempSync(join(REC_CROPS_ROOT, 'step-'));
    const p = join(dir, `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    writeFileSync(p, out.toPNG());
    tab.recordCropDirs.add(dir);
    return p;
  }

  /** 回收本 tab 未交付的录制临时裁图（丢弃/清空/组销毁时调用）。交付确认过的目录
   *  已脱离登记，不受影响；按 tab 分账避免误伤同会话其它 tab 的在途裁图。 */
  private sweepRecordCrops(tab: WebTab | undefined): void {
    if (!tab || !tab.recordCropDirs.size) return;
    let removed = 0;
    for (const dir of [...tab.recordCropDirs]) {
      try { rmSync(dir, { recursive: true, force: true }); removed++; } catch { /* 占用/权限：交给 OS 清理 */ }
    }
    tab.recordCropDirs.clear();
    if (removed) log.debug('web.record', 'recording crops swept', { sessionId: tab.sessionId, removed });
  }

  /** iframe + shadow 深度选择器：逐 frame 进入，最终在叶子文档里穿过 shadowRoot 查询并返回顶层坐标。 */
  private async evalDeepRect(
    tab: WebTab,
    framePath: string[] | undefined,
    shadowPath: string[] | undefined,
    selector: string,
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const dbg = tab.dbg;
    if (!dbg || !tab.mainFrameId) return null;
    let frameId = tab.mainFrameId;
    let offset = { x: 0, y: 0 };
    try {
      for (const frameSel of framePath ?? []) {
        const contextId = tab.layerContexts.get(frameId) ?? (frameId === tab.mainFrameId ? tab.isoContextId : undefined);
        if (!contextId) return null;
        const found = await dbg.sendCommand('Runtime.evaluate', {
          expression: `document.querySelector(${JSON.stringify(frameSel)})`,
          contextId,
          returnByValue: false,
        }) as { result?: { objectId?: string } };
        const objectId = found.result?.objectId;
        if (!objectId) return null;
        const node = await dbg.sendCommand('DOM.requestNode', { objectId }) as { backendNodeId?: number };
        if (!node.backendNodeId) return null;
        const box = await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: node.backendNodeId }) as
          { model?: { content?: number[] } } | undefined;
        const c = box?.model?.content;
        if (c && c.length >= 8) {
          offset = { x: offset.x + c[0]!, y: offset.y + c[1]! };
        }
        const desc = await dbg.sendCommand('DOM.describeNode', { backendNodeId: node.backendNodeId }) as { node?: { frameId?: string } };
        if (!desc.node?.frameId) return null;
        frameId = desc.node.frameId;
      }
      const leafContext = tab.layerContexts.get(frameId) ?? (frameId === tab.mainFrameId ? tab.isoContextId : undefined);
      if (!leafContext) return null;
      const expression = `(function(){
        let root = document;
        for (const s of ${JSON.stringify(shadowPath ?? [])}) {
          const host = root.querySelector(s);
          if (!host || !host.shadowRoot) return null;
          root = host.shadowRoot;
        }
        const el = root.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`;
      const res = await dbg.sendCommand('Runtime.evaluate', {
        expression,
        contextId: leafContext,
        returnByValue: true,
      }) as { result?: { value?: { x: number; y: number; width: number; height: number } } };
      const rect = res.result?.value;
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      return { ...rect, x: rect.x + offset.x, y: rect.y + offset.y };
    } catch {
      return null;
    }
  }

  /** 清单发送前逐条探活（§5.4：selector 在 live DOM 是否仍命中） */
  async annotateProbe(sessionId: string, selector: string, framePath?: string[], shadowPath?: string[]): Promise<boolean> {
    const g = this.groups.get(sessionId);
    if (!g) return false;
    const tab = this.activeTab(g);
    if (tab.dead) return false;
    try {
      if (framePath?.length || shadowPath?.length) {
        return (await this.evalDeepRect(tab, framePath, shadowPath, selector)) !== null;
      }
      return (await this.evalInLayer(g, tab, `!!document.querySelector(${JSON.stringify(selector)})`)) === true;
    } catch { return false; }
  }

  /**
   * 验收闭环「复验」重裁（§5.6）：对该会话活动 tab 重截当前元素/区域图。
   * 元素批注（有 selector）→ 重定位 getBoundingClientRect（元素可能已移动）按新
   * rect 裁剪；region 框选 → 原 box + scroll 换算当前视口位置；external 站点禁
   * 执行 JS（与调试收紧同规）→ 一律退化为原 box 纯截图。full = 整视口截图兜底。
   */
  async recapture(sessionId: string, req: WebRecaptureRequest): Promise<WebRecaptureResult> {
    const g = this.groups.get(sessionId);
    if (!g) return { ok: false, reason: 'no-view' };
    const tab = this.activeTab(g);
    if (tab.dead || !tab.view) return { ok: false, reason: 'no-view' };
    const done = (crop: { path: string; dataUrl: string } | null): WebRecaptureResult =>
      crop ? { ok: true, attachmentPath: crop.path, dataUrl: crop.dataUrl } : { ok: false, reason: 'error' };
    try {
      if (req.full) {
        const b = tab.view.getBounds();
        if (b.width === 0 || b.height === 0) return { ok: false, reason: 'no-view' };
        return done(await this.cropElement(tab, { x: 0, y: 0, width: b.width, height: b.height }, 0));
      }
      if (!req.box) return { ok: false, reason: 'error' };
      const pad = req.region === true ? 0 : 16; // 与批注时刻同口径（§5.4：region 不留边）
      if (tab.ownership !== 'external') {
        if (req.selector) {
          // 选择器失效/非 CSS 形态 → stale，UI 给整页截图兜底；
          // iframe/shadow 路径走 CDP 深度查询，rect 已换算到顶层视口坐标。
          let rect: { x: number; y: number; width: number; height: number } | null = null;
          try {
            if (req.framePath?.length || req.shadowPath?.length) {
              rect = await this.evalDeepRect(tab, req.framePath, req.shadowPath, req.selector);
            } else {
              rect = await this.evalInLayer(
                g, tab,
                `(function(){const el=document.querySelector(${JSON.stringify(req.selector)});if(!el)return null;`
                + 'const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()',
              ) as { x: number; y: number; width: number; height: number } | null;
            }
          } catch { rect = null; }
          if (!rect) return { ok: false, reason: 'stale' };
          return done(await this.cropElement(tab, rect, pad));
        }
        if (req.region === true && req.scroll) {
          // 文档坐标 = 原视口坐标 + 原滚动；当前视口坐标 = 文档坐标 - 当前滚动。
          // 读取当前滚动失败则退化为原 box 直裁。
          const cur = await this.evalInLayer(g, tab, '({x: window.scrollX, y: window.scrollY})').catch(() => null);
          if (cur && typeof cur === 'object') {
            const s = cur as { x: number; y: number };
            return done(await this.cropElement(tab, {
              x: req.box.x + req.scroll.x - s.x,
              y: req.box.y + req.scroll.y - s.y,
              width: req.box.width,
              height: req.box.height,
            }, 0));
          }
        }
      }
      return done(await this.cropElement(tab, req.box, pad));
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  dispose(): void {
    this.passwords.dispose();
    for (const g of [...this.groups.values()]) this.destroyGroup(g);
    this.groups.clear();
  }
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** IPC 注册（main/ipc.ts 在 registerIpc 内调用；cwdOf 来自 SessionManager）。 */
export function registerWebBrowserIpc(service: WebBrowserService, cwdOf: (id: string) => string): void {
  handle(IPC.webOpen, (_e, a: { sessionId: string; url?: string }) =>
    service.open(a.sessionId, a.url ?? '', cwdOf(a.sessionId) ?? ''));
  handle(IPC.webClose, (_e, a: { sessionId: string }) => service.close(a.sessionId));
  // 地址栏手动输入：组尚未建立时需要 root（工作区归属/分区），与 webOpen 同源。
  handle(IPC.webNavigate, (_e, a: { sessionId: string; url: string }) =>
    service.navigate(a.sessionId, a.url, cwdOf(a.sessionId) ?? ''));
  handle(IPC.webTabNew, (_e, a: { sessionId: string; url?: string }) => service.tabNew(a.sessionId, a.url));
  handle(IPC.webTabClose, (_e, a: { sessionId: string; tabId: string }) => service.tabClose(a.sessionId, a.tabId));
  handle(IPC.webTabActivate, (_e, a: { sessionId: string; tabId: string }) => service.activateTab(a.sessionId, a.tabId));
  handle(IPC.webTabFreeze, (_e, a: { sessionId: string; tabId: string; frozen: boolean }) =>
    service.setTabFrozen(a.sessionId, a.tabId, a.frozen === true));
  handle(IPC.webGoBack, (_e, a: { sessionId: string }) => service.goBack(a.sessionId));
  handle(IPC.webGoForward, (_e, a: { sessionId: string }) => service.goForward(a.sessionId));
  handle(IPC.webReload, (_e, a: { sessionId: string; hard?: boolean }) => service.reload(a.sessionId, a.hard === true));
  handle(IPC.webSetBounds, (_e, a: { sessionId: string; rect: Electron.Rectangle | null }) => {
    if (a.rect) service.touch(a.sessionId);
    service.setBounds(a.sessionId, a.rect);
  });
  handle(IPC.webGetState, (_e, a: { sessionId: string }) => service.getState(a.sessionId));
  handle(IPC.webSetViewport, (_e, a: { sessionId: string; preset: WebViewportPreset }) =>
    service.setViewport(a.sessionId, a.preset));
  handle(IPC.webOpenDevtools, (_e, a: { sessionId: string }) => service.toggleDevtools(a.sessionId));
  handle(IPC.webSetDevtoolsMode, (_e, a: { sessionId: string; mode: WebBrowserSettings['devtoolsMode'] }) => service.setDevtoolsMode(a.sessionId, a.mode));
  handle(IPC.webDevtoolsModeMenu, (_e, a: { sessionId: string }) => service.devtoolsModeMenu(a.sessionId));
  handle(IPC.webAnnotate, (_e, a: { sessionId: string; active: boolean }) =>
    service.annotate(a.sessionId, a.active));
  handle(IPC.webRecord, (_e, a: { sessionId: string; active: boolean; pause?: boolean }) =>
    service.setRecord(a.sessionId, a.active, a.pause));
  handle(IPC.webRecordSnapshot, (_e, a: { sessionId: string }) => service.recordSnapshot(a.sessionId));
  handle(IPC.webRecordClear, (_e, a: { sessionId: string; keepCrops?: boolean }) =>
    service.recordClear(a.sessionId, a.keepCrops === true));
  handle(IPC.webRecordRemoveStep, (_e, a: { sessionId: string; stepId: string }) =>
    service.recordRemoveStep(a.sessionId, a.stepId));
  handle(IPC.webRecordMoveStep, (_e, a: { sessionId: string; stepId: string; delta: number }) =>
    service.recordMoveStep(a.sessionId, a.stepId, a.delta));
  handle(IPC.webRecordAttach, (_e, a: { sessionId: string; stepIds: string[] }) =>
    service.recordAttach(a.sessionId, a.stepIds));
  handle(IPC.webAnnotateProbe, (_e, a: { sessionId: string; selector: string; framePath?: string[]; shadowPath?: string[] }) =>
    service.annotateProbe(a.sessionId, a.selector, a.framePath, a.shadowPath));
  handle(IPC.webRecapture, (_e, a: WebRecaptureRequest) => service.recapture(a.sessionId, a));
  handle(IPC.webErrorReport, (_e, a: { sessionId: string }) => service.errorReport(a.sessionId));
  handle(IPC.webPopToggle, (_e, a: { sessionId: string; title?: string }) => service.popToggle(a.sessionId, a.title));
  handle(IPC.webPopupPin, (_e, a: { sessionId: string }) => service.popupPin(a.sessionId));
  handle(IPC.webPopupFocus, (_e, a: { sessionId: string }) => service.popupFocus(a.sessionId));
  handle(IPC.webFocusSession, (_e, a: { sessionId: string }) => service.focusSession(a.sessionId));
  handle(IPC.webTrustCert, (_e, a: { sessionId: string }) => service.trustCert(a.sessionId));
  handle(IPC.webClearData, (_e, a: { sessionId: string; keepCookies: boolean }) =>
    service.clearData(a.sessionId, a.keepCookies, cwdOf(a.sessionId) ?? ''));
  handle(IPC.webClearAllData, (_e, a: { roots: string[]; sessionIds: string[]; keepCookies: boolean }) =>
    service.clearAllData(a.roots ?? [], a.sessionIds ?? [], a.keepCookies === true));
  handle(IPC.webSyncSessions, (_e, a: { sessions: WebSessionInfo[] }) => service.syncSessions(a.sessions));
  handle(IPC.webUrlSeen, (_e, a: { root: string; url: string; sessionId?: string }) => service.noteUrl(a.root, a.url, a.sessionId));
  handle(IPC.webUrlPool, (_e, a: { root: string }) => service.urlPool(a.root));
  handle(IPC.webUrlRemove, (_e, a: { root: string; url: string }) => service.urlRemove(a.root, a.url));
  handle(IPC.webUrlProbe, (_e, a: { url: string }) => service.urlProbe(a.url));
  // Chrome 数据导入（历史 → 地址栏建议；书签 → 内置浏览器书签条）
  handle(IPC.webChromeProfiles, () => service.chromeProfiles());
  handle(IPC.webChromeImport, (_e, a: WebChromeImportRequest) => service.importChrome(a));
  handle(IPC.webChromeHistory, () => service.chromeHistory());
  handle(IPC.webChromeHistoryRemove, (_e, a: { url: string }) => service.chromeHistoryRemove(a.url));
  handle(IPC.webBookmarkList, () => service.bookmarks());
  handle(IPC.webBookmarkAdd, (_e, a: { url: string; title: string }) => service.bookmarkAdd(a.url, a.title));
  handle(IPC.webBookmarkRemove, (_e, a: { id: string }) => service.bookmarkRemove(a.id));
  // 下载（落盘路径不出主进程：open/reveal 由主进程按 id 查表执行）
  handle(IPC.webDownloadSnapshot, (_e, a: { sessionId: string }) => service.downloadSnapshot(a.sessionId));
  handle(IPC.webDownloadCmd, (_e, a: { sessionId: string; id: string; cmd: WebDownloadCmd }) =>
    service.downloadCmd(a.sessionId, a.id, a.cmd));
  handle(IPC.webDownloadClear, (_e, a: { sessionId: string }) => service.downloadClear(a.sessionId));
  handle(IPC.webDownloadMarkRead, (_e, a: { sessionId: string }) => service.downloadMarkRead(a.sessionId));
  handle(IPC.webDownloadDrawerToggle, (_e, a: { sessionId: string }) => service.downloadDrawerToggle(a.sessionId));
  handle(IPC.webDownloadOpenFolder, () => service.downloadOpenFolder());
  // 主题同步：弹出窗原生 titleBarOverlay + popup chrome 页 data-theme 一起跟随。
  handle(IPC.webThemeSync, (_e, a: { mode: ResolvedMode }) => service.syncTheme(a.mode));
  handle(IPC.webDebugSnapshot, (_e, a: { sessionId: string }) => service.debugSnapshot(a.sessionId));
  handle(IPC.webDebugWatch, (_e, a: { sessionId: string; on: boolean; preserve?: boolean }) => service.debugWatch(a.sessionId, a.on, a.preserve));
  handle(IPC.webDebugDrawerToggle, (_e, a: { sessionId: string }) => service.debugDrawerToggle(a.sessionId));
  handle(IPC.webRecordReview, (_e, a: { sessionId: string }) => service.recordReviewOpen(a.sessionId));
  handle(IPC.webDebugClear, (_e, a: { sessionId: string }) => service.debugClear(a.sessionId));
  handle(IPC.webFindInPage, (_e, a: { sessionId: string; text: string; findNext?: boolean }) => service.findInPage(a.sessionId, a.text, a.findNext === true));
  handle(IPC.webStopFind, (_e, a: { sessionId: string }) => service.stopFind(a.sessionId));
  handle(IPC.webErrorReportSend, (_e, a: { sessionId: string }) => service.errorReportSend(a.sessionId));
  handle(IPC.webLocalStorage, (_e, a: { sessionId: string }) => service.localStorageEntries(a.sessionId));
  handle(IPC.webDomPick, (_e, a: { sessionId: string }) => service.domPick(a.sessionId));
  // 密码管理器（V2）。capture/fill 是 web view preload 专用通道：校验上报方 frame
  // 的 origin 与声明一致——防页面脚本伪造他站捕获、或套取他站凭据（fill 回传明文）。
  ipcMain.on(IPC.webPasswordCapture, (e, a: WebPasswordCapture) => {
    if (!a || frameOriginOf(e) !== a.origin) return;
    service.passwords.capture(a);
  });
  handle(IPC.webPasswordFill, (e, a: { origin: string }) => {
    if (!a || frameOriginOf(e) !== a.origin) return null;
    return service.passwords.fill(a.origin);
  });
  // 设置页管理与确认框答复（主窗渲染层；渲染层只见 origin/username，不见密码）。
  handle(IPC.webPasswordSaveAnswer, (_e, a: { requestId: string; decision: WebPasswordSaveDecision }) =>
    service.passwords.answer(a.requestId, a.decision));
  // 网页权限自绘确认框答复（allow/deny=仅本次；always-*=记忆 本对话×权限类型，openExternal 为 本对话×协议）。
  handle(IPC.webPermissionAnswer, (_e, a: { requestId: string; decision: WebPermissionDecision }) =>
    service.answerPermission(a.requestId, a.decision));
  handle(IPC.webPasswordList, () => service.passwords.snapshot());
  handle(IPC.webPasswordDelete, (_e, a: { id: string }) => service.passwords.remove(a.id));
  handle(IPC.webPasswordClear, () => service.passwords.clearAll());
  handle(IPC.webPasswordBlacklistRemove, (_e, a: { origin: string }) =>
    service.passwords.blacklistRemove(a.origin));
}

/** IPC 上报方 frame 的 origin（capture/fill 防伪造用；解析失败 = ''，匹配不上任何 http origin）。 */
function frameOriginOf(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): string {
  try {
    return new URL(e.senderFrame?.url ?? '').origin;
  } catch {
    return '';
  }
}

