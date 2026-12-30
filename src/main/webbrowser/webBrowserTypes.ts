/**
 * 内置浏览器内部共享数据模型与常量（从 WebBrowserService 拆出，消除各宿主子模块间的环形依赖）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow, WebContentsView } from 'electron';
import type {
  PopupLayoutInsets, WebAnnotation, WebConsoleEntry, WebNetworkEntry, WebRecordingEvidence, WebRecordingNetDetails,
  WebRecordingSignal, WebRecordingStep, WebRecordStopReason, WebTabOwner, WebTrustedCert, WebUrlOwnership, WebViewState,
  WebViewportPreset,
} from '../../shared/webBrowser';
import { POPUP_TABSTRIP_H } from './popupPlacement';
import type { DocumentScoped } from '../util/documentEvidence';
import type { BoundedStreamRing, NetBodyDropMetadata } from './netBuffer';

export type NetAgentStreamDir = 'sent' | 'received' | 'meta';

export interface NetAgentStreamFrame {
  ts: number;
  dir: NetAgentStreamDir;
  raw: string;
  bytes: number;
  masked?: boolean;
  skipMask?: boolean;
}

export interface NetAgentStreamState {
  ring: BoundedStreamRing<NetAgentStreamFrame>;
  /**
   * Lazy snapshot view over `ring` for backward-compatible readers (`ring.toArray()`).
   *
   * **Unmasked payload contract**: items with `!frame.masked && !frame.skipMask` carry raw
   * unredacted stream text and MUST pass through `materializeStreamFrame` before exposure to
   * agents, UI, or logs.
   */
  readonly frames: NetAgentStreamFrame[];
  readonly totalBytes: number;
  capturedFrames: number;
  dropped?: boolean;
  truncated?: boolean;
}

/** 隔离客窗（window.open allow-popup）归属元数据：出生即登记，关闭时驱动分区清空与释放。 */
export interface IsolatedGuestMeta {
  secretContextId: string;
  partitionOverride: string;
  ephemeralPartition: boolean;
  callerSessionId: string;
}

/** 单 tab（§4 多 tab 数据模型落地）：一个 WebContentsView 实例 + 全部 per-view 状态。
 *  frozen=true 时 view 已销毁（null）只留 url/title，激活时惰性重建并加载 url。 */
export interface WebTab {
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
  /** 最近一次主动发起的待落定目标 URL（加载中/失败回退用，避免快速连击时误判为空白页）。 */
  pendingUrl?: string;
  /** 最近一次有效的 http(s) 页面 URL（标签页退化为 chrome-error:// 时保留溯源）。 */
  lastValidUrl?: string;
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
  /** 录制期页面级信号（弹窗/新窗/下载）：不是步骤，丢了流程会凭空跳转。 */
  recordSignals: WebRecordingSignal[];
  /** 停止录制那一刻的页面骨架大纲（停录时采一次；交付时随证据输出）。 */
  recordOutline?: string;
  /** 大纲采集时刻：交付时据此判断属不属于本轮录制。 */
  recordOutlineAt?: number;
  /** 停录时冻结的三件产物：明细指针 / 明细载荷（内存）/ 证据快照。 */
  recordNet?: WebRecordingNetDetails;
  recordNetPayload?: { json: string; count: number; bytes: number };
  recordEvidence?: WebRecordingEvidence;
  /** 本 tab **未交付**的录制裁图目录（交付确认即脱离登记；丢弃/切走销毁回收）。
   *  登记**按 tab 分账**：组级登记会让一个 tab 的丢弃/交付误伤另一个 tab 的裁图。 */
  recordCropDirs: Set<string>;
  /** 停录权威序号（单调递增，与 tabId/epoch 一起确保停录自动弹复核恰好一次）。 */
  recordStopSeq?: number;
  /** 最近一次停录原因（区分用户完成 vs 切模式/清台账）。 */
  recordStopReason?: WebRecordStopReason;
  /** 本轮录制捕获/停录时网页视口快照（宽度/高度/缩放/预设，复核栏缩窄或缩放后防重裁错位）。 */
  recordViewport?: { width: number; height: number; zoom?: number; preset?: WebViewportPreset } | null;
  /** 录制代次（每次清零/重开递增，防迟到异步 step 回调把已清录制复活）。 */
  recordGeneration?: number;
  /** 录制中 AI 注入步骤的打标时间窗（agentCdpSend 的输入类命令置位，见 markAgentInput）。 */
  agentInputUntil: number;
  /** 内存态 console error 环形缓冲（最多 20 条） */
  consoleErrors: string[];
  /** 带时间戳的 console error 缓冲（最多 100 条，供 agent since / source 过滤） */
  consoleErrorEntries?: Array<{ seq?: number; text: string; ts: number; navigationId?: number; source?: string }>;
  consoleErrorSeq?: number;
  consoleClearVersion?: number;
  consoleLastPartialClearCutoff?: number;
  consoleEvictedSeq?: number;
  /** 内存态网络错误环形缓冲（最多 20 条；4xx/5xx/连接失败，URL 已剥 query/hash） */
  netErrors: string[];
  /** 带时间戳/方法/URL 的网络错误缓冲（最多 100 条，供 agent 过滤） */
  netErrorEntries?: Array<{ text: string; ts: number; method?: string; url?: string; status?: number | string; navigationId?: number; initiatorType?: string; initiatorUrl?: string }>;
  networkClearVersion?: number;
  networkLastPartialClearCutoff?: number;
  netSeq?: number;
  netEvictedSeq?: number;
  netAbortedIds?: Set<string>;
  /** 全级别 console 环形缓冲（最多 300 条，text 截 1KB；调试抽屉数据源） */
  consoleLog: Array<DocumentScoped<WebConsoleEntry>>;
  /** 全级别 console 环形缓冲累计淘汰条数（独立于 consoleEvictedSeq，后者仅计 errorEntries）。 */
  consoleLogEvictedSeq?: number;
  /** console 条目 id 自增器 */
  consoleSeq: number;
  /** CDP Network 捕获环形缓冲（最多 100 条；调试抽屉数据源） */
  netLog: Array<DocumentScoped<WebNetworkEntry> & NetBodyDropMetadata>;
  /** requestId → mimeType（responseReceived 暂存；取体分类要用，交 trim/clear 统一回收）。 */
  netMime: Map<string, string>;
  /** requestId → ExtraInfo 头（**可能在 requestWillBeSent 之前到达**，故先暂存、建条目时合并）。
   *  Cookie / Sec-Fetch-* / Accept-* / Host / Connection 这些由网络栈后加的头只在这里下发。 */
  netExtra: Map<string, { req?: Record<string, string>; res?: Record<string, string> }>;
  /** 已挂载的子 target：sessionId → target 类型（worker / iframe …，用于条目归属标注）。 */
  netSessions: Map<string, string>;
  /** Network 域 enable 失败的子 target session（取体给 `session-unsupported`，不白发命令）。
   *  与 netSessions 同生命周期（detach / 视图销毁时清），不随条目缓冲清空。 */
  netDisabledSessions: Set<string>;
  /** 已结束的条目 id（loadingFinished / loadingFailed / webSocketClosed）：取体判 `still-loading`
   *  的单一真源。shared `WebNetworkEntry` 不可加字段（C-1），故状态留在 tab 内部。 */
  netFinished: Set<string>;
  /** requestId → 重定向 hop 代次（旧跳迟到正文/请求体隔离）。 */
  netHop: Map<string, number>;
  /** requestId → 请求开始时的文档代次；迟到的 4xx/失败不得改挂到完成时的当前文档。 */
  netRequestDocuments?: Map<string, number>;
  /** requestId → 分阶段耗时与协议/优先级摘要（与 shared WebNetworkEntry 隔离，不触 C-1）。 */
  netTimings?: Map<string, {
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
  /** 正文总量（字节）：与 NET_BODY_BUDGET 对账，超预算丢最旧条目的正文。 */
  netBodyBytes: number;
  /** Agent 专用流式帧环形缓冲（WS/SSE，常规帧 O(1) 入环读时惰性脱敏，超限单帧先有界预截断脱敏再裁尾）。 */
  netAgentStreams?: Map<string, NetAgentStreamState>;
  netAgentStreamBytes?: number;
  netTombstones?: Set<string>;
  /** 下一次建条目时打「导航开始」分隔标记（preserve 开时不再无痕断档，见 did-start-navigation）。 */
  netNavPending: boolean;
  /** 预热那一步 about:blank 的历史项下标**列表**（只认自己造的；按 URL 找「第一个 about:blank」
   *  会误删用户页面自己停在白页的历史项）。用列表是因为「预热中途 detach → 下次闸门再预热」
   *  会在同一 view 上留下两条白页，只记一个下标会让前一条永久留在历史栈里。 */
  blankNavIndexes: number[];
  /** 调试抽屉增量推送开关（渲染层打开抽屉时置真；切 tab 跟随到新的活动 tab） */
  debugWatch: boolean;
  /** F12 preserve log：true = 面板保留全部文档；false = 面板只投影当前文档（agent 网络证据仍按代次保留）。 */
  debugPreserve: boolean;
  /** 已提交的主帧文档代次：agent 证据按它区分当前文档与跳转前历史。 */
  debugDocumentSeq?: number;
  /** 已启动但尚未提交的文档代次；失败/取消导航不得把它推进为当前文档。 */
  debugPendingDocumentSeq?: number;
  /** 调试事件增量待发缓冲（300ms 节流 flush 成 webDebugEvent） */
  debugPending: { console: Array<DocumentScoped<WebConsoleEntry>>; network: Array<DocumentScoped<WebNetworkEntry>> };
  debugFlushTimer: ReturnType<typeof setTimeout> | null;
  /** 采集就绪（net 阶段结束 = Network 域已尝试 enable）。**首次导航前的闸门判据**——
   *  未就绪就导航 = 首个页面的请求进不可回收窗口（CDP 不回放已起飞的请求）。
   *  它**不代表**目标可暴露：那还要求 frameReady && mainFrameId（`isTargetExposed`）。 */
  captureReady: boolean;
  /** frame tree 已落盘。失败/超时保留 dbg，下次从 frame 阶段续跑（不重复 attach/enable）。 */
  frameReady: boolean;
  /** 注入层（批注 binding + 注入脚本）已就位。 */
  layerReady: boolean;
  /** 隔离页签 CDP `Page.addScriptToEvaluateOnNewDocument` 剪贴板守卫是否已安装就绪（detach 时归零）。 */
  clipboardGuardReady?: boolean;
  /** 在途 init 单飞：并发 ensureDebugger 共享同一条阶段序列。 */
  initPromise: Promise<void> | null;
  /** capture 代次：detach/destroy/新 init 递增，旧代不得回写。 */
  captureEpoch: number;
  /** 进行中的 renderer 预热（about:blank → enable）；同 tab 的多次导航共享同一条，
   *  避免地址栏连续输入时并发开两次预热。 */
  captureWarmup: Promise<void> | null;
  /** 导航序号：预热期间又来新导航时，旧的一次作废（只让最新一次落地）。 */
  navSeq: number;
  dead: boolean;
  devtoolsOpen: boolean;
  /** 该标签页当前是否处于主动 Page.startScreencast 会话（避免截图兜底启停冲突）。 */
  screencastActive?: boolean;
  /** 该标签页当前是否正有一次性 screencast 单帧兜底截图中。 */
  screencastFallbackInFlight?: boolean;
  /** Console 错误 1500ms 去重窗口指纹表（按通道存储时间戳数组，防同条连发与跨通道误吞）。 */
  recentConsoleFingerprints?: Map<string, number[]>;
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
  /** agent 虚拟视口覆写（后台 0×0 tab 维持布局视口，或 set_viewport 显式指定）。
   *  pinned=true 表示由 set_viewport 显式钉住，可见活动页也优先按此视口布局。 */
  agentViewport?: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    mobile: boolean;
    pinned?: boolean;
  };
  /** agent 隔离上下文独立 Electron partition 名（无 `persist:` 前缀 = 内存态无痕分区）。 */
  partitionOverride?: string;
  /** 一次性或关闭即清空的隔离分区标记。 */
  ephemeralPartition?: boolean;
  /** 跨层统一秘密上下文 ID（`builtin:${partitionOverride}`，出生即绑定，永不外泄至渲染层）。 */
  secretContextId?: string;
}

/** 会话级视图组：一组 tab + 挂载/弹出/布局状态。一个时刻只挂载活动 tab 的 view。 */
export interface WebGroup {
  sessionId: string;
  root: string;
  partition: string;
  /** 组代次：与组内 `tab.id` 组成 agent 桥目标的稳定身份键 `(epoch, tabId)`。
   *  组重建（destroyGroup 后再 createGroup）即换新代，旧键永不复用 —— tabSeq
   *  在组内自增、组重建归零，单靠 tabId 无法区分「新组里同名的 tab」。 */
  epoch: number;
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
  /** 最近一次非零 dock CSS 矩形（面板收起时仍为明确选中的 user tab 提供虚拟视口尺寸）。 */
  lastKnownDockCssRect?: Electron.Rectangle | null;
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
  /** 权限确认/书签浮层正显示在 popup chrome 页上：期间页面 view 归零隐藏
   *  （WebContentsView 恒在 chrome 页之上，HTML z-index 盖不住）。 */
  popupOverlayOpen: boolean;
  /** popupOverlayOpen 的按来源持有集合（permission / bookmarks）；全部清零后才恢复 WCV。 */
  popupOverlayReasons?: Set<'permission' | 'bookmarks'>;
  /** 弹出窗停靠工作台当前占用的让位尺寸（CSS px）。 */
  popupLayoutInsets?: PopupLayoutInsets;
  sessionTitle?: string;
  /** window.open 放行的真实 popup 客窗集合（区别于上面 dock 弹出态的 popup）。
   *  did-create-window 入组、closed 摘除；destroyGroup 统一销毁防孤儿。 */
  popupGuests: Set<BrowserWindow>;
  /** 隔离分区客窗元数据表（含嵌套 window.open 递归继承）：供权限/下载/密码/mTLS/taint 清场统一判定。 */
  popupGuestMeta?: Map<BrowserWindow, IsolatedGuestMeta>;
  /** 网页权限记忆决策（键：`perm:<name>`；openExternal 为 `ext:<scheme>`）：纯内存，组销毁即失效 = 「本对话内」。 */
  permDecisions: Map<string, 'allow' | 'deny'>;
  /** 会话级待发送批注清单（SSOT；切 tab / 导航 / 按 Esc 退出批注模式均保留）。 */
  annotations?: WebAnnotation[];
  /** 冻帧截图并发代次：任何恢复显示、弹出、切页或销毁动作递增此值，作废在途 capturePage。 */
  freezeSeq?: number;
}

/** Page.getFrameTree 平铺用 frame 节点。 */
export interface LayerFrameNode { id: string; parentId?: string; url?: string; children?: LayerFrameNode[] }

export const OFF = { x: 0, y: 0, width: 0, height: 0 };
/**
 * AI 注入步骤打标时间窗（ms）。页面事件经 binding **异步**上报，与主进程置窗时刻
 * 无法严格对齐：给窗口留出 CDP 命令 → 页面派发 → 事件回传的往返余量。
 *
 * 刻意**不追求 100% 精确**：漏判表现为一个 AI 步骤未被标记（用户可在清单里删掉），
 * 误判表现为一个用户步骤被标红（用户也可删掉）。相比「录制期硬性丢弃 AI 步骤」
 * 造成的**带洞流程**（3 → 7 之间没有任何痕迹，AI 会照着有洞的流程改代码），
 * 带标噪声是安全得多的一侧。事后删除即是设计的一部分，不是妥协。
 */
export const AGENT_INPUT_WINDOW_MS = 1200;
/** 录制裁图临时根（交付前的中转区；**交付确认**才脱离登记，丢弃/销毁时整体回收）。 */
export const REC_CROPS_ROOT = join(tmpdir(), 'cyberslots-rec');
/** 暂停/停录收口采信窗：页面侧收口步先于 evaluate 响应抵达，极端乱序时窗内仍采信
 *  （窗口内页面侧已无新监听，不可能再产出用户步骤，见 onRecordStep 闸口）。 */
export const REC_FLUSH_DRAIN_MS = 600;
/** 采集预热上限：超过即放行导航（预热本身继续跑，成功照样把 captureReady 置真）。 */
export const CAPTURE_WARMUP_MAX_MS = 5000;

/** 已绑定 message/detach 监听器的 debugger（WeakSet 防重复绑定）。 */
export const DEBUGGER_BOUND = new WeakSet<Electron.Debugger>();
/** 弹出窗自绘工具条（chrome toolbar）高度（DIP）：位于页签条下方，包含前进后退刷新与胶囊地址栏。 */
export const POPUP_TOOLBAR_H = 38;
/** 弹出窗书签栏高度（DIP）：位于工具条下方，开启“显示书签栏”时计入 chrome 总高。 */
export const POPUP_BOOKMARKS_BAR_H = 28;
/** 下载进度推送节流（ms）：DownloadItem 'updated' 触发极频，合并到此间隔再推明细事件。 */
export const DOWNLOAD_PUSH_MS = 200;
/** chrome 总高 = 页签条 + 工具条：popup 内 WebContentsView 铺在这条线以下。 */
export const POPUP_CHROME_TOTAL_H = POPUP_TABSTRIP_H + POPUP_TOOLBAR_H;
