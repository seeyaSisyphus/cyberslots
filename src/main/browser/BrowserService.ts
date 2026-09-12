/**
 * BrowserService —— browser use 工具服务层（方案 Phase 1+2 的主体）。
 *
 * 职责：
 * 1. 经 BrowserHost 托管独立 profile 的 Chrome，playwright-core 走 CDP 驱动；
 * 2. 工具原语（policy.BROWSER_TOOLS）的执行 + 上下文预算硬约束；
 * 3. 客户端出口统一钩子：所有工具调用（含 MCP 转发来的）必经本类的
 *    分级闸口 —— read 放行 / navigate 白名单分级 / write 强制审批，不依赖
 *    引擎主动发起审批；审批频次精简：审批卡「本会话允许」记忆（write 按
 *    工具粒度、白名单外导航按 host 粒度）与 auto/yolo 免审批档直通可跳过
 *    审批，password/支付等敏感目标不吃记忆与直通（逐次审批底线）；
 * 4. 审批建模为 permission.request（origin:'browser'）复用 PermissionSheet
 *    通道，应答由 SessionManager 按 requestId 前缀 `browser:` 路由回本类；
 * 5. 以 stdio MCP server（零依赖脚本物化到 userData）形式向引擎暴露能力，
 *    工具调用经 loopback HTTP（Bearer token）回本类执行；
 * 6. 审计：只记摘要（动作类型/选择器或坐标/耗时/成功否）到 scope `browser`，
 *    截图、DOM、输入文本内容绝不落盘；compat-audit 通道不混用。
 *
 * 多会话隔离（sessionId → PageRef 分桶）：
 * - 每会话独立标签页：同一 BrowserContext 内惰性 newPage，A navigate 不再
 *   拽走 B 的页面；uid 注册表与快照底稿按会话分桶，A 导航不影响 B 的 uid；
 * - 调用串行化：会话串行锁只包执行段（同会话整串排队、跨会话并发），审批
 *   等待在锁外（A 等审批时 B 的同会话调用不被饿死）；
 * - 生命周期：page close/crash 只清本桶；releaseSession(sessionId) 供
 *   SessionManager 会话关闭时回收（关页/清桶/清授权记忆键/清锁残留）；
 * - CDP 应用接管（computer launch cdp:true 委托）：attachCdpApp 经独立
 *   connectOverCDP 连接把目标 Electron 应用 default context 的全部 page
 *   注册进会话桶（origin='app'：首个 page 为活动页，其余窗口与后开 popup
 *   经 context 'page' 事件自动入桶；page close 出桶，活动页被关落位剩余
 *   page），与受管 Chrome 生命周期解耦；连接 disconnected 清场、
 *   releaseSession/stop 断开连接但不杀目标应用进程；
 * - getState 的页面信息/截图取「最近一次有工具活动的会话」的桶
 *   （focusSessionId），面板据此给非当前会话的页面打标签。
 *
 * 回滚：全部代码集中在 src/main/browser/，settings.browserUse=false 时
 * ensure() 直接抛错、引擎侧不注册 MCP —— 零侵入。
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { app, nativeImage, type WebContents } from "electron";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import type { McpServerStdio } from "@agentclientprotocol/sdk";

import { IPC } from "@shared/ipc";
import type {
  BrowserActionPreview,
  BrowserActionRecord,
  BrowserPanelState,
  BrowserServiceStatus,
  BrowserToolTier,
  EngineEventEnvelope,
  EngineId,
  PermissionMode,
  RemoteInputAction,
} from "@shared/types";

import type { SettingsStore } from "../config/settings";
import { codexMcpOverrideArgs } from "../extension/mcpProjection";
import { L } from "../i18n";
import { log } from "../log/logger";
import { ActingLedger } from "../actingLedger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { createBrowserHost } from "./hostFactory";
import { isBuiltinHost, type BrowserHostLike } from "./hostTypes";
import { MCP_SERVER_NAME, MCP_SERVER_SCRIPT } from "./mcpServerScript";
import {
  BUDGET,
  BROWSER_TOOLS,
  GrantMemory,
  decideGate,
  grantKey,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  isSensitiveTarget,
  maskSensitiveInlineText,
  redactErrorEntry,
  redactHeaders,
  redactPostDataLike,
  redactTextUrls,
  redactUrlForTool,
  stripUrlSensitive,
  summarizeArgs,
  toolDef,
  truncate,
  validateArgs,
  type BrowserToolDef,
} from "./policy";
import {
  ATTR_WHITELIST,
  UidRegistry,
  isPasswordField,
  renderSnapshot,
  searchSnapshot,
  type SnapNode,
} from "./snapshot";
import { BrowserScreencast, jpegSize, type ScreencastFrameOut, type ScreencastProfile, type ScreencastStateOut } from "./browserScreencast";

const APPROVAL_TIMEOUT_MS = 120_000;
const ACTION_HISTORY_MAX = 100;
const CALL_BODY_MAX = 64 * 1024;
const TOOL_TIMEOUT_MS = 30_000;
/** 审批卡复用最近截图的窗口（连续 write 免重复截屏）。 */
const PREVIEW_SCREENSHOT_REUSE_MS = 2_500;

/** CDP 接管：等待应用窗口出现的上限/轮询间隔（窗口未就绪时应用可能仍在加载）。 */
const APP_ATTACH_WAIT_MS = 5_000;
const APP_ATTACH_POLL_MS = 250;
/** 内置模式：ensureAgentTab（建组/空白页加载/debugger 初始化）的总预算。 */
const BUILTIN_TAB_ENSURE_TIMEOUT_MS = 10_000;
/** 内置模式：逐页 Target.getTargetInfo 探测的单候选预算（防单个坏页挂死整个映射）。 */
const BUILTIN_CDP_PROBE_TIMEOUT_MS = 1_000;
const BUILTIN_CDP_DETACH_TIMEOUT_MS = 250;

/** 写动作后等待策略：导航监听窗口 → domcontentloaded 封顶 → DOM 静默。禁用 networkidle。
 *  导航监听窗口恒有（80ms 内触发导航则等 domcontentloaded，封顶 10s）；此后一律
 *  跑一次有上限的 DOM 静默稳定等待（settle）——消除「click 后立刻 snapshot 拿到
 *  中间态」；includeSnapshot=true 的回灌档用完整 1.2s 静默预算，普通回执档封顶
 *  600ms。等待失败/超时一律不阻塞结果返回。 */
const NAV_WATCH_MS = 80;
const NAV_LOAD_CAP_MS = 10_000;
const DOM_QUIET_MS = 80;
const DOM_QUIET_CAP_MS = 1_200;
/** 普通写动作回执前的 settle 封顶（≤600ms，见 waitAfterAction/settleDomQuiet）。 */
const SETTLE_QUIET_CAP_MS = 600;
/** DOM 静默探针脚本：MutationObserver 静默 DOM_QUIET_MS 即 resolve（字符串形式，
 *  tsconfig.node 无 DOM lib；quietMs 为常量注入）。waitAfterAction/settleDomQuiet 共用。 */
const DOM_QUIET_SCRIPT = `new Promise((resolve) => {
  let timer;
  const done = () => { observer.disconnect(); resolve(undefined); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${DOM_QUIET_MS}); });
  timer = setTimeout(done, ${DOM_QUIET_MS});
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
})`;
/** 导航就绪探针的轮询间隔与「新文档」年龄余量（见 gotoResolvingLostLifecycle）。 */
const NAV_READY_POLL_MS = 500;
const NAV_READY_FRESH_MS = 250;
/** snapshot 单次 CDP 采集（AX 树/FrameTree/DOM.getDocument）的硬预算：超时走降级链。 */
const SNAPSHOT_COLLECT_TIMEOUT_MS = 10_000;
/** 大载荷落盘目录每会话保留份数（超量按 mtime 淘汰最旧，best-effort）。 */
const PAYLOAD_KEEP_PER_SESSION = 20;

/** 观测帧 URL 元数据脱敏：剥 query/hash/凭据，仅 http(s) 外发（about:blank 等缺省）。 */
function redactUrlForMeta(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return stripUrlSensitive(raw);
}

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
interface ToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

interface PendingApproval {
  sessionId: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
  /** 「本会话允许」应答时写入记忆的键（grantKey 产出；undefined = 不可归键不记忆）。 */
  memKey?: string;
  /** devtoolsReadPolicy='session'：首次「本次允许」也自动写入域记忆。 */
  grantOnAllow?: boolean;
}

/** 审批卡外发知悉与免审批档判定所需的会话信息（由 SessionManager 侧注入解析器）。
 *  root = 会话工程根（builtin 模式建内置浏览器组时定 partition 用）。 */
type SessionInfoResolver = (
  sessionId: string,
) =>
  | {
      engine: EngineId;
      permissionMode?: PermissionMode;
      planMode?: boolean;
      root?: string;
    }
  | undefined;

/**
 * 会话标签页桶（sessionId → PageRef）：每会话独立的页面句柄 + 页面信息 +
 * uid 注册表/快照底稿。多会话并发时 A 导航不再拽走 B 的页面、B 的 uid 不失效。
 * 惰性创建（首个工具调用时在同一 BrowserContext newPage），releaseSession 回收。
 * origin='app'（CDP 接管）时桶内持有多页（appPages）：ref.page 始终是「活动页」
 * —— 面板截图/页面状态与全部工具动作都作用于它；活动页被关时落位桶内剩余页。
 */
/** DOM 信息缓存项：backendNodeId → 所属 frame loaderId + 是否 password 输入。 */
interface DomInfoEntry {
  loaderId?: string;
  password: boolean;
}

/** builtin 多页桶里的单页元数据（来自 WebBrowserService.agentListTargets）。 */
interface BuiltinPageMeta {
  targetId: string;
  tabId: string;
  owner: "user" | "agent";
  active: boolean;
  url: string;
  title: string;
}

/** 内置模式页面解析策略：create = 工具动作可静默建后台页；reuse = 观测旁路只复用已有页。 */
type BuiltinBackgroundMode = "create" | "reuse";

interface PageRef {
  page: Page | undefined;
  /** 惰性创建去重：并发首个调用共享同一次 newPage()（防重复开页）。 */
  creating: Promise<Page> | undefined;
  pageUrl: string | undefined;
  pageTitle: string | undefined;
  screenshot: string | undefined;
  /** 最近一次截图写入时间（审批卡复用与面板新鲜度判定）。 */
  screenshotAt: number;
  /** 最近一次截图像素尺寸 → 页面 CSS 视口尺寸（click_at/hover 坐标反算）。 */
  shotScale?: { shotW: number; shotH: number; cssW: number; cssH: number };
  /** 页面级 CDP 会话缓存（快照/uid 回指/离屏截图共用；换页/清桶时 detach）。 */
  cdp?: CDPSession;
  /** 缓存 CDP 会话绑定的页面（防换页后误用旧会话）。 */
  cdpForPage?: Page;
  /** backendNodeId → loaderId/password 的 DOM 信息缓存（loader 集不变时跨快照复用，
   *  避免每轮 snapshot 都整树 DOM.getDocument；SPA 新节点出现时自动补采）。 */
  domInfo?: Map<number, DomInfoEntry>;
  /** domInfo 对应的 loaderId 签名（frame 树变化 = 签名变化 = 缓存失效）。 */
  domInfoLoaders?: string;
  /** 最近快照中判定为敏感（password/支付）的 uid 集合，审批豁免判定用。 */
  readonly sensitiveUids: Set<number>;
  /** 页面来源：'browser' = 受管 Chrome 标签页（默认）；'app' = CDP 接管的桌面应用窗口。 */
  origin: "browser" | "app" | "builtin" | undefined;
  /** 当前页面是否由本服务新建（true = 会话回收时关掉；false = 用户原有
   *  标签/接管页面，回收时只摘监听绝不关闭）。 */
  ownsPage: boolean;
  /** 摘除当前页 close/crash 监听（select_page 换页 / releaseSession 回收用）。 */
  offPage?: () => void;
  /** origin='app' 时的应用名（launch 目标 basename；list_pages/日志标注用）。 */
  appLabel: string | undefined;
  /** origin='app' 时接管连接 context 内的全部页面（含活动页）：attach 时
   *  contexts()[0].pages() 全量入桶，应用新开窗口/popup 经 context 'page'
   *  事件自动入桶，page close/crash 出桶；断开/回收时整桶清空。
   *  受管桶（origin='browser'）恒为空集 —— 单页语义不变。 */
  readonly appPages: Set<Page>;
  /** builtin 模式复用 appPages 多页桶：Page → 桥目标/归属 tab 元数据。 */
  readonly builtinPageMeta: Map<Page, BuiltinPageMeta>;
  /** uid ↔ `${loaderId}_${backendNodeId}` 注册表（按会话分桶，跨快照稳定，每轮快照 prune；
   *  绑定活动页 —— 活动页切换即清表，见 repointAppPage）。 */
  readonly uidRegistry: UidRegistry;
  /** 最近一次快照的页面（换页即重置桶内注册表与快照文本）。 */
  snapPage: Page | undefined;
  /** 最近一次 snapshot 文本（find 的搜索底稿，按会话存）。 */
  lastSnapshotText: string | undefined;
}

/** CDP 接管的桌面应用连接（port 归一桶：cdpApps 的 key=调试端口，同端口重复 attach 幂等）。 */
interface CdpAppRef {
  browser: Browser;
  sessionId: string;
  port: number;
  label: string;
  pid: number | undefined;
  /** context 'page' 监听摘除（disconnected/releaseSession/stop 时调用，防监听泄漏）。 */
  offPage: () => void;
}

/** attachCdpApp 入参契约（ComputerService.attachCdpApp 委托的调用形状）。 */
interface AttachCdpRequest {
  port: number;
  label: string;
  pid?: number;
  sessionId: string;
}

/** attachCdpApp 返回契约（与 ComputerService.attachCdpApp 委托签名对齐）。 */
type AttachCdpResult = { ok: true } | { ok: false; error: string };

export class BrowserService {
  private host: BrowserHostLike;
  private target: WebContents | undefined;
  private status: BrowserServiceStatus = "off";
  private error: string | undefined;

  private pwBrowser: Browser | undefined;
  /** sessionId → 标签页桶（页面/uid/快照全按会话隔离）。 */
  private readonly pages = new Map<string, PageRef>();
  /** CDP 接管的桌面应用连接（调试端口 → 连接；与受管 Chrome 的 pwBrowser 相互独立）。 */
  private readonly cdpApps = new Map<number, CdpAppRef>();
  /** 进行中的接管（同端口并发 attach 去重，共享同一次连接建立）。 */
  private readonly attachingCdp = new Map<number, Promise<AttachCdpResult>>();
  /** attach 时等待应用窗口出现的上限（可测接缝：测试覆写缩短/清零）。 */
  private appAttachWaitMs = APP_ATTACH_WAIT_MS;
  /** 最近一次有工具活动的会话（getState 的页面信息/截图取自它的桶）。 */
  private focusSessionId: string | undefined;
  /** 会话串行锁（promise 链尾）：同会话工具执行整串排队，跨会话并发放行。 */
  private readonly locks = new Map<string, Promise<void>>();
  /** 进行中工具执行账本（跨会话并发 + 回合结束可强制作废僵尸执行）。 */
  private readonly acting = new ActingLedger(() => this.pushState());
  private actions: BrowserActionRecord[] = [];
  private seq = 0;

  private http: Server | undefined;
  private httpPort = 0;
  private readonly token = randomBytes(16).toString("hex");
  private readonly pending = new Map<string, PendingApproval>();
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  private sessionInfo: SessionInfoResolver | undefined;

  /** 远程控制事件旁路（docs/远程控制实施规格.md §4.6 #2）：审批直发点在既有
   *  target 路径上同步旁路 tap；!target 的 fail-closed 拒绝逻辑原样保留。 */
  private actionTap?: (envelope: EngineEventEnvelope) => void;

  /** 注册远程控制旁路回调（RemoteService；undefined = 取消）。 */
  setActionTap(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.actionTap = cb;
  }

  constructor(
    private readonly settings: SettingsStore,
    /** builtin 模式的宿主依赖（内置浏览器内核）；装配层注入，缺省时 builtin 不可用。 */
    private readonly webBrowser?: WebBrowserService,
  ) {
    this.host = createBrowserHost(settings, webBrowser);
    // Chrome 进程退出（用户手关窗口/崩溃）→ 状态同步 off + 会话桶清场；
    // 下一次工具调用由 execute() 的 ensure 自动重拉，无需用户手动点开关。
    this.host.setExitHook(() => this.onChromeGone());
  }

  attach(target: WebContents): void {
    this.target = target;
  }

  /** 注入会话信息解析器（审批卡「发往哪个模型端点」知悉）。 */
  bindSessionResolver(fn: SessionInfoResolver): void {
    this.sessionInfo = fn;
  }

  // ------------------------------------------------------------ 状态面板

  getState(): BrowserPanelState {
    // 页面信息/截图取「最近一次有工具活动的会话」的桶；桶已回收则不带焦点。
    const focus =
      this.focusSessionId !== undefined
        ? this.pages.get(this.focusSessionId)
        : undefined;
    return {
      mode: this.host.mode,
      status: this.status,
      ...(focus && this.focusSessionId !== undefined
        ? { focusSessionId: this.focusSessionId }
        : {}),
      pageTitle: focus?.pageTitle,
      pageUrl: focus?.pageUrl,
      screenshot: focus?.screenshot,
      actions: [...this.actions].reverse(),
      acting: this.acting.active,
      ...(this.remoteObservers > 0 ? { remoteObservers: this.remoteObservers } : {}),
      error: this.error,
    };
  }

  private pushState(): void {
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.browserEvent, this.getState());
    }
    if (this.stateListeners.size > 0) {
      const state = this.getState();
      const actingSessions = this.acting.activeByKey;
      for (const cb of this.stateListeners) cb(state, actingSessions);
    }
  }

  /** 标记一次工具执行开始；返回 generation 供结束/回合作废配对。 */
  private beginActing(sessionId: string): number {
    return this.acting.begin(sessionId);
  }

  /** 标记一次工具执行结束；generation 不匹配的迟到结束会被忽略。 */
  private endActing(sessionId: string, generation: number): void {
    this.acting.end(sessionId, generation);
  }

  /** 回合结束（SessionManager 接线）：强制清掉该会话仍悬挂的执行计数。
   *  僵尸执行晚到的 finally 不会误扣新回合，其他会话的指示不受影响。 */
  turnEnded(sessionId: string): void {
    if (!sessionId) return;
    this.acting.reset(sessionId);
    // 回合结束回收该会话的 agent tab（用户手动打开的 tab 永不触碰）。
    if (isBuiltinHost(this.host)) this.host.closeAgentTabs(sessionId);
    // reset 在聚合计数未归零时不触发 onEdge —— 显式补推让远程 acting 投影收口。
    this.pushState();
  }

  // ------------------------------------------------------------ 远程画面观测（手机端 screencast 源）

  /** 远程 acting 投影订阅（ScreencastHub）：状态快照 + 各会话进行中计数表。 */
  private readonly stateListeners = new Set<(state: BrowserPanelState, acting: ReadonlyMap<string, number>) => void>();
  /** 正在观测画面流的手机设备数（面板知悉徽标）。 */
  private remoteObservers = 0;
  /** 进行中的推流（sessionId → 流；同会话重复订阅先停旧流）。 */
  private readonly screencasts = new Map<string, BrowserScreencast>();

  onStateChange(cb: (state: BrowserPanelState, acting: ReadonlyMap<string, number>) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  setRemoteObservers(n: number): void {
    if (this.remoteObservers === n) return;
    this.remoteObservers = n;
    this.pushState();
  }

  /**
   * 启动该会话活动页的画面推流。页解析复用工具链同一入口（refFor/sessionPage：
   * 内置模式只复用已有后台页，观测请求绝不静默建页/唤起面板）。帧/状态经回调
   * 外流；stop 幂等（关页/崩溃会自动停）。
   */
  async startScreencast(
    sessionId: string,
    profile: ScreencastProfile,
    cbs: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void },
  ): Promise<{ stop: () => Promise<void> }> {
    await this.stopScreencast(sessionId);
    await this.ensure();
    const ref = this.refFor(sessionId);
    await this.sessionPage(sessionId, ref, "reuse");
    const cast = new BrowserScreencast(
      {
        resolvePage: async () => this.sessionPage(sessionId, ref, "reuse"),
        getMeta: () => ({ title: ref.pageTitle, url: redactUrlForMeta(ref.pageUrl) }),
      },
      profile,
      cbs.onFrame,
      cbs.onState,
    );
    this.screencasts.set(sessionId, cast);
    const stop = async (): Promise<void> => {
      if (this.screencasts.get(sessionId) === cast) this.screencasts.delete(sessionId);
      await cast.stop();
    };
    try {
      await cast.start();
    } catch (err) {
      await stop();
      throw err;
    }
    return { stop };
  }

  async stopScreencast(sessionId: string): Promise<void> {
    const cast = this.screencasts.get(sessionId);
    if (!cast) return;
    this.screencasts.delete(sessionId);
    await cast.stop();
  }

  /** 手动高质量单帧（手机端下拉刷新兜底）：复用工具链截图路径（含离屏回退）。 */
  async captureNow(sessionId: string): Promise<{ data: string; width: number; height: number } | undefined> {
    await this.ensure();
    const ref = this.refFor(sessionId);
    const page = await this.sessionPage(sessionId, ref, "reuse");
    const b64 = await this.captureJpeg(ref, page);
    if (!b64) return undefined;
    const size = jpegSize(Buffer.from(b64, "base64"));
    return { data: b64, width: size?.width ?? 0, height: size?.height ?? 0 };
  }

  /**
   * 远程用户触控注入（用户亲自操作通道）：不产生审批（操作者即用户本人），
   * 与 AI 工具共用会话串行锁互斥；坐标为 CSS 视口像素（hub 已从帧坐标反算）。
   * 审计只记摘要，文本内容只记长度。
   */
  async remoteInput(sessionId: string, action: RemoteInputAction): Promise<void> {
    await this.ensure();
    const t0 = Date.now();
    await this.withLock(sessionId, async () => {
      const ref = this.refFor(sessionId);
      const page = await this.sessionPage(sessionId, ref, "reuse");
      const gen = this.beginActing(sessionId);
      try {
        switch (action.kind) {
          case "click":
            await page.mouse.click(action.x, action.y);
            break;
          case "rightClick":
            await page.mouse.click(action.x, action.y, { button: "right" });
            break;
          case "wheel":
            await page.mouse.move(action.x, action.y);
            await page.mouse.wheel(0, action.deltaY);
            break;
          case "key":
            await page.keyboard.press(action.key);
            break;
          case "text":
            await page.keyboard.insertText(action.text);
            break;
        }
        log.info("browser", "remote input injected", {
          kind: action.kind,
          sessionId,
          durationMs: Date.now() - t0,
          ok: true,
          ...(action.kind === "text" ? { textLength: action.text.length } : {}),
        });
      } catch (err) {
        log.warn("browser", "remote input failed", { kind: action.kind, sessionId, error: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        this.endActing(sessionId, gen);
      }
    });
  }

  // ------------------------------------------------------------ 生命周期

  /** 设置切换（受管 ↔ 日常 ↔ 内置）后的宿主换血：停旧宿主、换新实现并清空旧连接
   *  的会话桶；下次工具调用经 ensure 自动重启。 */
  private syncHost(): void {
    const mode = this.settings.get().browserUse.mode ?? "managed";
    if ((this.host.mode ?? "managed") === mode) return;
    this.host.stop();
    this.host = createBrowserHost(this.settings, this.webBrowser);
    this.pwBrowser = undefined;
    this.clearManagedBuckets();
    log.info("browser", "host mode switched", { mode });
  }

  /** 懒启动：Chrome + CDP 连接 + loopback HTTP 出口 + MCP 脚本物化（幂等）。 */
  async ensure(): Promise<BrowserPanelState> {
    this.syncHost();
    if (!this.settings.get().browserUse.enabled) {
      throw new Error(
        "browser use 未开启（settings.browserUse=false）。请在设置中打开后重试。",
      );
    }
    if (this.status === "running" && this.host.running) return this.getState();
    if (this.status === "starting") {
      // 等待进行中的启动收敛（host 内部已去重，这里只做状态对齐）。
      await this.host.ensure().catch(() => undefined);
      return this.getState();
    }
    this.status = "starting";
    this.error = undefined;
    this.pushState();
    try {
      const port = await this.host.ensure();
      await this.ensurePw(port);
      this.materializeMcpScript();
      await this.ensureHttp();
      this.status = "running";
      log.info("browser", "service ready", {
        debugPort: port,
        httpPort: this.httpPort,
      });
    } catch (err) {
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      log.error("browser", "service start failed", {}, err);
    }
    this.pushState();
    return this.getState();
  }

  /** 受管 Chrome 进程退出（用户手关窗口/崩溃）：CDP 与全部会话桶清场、状态回
   *  off，面板即时反映；下一次 execute() 经 ensure 自动重拉。stop() 路径已清场
   *  时早退（幂等）。 */
  private onChromeGone(): void {
    if (!this.pwBrowser && this.status !== "running") return;
    log.warn(
      "browser",
      "managed chrome exited; reset to off (auto-relaunch on next call)",
      {},
    );
    this.pwBrowser = undefined;
    this.clearManagedBuckets();
    this.acting.clear();
    if (this.status === "running") this.status = "off";
    this.error = undefined;
    this.pushState();
  }

  /** 关停（幂等）：拒掉挂起审批 → 断 CDP → 全部会话桶/锁清场 → 关 HTTP → 树杀 Chrome。 */
  async stop(): Promise<void> {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(false);
      this.emitResolved(p.sessionId, id, undefined);
    }
    this.pending.clear();
    this.grants.clear();
    try {
      await this.pwBrowser?.close();
    } catch {
      /* 已断开 */
    }
    this.pwBrowser = undefined;
    // CDP 接管的 app 连接一并断开（connectOverCDP 的 close 只拆 WebSocket
    // 连接，不杀目标应用进程 —— 见 attachCdpApp 注释）；context 'page' 监听随摘。
    for (const [port, appRef] of this.cdpApps) {
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    await Promise.all(
      [...this.pages.values()].map((ref) => this.dropPageCdp(ref)),
    );
    this.pages.clear();
    this.focusSessionId = undefined;
    // 在途执行段随浏览器关闭自然失败收尾；链尾自愈清理有恒等守卫，直接清场无残留。
    this.locks.clear();
    await new Promise<void>((r) =>
      this.http ? this.http.close(() => r()) : r(),
    );
    this.http = undefined;
    this.httpPort = 0;
    try {
      rmSync(join(this.mcpDir(), "endpoint.json"), { force: true });
    } catch {
      /* 忽略 */
    }
    this.host.stop();
    this.acting.clear();
    this.status = "off";
    log.info("browser", "service stopped");
    this.pushState();
  }

  /**
   * 会话回收（SessionManager 会话关闭时接线调用；幂等）：
   * 拒掉该会话挂起审批 → 清它的「本会话允许」记忆键 → 关闭该会话标签页并清
   * uid/快照桶 → 等串行锁在途段收尾后清残留。其他会话的页面与授权不受影响。
   */
  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    // 0) 会话关闭先把边缘光账本收口：执行段可能已悬挂，不能等它自然结束。
    this.turnEnded(sessionId);
    // 0.5) 远程观测流随会话回收（手机侧页面已销毁/会话不可见）。
    await this.stopScreencast(sessionId);
    // 1) 挂起审批按拒绝收尾（卡片不再悬置；对应 execute 走拒绝路径退出）。
    for (const [id, p] of this.pending) {
      if (p.sessionId !== sessionId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve(false);
      this.emitResolved(p.sessionId, id, undefined);
    }
    // 2) 「本会话允许」记忆按 sessionId 前缀清键。
    this.grants.deletePrefix(`${sessionId}|`);
    // 3) 关标签页 + 清桶（先关页让在途执行段快速失败，再清桶；在途 newPage 也兜底关掉）。
    //    app 桶只断开接管不关页面 —— page.close 会连目标应用的窗口一起关掉；
    //    日常模式接管的用户原有标签同样不关（只摘监听，见 ownsPage）。
    const ref = this.pages.get(sessionId);
    if (ref) {
      this.pages.delete(sessionId);
      let page = ref.page;
      if (!page && ref.creating)
        page = await ref.creating.catch(() => undefined);
      const appOwned = ref.origin === "app";
      const ours = ref.origin === "browser" && ref.ownsPage;
      ref.offPage?.();
      this.resetRef(ref);
      if (ours && page && !page.isClosed())
        await page.close().catch(() => undefined);
    }
    // 3b) 该会话的 CDP 接管连接随会话回收：断开连接但不杀目标应用进程
    //     （context 'page' 监听随摘；桶内全部 app 页句柄随上面 pages.delete 失效）。
    for (const [port, appRef] of this.cdpApps) {
      if (appRef.sessionId !== sessionId) continue;
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    // 3c) claude --mcp-config 按会话物化文件随会话一并清理（重复开合不堆积）。
    try {
      rmSync(join(this.mcpDir(), `claude-mcp-${sessionId}.json`), {
        force: true,
      });
    } catch {
      /* 忽略 */
    }
    if (this.focusSessionId === sessionId) this.focusSessionId = undefined;
    // 4) 串行锁残留：等在途执行段收尾后清链尾（无在途即无操作）。
    const tail = this.locks.get(sessionId);
    if (tail) {
      await tail;
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    }
    log.info("browser", "session released", { sessionId });
    this.pushState();
  }

  private async ensurePw(port: number): Promise<void> {
    if (this.pwBrowser?.isConnected()) return;
    this.pwBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    // 重连后旧标签页全灭：受管会话桶失效（uid 随旧页面一并作废）；app 桶走独立连接不受影响。
    this.clearManagedBuckets();
  }

  /** 单桶重置：标签页关闭/崩溃/换连接时调用（uid 注册表 + find 底稿 + app 多页一并清）。 */
  private resetRef(ref: PageRef): void {
    ref.offPage?.();
    void this.dropPageCdp(ref);
    ref.page = undefined;
    ref.creating = undefined;
    ref.pageUrl = undefined;
    ref.pageTitle = undefined;
    ref.screenshot = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.origin = undefined;
    ref.ownsPage = false;
    ref.offPage = undefined;
    ref.appLabel = undefined;
    ref.appPages.clear();
    ref.builtinPageMeta.clear();
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
  }

  /** 页面级 CDP 会话缓存（单页复用，换页/清桶/断连时 detach）：
   *  快照的 3 条 CDP 命令、uid 回指、离屏截图都走它，省掉每轮
   *  newCDPSession + detach 的双向握手。 */
  private async getPageCdp(ref: PageRef, page: Page): Promise<CDPSession> {
    if (ref.cdp && ref.cdpForPage === page) return ref.cdp;
    await this.dropPageCdp(ref);
    const cdp = await page.context().newCDPSession(page);
    ref.cdp = cdp;
    ref.cdpForPage = page;
    return cdp;
  }

  /** detach 并失效缓存会话（幂等；detach 失败不阻断后续新建）。 */
  private async dropPageCdp(ref: PageRef): Promise<void> {
    const cdp = ref.cdp;
    ref.cdp = undefined;
    ref.cdpForPage = undefined;
    if (cdp) await cdp.detach().catch(() => undefined);
  }

  /** 取/建会话桶（只建数据结构不开页；page 由 sessionPage 惰性创建）。 */
  private refFor(sessionId: string): PageRef {
    let ref = this.pages.get(sessionId);
    if (!ref) {
      ref = {
        page: undefined,
        creating: undefined,
        pageUrl: undefined,
        pageTitle: undefined,
        screenshot: undefined,
        screenshotAt: 0,
        origin: undefined,
        ownsPage: false,
        appLabel: undefined,
        appPages: new Set(),
        builtinPageMeta: new Map(),
        uidRegistry: new UidRegistry(),
        snapPage: undefined,
        lastSnapshotText: undefined,
        sensitiveUids: new Set(),
      };
      this.pages.set(sessionId, ref);
    }
    return ref;
  }

  /** 取该会话的活动标签页：桶内有活页复用，否则认领未被占用的已开页
   *  （受管模式任意页可认领，如初始空白页；日常模式只认领空白页 —— 绝不抢
   *  用户正在用的标签，接续现有标签必须走 select_page），都没有则在同一
   *  BrowserContext newPage；并发首个调用共享同一次创建。
   *  受管页固定视口兼作截图降分辨率；日常模式尊重用户窗口/页面尺寸。
   *  app 桶（origin='app'）活动页已关但 close 事件未投递（竞态）时，先落位
   *  桶内剩余活页 —— 不直接回落受管标签页，保持接管语义。 */
  private async sessionPage(
    sessionId: string,
    ref: PageRef,
    builtinBackground: BuiltinBackgroundMode = "create",
  ): Promise<Page> {
    if (ref.page && !ref.page.isClosed()) {
      // 面板在回合中途收起/被遮挡：先前绑定的用户活动 tab 转为 0×0 后页面级 CDP
      // 不可靠；静默转本会话 agent 后台页并把原 URL 带过去，绝不切用户可视 tab。
      if (isBuiltinHost(this.host) && !this.host.agentViewReady(sessionId)) {
        const owner = ref.builtinPageMeta.get(ref.page)?.owner;
        if (owner === "user") {
          const carryUrl = ref.page.url();
          this.clearBuiltinActionBinding(ref);
          return this.builtinSessionPage(
            sessionId,
            ref,
            builtinBackground,
            carryUrl,
          );
        }
      }
      return ref.page;
    }
    if (ref.origin === "app" || ref.origin === "builtin") {
      const next = this.repointAppPage(sessionId, ref);
      if (next) return next;
    }
    // 内置浏览器模式：面板可见时操作「本会话内置浏览器的活动 tab」（用户可在右侧
    // 实时观看）；面板收起/窗口最小化隐藏时静默改用本会话 agent 后台 tab，不请求
    // 展开面板、不切会话。不走下方的受管认领/newPage 路径（那会抢到别的会话的 tab
    // 或经 Target.createTarget 报错）。
    if (isBuiltinHost(this.host))
      return this.builtinSessionPage(sessionId, ref, builtinBackground);
    if (!ref.creating) {
      ref.creating = (async () => {
        const claimed = new Set<Page>();
        for (const r of this.pages.values()) {
          if (r.page) claimed.add(r.page);
          for (const p of r.appPages) claimed.add(p);
        }
        const existing = this.context()
          .pages()
          .find(
            (p) =>
              !p.isClosed() &&
              !claimed.has(p) &&
              (this.host.mode !== "everyday" || isBlankPage(p)),
          );
        const page = existing ?? (await this.context().newPage());
        if (this.host.mode !== "everyday")
          await page.setViewportSize(BUDGET.viewport).catch(() => undefined);
        const onGone = () => this.onPageGone(sessionId, ref, page);
        page.on("close", onGone);
        page.on("crash", onGone);
        ref.offPage = () => {
          page.off?.("close", onGone);
          page.off?.("crash", onGone);
        };
        ref.page = page;
        ref.origin = "browser";
        ref.ownsPage = !existing;
        return page;
      })().finally(() => {
        ref.creating = undefined;
      });
    }
    return ref.creating;
  }

  /**
   * 内置浏览器模式的会话页解析（静默后台优先）。
   * - 面板可见：沿用既有语义 —— 操作该会话当前用户活动 tab（用户可实时观看）；
   * - 面板收起/不可见（含窗口最小化、隐藏）：不请求展开面板、不切换会话、不抢
   *   焦点，改用该会话 agent 自有后台 tab（零 bounds 保活）承接动作；用户主动
   *   打开面板时可从标签栏点开后台页观测。
   * - backgroundMode='reuse'（远程观测等旁路）：只复用已有后台页，不静默建页。
   */
  private builtinSessionPage(
    sessionId: string,
    ref: PageRef,
    backgroundMode: BuiltinBackgroundMode,
    carryUrl?: string,
  ): Promise<Page> {
    if (!ref.creating) {
      ref.creating = (async () => {
        const host = this.host;
        if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
        const root = this.sessionInfo?.(sessionId)?.root ?? "";
        if (host.agentViewReady(sessionId))
          return this.ensureBuiltinVisiblePage(sessionId, ref, root);
        return this.ensureBuiltinBackgroundPage(
          sessionId,
          ref,
          root,
          backgroundMode,
          carryUrl,
        );
      })().finally(() => {
        ref.creating = undefined;
      });
    }
    return ref.creating;
  }

  /** 面板可见路径：确保该会话的活动（用户正在看的）tab 就位后接入。 */
  private async ensureBuiltinVisiblePage(
    sessionId: string,
    ref: PageRef,
    root: string,
  ): Promise<Page> {
    const host = this.host;
    if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
    const ensured = await withTimeout(
      host.ensureAgentTab(sessionId, root),
      BUILTIN_TAB_ENSURE_TIMEOUT_MS,
      "内置浏览器标签页接入超时（ensureAgentTab 未在预算内返回）",
    );
    if (!ensured) throw new Error("内置浏览器没有可用标签页（建组失败）");
    const page = await this.syncBuiltinPage(sessionId, ref, ensured.targetId);
    if (page) return page;
    throw new Error("内置浏览器标签页接入超时（CDP 桥未暴露该目标）");
  }

  /**
   * 面板不可见路径：复用/新建 agent 后台 tab（零 bounds 保活，不打断用户）。
   * create = 工具执行，可静默建页；reuse = 观测旁路，只跟随已有后台页。
   * carryUrl = 面板中途收起时的原可见页 URL：新后台页仍是空白时带过去续跑。
   */
  private async ensureBuiltinBackgroundPage(
    sessionId: string,
    ref: PageRef,
    root: string,
    mode: BuiltinBackgroundMode,
    carryUrl?: string,
  ): Promise<Page> {
    const host = this.host;
    if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
    const agentTabs = host
      .agentListTabs(sessionId)
      .filter((t) => t.owner === "agent");
    const existing =
      agentTabs.find((t) => t.active) ?? agentTabs[agentTabs.length - 1];
    let page: Page | undefined;
    let reused = false;
    if (existing) {
      page = await this.syncBuiltinPage(sessionId, ref, existing.targetId);
      if (page) reused = true;
      else if (mode === "reuse")
        throw new Error("内置浏览器后台页面接入超时（CDP 桥未暴露该目标）");
    } else if (mode === "reuse") {
      throw new Error("内置浏览器面板未展开，且该会话没有后台页面可观测");
    }
    if (!page) {
      const created = await withTimeout(
        host.agentNewTab(sessionId, root),
        BUILTIN_TAB_ENSURE_TIMEOUT_MS,
        "内置浏览器后台标签页创建超时（agentNewTab 未在预算内返回）",
      );
      if (!created)
        throw new Error(
          "内置浏览器后台标签页创建失败（标签页数量已达上限或页面初始化失败）",
        );
      page = await this.syncBuiltinPage(sessionId, ref, created.targetId);
      if (!page)
        throw new Error("内置浏览器后台标签页接入超时（CDP 桥未暴露该目标）");
    }
    this.applyBuiltinBackgroundViewport(sessionId, ref, page);
    await this.carryBuiltinBackgroundUrl(sessionId, ref, page, carryUrl);
    log.info("browser", "builtin background page ready", { sessionId, reused });
    return page;
  }

  /** 后台 agent 页判定：内置模式下动作页是 agent tab 且当前不在可视活动位
   *  （WCV 0×0 时 rAF 不跑）——Playwright 的 stability 行动性检查会挂住；选择器
   *  点击/悬停需切 force 直投；uid 路径本就走 DOM click，不受影响。 */
  private isBackgroundAgentPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): boolean {
    const host = this.host;
    if (!isBuiltinHost(host)) return false;
    const meta = ref.builtinPageMeta.get(page);
    if (!meta || meta.owner !== "agent") return false;
    const live = host
      .agentListTabs(sessionId)
      .find((t) => t.targetId === meta.targetId);
    return !live?.active;
  }

  /** 后台 agent 页虚拟视口：0×0 WCV 下给页面正常布局视口（响应式/懒加载/元素
   *  点击都依赖它），不可见属性不变；meta 缺失时静默跳过。 */
  private applyBuiltinBackgroundViewport(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): void {
    const host = this.host;
    if (!isBuiltinHost(host)) return;
    const meta = ref.builtinPageMeta.get(page);
    if (!meta) return;
    host.agentSetBackgroundViewport(
      sessionId,
      meta.tabId,
      BUDGET.viewport.width,
      BUDGET.viewport.height,
    );
  }

  /** 面板中途收起的后台交接：仅当后台页仍是空白页时把原 URL 带过去续跑；
   *  失败只记摘要（不带 URL）不阻塞，后台页本身仍可用。 */
  private async carryBuiltinBackgroundUrl(
    sessionId: string,
    ref: PageRef,
    page: Page,
    carryUrl: string | undefined,
  ): Promise<void> {
    if (!carryUrl || !/^https?:\/\//i.test(carryUrl)) return;
    const current = page.url();
    if (current && current !== "about:blank") return;
    try {
      await this.gotoResolvingLostLifecycle(page, carryUrl, TOOL_TIMEOUT_MS);
      await this.settleDomQuiet(page);
      await this.refreshPageInfo(ref, page);
    } catch {
      log.warn("browser", "builtin background handoff navigation failed", {
        sessionId,
      });
    }
  }

  /** 同步桥目标到 builtin 多页桶，并返回目标 Page（找不到时可 mount zero-bounds 降级后重试一次）。 */
  private async syncBuiltinPage(
    sessionId: string,
    ref: PageRef,
    targetId: string,
  ): Promise<Page | undefined> {
    const host = this.host;
    if (!isBuiltinHost(host)) return undefined;
    await this.syncBuiltinPages(sessionId, ref);
    const byId = new Map(
      [...ref.builtinPageMeta.entries()].map(([p, m]) => [m.targetId, p]),
    );
    const existing = byId.get(targetId);
    if (existing && !existing.isClosed()) {
      if (!ref.page || ref.page.isClosed())
        this.setBuiltinActionPage(sessionId, ref, existing);
      return existing;
    }
    const deadline = Date.now() + APP_ATTACH_WAIT_MS;
    for (;;) {
      let page = await this.findBuiltinPage(targetId);
      if (!page) {
        const target = host
          .agentListTabs(sessionId)
          .find((t) => t.targetId === targetId);
        if (target) {
          host.agentMountZeroBounds(sessionId, target.tabId);
          await sleep(APP_ATTACH_POLL_MS);
          page = await this.findBuiltinPage(targetId);
        }
      }
      if (page) {
        this.adoptBuiltinPage(sessionId, ref, page, targetId);
        if (!ref.page || ref.page.isClosed())
          this.setBuiltinActionPage(sessionId, ref, page);
        return page;
      }
      if (Date.now() > deadline) return undefined;
      await sleep(APP_ATTACH_POLL_MS);
    }
  }

  /** 把桥当前暴露的本会话目标全量纳入 builtin 多页桶（幂等；复用 appPages 换页清表范式）。 */
  private async syncBuiltinPages(
    sessionId: string,
    ref: PageRef,
  ): Promise<void> {
    const host = this.host;
    if (!isBuiltinHost(host)) return;
    for (const target of host.agentListTabs(sessionId)) {
      const existing = [...ref.builtinPageMeta.entries()].find(
        ([, m]) => m.targetId === target.targetId,
      )?.[0];
      let page =
        existing && !existing.isClosed()
          ? existing
          : await this.findBuiltinPage(target.targetId);
      if (!page) {
        host.agentMountZeroBounds(sessionId, target.tabId);
        await sleep(APP_ATTACH_POLL_MS);
        page = await this.findBuiltinPage(target.targetId);
      }
      if (page)
        this.adoptBuiltinPage(sessionId, ref, page, target.targetId, target);
    }
  }

  /** 单页入 builtin 多页桶：挂 close/crash 监听 + 记录桥元数据（owner/tabId/targetId）。 */
  private adoptBuiltinPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    targetId: string,
    target?: BuiltinPageMeta,
  ): void {
    if (this.pages.get(sessionId) !== ref || page.isClosed()) return;
    const meta = target ?? this.builtinMetaForTarget(sessionId, targetId);
    if (!meta) return;
    if (ref.appPages.has(page)) {
      ref.builtinPageMeta.set(page, { ...meta });
      return;
    }
    ref.appPages.add(page);
    ref.builtinPageMeta.set(page, { ...meta });
    if (!ref.origin || ref.origin !== "builtin") ref.origin = "builtin";
    page.on("close", () => this.onPageGone(sessionId, ref, page));
    page.on("crash", () => this.onPageGone(sessionId, ref, page));
  }

  private builtinMetaForTarget(
    sessionId: string,
    targetId: string,
  ): BuiltinPageMeta | undefined {
    const host = this.host;
    if (!isBuiltinHost(host)) return undefined;
    const t = host
      .agentListTabs(sessionId)
      .find((x) => x.targetId === targetId);
    return t
      ? {
          targetId: t.targetId,
          tabId: t.tabId,
          owner: t.owner,
          active: t.active,
          url: t.url,
          title: t.title,
        }
      : undefined;
  }

  /** 清 builtin 动作页绑定与页级缓存（不关任何 tab；换页/转后台页共用）。 */
  private clearBuiltinActionBinding(ref: PageRef): void {
    void this.dropPageCdp(ref);
    ref.page = undefined;
    ref.origin = "builtin";
    ref.ownsPage = false;
    ref.screenshot = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
    ref.pageUrl = undefined;
    ref.pageTitle = undefined;
  }

  /** 切换 builtin 动作目标页：只换 ref.page + 清 uid/domInfo/快照缓存，绝不切用户可视 tab。 */
  private setBuiltinActionPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): void {
    this.clearBuiltinActionBinding(ref);
    ref.page = page;
    ref.pageUrl = page.url();
    void this.refreshPageInfo(ref, page);
  }
  /** 在 playwright 默认上下文中找桥 targetId 对应的 Page（逐页 Target.getTargetInfo
   *  比对；已被其他会话桶认领的页跳过 —— 一个 tab 同一时刻只服务一个会话）。
   *  每个候选的 newCDPSession/send/detach 都带预算：目标页尚未初始化完时这些
   *  Playwright 调用可能不返回，不能把 builtinSessionPage 的外层轮询一起拖死。
   *  新目标通常出现在 context 页面列表末尾，倒序扫描能先命中刚接入的 tab。 */
  private async findBuiltinPage(targetId: string): Promise<Page | undefined> {
    const claimed = new Set<Page>();
    for (const r of this.pages.values()) if (r.page) claimed.add(r.page);
    for (const p of [...this.context().pages()].reverse()) {
      if (p.isClosed() || claimed.has(p)) continue;
      let cdp: CDPSession | undefined;
      try {
        cdp = await withTimeout(
          this.context().newCDPSession(p),
          BUILTIN_CDP_PROBE_TIMEOUT_MS,
          "CDP attach 超时（候选页面未在预算内就绪）",
        );
        const info = (await withTimeout(
          cdp.send("Target.getTargetInfo"),
          BUILTIN_CDP_PROBE_TIMEOUT_MS,
          "Target.getTargetInfo 超时（候选页面未在预算内就绪）",
        )) as { targetInfo?: { targetId?: string } };
        // targetId 命中只说明「Playwright 知道这个 Page」；CRPage 初始化失败时
        // Page 会带着 dummy frame 出现在 context 里，后续 goto 直接报
        // Frame has been detached。补一次无害 JS 探测，确认 frame 真能执行。
        if (
          info.targetInfo?.targetId === targetId &&
          (await this.isPageOperational(p))
        )
          return p;
      } catch {
        /* 页面正在关闭/桥目标切换的竞态：跳过该候选 */
      } finally {
        if (cdp) {
          await withTimeout(
            cdp.detach(),
            BUILTIN_CDP_DETACH_TIMEOUT_MS,
            "CDP detach 超时",
          ).catch(() => undefined);
        }
      }
    }
    return undefined;
  }

  /** 页面可用性探测：CRPage 初始化失败时 frame 是 dummy，evaluate 不会返回。
   *  带同候选同预算，防止坏页把整个工具链带进「已找到页面但无法操作」的次生挂起。 */
  private async isPageOperational(page: Page): Promise<boolean> {
    try {
      return (
        (await withTimeout(
          page.evaluate("true"),
          BUILTIN_CDP_PROBE_TIMEOUT_MS,
          "页面可用性探测超时",
        )) === true
      );
    } catch {
      return false;
    }
  }

  /** app 页入桶（attach 全量入桶与 context 'page' 事件自动入桶共用）：挂
   *  close/crash 出桶监听。桶已回收/已非 app 接管（断开/回收竞态）、重复页、
   *  已关页一律忽略；入桶不挪动活动页指针。 */
  private adoptAppPage(sessionId: string, ref: PageRef, page: Page): boolean {
    if (this.pages.get(sessionId) !== ref || ref.origin !== "app") return false;
    if (page.isClosed() || ref.appPages.has(page)) return false;
    ref.appPages.add(page);
    page.on("close", () => this.onPageGone(sessionId, ref, page));
    page.on("crash", () => this.onPageGone(sessionId, ref, page));
    return true;
  }

  /** app 桶活动页落位：清出已关页，活动页缺失/已关时指针落到桶内剩余活页。
   *  换页即清 uid 注册表与快照底稿 —— uid 回指（clickByUid/fillByUid）走当前
   *  活动页的 CDP 会话 resolveNode，只有对活动页产生快照时分配的 uid 才有效；
   *  多页并存时各页 backendNodeId 空间独立，换页不清表会跨页误解析。
   *  返回落位后的活动页；桶空返回 undefined（调用侧整桶重置/惰性回落）。 */
  private repointAppPage(sessionId: string, ref: PageRef): Page | undefined {
    for (const p of [...ref.appPages]) {
      if (!p.isClosed()) continue;
      ref.appPages.delete(p);
      ref.builtinPageMeta.delete(p);
    }
    if (ref.page && !ref.page.isClosed() && ref.appPages.has(ref.page))
      return ref.page;
    const next = [...ref.appPages].find((p) => !p.isClosed());
    if (!next) return undefined;
    void this.dropPageCdp(ref);
    ref.page = next;
    ref.screenshot = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
    ref.pageUrl = next.url();
    ref.pageTitle = undefined;
    void this.refreshPageInfo(ref, next).then(() => {
      if (
        this.pages.get(sessionId) === ref &&
        ref.page === next &&
        this.focusSessionId === sessionId
      )
        this.pushState();
    });
    return next;
  }

  /** 标签页关闭/崩溃事件：受管桶整桶重置（不影响其他会话）；app 多页桶只把
   *  该页清出桶，活动页被关时落位剩余页，桶空才整桶重置（语义同单页：下次
   *  调用回落受管标签页）。焦点桶变动时推送面板。 */
  private onPageGone(sessionId: string, ref: PageRef, page: Page): void {
    if (ref.origin === "app" || ref.origin === "builtin") {
      const wasActive = ref.page === page;
      if (!ref.appPages.delete(page)) return; // 不在桶内：桶已回收/竞态已清，旧事件忽略
      ref.builtinPageMeta.delete(page);
      if (this.repointAppPage(sessionId, ref)) {
        log.info(
          "browser",
          "cdp app page closed/crashed, removed from bucket",
          { sessionId, active: wasActive },
        );
        if (
          this.pages.get(sessionId) === ref &&
          this.focusSessionId === sessionId
        )
          this.pushState();
        return;
      }
      // 桶空：落入下面整桶重置
    } else if (ref.page !== page) {
      return; // 桶已换页/已回收（releaseSession），旧事件不处理
    }
    this.resetRef(ref);
    log.info("browser", "session tab closed/crashed, bucket reset", {
      sessionId,
    });
    if (this.pages.get(sessionId) === ref && this.focusSessionId === sessionId)
      this.pushState();
  }

  /**
   * 会话串行锁（promise 链）：同会话执行段整串排队，跨会话各有链条并发放行。
   * 只包执行段 —— 审批等待在锁外（A 等审批时 B 的同会话调用不被饿死）。
   * 链尾吞错保链条不断、自愈清理（无排队的会话不留残留条目）。
   */
  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(sessionId, tail);
    void tail.then(() => {
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    });
    return run;
  }

  private context(): BrowserContext {
    if (!this.pwBrowser) throw new Error("CDP 未连接");
    const ctx = this.pwBrowser.contexts()[0];
    if (!ctx) throw new Error("受管 Chrome 无可用上下文");
    return ctx;
  }

  // ------------------------------------------------------------ CDP 应用接管（computer launch cdp:true 委托）

  /**
   * computer use launch cdp:true 的 CDP 接管委托（index.ts 装配区接线）：
   * connectOverCDP 连到目标 Electron 应用的调试端口，把 default context 的
   * 全部 page 注册进请求会话的页面桶（origin='app'：首个 page 保持「主 page」
   * 活动页语义，其余窗口同桶；应用后续新开窗口/popup 经 context 'page' 事件
   * 自动入桶）——此后该会话的 browser 工具
   * （snapshot/find/click/fill/evaluate_script/take_screenshot 等）
   * 直接作用于应用窗口，复用现有按页分发逻辑。
   *
   * 信任边界：本方法不校验调用者 —— port 只来自用户会话里显式的 launch
   * cdp:true 动作（ComputerService 选空闲端口并给目标进程追加
   * --remote-debugging-port 启动），且只连 127.0.0.1 loopback，不接受任意地址。
   * 幂等：同端口已接管且连接健在时直接 ok（不重复建连、不动页面桶）。
   */
  async attachCdpApp(req: AttachCdpRequest): Promise<AttachCdpResult> {
    if (!req.sessionId) return { ok: false, error: "缺少 sessionId" };
    if (!this.settings.get().browserUse.enabled) {
      return {
        ok: false,
        error:
          "browser use 未开启（settings.browserUse=false）：CDP 接管依赖 browser 工具集，请在设置中打开后重试",
      };
    }
    const existing = this.cdpApps.get(req.port);
    if (existing && existing.browser.isConnected()) return { ok: true };
    if (existing) {
      existing.offPage(); // 断线残留：旧 context 'page' 监听随摘，重接走下面全新建立
      this.cdpApps.delete(req.port);
    }
    // 同端口并发 attach 共享同一次连接建立（computer 侧重试/重复触发去重）。
    const inflight = this.attachingCdp.get(req.port);
    if (inflight) return inflight;
    const task = this.doAttachCdpApp(req).finally(() =>
      this.attachingCdp.delete(req.port),
    );
    this.attachingCdp.set(req.port, task);
    return task;
  }

  private async doAttachCdpApp(
    req: AttachCdpRequest,
  ): Promise<AttachCdpResult> {
    let appBrowser: Browser;
    try {
      appBrowser = await chromium.connectOverCDP(
        `http://127.0.0.1:${req.port}`,
      );
    } catch (err) {
      // computer 侧 launch cdp 轮询期每次尝试都会走到这里（500ms×10s），逐次记 warn
      // 会把单次失败放大成 ~20 条告警；降为 debug，汇总 warn 由 computer 侧记。
      log.debug("browser", "cdp app attach failed: connect over CDP", {
        port: req.port,
        label: req.label,
        sessionId: req.sessionId,
      });
      return {
        ok: false,
        error: `CDP 连接失败（127.0.0.1:${req.port}）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    // default context 的全部 page 都纳入接管：首个 page 保持「主 page」（活动页）
    // 语义，多窗口应用的其余 page 同桶同 origin='app'；窗口未就绪（应用仍在
    // 加载）时轮询重试，上限 ~5s。
    const deadline = Date.now() + this.appAttachWaitMs;
    let ctx = appBrowser.contexts()[0];
    let bucketPages = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
    while (!bucketPages.length && Date.now() < deadline) {
      await sleep(APP_ATTACH_POLL_MS);
      ctx = appBrowser.contexts()[0];
      bucketPages = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
    }
    if (!ctx || !bucketPages.length) {
      await appBrowser.close().catch(() => undefined);
      // 同上：轮询期逐次触发，降为 debug 防日志放大。
      log.debug("browser", "cdp app attach failed: no page within wait budget", {
        port: req.port,
        label: req.label,
        sessionId: req.sessionId,
      });
      return { ok: false, error: "未找到可接管页面" };
    }

    const ref = this.refFor(req.sessionId);
    // 与在途的受管标签页创建串行化，避免桶内页面被晚到的 newPage 覆写。
    if (ref.creating) await ref.creating.catch(() => undefined);
    await this.dropPageCdp(ref);
    const main = bucketPages[0]!;
    ref.page = main;
    ref.origin = "app";
    ref.appLabel = req.label;
    ref.pageUrl = main.url();
    ref.pageTitle = (await main.title().catch(() => "")) || req.label;
    // 注意：不 setViewportSize —— 应用窗口尺寸归用户/应用自己管。
    for (const p of bucketPages) this.adoptAppPage(req.sessionId, ref, p);
    // 应用后续新开窗口/popup 自动入桶（同 origin='app'，同会话，不抢活动页）；
    // 断开/回收时经 CdpAppRef.offPage 摘除，防监听泄漏。
    const onCtxPage = (p: Page) => {
      if (this.adoptAppPage(req.sessionId, ref, p)) {
        log.info("browser", "cdp app new page adopted", {
          port: req.port,
          label: req.label,
          sessionId: req.sessionId,
        });
      }
    };
    ctx.on("page", onCtxPage);
    appBrowser.on("disconnected", () => this.onCdpAppGone(req.port));
    this.cdpApps.set(req.port, {
      browser: appBrowser,
      sessionId: req.sessionId,
      port: req.port,
      label: req.label,
      pid: req.pid,
      offPage: () => ctx.off("page", onCtxPage),
    });
    this.focusSessionId = req.sessionId;
    log.info("browser", "cdp app attached", {
      port: req.port,
      label: req.label,
      pid: req.pid,
      sessionId: req.sessionId,
      pages: bucketPages.length,
    });
    this.pushState();
    return { ok: true };
  }

  /** CDP 接管连接断开（目标应用退出/调试端口被关）：摘 context 'page' 监听、
   *  清连接与归属会话的 app 桶（桶内全部 app 页）、面板推送。清场模式比照
   *  onChromeGone，但只及该连接归属的会话桶 —— 受管 Chrome 与其他会话不受
   *  影响。releaseSession/stop 已清场时早退（幂等）。 */
  private onCdpAppGone(port: number): void {
    const appRef = this.cdpApps.get(port);
    if (!appRef) return;
    this.cdpApps.delete(port);
    appRef.offPage();
    const ref = this.pages.get(appRef.sessionId);
    if (ref && ref.origin === "app") this.resetRef(ref);
    log.warn("browser", "cdp app disconnected", {
      port,
      label: appRef.label,
      sessionId: appRef.sessionId,
    });
    this.pushState();
  }

  /** 受管 Chrome 断连/重连时的桶清场：只清受管页面桶 —— CDP 接管的 app 页面
   *  走独立连接，不受受管 Chrome 生命周期影响；焦点桶被清时焦点让位。 */
  private clearManagedBuckets(): void {
    const drops: Promise<void>[] = [];
    for (const [sid, ref] of this.pages) {
      if (ref.origin === "app") continue;
      drops.push(this.dropPageCdp(ref));
      this.pages.delete(sid);
    }
    void Promise.all(drops);
    if (
      this.focusSessionId !== undefined &&
      !this.pages.has(this.focusSessionId)
    )
      this.focusSessionId = undefined;
  }

  // ------------------------------------------------------------ MCP 注册面

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [
      {
        name: MCP_SERVER_NAME,
        command: process.execPath,
        args: [this.mcpScriptPath()],
        env: Object.entries(this.mcpEnv(sessionId)).map(([name, value]) => ({
          name,
          value,
        })),
      },
    ];
  }

  /** claude --mcp-config 配置文件路径：与用户 claudeMcpConfig 合并后按会话物化
   *  （per-session 文件：sessionId  env 随会话不同，共享文件会互相覆写）。 */
  claudeMcpConfigPath(sessionId: string): string {
    const ours = {
      [MCP_SERVER_NAME]: {
        command: process.execPath,
        args: [this.mcpScriptPath()],
        env: this.mcpEnv(sessionId),
      },
    };
    let merged: Record<string, unknown> = {};
    const userPath = this.settings.get().claudeMcpConfig;
    if (userPath && existsSync(userPath)) {
      try {
        const parsed = JSON.parse(readFileSync(userPath, "utf8")) as {
          mcpServers?: Record<string, unknown>;
        };
        merged = parsed.mcpServers ?? {};
      } catch (err) {
        log.warn(
          "browser",
          "用户 claudeMcpConfig 解析失败，仅注册受管浏览器 MCP",
          { userPath },
          err,
        );
      }
    }
    const file = join(this.mcpDir(), `claude-mcp-${sessionId}.json`);
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { ...merged, ...ours } }, null, 2),
      "utf8",
    );
    return file;
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值一律 smol-toml 序列化，见
   *  mcpProjection；spawn 走 argv 无 shell 转义）。 */
  codexConfigArgs(sessionId: string): string[] {
    return codexMcpOverrideArgs(MCP_SERVER_NAME, {
      command: process.execPath,
      args: [this.mcpScriptPath()],
      env: this.mcpEnv(sessionId),
    });
  }

  /** 未接线的引擎面（opencode 共享 server / antigravity / kimi-KAP）—— 降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info(
      "browser",
      "engine MCP surface not wired, browser tools degraded off for this engine",
      { engine },
    );
  }

  private mcpEnv(sessionId: string): Record<string, string> {
    return {
      ELECTRON_RUN_AS_NODE: "1",
      CYBERSLOTS_MCP_MANIFEST: this.manifestJson(),
      // 端口不烘进 spec：会话创建时 HTTP 出口可能尚未拉起。脚本每次调用
      // 现读 endpoint.json（ensureHttp 落盘），杜绝「spec 端口=0」竞态。
      CYBERSLOTS_MCP_PORTFILE: join(this.mcpDir(), "endpoint.json"),
      CYBERSLOTS_MCP_TOKEN: this.token,
      CYBERSLOTS_SESSION_ID: sessionId,
    };
  }

  /** 数据采集工具只在 builtin 模式注册；off 时 inspect 档工具从 MCP manifest 消失。 */
  private visibleTools(): BrowserToolDef[] {
    const bu = this.settings.get().browserUse;
    const dataTools = new Set([
      "get_console_errors",
      "get_network_errors",
      "get_console",
      "get_network",
      "get_storage",
    ]);
    let tools = BROWSER_TOOLS;
    if (bu.mode !== "builtin")
      tools = tools.filter((t) => !dataTools.has(t.name));
    if (bu.devtoolsReadPolicy === "off")
      tools = tools.filter((t) => t.tier !== "inspect");
    return tools;
  }

  private manifestJson(): string {
    return JSON.stringify(
      this.visibleTools().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    );
  }

  private mcpDir(): string {
    const dir = join(app.getPath("userData"), "browser-mcp");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private mcpScriptPath(): string {
    // spec 创建可能早于 ensure()（引擎会话建档即注册 MCP）——物化必须随取随做。
    this.materializeMcpScript();
    return join(this.mcpDir(), "server.mjs");
  }

  /** 会话创建时预热（managed + browserUseWarmStart 才生效）：在引擎
   *  spawn/握手的同时后台拉起受管 Chrome，首个浏览器工具免等 Chrome 启动。 */
  prewarm(): void {
    if (
      !this.settings.get().browserUse.enabled ||
      !this.settings.get().browserUse.warmStart
    )
      return;
    if ((this.settings.get().browserUse.mode ?? "managed") !== "managed")
      return;
    if (this.status === "running" || this.status === "starting") return;
    void this.ensure().catch((err) =>
      log.warn("browser", "prewarm chrome failed", {}, err),
    );
  }

  /** 预热 MCP 出口（app 启动时调用，flag 开才生效）：只拉 HTTP 监听 +
   *  物化脚本，不碰 Chrome —— 保证引擎侧 tools/call 时 endpoint.json 已存在，
   *  Chrome 仍由首个工具调用懒启动。 */
  async warmEndpoint(): Promise<void> {
    if (!this.settings.get().browserUse.enabled) return;
    this.materializeMcpScript();
    await this.ensureHttp();
    log.info("browser", "mcp endpoint warmed", { httpPort: this.httpPort });
  }

  /** 物化 MCP server 脚本（内容比对后幂等覆写，版本升级自动刷新）。 */
  private materializeMcpScript(): void {
    const file = join(this.mcpDir(), "server.mjs");
    const stale =
      !existsSync(file) || readFileSync(file, "utf8") !== MCP_SERVER_SCRIPT;
    if (stale) writeFileSync(file, MCP_SERVER_SCRIPT, "utf8");
  }

  // ------------------------------------------------------------ HTTP 出口

  /** loopback HTTP 出口：MCP 脚本 tools/call 的统一入口（Bearer token 鉴权）。 */
  private async ensureHttp(): Promise<void> {
    if (this.http) return;
    this.http = createServer((req, res) => {
      void (async () => {
        try {
          if (req.method === "GET" && req.url === "/health") {
            res
              .writeHead(200, { "content-type": "application/json" })
              .end('{"ok":true}');
            return;
          }
          if (req.method !== "POST" || req.url !== "/call") {
            res.writeHead(404).end();
            return;
          }
          if (req.headers.authorization !== `Bearer ${this.token}`) {
            res
              .writeHead(401, { "content-type": "application/json" })
              .end('{"error":"unauthorized"}');
            return;
          }
          const body = await readBody(req, CALL_BODY_MAX);
          const { sessionId, name, args } = JSON.parse(body) as {
            sessionId?: string;
            name?: string;
            args?: Record<string, unknown>;
          };
          if (!name) throw new Error("missing tool name");
          const result = await this.execute(sessionId ?? "", name, args ?? {});
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(result));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res
            .writeHead(500, { "content-type": "application/json" })
            .end(JSON.stringify({ error: msg }));
        }
      })();
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once("error", reject);
      this.http!.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.http.address();
    this.httpPort = typeof address === "object" && address ? address.port : 0;
    // 端点落盘：MCP 脚本每次调用现读（spec 创建早于 HTTP 拉起的竞态解）。
    writeFileSync(
      join(this.mcpDir(), "endpoint.json"),
      JSON.stringify({ port: this.httpPort }),
      "utf8",
    );
  }

  // ------------------------------------------------------------ 工具执行（出口统一钩子）

  /**
   * 所有动作执行的必经路径（MCP 转发 / 未来面板直调都走这里）：
   * 分级闸口 → 审批（如需要，不持锁）→ 执行段（会话串行锁内 playwright 执行）
   * → 摘要审计 + 历史 + 状态推送。
   */
  async execute(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const def = toolDef(name);
    if (!def) return textResult(`未知工具：${name}`, true);
    if (!this.settings.get().browserUse.enabled)
      return textResult("browser use 未开启", true);
    const browserUse = this.settings.get().browserUse;
    // 能力级开关：off = inspect 档工具不可见，也不接受直调（引擎不该知道该能力）。
    if (def.tier === "inspect" && browserUse.devtoolsReadPolicy === "off")
      return textResult(`未知工具：${name}`, true);

    // 参数预校验（Chrome 启动前）：参数非法直接拒绝，避免 agent 探测性调用
    // （如空 URL 的 navigate_page）拉起空白 Chrome 后无后续动作。
    const argError = validateArgs(def, args);
    if (argError) return textResult(argError, true);

    const startedAt = Date.now();
    const summary = summarizeArgs(name, args);
    let ok = false;
    let error: string | undefined;
    let actingGeneration: number | undefined;
    try {
      // 双保险：状态漏同步时（exit 钩子之外的路径）当场发现 CDP 断连就清场重拉。
      if (this.status === "running" && !this.pwBrowser?.isConnected())
        this.onChromeGone();
      if (this.status !== "running") await this.ensure();
      if (this.status !== "running") {
        error = `受管浏览器未就绪：${this.error ?? this.status}`;
        return textResult(error, true);
      }
      actingGeneration = this.beginActing(sessionId);

      const sessInfo = this.sessionInfo?.(sessionId);
      const autoMode = isAutoApproveMode(
        sessInfo?.permissionMode,
        sessInfo?.planMode,
      );
      const gate = decideGate(
        def,
        args,
        browserUse.navWhitelist,
        sessInfo?.permissionMode,
        sessInfo?.planMode,
      );
      if (gate.decision === "approve") {
        // inspect 记忆键按当前动作目标页 host 归域（host 精确匹配，不做子域通配）。
        const contextHost =
          def.tier === "inspect"
            ? await this.inspectContextHost(sessionId)
            : undefined;
        // 数据采集域名白名单：命中站点的 get_network / get_storage 免审批
        //（含 includeBody / values 深读档 = 用户预授权，优先于逐次审批底线；
        //  password/支付敏感探测只针对 fill/fill_form，与 inspect 工具不相交）。
        const devtoolsBypass =
          isDevtoolsWhitelisted(
            def,
            contextHost ?? "",
            browserUse.devtoolsWhitelist ?? [],
          );
        const memKey = grantKey(sessionId, def, args, contextHost);
        const remembered = !!memKey && this.grants.has(memKey);
        const forcedApproval =
          def.name === "get_storage" && args.values === true;
        // 敏感目标（password/支付字段）与 localStorage values 是安全底线：
        // 不吃记忆与免审批档，仍逐次审批。get_network(includeBody) 不吃直通档
        // 但吃「本会话允许」记忆与数据采集白名单（均为用户主动授权）。
        // 数据采集白名单例外：命中站点的深读档（values/includeBody）视作用户
        // 预授权，优先于逐次审批底线（settings 页文案与工具描述同口径）。
        const networkBody = def.name === "get_network" && args.includeBody === true;
        if (
          (devtoolsBypass ||
            (!forcedApproval && ((autoMode && !networkBody) || remembered))) &&
          !(await this.probeActionSensitive(sessionId, def, args))
        ) {
          if (autoMode || devtoolsBypass) {
            log.info("browser", "免审批直通：跳过审批直接执行", {
              tool: def.name,
              tier: def.tier,
              mode: sessInfo?.permissionMode,
              devtoolsBypass,
              sessionId,
            });
          } else {
            log.debug("browser", "session 记忆命中：跳过审批直接执行", {
              tool: def.name,
              memKey,
            });
          }
        } else {
          const approved = await this.requestApproval(
            sessionId,
            def,
            args,
            summary,
            gate.reason,
            memKey,
          );
          if (!approved) {
            error = "用户拒绝或审批超时";
            return textResult(`动作被拒绝：${summary}`, true);
          }
        }
      } else if (
        def.tier === "write" &&
        autoMode
      ) {
        // decideGate 已按 auto/yolo 放行 write；但 password/支付目标仍要拉回审批。
        if (await this.probeActionSensitive(sessionId, def, args)) {
          const approved = await this.requestApproval(
            sessionId,
            def,
            args,
            summary,
            "敏感字段（password/支付）必须逐次审批",
            grantKey(sessionId, def, args),
          );
          if (!approved) {
            error = "用户拒绝或审批超时";
            return textResult(`动作被拒绝：${summary}`, true);
          }
        }
      } // 执行段持会话串行锁：同会话整串排队、跨会话并发；审批等待在锁外。
      const result = await this.withLock(sessionId, async () => {
        if (sessionId) this.focusSessionId = sessionId;
        return this.run(sessionId, def, args);
      });
      ok = !result.isError;
      if (!ok)
        error =
          result.content[0]?.type === "text"
            ? result.content[0].text
            : "执行失败";
      return result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      // 断连分级：浏览器进程没了（用户手关 Chrome 等）→ 全部会话桶失效；
      // 单标签页关闭/崩溃 → 只清该会话桶，下次调用惰性重建。
      if (/closed|disconnected|crash/i.test(error)) {
        if (!this.pwBrowser?.isConnected()) {
          this.pwBrowser = undefined;
          this.clearManagedBuckets();
        } else {
          const ref = this.pages.get(sessionId);
          if (ref) this.resetRef(ref);
        }
      }
      return textResult(`执行失败：${error}`, true);
    } finally {
      if (actingGeneration !== undefined)
        this.endActing(sessionId, actingGeneration);
      this.recordAction(
        def,
        summary,
        Date.now() - startedAt,
        ok,
        error,
        sessionId,
      );
    }
  }

  /** playwright 执行体 —— 每个分支只做动作 + 返回预算内回执，页面正文仅经
   *  snapshot（压缩可访问性树）有限下发。页面/uid/快照全走该会话的桶。 */
  private async run(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    // select_page 是「换活动页」而非「在活动页上动作」：在取页前分流，
    // 避免先 sessionPage 创建/认领一个页面再立刻换掉。
    if (def.name === "select_page") return this.runSelectPage(sessionId, args);
    if (isBuiltinHost(this.host) && this.settings.get().browserUse.agentTabs) {
      if (def.name === "new_page")
        return this.runBuiltinNewPage(
          sessionId,
          this.refFor(sessionId),
          args,
          TOOL_TIMEOUT_MS,
        );
      if (def.name === "close_page")
        return this.runBuiltinClosePage(
          sessionId,
          this.refFor(sessionId),
          args,
        );
      if (def.name === "list_pages")
        return this.runBuiltinListPages(sessionId, this.refFor(sessionId));
    }
    const ref = this.refFor(sessionId);
    const page = await this.sessionPage(sessionId, ref);
    const timeout = TOOL_TIMEOUT_MS;
    switch (def.name) {
      case "navigate_page": {
        const url = String(args.url ?? "");
        if (!/^https?:\/\//i.test(url))
          return textResult(
            "仅允许 http(s) 导航（file:/javascript: 等被禁止）",
            true,
          );
        await this.gotoResolvingLostLifecycle(page, url, timeout);
        // load 等待后补一次有上限 DOM 静默：消除「导航完立刻 snapshot 拿到中间态」。
        await this.settleDomQuiet(page);
        await this.refreshPageInfo(ref, page);
        return textResult(
          truncate(
            `已导航到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "snapshot": {
        const text = await this.snapshotResilient(sessionId, ref, page, args);
        return textResult(text);
      }
      case "extract_content": {
        const selector =
          typeof args.selector === "string" && args.selector.trim()
            ? args.selector.trim()
            : "";
        const maxChars = clampChars(args.maxChars, BUDGET.extractMaxChars);
        try {
          const text = await page.evaluate(
            `([selector]) => {
              const root = selector ? document.querySelector(selector) : document.body;
              if (!root) return null;
              const clone = root.cloneNode(true);
              for (const el of clone.querySelectorAll('script,style,noscript,svg,path')) el.remove();
              // 注意：这是 TS 模板串注入的脚本源码，\\r/\\n 必须双写——单写会被 TS 编译成
              // 字面 CR/LF 落进正则/字符串字面量（行终止符），整段脚本 SyntaxError
              // 「Invalid regular expression: missing /」（extract_content 全量必现）。
              return (clone.innerText || clone.textContent || '').replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim();
            }`,
            [selector],
          );
          if (typeof text !== "string")
            return textResult("extract_content：未找到目标内容", true);
          if (!text) return textResult("extract_content：目标区域没有可见文本");
          // 大载荷落盘：远超预算时完整内容写文件，结果只回头部摘录+路径；
          // 写文件失败回落既有截断兜底。
          const spilled = this.spillPayloadResult(
            sessionId,
            "extract_content",
            text,
            Math.min(maxChars, BUDGET.payloadHeadMaxChars),
          );
          if (spilled) return textResult(spilled);
          return textResult(truncate(text, maxChars));
        } catch (err) {
          return textResult(
            `extract_content 失败：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
      }

      case "find": {
        const query = String(args.query ?? "");
        if (!query) return textResult("find 需要 query 参数", true);
        if (!ref.lastSnapshotText)
          return textResult("尚无快照可搜索：请先调用 snapshot", true);
        let found;
        try {
          found = searchSnapshot(ref.lastSnapshotText, query, {
            regex: args.regex === true,
            maxChars: BUDGET.findResultMaxChars,
          });
        } catch (err) {
          return textResult(
            `正则非法：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        if (!found.matches)
          return textResult("最近快照中无匹配行（可先重新 snapshot 再试）");
        return textResult(found.text);
      }
      case "click": {
        const uid = typeof args.uid === "number" ? args.uid : undefined;
        const selector = String(args.selector ?? "");
        if (uid === undefined && !selector)
          return textResult("click 需要 uid 或 selector 参数", true);
        const tabsBefore =
          ref.origin === "app"
            ? new Set<Page>()
            : new Set(this.context().pages());
        if (uid !== undefined) {
          const err = await this.clickByUid(ref, page, uid);
          if (err) return textResult(err, true);
        } else {
          await page.click(selector, {
            timeout: 10_000,
            force: this.isBackgroundAgentPage(sessionId, ref, page),
          });
        }
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base =
          (uid !== undefined ? `已点击 uid=${uid}` : `已点击 ${selector}`) +
          this.followNewTab(sessionId, ref, tabsBefore);
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }
      case "fill": {
        const uid = typeof args.uid === "number" ? args.uid : undefined;
        const selector = String(args.selector ?? "");
        const value = String(args.value ?? "");
        if (uid === undefined && !selector)
          return textResult("fill 需要 uid 或 selector 参数", true);
        if (uid !== undefined) {
          const err = await this.fillByUid(ref, page, uid, value);
          if (err) return textResult(err, true);
        } else {
          const err = await this.fillBySelector(page, selector, value);
          if (err) return textResult(err, true);
        }
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base = `已输入 ${uid !== undefined ? `uid=${uid}` : selector}（${value.length} 字符）`;
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }
      case "fill_form": {
        const fields = Array.isArray(args.fields)
          ? (args.fields as Array<Record<string, unknown>>)
          : [];
        if (!fields.length)
          return textResult("fill_form 需要非空 fields 数组", true);
        let filled = 0;
        const failures: string[] = [];
        for (const field of fields) {
          const value = String(field?.value ?? "");
          const uid = typeof field?.uid === "number" ? field.uid : undefined;
          const selector =
            typeof field?.selector === "string" ? field.selector : "";
          if (uid !== undefined) {
            const err = await this.fillByUid(ref, page, uid, value);
            if (err) {
              failures.push(err);
              continue;
            }
          } else if (selector) {
            try {
              const err = await this.fillBySelector(page, selector, value);
              if (err) {
                failures.push(err);
                continue;
              }
            } catch (err) {
              failures.push(
                `${selector}：${err instanceof Error ? err.message : String(err)}`,
              );
              continue;
            }
          } else {
            failures.push("字段缺少 uid/selector");
            continue;
          }
          filled++;
        }
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base =
          `已批量填写 ${filled}/${fields.length} 个字段` +
          (failures.length
            ? `；失败 ${failures.length} 个（首个：${truncate(failures[0] ?? "", 120)}）`
            : "");
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
          filled === 0,
        );
      }
      case "scroll_page": {
        const amount = typeof args.amount === "number" ? args.amount : 600;
        const dx =
          args.direction === "left"
            ? -amount
            : args.direction === "right"
              ? amount
              : 0;
        const dy =
          args.direction === "up"
            ? -amount
            : args.direction === "down" || !args.direction
              ? amount
              : 0;
        await page.mouse.wheel(dx, dy);
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base = `已滚动 ${String(args.direction ?? "down")} ${amount}px`;
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }
      case "go_back": {
        try {
          await page.goBack({ waitUntil: "domcontentloaded", timeout });
        } catch (err) {
          return textResult(
            `后退失败（可能没有历史）：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        await this.refreshPageInfo(ref, page);
        return textResult(
          truncate(
            `已后退到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "go_forward": {
        try {
          await page.goForward({ waitUntil: "domcontentloaded", timeout });
        } catch (err) {
          return textResult(
            `前进失败（可能没有历史）：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        await this.refreshPageInfo(ref, page);
        return textResult(
          truncate(
            `已前进到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "reload": {
        await page.reload({ waitUntil: "domcontentloaded", timeout });
        await this.settleDomQuiet(page);
        await this.refreshPageInfo(ref, page);
        return textResult(
          truncate(
            `已刷新 ${page.url()}（${ref.pageTitle ?? ""}）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "new_page": {
        if (isBuiltinHost(this.host)) {
          if (!this.settings.get().browserUse.agentTabs) {
            return textResult(
              "内置浏览器单页模式不支持 new_page：agent 复用本会话后台页（可在设置开启多页签能力）",
              true,
            );
          }
          return this.runBuiltinNewPage(sessionId, ref, args, timeout);
        }
        if (ref.creating) await ref.creating.catch(() => undefined);
        if (ref.page && !ref.page.isClosed() && ref.ownsPage)
          await ref.page.close().catch(() => undefined);
        const np = await this.context().newPage();
        if (this.host.mode !== "everyday")
          await np.setViewportSize(BUDGET.viewport).catch(() => undefined);
        this.bindRefPage(sessionId, ref, np, true);
        const url =
          typeof args.url === "string" && args.url.trim()
            ? args.url.trim()
            : "";
        if (url) {
          if (!/^https?:\/\//i.test(url)) {
            await np.close().catch(() => undefined);
            return textResult("new_page 的 url 仅允许 http(s)", true);
          }
          await np.goto(url, { waitUntil: "domcontentloaded", timeout });
          // 带 url 的新页：load 后补有上限 DOM 静默（空白页天然稳定，不白等）。
          await this.settleDomQuiet(np);
        }
        await this.refreshPageInfo(ref, np);
        return textResult(
          truncate(
            `已新建标签页（${np.url()}；请 list_pages 确认 index）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "close_page": {
        if (isBuiltinHost(this.host)) {
          if (!this.settings.get().browserUse.agentTabs) {
            return textResult(
              "内置浏览器单页模式不支持 close_page：后台页由回合结束统一回收",
              true,
            );
          }
          return this.runBuiltinClosePage(sessionId, ref, args);
        }
        const index = args.index;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0
        ) {
          return textResult(
            "close_page 需要非负整数 index 参数（来自 list_pages）",
            true,
          );
        }
        const candidates = this.context()
          .pages()
          .filter((p) => !p.isClosed());
        if (candidates.length <= 1)
          return textResult("最后一个标签页不能关闭", true);
        const targetPage = candidates[index];
        if (!targetPage)
          return textResult(
            `index=${index} 超出范围（当前 ${candidates.length} 个页面）`,
            true,
          );
        const title =
          (await targetPage.title().catch(() => "")) || targetPage.url();
        const wasActive = targetPage === page;
        await targetPage.close();
        if (wasActive) {
          this.resetRef(ref);
        } else {
          // 关后台页（典型如 popup 关闭联动 opener DOM 变化）：对活动页做有上限静默。
          // wasActive 时桶已 reset、无页可等，跳过。
          await this.settleDomQuiet(page);
        }
        return textResult(
          truncate(
            `已关闭标签页 index=${index}（${title}）`,
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "wait_for": {
        const timeoutMs = clampWaitMs(args.timeoutMs);
        try {
          if (typeof args.selector === "string" && args.selector) {
            await page.waitForSelector(args.selector, {
              state: "visible",
              timeout: timeoutMs,
            });
            return textResult(
              `已等到选择器可见：${truncate(args.selector, BUDGET.confirmMaxChars)}`,
            );
          }
          const text = String(args.text ?? "");
          // tsconfig.node 无 DOM lib：evaluate/waitForFunction 的页面侧函数走字符串。
          await page.waitForFunction(
            "(t) => document.body && document.body.innerText.includes(t)",
            text,
            { timeout: timeoutMs },
          );
          return textResult(`已等到页面出现文本（${text.length} 字符）`);
        } catch (err) {
          return textResult(
            `等待超时/失败：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
      }
      case "click_at": {
        const tabsBefore =
          ref.origin === "app"
            ? new Set<Page>()
            : new Set(this.context().pages());
        const point = this.pointerCoords(ref, args);
        await page.mouse.click(point.x, point.y);
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base =
          `已点击坐标 (${args.x},${args.y})` +
          this.followNewTab(sessionId, ref, tabsBefore);
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }

      case "hover": {
        const uid = typeof args.uid === "number" ? args.uid : undefined;
        const selector =
          typeof args.selector === "string" && args.selector
            ? args.selector
            : undefined;
        if (uid !== undefined) {
          const rect = await this.rectByUid(ref, page, uid);
          if (!rect)
            return textResult(
              `uid=${uid} 元素已失效，请重新调用 snapshot`,
              true,
            );
          await page.mouse.move(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
        } else if (selector) {
          await page.hover(selector, {
          timeout: 10_000,
          force: this.isBackgroundAgentPage(sessionId, ref, page),
        });
        } else {
          const point = this.pointerCoords(ref, args);
          await page.mouse.move(point.x, point.y);
        }
        return textResult("已悬停");
      }
      case "upload_file": {
        const selector = String(args.selector ?? "");
        const path = String(args.path ?? "");
        if (!selector || !path)
          return textResult("upload_file 需要 selector 和 path 参数", true);
        await page.setInputFiles(selector, path, { timeout: 10_000 });
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base = `已上传文件（${path.length} 字符路径）到 ${selector}`;
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }

      case "press_key": {
        const keys = String(args.keys ?? "");
        if (!keys) return textResult("press_key 需要 keys 参数", true);
        await page.keyboard.press(keys);
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        return textResult(truncate(`已按键 ${keys}`, BUDGET.confirmMaxChars));
      }
      case "scroll_to_text": {
        const text = String(args.text ?? "");
        try {
          await page
            .getByText(text, { exact: false })
            .first()
            .scrollIntoViewIfNeeded({ timeout: 10_000 });
        } catch (err) {
          return textResult(
            `未找到文本：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const base = `已滚动到文本（${text.length} 字符）`;
        return textResult(
          await this.maybeAppendSnapshot(ref, page, base, args),
        );
      }

      case "take_screenshot": {
        const data = await this.captureJpeg(ref, page);
        if (!data) return textResult("截图超出预算上限，已丢弃", true);
        ref.screenshot = `data:image/jpeg;base64,${data}`;
        ref.screenshotAt = Date.now();
        const sc = ref.shotScale;
        const note = sc
          ? `[screenshot] 截图像素 ${sc.shotW}x${sc.shotH}，页面 CSS 视口 ${sc.cssW}x${sc.cssH}。click_at/hover 的 x/y 默认按本图坐标（自动换算为 CSS 坐标）；若使用 CSS 视口坐标请传 space:"css"。`
          : "[screenshot] 已捕获当前页面视口";
        return {
          content: [
            { type: "image", data, mimeType: "image/jpeg" },
            { type: "text", text: note },
          ],
        };
      }
      case "evaluate_script": {
        const script = String(args.script ?? "");
        // 硬预算：page.evaluate 没有协议层超时（也不吃 default timeout）——脚本里
        // await 一个永不 settle 的 promise（页内轮询条件永不成立等）会让本次执行
        // 永不返回；而会话串行锁是纯 promise 链（withLock 无放弃机制），后续全部
        // 工具跟着排队挂死（2026-08-21 jira 会话实测：evaluate 未回 → navigate
        // 排队 126s 被用户打断）。超时按失败收口、锁链放行；被放弃的求值留在页面
        // 侧自生自灭（CDP 并发，不阻塞后续命令）——withTimeout 的既定用途。
        const value: unknown = await withTimeout(
          page.evaluate(script),
          TOOL_TIMEOUT_MS,
          `脚本执行超时（${TOOL_TIMEOUT_MS / 1000}s 未返回；脚本内可能有永不 resolve 的 await/轮询）`,
        );
        await this.waitAfterAction(
          ref,
          page,
          sessionId,
          args.includeSnapshot === true,
        );
        const text =
          typeof value === "string" ? value : JSON.stringify(value ?? null);
        return textResult(
          await this.maybeAppendSnapshot(
            ref,
            page,
            truncate(text, BUDGET.evalResultMaxChars),
            args,
          ),
        );
      }
      case "list_pages": {
        if (isBuiltinHost(this.host)) {
          if (this.settings.get().browserUse.agentTabs)
            return this.runBuiltinListPages(sessionId, ref);
          // 关闭多页签 flag：恢复单活动 tab 语义。
          const list: Array<Record<string, unknown>> = [
            {
              index: 0,
              url: page.url(),
              title: await page.title().catch(() => ""),
              active: true,
              owned: false,
              origin: "builtin",
            },
          ];
          return textResult(JSON.stringify(list, null, 2));
        }
        // 内置浏览器模式：只列本会话的活动 tab（别的会话的 tab 不归本 agent 动，
        // 也不在工具面暴露 —— 与「只动活动 tab」的控制范围一致）。
        if (isBuiltinHost(this.host)) {
          const list: Array<Record<string, unknown>> = [
            {
              index: 0,
              url: page.url(),
              title: await page.title().catch(() => ""),
              active: true,
              owned: false,
              origin: "builtin",
            },
          ];
          return textResult(JSON.stringify(list, null, 2));
        }
        const pages = this.context().pages();
        const titles = await Promise.all(
          pages.map((p) => p.title().catch(() => "")),
        );
        const list: Array<Record<string, unknown>> = pages.map((p, i) => ({
          index: i,
          url: p.url(),
          title: titles[i] ?? "",
          active: p === page,
          owned: p === page && ref.ownsPage,
          origin: "browser",
        }));
        // 本会话 CDP 接管的桌面应用页面一并列出（桶内全部 page，不止活动页）：
        // origin 'app' 标注桌面应用（区别于受管浏览器标签页），label 为应用名；
        // active 标出当前选定页。
        if (ref.origin === "app" || ref.origin === "builtin") {
          for (const p of [...ref.appPages]) {
            if (p.isClosed()) continue;
            list.push({
              index: list.length,
              url: p.url(),
              title: await p.title().catch(() => ""),
              active: p === page,
              origin: "app",
              label: ref.appLabel ?? "",
            });
          }
        }
        return textResult(JSON.stringify(list, null, 2));
      }
      case "get_console_errors":
        return this.runGetConsoleErrors(sessionId, ref, page);
      case "get_network_errors":
        return this.runGetNetworkErrors(sessionId, ref, page);
      case "get_console":
        return this.runGetConsole(sessionId, ref, page, args);
      case "get_network":
        return this.runGetNetwork(sessionId, ref, page, args);
      case "get_storage":
        return this.runGetStorage(sessionId, ref, page, args);
      default:
        return textResult(`未实现的工具：${def.name}`, true);
    }
  }

  /** select_page：把某会话的活动页切换到 list_pages 给出的既有标签（接续用户
   *  半截任务）。切换后该页标记为「接管页」—— releaseSession 只摘监听绝不关闭；
   *  会话此前自己新建的标签页会被关掉（属本会话资源）。 */
  private async runSelectPage(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const index = args.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      return textResult(
        "select_page 需要非负整数 index 参数（来自 list_pages）",
        true,
      );
    }
    const ref = this.refFor(sessionId);
    if (ref.origin === "app")
      return textResult("桌面应用接管会话不支持切换页面", true);
    if (isBuiltinHost(this.host)) {
      if (!this.settings.get().browserUse.agentTabs) {
        return textResult(
          "内置浏览器单页模式不支持 select_page：工具固定操作本会话后台页",
          true,
        );
      }
      return this.runBuiltinSelectPage(sessionId, ref, index);
    }
    if (ref.creating) await ref.creating.catch(() => undefined);

    const candidates = this.context()
      .pages()
      .filter((p) => !p.isClosed());
    const target = candidates[index];
    if (!target)
      return textResult(
        `index=${index} 超出范围（当前 ${candidates.length} 个页面）`,
        true,
      );

    // 摘旧页监听；旧页若是本会话新建的标签则关掉（用户原有标签一律不碰）。
    ref.offPage?.();
    if (ref.page && !ref.page.isClosed() && ref.ownsPage)
      await ref.page.close().catch(() => undefined);

    const onGone = () => this.onPageGone(sessionId, ref, target);
    target.on("close", onGone);
    target.on("crash", onGone);
    ref.offPage = () => {
      target.off?.("close", onGone);
      target.off?.("crash", onGone);
    };
    void this.dropPageCdp(ref);
    ref.page = target;
    ref.origin = "browser";
    ref.ownsPage = false; // 用户原有标签：会话回收不关
    ref.screenshot = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
    // 切到的既有页可能仍在加载/渲染中：有上限 DOM 静默后再回执。
    await this.settleDomQuiet(target);
    await this.refreshPageInfo(ref, target);
    const title = (await target.title().catch(() => "")) || target.url();
    return textResult(
      truncate(
        `已切换到标签页 index=${index}（${title}）`,
        BUDGET.confirmMaxChars,
      ),
    );
  }

  // ------------------------------------------------------------ builtin 多页签

  private async runBuiltinNewPage(
    sessionId: string,
    ref: PageRef,
    args: Record<string, unknown>,
    timeout: number,
  ): Promise<ToolResult> {
    const host = this.host;
    if (!isBuiltinHost(host)) return textResult("宿主非内置浏览器模式", true);
    const root = this.sessionInfo?.(sessionId)?.root ?? "";
    const created = await withTimeout(
      host.agentNewTab(sessionId, root),
      BUILTIN_TAB_ENSURE_TIMEOUT_MS,
      "内置浏览器 agent tab 创建超时",
    );
    if (!created)
      return textResult(
        "内置浏览器 agent tab 创建失败（tab 上限或视图不可用）",
        true,
      );
    const page = await this.syncBuiltinPage(sessionId, ref, created.targetId);
    if (!page)
      return textResult("内置浏览器 agent tab 已创建但 CDP 桥未暴露目标", true);
    this.setBuiltinActionPage(sessionId, ref, page);
    this.applyBuiltinBackgroundViewport(sessionId, ref, page);
    const url =
      typeof args.url === "string" && args.url.trim() ? args.url.trim() : "";
    if (url) {
      if (!/^https?:\/\//i.test(url))
        return textResult("new_page 的 url 仅允许 http(s)", true);
      // 与 navigate_page 同用「导航就绪探针」：内置桥在跨域重定向链上会丢
      // Page.lifecycleEvent，raw page.goto 的 domcontentloaded 档位可能永远
      // 不满足（2026-08-23 sample-web 会话实测：web.nav did-finish-load 已触发、
      // goto 仍 30s 超时误报）。探针确认目标 host 新文档已 ready 即视为成功。
      await this.gotoResolvingLostLifecycle(page, url, timeout);
      await this.settleDomQuiet(page);
    }
    await this.refreshPageInfo(ref, page);
    return textResult(
      truncate(
        `已新建后台 agent 标签页（${page.url()}；请 list_pages 确认 index）`,
        BUDGET.confirmMaxChars,
      ),
    );
  }

  private async runBuiltinClosePage(
    sessionId: string,
    ref: PageRef,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const host = this.host;
    if (!isBuiltinHost(host)) return textResult("宿主非内置浏览器模式", true);
    const index = args.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      return textResult(
        "close_page 需要非负整数 index 参数（来自 list_pages）",
        true,
      );
    }
    const targets = await this.orderedBuiltinTargets(sessionId, ref);
    const target = targets[index];
    if (!target)
      return textResult(
        `index=${index} 超出范围（当前 ${targets.length} 个页面）`,
        true,
      );
    if (target.owner !== "agent") {
      return textResult(
        "close_page 仅允许关闭 agent 标签页；用户手动打开的标签页不能由 agent 关闭",
        true,
      );
    }
    const ok = await host.agentCloseTab(sessionId, target.tabId);
    if (!ok) return textResult(`关闭 agent 标签页失败：${target.tabId}`, true);
    // 关 tab 可能联动剩余页（opener 关系等）：活动页仍在则做有上限静默。
    const cur = ref.page;
    if (cur && !cur.isClosed()) await this.settleDomQuiet(cur);
    return textResult(
      truncate(
        `已关闭 agent 标签页 index=${index}（${target.title || target.url}）`,
        BUDGET.confirmMaxChars,
      ),
    );
  }

  private async runBuiltinSelectPage(
    sessionId: string,
    ref: PageRef,
    index: number,
  ): Promise<ToolResult> {
    const targets = await this.orderedBuiltinTargets(sessionId, ref);
    const target = targets[index];
    if (!target)
      return textResult(
        `index=${index} 超出范围（当前 ${targets.length} 个页面）`,
        true,
      );
    const page = await this.syncBuiltinPage(sessionId, ref, target.targetId);
    if (!page)
      return textResult(
        "目标内置浏览器标签页尚未就绪（CDP 桥未暴露目标）",
        true,
      );
    // 只切 CDP 动作目标页；用户可视活动 tab 不变。
    this.setBuiltinActionPage(sessionId, ref, page);
    // 切到的既有页可能仍在加载/渲染中：有上限 DOM 静默后再回执。
    await this.settleDomQuiet(page);
    const title = (await page.title().catch(() => "")) || page.url();
    return textResult(
      truncate(
        `已切换动作目标到内置浏览器标签页 index=${index}（${title}）`,
        BUDGET.confirmMaxChars,
      ),
    );
  }

  private async runBuiltinListPages(
    sessionId: string,
    ref: PageRef,
  ): Promise<ToolResult> {
    const current = ref.page;
    const targets = await this.orderedBuiltinTargets(sessionId, ref);
    const list = await Promise.all(
      targets.map(async (t, i) => {
        const p = await this.syncBuiltinPage(sessionId, ref, t.targetId);
        return {
          index: i,
          tabId: t.tabId,
          url: p?.url() ?? t.url,
          title: (await p?.title().catch(() => "")) || t.title,
          active: p === current,
          visible: t.active,
          owner: t.owner,
          origin: "builtin",
        };
      }),
    );
    return textResult(JSON.stringify(list, null, 2));
  }

  /** list_pages/close_page/select_page 的稳定顺序：agent tabs（创建序）在前 + 当前用户活动 tab 收尾。 */
  private async orderedBuiltinTargets(
    sessionId: string,
    ref: PageRef,
  ): Promise<BuiltinPageMeta[]> {
    const host = this.host;
    if (!isBuiltinHost(host)) return [];
    await this.syncBuiltinPages(sessionId, ref);
    const raw = host.agentListTabs(sessionId);
    const agents = raw.filter((t) => t.owner === "agent");
    const user = raw.filter((t) => t.owner === "user");
    return [...agents, ...user].map((t) => ({
      targetId: t.targetId,
      tabId: t.tabId,
      owner: t.owner,
      active: t.active,
      url: t.url,
      title: t.title,
    }));
  }

  // ------------------------------------------------------------ 数据采集工具（只读出口接入既有采集缓冲）

  private builtinWebBrowser(): WebBrowserService | undefined {
    if (!isBuiltinHost(this.host) || !this.webBrowser) return undefined;
    return this.webBrowser;
  }

  private async builtinTabIdForPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): Promise<string | undefined> {
    const cached = ref.builtinPageMeta.get(page);
    if (cached) return cached.tabId;
    const targetId = await this.builtinTargetIdForPage(ref, page);
    if (!targetId) return undefined;
    return this.builtinMetaForTarget(sessionId, targetId)?.tabId;
  }

  private async builtinTargetIdForPage(
    ref: PageRef,
    page: Page,
  ): Promise<string | undefined> {
    for (const [p, meta] of ref.builtinPageMeta) {
      if (p === page) return meta.targetId;
    }
    try {
      const cdp = await this.getPageCdp(ref, page);
      const info = (await cdp.send("Target.getTargetInfo")) as {
        targetInfo?: { targetId?: string };
      };
      return info.targetInfo?.targetId;
    } catch {
      return undefined;
    }
  }

  private async inspectContextHost(sessionId: string): Promise<string> {
    try {
      const ref = this.refFor(sessionId);
      const page = await this.sessionPage(sessionId, ref);
      const url = new URL(page.url());
      return url.hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  private async runGetConsoleErrors(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): Promise<ToolResult> {
    const wb = this.builtinWebBrowser();
    const tabId = wb
      ? await this.builtinTabIdForPage(sessionId, ref, page)
      : undefined;
    if (!wb || !tabId)
      return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
    const snap = await wb
      .agentDebugSnapshot(sessionId, tabId)
      .catch(() => null);
    if (!snap) return textResult("目标标签页采集缓冲不可用", true);
    const entries = snap.consoleErrors
      .slice(-20)
      .map((e) => redactErrorEntry(e));
    return textResult(
      JSON.stringify(
        {
          url: stripUrlSensitive(snap.url),
          title: snap.title,
          count: entries.length,
          entries,
        },
        null,
        2,
      ),
    );
  }

  private async runGetNetworkErrors(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): Promise<ToolResult> {
    const wb = this.builtinWebBrowser();
    const tabId = wb
      ? await this.builtinTabIdForPage(sessionId, ref, page)
      : undefined;
    if (!wb || !tabId)
      return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
    const snap = await wb
      .agentDebugSnapshot(sessionId, tabId)
      .catch(() => null);
    if (!snap) return textResult("目标标签页采集缓冲不可用", true);
    const entries = snap.netErrors.slice(-20).map((e) => redactErrorEntry(e));
    return textResult(
      JSON.stringify(
        {
          url: stripUrlSensitive(snap.url),
          title: snap.title,
          count: entries.length,
          entries,
        },
        null,
        2,
      ),
    );
  }

  private async runGetConsole(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const wb = this.builtinWebBrowser();
    const tabId = wb
      ? await this.builtinTabIdForPage(sessionId, ref, page)
      : undefined;
    if (!wb || !tabId)
      return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
    const limit = clampInt(
      args.limit,
      BUDGET.devtoolsMaxLimit,
      BUDGET.devtoolsDefaultLimit,
    );
    const snap = await wb
      .agentDebugSnapshot(sessionId, tabId)
      .catch(() => null);
    if (!snap) return textResult("目标标签页采集缓冲不可用", true);
    const entries = snap.console.slice(-limit).map((e) => ({
      id: e.id,
      level: e.level,
      text: redactTextUrls(e.text, "full"),
      source:
        typeof e.source === "string" ? redactUrlForTool(e.source) : undefined,
      ts: e.ts,
    }));
    log.info("browser", "console buffer exported", {
      sessionId,
      origin: hostOf(snap.url),
      count: entries.length,
    });
    const full = JSON.stringify(
      {
        url: redactUrlForTool(snap.url),
        title: snap.title,
        count: entries.length,
        entries,
      },
      null,
      2,
    );
    // 大载荷落盘；写文件失败/未超阈值 → 原样返回（既有行为兜底）。
    return textResult(
      this.spillPayloadResult(
        sessionId,
        "get_console",
        full,
        BUDGET.payloadHeadMaxChars,
      ) ?? full,
    );
  }

  private async runGetNetwork(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const wb = this.builtinWebBrowser();
    const tabId = wb
      ? await this.builtinTabIdForPage(sessionId, ref, page)
      : undefined;
    if (!wb || !tabId)
      return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
    const limit = clampInt(args.limit, 100, BUDGET.devtoolsDefaultLimit);
    const includeBody = args.includeBody === true;
    const snap = await wb
      .agentDebugSnapshot(sessionId, tabId)
      .catch(() => null);
    if (!snap) return textResult("目标标签页采集缓冲不可用", true);
    const entries = [];
    for (const e of snap.network.slice(-limit)) {
      const entry: Record<string, unknown> = {
        id: e.id,
        method: e.method,
        url: redactUrlForTool(e.url),
        type: e.type,
        status: e.status,
        error: e.error,
        reqHeaders: redactHeaders(e.reqHeaders),
        resHeaders: redactHeaders(e.resHeaders),
        postData: redactPostDataLike(e.postData),
        bodyTruncated: e.bodyTruncated,
        ts: e.ts,
      };
      if (includeBody) {
        const body = await wb
          .agentNetworkBody(sessionId, tabId, e.id)
          .catch(() => null);
        if (!body) {
          entry.bodyUnavailable =
            "request 已滑出 network 缓冲窗口或已被 Chromium 缓存淘汰，无法现取 body";
        } else {
          const text = body.base64Encoded
            ? Buffer.from(body.body, "base64").toString("utf8")
            : body.body;
          entry.body = truncate(text, BUDGET.networkBodyMaxChars);
          entry.bodyTruncated = text.length > BUDGET.networkBodyMaxChars;
        }
      }
      entries.push(entry);
    }
    log.info("browser", "network buffer exported", {
      sessionId,
      origin: hostOf(snap.url),
      count: entries.length,
      includeBody,
    });
    const full = JSON.stringify(
      {
        url: redactUrlForTool(snap.url),
        title: snap.title,
        count: entries.length,
        entries,
      },
      null,
      2,
    );
    // 大载荷落盘；写文件失败/未超阈值 → 原样返回（既有行为兜底）。
    return textResult(
      this.spillPayloadResult(
        sessionId,
        "get_network",
        full,
        BUDGET.payloadHeadMaxChars,
      ) ?? full,
    );
  }

  private async runGetStorage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const wb = this.builtinWebBrowser();
    const tabId = wb
      ? await this.builtinTabIdForPage(sessionId, ref, page)
      : undefined;
    if (!wb || !tabId)
      return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
    const values = args.values === true;
    const keys = Array.isArray(args.keys)
      ? (args.keys as unknown[])
          .filter((k): k is string => typeof k === "string" && !!k.trim())
          .map((k) => k.trim())
      : undefined;
    const snap = await wb
      .agentStorageSnapshot(sessionId, tabId, values, keys)
      .catch(() => null);
    if (!snap)
      return textResult(
        "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）",
        true,
      );
    const entries = snap.entries.map(([key, value, chars]) => ({
      key,
      chars,
      ...(values ? { value } : {}),
    }));
    log.info("browser", "localStorage exported", {
      sessionId,
      origin: snap.origin,
      count: entries.length,
      values,
      keys: keys?.length ?? 0,
    });
    return textResult(
      JSON.stringify(
        { origin: snap.origin, count: entries.length, values, entries },
        null,
        2,
      ),
    );
  }

  // ------------------------------------------------------------ 大载荷落盘

  /** 大载荷落盘判定：输出超 BUDGET.payloadSpillMinChars 时完整内容写文件，
   *  返回「头部摘录 + 文件路径 + 总字符数 + 分页提示」；未超阈值或写文件失败
   *  返回 undefined，由调用方走既有出口（截断/原样）兜底。 */
  private spillPayloadResult(
    sessionId: string,
    tool: string,
    text: string,
    headMaxChars: number,
  ): string | undefined {
    if (text.length <= BUDGET.payloadSpillMinChars) return undefined;
    const file = this.spillPayload(sessionId, tool, text);
    if (!file) return undefined;
    const head = text.slice(0, headMaxChars);
    return (
      `${head}\n\n[已落盘] 完整内容共 ${text.length} 字符（本结果只含开头 ${head.length} 字符摘录），已写入文件：\n${file}\n` +
      `请用文件读取工具按行/偏移分页查看该文件；不要重复调用本工具取全量。`
    );
  }

  /** 完整载荷写 userData/browser-payloads/<sessionId>/<tool>-<时间戳>.txt；
   *  成功返回绝对路径，失败返回 undefined。只记路径/字符数摘要，payload 正文
   *  绝不入日志（scope browser 红线）。 */
  private spillPayload(
    sessionId: string,
    tool: string,
    text: string,
  ): string | undefined {
    try {
      const dir = join(
        app.getPath("userData"),
        "browser-payloads",
        sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon",
      );
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = join(dir, `${tool}-${stamp}-${randomBytes(2).toString("hex")}.txt`);
      writeFileSync(file, text, "utf8");
      this.prunePayloadDir(dir);
      log.info("browser", "payload spilled to file", {
        sessionId,
        tool,
        chars: text.length,
        file,
      });
      return file;
    } catch (err) {
      log.warn("browser", "payload 落盘失败，调用方回落既有出口", {
        sessionId,
        tool,
        chars: text.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** 落盘目录只保留最近 PAYLOAD_KEEP_PER_SESSION 份（mtime 淘汰最旧，防无限堆积；
   *  best-effort，失败不影响主流程）。 */
  private prunePayloadDir(dir: string): void {
    try {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".txt"))
        .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const old of files.slice(PAYLOAD_KEEP_PER_SESSION))
        rmSync(join(dir, old.f), { force: true });
    } catch {
      /* best-effort 清理，不阻塞 */
    }
  }

  /** 把页面绑定为会话活动页（new_page 等新建/切换路径共用）：摘旧监听、失效
   *  旧 CDP 会话与 uid/敏感缓存；不负责关闭旧页（调用方按 ownsPage 决定）。 */
  private bindRefPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    ownsPage: boolean,
  ): void {
    ref.offPage?.();
    void this.dropPageCdp(ref);
    const onGone = () => this.onPageGone(sessionId, ref, page);
    page.on("close", onGone);
    page.on("crash", onGone);
    ref.offPage = () => {
      page.off?.("close", onGone);
      page.off?.("crash", onGone);
    };
    ref.page = page;
    ref.origin = "browser";
    ref.ownsPage = ownsPage;
    ref.screenshot = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
  }

  /** 点击后检测 target=_blank / window.open 产生的新标签并自动切换（managed
   *  mode 下新页归本服务，release 时关闭；everyday 下只接管不关闭）。 */
  private followNewTab(
    sessionId: string,
    ref: PageRef,
    before: Set<Page>,
  ): string {
    if (ref.origin === "app" || isBuiltinHost(this.host)) return "";
    const fresh = this.context()
      .pages()
      .find((p) => !p.isClosed() && !before.has(p));
    if (!fresh) return "";
    this.bindRefPage(sessionId, ref, fresh, this.host.mode === "managed");
    void this.refreshPageInfo(ref, fresh);
    log.info("browser", "new tab auto-followed after click", {
      sessionId,
      url: fresh.url(),
    });
    return `；检测到新标签页并已切换（${truncate(fresh.url(), 80)}）`;
  }

  /** 页面坐标归一：默认把「最近截图像素坐标」换算回 CSS 视口；space='css' 原样。 */
  private pointerCoords(
    ref: PageRef,
    args: Record<string, unknown>,
  ): { x: number; y: number } {
    const x = numArg(args.x, 0);
    const y = numArg(args.y, 0);
    if (args.space === "css" || !ref.shotScale) return { x, y };
    const sc = ref.shotScale;
    return { x: (x * sc.cssW) / sc.shotW, y: (y * sc.cssH) / sc.shotH };
  }

  private async rectByUid(
    ref: PageRef,
    page: Page,
    uid: number,
  ): Promise<
    { x: number; y: number; width: number; height: number } | undefined
  > {
    const cdp = await this.getPageCdp(ref, page);
    let objectId: string | undefined;
    try {
      objectId = await this.resolveUidObject(ref, cdp, uid);
      const res = (await cdp.send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(){
          this.scrollIntoView({block:'center',inline:'center'});
          const r = this.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }`,
      })) as {
        result?: {
          value?: { x?: number; y?: number; width?: number; height?: number };
        };
      };
      const v = res.result?.value;
      if (v && typeof v.x === "number" && typeof v.y === "number") {
        return { x: v.x, y: v.y, width: v.width ?? 0, height: v.height ?? 0 };
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      if (objectId)
        await cdp
          .send("Runtime.releaseObject", { objectId })
          .catch(() => undefined);
    }
  }

  // ------------------------------------------------------------ 写后等待策略

  /**
   * 写动作后的统一等待。明确禁用 networkidle（长连接/轮询页面永不收敛）。
   * - 导航窗口恒有（80ms 内触发导航则等 domcontentloaded，封顶 10s）；
   * - 之后一律跑 DOM 静默 settle：settle=true（回执附快照）用完整 1.2s 预算，
   *   settle=false（默认）封顶 600ms —— 消除「动作后立刻 snapshot 拿到中间态」，
   *   等待失败/超时静默不阻塞回执。
   */
  private async waitAfterAction(
    ref: PageRef,
    page: Page,
    sessionId: string,
    settle: boolean,
  ): Promise<void> {
    try {
      const nav = page
        .waitForNavigation({
          waitUntil: "domcontentloaded",
          timeout: NAV_LOAD_CAP_MS,
        })
        .then(() => true)
        .catch(() => false);
      const triggered = await Promise.race([
        nav,
        sleep(NAV_WATCH_MS).then(() => false as const),
      ]);
      if (triggered) await nav;
    } catch {
      /* 页面在动作中关闭等，不阻塞回执 */
    }
    await this.settleDomQuiet(page, settle ? DOM_QUIET_CAP_MS : SETTLE_QUIET_CAP_MS);
    if (!settle) {
      this.refreshPageInfoAsync(ref, page, sessionId);
      return;
    }
    await this.refreshPageInfo(ref, page);
  }

  /** 有上限 DOM 静默稳定等待（自带 load 等待的写动作复用：navigate/reload/
   *  new_page/select_page 等）：MutationObserver 静默 80ms 即返回，capMs 封顶；
   *  evaluate 失败/超时一律静默吞掉，绝不阻塞动作回执。 */
  private async settleDomQuiet(page: Page, capMs = SETTLE_QUIET_CAP_MS): Promise<void> {
    try {
      await Promise.race([page.evaluate(DOM_QUIET_SCRIPT), sleep(capMs)]);
    } catch {
      /* 导航中途 evaluate 失败等，不阻塞回执 */
    }
  }

  // ------------------------------------------------------------ snapshot / uid 回指

  /**
   * CDP 采集 + 压缩渲染：Accessibility.getFullAXTree 拿可访问性树，
   * DOM.getDocument{pierce:true} + Page.getFrameTree 折算每个 backendNodeId
   * 的 loaderId（uid 键 `${loaderId}_${backendNodeId}`，跨快照稳定）与
   * password 标记（value 一律剥离）。uid 分配走全量遍历 + prune，渲染再按
   * depth/target/interestingOnly 裁剪 —— 被裁掉的节点 uid 依旧稳定。
   * 注册表与快照底稿按会话分桶（ref），换页只重置本桶。app 多页桶内 uid
   * 空间绑定活动页：快照只针对活动页采集，活动页切换（被关后落位，见
   * repointAppPage）即清表 —— uid 回指始终走当前活动页的 CDP 会话，
   * 不会跨页误解析。
   */
  private async buildSnapshot(
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<string> {
    if (ref.snapPage !== page) {
      ref.uidRegistry.clear();
      ref.lastSnapshotText = undefined;
      ref.domInfo = undefined;
      ref.domInfoLoaders = undefined;
      ref.sensitiveUids.clear();
    }
    ref.snapPage = page;
    // page.context() 而非 this.context()：app 页面归属独立 CDP 连接的上下文，
    // 受管 Chrome 的 context 给不了它的 CDPSession。CDP 会话缓存复用，
    // 不再每轮快照都 newCDPSession + detach。
    const cdp = await this.getPageCdp(ref, page);
    // CDP 采集加硬预算：卡死（目标页无响应等）按失败收口，走 snapshot 降级链，
    // 不让会话串行锁后的调用排队挂死（withTimeout 既定用途：放弃的 CDP 请求
    // 留在会话侧自生自灭，不阻塞后续命令）。
    const [axRes, frameRes] = (await withTimeout(
      Promise.all([
        cdp.send("Accessibility.getFullAXTree"),
        cdp.send("Page.getFrameTree"),
      ]),
      SNAPSHOT_COLLECT_TIMEOUT_MS,
      "快照 CDP 采集超时（AX 树/FrameTree 10s 未返回）",
    )) as [{ nodes: AxNodeWire[] }, { frameTree: FrameTreeWire }];

    const loaderByFrame = collectFrameLoaders(frameRes.frameTree);
    const signature = loaderSignature(loaderByFrame);
    // DOM 信息缓存：loader 集未变时直接复用上一轮的 backendNodeId→loaderId/
    // password 映射，省掉大页面每轮 DOM.getDocument{pierce:true} 的全树遍历。
    // AX 树出现缓存里没有的 backendNodeId（SPA 动态插节点）时补采一次全量 DOM。
    const cacheHit =
      ref.domInfo !== undefined &&
      ref.domInfoLoaders === signature &&
      !axRes.nodes.some(
        (n) =>
          n.backendDOMNodeId !== undefined &&
          !ref.domInfo!.has(n.backendDOMNodeId),
      );
    let domInfo: Map<number, DomInfoEntry>;
    if (cacheHit) {
      domInfo = ref.domInfo!;
    } else {
      const docRes = (await withTimeout(
        cdp.send("DOM.getDocument", {
          depth: -1,
          pierce: true,
        }),
        SNAPSHOT_COLLECT_TIMEOUT_MS,
        "快照 CDP 采集超时（DOM.getDocument 10s 未返回）",
      )) as { root: DomNodeWire };
      domInfo = new Map<number, DomInfoEntry>();
      collectDomInfo(
        docRes.root,
        frameRes.frameTree.frame.loaderId,
        loaderByFrame,
        domInfo,
      );
      ref.domInfo = domInfo;
      ref.domInfoLoaders = signature;
    }

    const byId = new Map(axRes.nodes.map((n) => [n.nodeId, n]));
    const isChild = new Set<string>();
    for (const n of axRes.nodes)
      for (const c of n.childIds ?? []) isChild.add(c);
    const roots = axRes.nodes
      .filter((n) => !isChild.has(n.nodeId))
      .flatMap((n) => this.axToSnap(n, byId, domInfo));

    // uid 全量分配 + 清理消失节点（渲染裁剪不影响稳定性）；敏感 uid 集合同轮重建。
    const seen = new Set<string>();
    ref.sensitiveUids.clear();
    const assignAll = (nodes: SnapNode[]): void => {
      for (const n of nodes) {
        if (n.key) {
          seen.add(n.key);
          const uid = ref.uidRegistry.getOrAssign(n.key);
          if (n.sensitive) ref.sensitiveUids.add(uid);
        }
        assignAll(n.children);
      }
    };
    assignAll(roots);
    ref.uidRegistry.prune(seen);

    const rendered = renderSnapshot(roots, ref.uidRegistry, {
      depth: typeof args.depth === "number" ? args.depth : undefined,
      targetUid: typeof args.target === "number" ? args.target : undefined,
      interestingOnly: args.interestingOnly !== false,
      maxChars: BUDGET.snapshotMaxChars,
      valueMaxChars: BUDGET.snapshotValueMaxChars,
    });
    await this.refreshPageInfo(ref, page);
    const header = `# url: ${ref.pageUrl ?? page.url()}\n# title: ${ref.pageTitle ?? ""}`;
    const text = `${header}\n${rendered.text}`;
    ref.lastSnapshotText = text;
    return text;
  }

  /**
   * snapshot 降级链：CDP 采集失败/超时绝不抛硬错误让模型空转 ——
   * (a) 有最近一次成功快照（同页缓存，buildSnapshot 换页时已清）→ 标注 stale 返回；
   * (b) 无缓存 → 最便宜的 evaluate 拿 url/title/readyState 返回结构态文本并明确
   *     标注「快照不可用，这是降级状态」；探针也失败（页面关闭/导航中）→ 纯文本说明。
   */
  private async snapshotResilient(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<string> {
    try {
      return await this.buildSnapshot(ref, page, args);
    } catch (err) {
      const msg = truncate(err instanceof Error ? err.message : String(err), 120);
      log.warn("browser", "snapshot 采集失败，走降级链", {
        sessionId,
        stale: ref.lastSnapshotText !== undefined,
        error: msg,
      });
      // (a) 最近一次成功快照：uid 注册表同轮未动，回指大概率仍可用（失效时
      // click/fill 自带「重新 snapshot」引导，自愈）。
      if (ref.lastSnapshotText)
        return (
          `# page_info: 快照采集失败（${msg}）；以下为最近一次成功快照，可能已过期（stale），` +
          `uid 回指可能失效（操作失败时请稍后重试 snapshot）：\n${ref.lastSnapshotText}`
        );
      // (b) 最便宜结构态探针（probeNavigatedDocument 同款 1s 预算）。
      try {
        const st = (await withTimeout(
          page.evaluate(
            `(() => ({ url: location.href, title: document.title, readyState: document.readyState }))()`,
          ),
          BUILTIN_CDP_PROBE_TIMEOUT_MS,
          "降级探针超时",
        )) as { url?: unknown; title?: unknown; readyState?: unknown };
        return (
          `# page_info: 快照不可用（采集失败：${msg}），这是降级状态 —— 仅页面结构信息，无 uid 树：\n` +
          `# url: ${typeof st?.url === "string" ? st.url : page.url()}\n` +
          `# title: ${typeof st?.title === "string" ? st.title : ""}\n` +
          `# readyState: ${typeof st?.readyState === "string" ? st.readyState : "unknown"}\n` +
          `请稍后重试 snapshot，或用 take_screenshot 查看页面。`
        );
      } catch {
        return (
          `# page_info: 快照不可用（采集失败：${msg}），页面状态探针亦失败（页面可能已关闭或正在导航）。` +
          `请稍后重试 snapshot；持续失败可 navigate_page 重载页面。`
        );
      }
    }
  }

  /** AX 节点 → SnapNode（ignored 节点跳过、子节点提升；password value 剥离）。 */
  private axToSnap(
    node: AxNodeWire,
    byId: Map<string, AxNodeWire>,
    domInfo: Map<number, DomInfoEntry>,
  ): SnapNode[] {
    const children = (node.childIds ?? [])
      .map((id) => byId.get(id))
      .filter((c): c is AxNodeWire => !!c)
      .flatMap((c) => this.axToSnap(c, byId, domInfo));
    if (node.ignored) return children;

    const props: Record<string, unknown> = {};
    for (const p of node.properties ?? []) props[p.name] = p.value?.value;
    const backend = node.backendDOMNodeId;
    const info = backend !== undefined ? domInfo.get(backend) : undefined;
    const attrs: SnapNode["attrs"] = {};
    for (const [k, v] of Object.entries(props)) {
      if (!ATTR_WHITELIST.has(k)) continue;
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      )
        attrs[k] = v;
    }
    const rawValue = node.value?.value;
    const sensitive = isPasswordField(
      info?.password ? "password" : undefined,
      props.protected,
    );
    const value = sensitive
      ? undefined
      : rawValue === undefined || rawValue === null
        ? undefined
        : String(rawValue);
    return [
      {
        key:
          backend !== undefined && info?.loaderId
            ? `${info.loaderId}_${backend}`
            : undefined,
        role: axValueText(node.role),
        name: axValueText(node.name),
        value,
        sensitive,
        attrs,
        children,
      },
    ];
  }

  /** uid → DOM.resolveNode → objectId；失效时抛带「重新 snapshot」引导的错。 */
  private async resolveUidObject(
    ref: PageRef,
    cdp: CDPSession,
    uid: number,
  ): Promise<string> {
    const key = ref.uidRegistry.resolve(uid);
    if (!key)
      throw new Error(
        `uid=${uid} 不存在（尚未 snapshot 或已清理），请先调用 snapshot`,
      );
    const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
    const { object } = await cdp.send("DOM.resolveNode", { backendNodeId });
    if (!object?.objectId) throw new Error("no objectId");
    return object.objectId;
  }

  /** uid 点击（scrollIntoView + el.click()）；失效返回引导文案，成功返回 undefined。 */
  private async clickByUid(
    ref: PageRef,
    page: Page,
    uid: number,
  ): Promise<string | undefined> {
    const cdp = await this.getPageCdp(ref, page);
    let objectId: string | undefined;
    try {
      objectId = await this.resolveUidObject(ref, cdp, uid);
      await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration:
          'function(){this.scrollIntoView({block:"center",inline:"center"});this.click();}',
      });
      return undefined;
    } catch {
      return `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`;
    } finally {
      if (objectId)
        await cdp
          .send("Runtime.releaseObject", { objectId })
          .catch(() => undefined);
    }
  }

  /** uid 填值（原生 setter + input/change 事件，兼容受控组件）；语义同 clickByUid。 */
  private async fillByUid(
    ref: PageRef,
    page: Page,
    uid: number,
    value: string,
  ): Promise<string | undefined> {
    const cdp = await this.getPageCdp(ref, page);
    let objectId: string | undefined;
    try {
      objectId = await this.resolveUidObject(ref, cdp, uid);
      const res = (await cdp.send("Runtime.callFunctionOn", {
        objectId,
        arguments: [{ value }],
        functionDeclaration: `function(v){
          const el = this;
          el.scrollIntoView({block:'center',inline:'center'});
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          const type = el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
          const setTextLike = () => {
            if (tag === 'input' || tag === 'textarea') {
              el.focus();
              const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
              setter.call(el, v);
            } else if (el.isContentEditable) {
              el.focus();
              el.textContent = v;
            } else if ('value' in el) {
              el.value = v;
            }
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
          };
          if (tag === 'select') {
            const before = el.value;
            el.value = v;
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, before, after: el.value };
          }
          if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
            const checked = v === true || v === 'true' || v === 'checked' || v === '1' || v === 1;
            el.checked = !!checked;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, checked: el.checked };
          }
          if (tag === 'input' && type === 'file') {
            return { ok: false, reason: 'file input requires upload_file tool' };
          }
          setTextLike();
          return { ok: true };
        }`,
      })) as { result?: { value?: { ok?: boolean; reason?: string } } };
      if (res.result?.value?.ok === false) {
        return `uid=${uid} 填值失败：${res.result.value.reason ?? "不支持的控件"}`;
      }
      return undefined;
    } catch {
      return `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`;
    } finally {
      if (objectId)
        await cdp
          .send("Runtime.releaseObject", { objectId })
          .catch(() => undefined);
    }
  }

  /** selector 填值/勾选/下拉（fill 与 fill_form 共用）：支持 input/textarea/
   *  contenteditable、select、checkbox/radio；file input 给明确引导。 */
  private async fillBySelector(
    page: Page,
    selector: string,
    value: string,
  ): Promise<string | undefined> {
    try {
      const outcome = await page.$eval(
        selector,
        (el: any, v: string) => {
          const tag = el.tagName ? el.tagName.toLowerCase() : "";
          const type = el.getAttribute
            ? (el.getAttribute("type") || "").toLowerCase()
            : "";
          const setTextLike = () => {
            if (tag === "input" || tag === "textarea") {
              el.focus();
              el.value = v;
            } else if (el.isContentEditable) {
              el.focus();
              el.textContent = v;
            } else if ("value" in el) {
              el.value = v;
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          };
          if (tag === "select") {
            el.value = v;
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, applied: el.value === v };
          }
          if (tag === "input" && (type === "checkbox" || type === "radio")) {
            const checked = v === "true" || v === "checked" || v === "1";
            el.checked = checked;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, applied: el.checked === checked };
          }
          if (tag === "input" && type === "file") {
            return {
              ok: false,
              reason: "file input requires upload_file tool",
            };
          }
          setTextLike();
          return { ok: true };
        },
        value,
      );
      if (outcome && outcome.ok === false)
        return `${selector}：${String(outcome.reason ?? "不支持的控件")}`;
      return undefined;
    } catch (err) {
      return `${selector}：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** includeSnapshot=true 时在动作回执后附新快照（默认 false，不回灌）。 */
  private async maybeAppendSnapshot(
    ref: PageRef,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    if (args.includeSnapshot !== true) return base;
    try {
      return `${base}\n\n${await this.buildSnapshot(ref, page, {})}`;
    } catch {
      return base;
    }
  }

  // ------------------------------------------------------------ 审批通道

  /**
   * 写动作/白名单外导航的审批：复用 PermissionSheet 通道
   * （permission.request，origin:'browser'；requestId 前缀 `browser:` 供
   * SessionManager 路由回本类）。无会话上下文时写动作直接拒绝（fail closed）。
   * memKey 为「本会话允许」应答时写入记忆的键（见 policy.grantKey）。
   */
  private async requestApproval(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    summary: string,
    reason: string,
    memKey?: string,
  ): Promise<boolean> {
    if (!sessionId || !this.target || this.target.isDestroyed()) {
      log.warn(
        "browser",
        "write action denied: no session context for approval",
        { tool: def.name },
      );
      return false;
    }
    const preview = await this.buildPreview(def, args, summary, sessionId);
    const forcedApproval =
      def.name === "get_storage" && args.values === true;
    const approvalOptions: Array<{
      optionId: string;
      name: string;
      kind: "allow_once" | "allow_always" | "reject_once";
    }> = forcedApproval
      ? ([
          { optionId: "allow", name: L("本次允许", "Allow once"), kind: "allow_once" },
          { optionId: "reject", name: L("拒绝", "Reject"), kind: "reject_once" },
        ] as const)
      : ([
          { optionId: "allow", name: L("本次允许", "Allow once"), kind: "allow_once" },
          {
            optionId: "allow_session",
            name: def.name === "get_network" && args.includeBody === true
              ? L("本会话允许所有 network", "Allow all network for this session")
              : L("本会话允许该域", "Allow this domain for session"),
            kind: "allow_always",
          },
          { optionId: "reject", name: L("拒绝", "Reject"), kind: "reject_once" },
        ] as const);
    const requestId = `browser:${randomUUID()}`;
    const envelope: EngineEventEnvelope = {
      sessionId,
      ts: Date.now(),
      event: {
        type: "permission.request",
        turnId: 0,
        requestId,
        isQuestion: false,
        title: `[浏览器] ${summary}`,
        body: reason,
        options: approvalOptions,
        origin: "browser",
        browserAction: preview,
      },
    };
    this.target.send(IPC.engineEvent, envelope);
    // 远程旁路：与渲染层直发同时发生（不改 16ms 合批时序）。
    this.actionTap?.(envelope);
    log.info("browser", "approval requested", {
      requestId,
      sessionId,
      tool: def.name,
      tier: def.tier,
    });
    const grantOnAllow =
      def.tier === "inspect" &&
      !forcedApproval &&
      this.settings.get().browserUse.devtoolsReadPolicy === "session";

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.emitResolved(sessionId, requestId, undefined);
        log.warn("browser", "approval timed out", {
          requestId,
          tool: def.name,
        });
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);
      this.pending.set(requestId, {
        sessionId,
        resolve,
        timer,
        memKey,
        grantOnAllow,
      });
    });
  }
  /** SessionManager 应答路由的落点（requestId 前缀 `browser:` 已被拦截判定）。
   *  'allow'/'allow_session' 判通过；'allow_session' 额外把本动作写入「本会话
   *  允许」记忆（有 memKey 可归键时）。 */
  answerPermission(requestId: string, optionId?: string): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    this.emitResolved(p.sessionId, requestId, optionId);
    log.info("browser", "approval answered", {
      requestId,
      optionId: optionId ?? "(cancelled)",
    });
    if (
      (optionId === "allow_session" ||
        (p.grantOnAllow === true && optionId === "allow")) &&
      p.memKey
    ) {
      this.grants.add(p.memKey);
      log.info("browser", "本会话允许已写入记忆", { memKey: p.memKey });
    }
    p.resolve(optionId === "allow" || optionId === "allow_session");
  }

  /** 解锁审批卡（超时/关停路径；用户应答路径渲染层已做乐观锁定，此事件兜底）。 */
  private emitResolved(
    sessionId: string,
    requestId: string,
    optionId: string | undefined,
  ): void {
    if (this.target && !this.target.isDestroyed()) {
      const envelope: EngineEventEnvelope = {
        sessionId,
        ts: Date.now(),
        event: { type: "permission.resolved", requestId, optionId },
      };
      this.target.send(IPC.engineEvent, envelope);
      this.actionTap?.(envelope);
    }
  }

  /** 审批卡动作回放素材：该会话标签页截图 + fill 敏感字段探测 + 外发知悉。 */
  private async buildPreview(
    def: BrowserToolDef,
    args: Record<string, unknown>,
    summary: string,
    sessionId: string,
  ): Promise<BrowserActionPreview> {
    const preview: BrowserActionPreview = {
      tool: def.name,
      tier: def.tier,
      summary,
    };
    if (typeof args.selector === "string") preview.selector = args.selector;
    if (typeof args.x === "number") preview.x = args.x;
    if (typeof args.y === "number") preview.y = args.y;

    if (await this.probeActionSensitive(sessionId, def, args))
      preview.sensitive = true;

    try {
      const ref = this.refFor(sessionId);
      const page = await this.sessionPage(sessionId, ref);
      // 同一页面 2.5s 内已有截图则直接复用：连续写动作的审批卡不必每次现截。
      if (
        ref.screenshot &&
        ref.screenshotAt > 0 &&
        Date.now() - ref.screenshotAt < PREVIEW_SCREENSHOT_REUSE_MS
      ) {
        preview.previewImage = ref.screenshot;
      } else {
        const data = await this.captureJpeg(ref, page);
        if (data) {
          ref.screenshot = `data:image/jpeg;base64,${data}`;
          ref.screenshotAt = Date.now();
          preview.previewImage = ref.screenshot;
        }
      }
      if (def.tier === "inspect") {
        const wb = this.builtinWebBrowser();
        const tabId = wb
          ? await this.builtinTabIdForPage(sessionId, ref, page)
          : undefined;
        if (wb && tabId) {
          const snap = await wb
            .agentDebugSnapshot(sessionId, tabId)
            .catch(() => null);
          const category =
            def.name === "get_console" || def.name === "get_console_errors"
              ? "console"
              : def.name === "get_network" || def.name === "get_network_errors"
                ? "network"
                : "localStorage";
          const count =
            def.name === "get_console" || def.name === "get_network"
              ? clampInt(
                  args.limit,
                  BUDGET.devtoolsMaxLimit,
                  BUDGET.devtoolsDefaultLimit,
                )
              : undefined;
          preview.dataAccess = {
            category,
            title:
              snap?.title ??
              ((await page.title().catch(() => "")) || page.url()),
            url: redactUrlForTool(snap?.url ?? page.url()),
            count,
            values: def.name === "get_storage" && args.values === true,
            includeBody:
              def.name === "get_network" && args.includeBody === true,
          };
          if (category === "localStorage") {
            const storage = await wb
              .agentStorageSnapshot(sessionId, tabId, false)
              .catch(() => null);
            const requestedKeys = Array.isArray(args.keys)
              ? (args.keys as unknown[])
                  .filter(
                    (k): k is string => typeof k === "string" && !!k.trim(),
                  )
                  .map((k) => k.trim())
              : undefined;
            const allKeys = storage?.entries.map(([key]) => key) ?? [];
            preview.dataAccess.count = requestedKeys
              ? requestedKeys.length
              : allKeys.length;
            preview.dataAccess.keys = (requestedKeys ?? allKeys).slice(0, 12);
          }
        }
      }
    } catch {
      /* 截图失败不阻塞审批 */
    }

    const engine = this.sessionInfo?.(sessionId)?.engine;
    preview.outbound = {
      captures:
        def.tier === "inspect"
          ? preview.dataAccess?.category === "localStorage"
            ? "内置浏览器目标页 localStorage 键清单/键值（经脱敏兜底）"
            : `内置浏览器目标页 ${preview.dataAccess?.category ?? "console/network"} 缓冲摘要`
          : "当前页面截图与动作结果（回执文本/截图）",
      endpoint: engine ? `${engine} 引擎的模型端点` : "当前会话引擎的模型端点",
    };
    return preview;
  }

  /** fill/fill_form 敏感目标探测（password/支付字段）：直通豁免判定与审批卡
   *  高亮共用同一份逻辑。uid 走最近快照重建的 sensitiveUids 集合（零 CDP 开销），
   *  selector 走元素属性快照。 */
  private async probeActionSensitive(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    const ref = this.refFor(sessionId);
    if (def.name === "fill") {
      if (typeof args.uid === "number" && ref.sensitiveUids.has(args.uid))
        return true;
      if (
        typeof args.selector === "string" &&
        (await this.probeSensitive(sessionId, args.selector))
      )
        return true;
    }
    if (def.name === "fill_form" && Array.isArray(args.fields)) {
      for (const field of args.fields as Array<Record<string, unknown>>) {
        if (typeof field?.uid === "number" && ref.sensitiveUids.has(field.uid))
          return true;
        if (
          typeof field?.selector === "string" &&
          field.selector &&
          (await this.probeSensitive(sessionId, field.selector))
        )
          return true;
      }
    }
    return false;
  }

  /** fill/fill_form 敏感字段探测：取目标元素属性快照走 isSensitiveTarget，失败不强求。 */
  private async probeSensitive(
    sessionId: string,
    selector: string,
  ): Promise<boolean> {
    try {
      const page = await this.sessionPage(sessionId, this.refFor(sessionId));
      const attrs = await page
        .$eval(selector, (el) => ({
          type: el.getAttribute("type"),
          name: el.getAttribute("name"),
          id: el.getAttribute("id"),
          autocomplete: el.getAttribute("autocomplete"),
          "aria-label": el.getAttribute("aria-label"),
          placeholder: el.getAttribute("placeholder"),
        }))
        .catch(() => null);
      return !!attrs && isSensitiveTarget(attrs);
    } catch {
      return false;
    }
  }

  /** 截图压缩唯一出口：固定视口 + JPEG 质量，超预算丢弃（返回 undefined）。
   *  8s 显式超时 + 关动画 —— 页面繁忙时默认 30s 超时会让引擎干等（线上日志实测）。
   *  超时兜底：headed 受管 Chrome 被最小化/完全遮挡时 compositor 停止产帧，
   *  默认 captureScreenshot（fromSurface:true）会等到超时（2026-08-13 线上连续
   *  8s 超时实测：字体已加载、其余 CDP 动作全部正常，唯独截图挂起；探针
   *  scripts/probe-screenshot-minimized.mjs 复现并验证兜底）；此时降级为直连
   *  CDP `fromSurface:false` 离屏捕获（不依赖窗口可见状态，自带 6s 超时），
   *  兜底也失败才抛原始错误。
   *  路径自适应：兜底成功一次后改走「离屏优先」（最小化阶段不再每次白等 8s），
   *  正常路径成功即切回（窗口恢复后回归等字体/关动画的高质量路径）。 */
  private screenshotPreferOffscreen = false;

  private async captureJpeg(
    ref: PageRef,
    page: Page,
  ): Promise<string | undefined> {
    let buf: Buffer | undefined;
    if (this.screenshotPreferOffscreen) {
      buf = await this.captureJpegOffscreen(ref, page).catch(() => undefined);
    }
    if (!buf) {
      try {
        buf = await page.screenshot({
          type: "jpeg",
          quality: BUDGET.screenshotQuality,
          timeout: 8_000,
          animations: "disabled",
        });
        this.screenshotPreferOffscreen = false;
      } catch (primaryErr) {
        const fallback = await this.captureJpegOffscreen(ref, page).catch(
          () => undefined,
        );
        if (!fallback) throw primaryErr;
        if (!this.screenshotPreferOffscreen)
          log.info(
            "browser",
            "screenshot recovered via offscreen CDP fallback",
          );
        this.screenshotPreferOffscreen = true;
        buf = fallback;
      }
    }
    const b64 = buf.toString("base64");
    if (b64.length > BUDGET.screenshotDataUrlMaxChars) {
      log.warn("browser", "screenshot exceeds budget, dropped", {
        chars: b64.length,
      });
      return undefined;
    }
    // 记录截图像素 → CSS 视口映射：高 DPI 下两者不等，click_at/hover 需要反算。
    try {
      const shot = nativeImage.createFromBuffer(buf).getSize();
      if (shot.width > 0 && shot.height > 0) {
        let vp = page.viewportSize();
        if (!vp || !vp.width || !vp.height) {
          const inner = (await withTimeout(
            page.evaluate('window.innerWidth + "," + window.innerHeight'),
            BUILTIN_CDP_PROBE_TIMEOUT_MS,
            "viewport query timed out",
          ).catch(() => "")) as string;
          const parts = inner.split(",").map(Number);
          if (parts.length === 2 && parts[0]! > 0 && parts[1]! > 0)
            vp = { width: parts[0]!, height: parts[1]! };
        }
        if (vp?.width && vp.height) {
          ref.shotScale = {
            shotW: shot.width,
            shotH: shot.height,
            cssW: vp.width,
            cssH: vp.height,
          };
        }
      }
    } catch {
      /* 映射失败只影响坐标反算，不阻塞截图 */
    }
    return b64;
  }

  /** 离屏截图兜底（captureJpeg 专用）：`fromSurface:false` 让 Chromium 离屏渲染
   *  出帧，窗口最小化/被遮挡也能截图；6s 自超时（CDP send 本身无超时参数）。 */
  private async captureJpegOffscreen(
    ref: PageRef,
    page: Page,
  ): Promise<Buffer | undefined> {
    const session = await this.getPageCdp(ref, page);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        session.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: BUDGET.screenshotQuality,
          fromSurface: false,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("offscreen screenshot timed out")),
            6_000,
          );
        }),
      ]);
      return Buffer.from(res.data, "base64");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 导航与「文档就绪探针」赛跑。内置宿主（CDP 外接 Electron webContents）在跨域
   *  重定向链上会丢 Page.lifecycleEvent —— playwright 的 domcontentloaded 档位永远
   *  不满足，goto 必然等满超时并误报失败（2026-08-22 sample-web 会话实测：web.nav
   *  did-finish-load +0.2~1.6s，goto 四连 30s 超时；独立浏览器与 connectOverCDP
   *  探针均 <750ms 排除服务器慢）。探针走 page.evaluate 读当前文档状态 ——
   *  execution context 不依赖生命周期事件（同会话 goto 超时后 evaluate 秒回）。
   *  三条件齐备判「本次导航已完成」：
   *    1) 已落在目标 host —— 重定向中间跳的短暂 complete 被此挡住；
   *    2) readyState interactive/complete；
   *    3) 当前文档年龄 < goto 已耗时-余量 —— 文档须在本次导航开始后才出现，
   *       防同 host 慢导航时旧文档误判（前两条它同样满足）。
   *  探针命中即放弃 goto 的 promise；goto 自身先 settle 则以它为准 —— 真实网络
   *  错误照常抛出。 */
  private async gotoResolvingLostLifecycle(
    page: Page,
    url: string,
    timeoutMs: number,
  ): Promise<void> {
    let targetHost = "";
    try {
      targetHost = new URL(url).hostname.toLowerCase();
    } catch {
      targetHost = ""; // 不可解析 → 探针恒 false，交回 goto 自行报错
    }
    const startedAt = Date.now();
    const gotoPromise = page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    const gotoSettled = gotoPromise.then(
      () => true as const,
      () => true as const,
    );
    for (;;) {
      const settled = await Promise.race([
        gotoSettled,
        sleep(NAV_READY_POLL_MS).then(() => false as const),
      ]);
      if (settled) break;
      if (
        await this.probeNavigatedDocument(
          page,
          targetHost,
          Date.now() - startedAt,
        )
      ) {
        gotoPromise.catch(() => undefined); // 早退后其超时错误无人接 —— 显式吞掉防 unhandled rejection
        return;
      }
    }
    await gotoPromise;
  }

  /** 文档就绪探针：evaluate 挂了/超时/条件不齐一律视为「未就绪」（false）。 */
  private async probeNavigatedDocument(
    page: Page,
    targetHost: string,
    elapsedMs: number,
  ): Promise<boolean> {
    if (!targetHost) return false;
    try {
      const st = (await withTimeout(
        page.evaluate(
          `(() => { const nav = performance.getEntriesByType('navigation')[0];` +
            ` return { href: location.href, rs: document.readyState,` +
            ` ageMs: nav ? Math.round(performance.now() - nav.startTime) : null }; })()`,
        ),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        "导航就绪探针超时",
      )) as { href?: unknown; rs?: unknown; ageMs?: unknown } | undefined;
      if (!st || typeof st.href !== "string" || typeof st.rs !== "string")
        return false;
      let host = "";
      try {
        host = new URL(st.href).hostname.toLowerCase();
      } catch {
        return false;
      }
      if (host !== targetHost) return false;
      if (st.rs !== "interactive" && st.rs !== "complete") return false;
      if (
        typeof st.ageMs !== "number" ||
        st.ageMs > elapsedMs - NAV_READY_FRESH_MS
      )
        return false;
      return true;
    } catch {
      return false;
    }
  }

  /** 页面信息刷新：写该会话的桶（面板经 focusSessionId 取焦点桶展示）。 */
  private async refreshPageInfo(ref: PageRef, page: Page): Promise<void> {
    ref.pageUrl = page.url();
    ref.pageTitle = await page.title().catch(() => "");
  }

  /** 快速路径只同步 URL，标题异步补（title() 是一次 CDP 往返，动作回执不等它）。 */
  private refreshPageInfoAsync(
    ref: PageRef,
    page: Page,
    sessionId: string,
  ): void {
    ref.pageUrl = page.url();
    void page
      .title()
      .then((title) => {
        ref.pageTitle = title;
        if (
          this.pages.get(sessionId) === ref &&
          ref.page === page &&
          this.focusSessionId === sessionId
        )
          this.pushState();
      })
      .catch(() => undefined);
  }

  // ------------------------------------------------------------ 审计

  /** 动作历史 + 日志：只记摘要（动作类型/目标选择器或坐标/耗时/成功否）；
   *  截图、页面 DOM、输入文本内容绝不落盘。 */
  private recordAction(
    def: BrowserToolDef,
    summary: string,
    durationMs: number,
    ok: boolean,
    error?: string,
    sessionId?: string,
  ): void {
    const record: BrowserActionRecord = {
      sessionId,
      id: `ba-${++this.seq}`,
      tool: def.name,
      tier: def.tier as BrowserToolTier,
      summary,
      at: Date.now(),
      durationMs,
      ok,
      error,
    };
    this.actions.push(record);
    if (this.actions.length > ACTION_HISTORY_MAX)
      this.actions.splice(0, this.actions.length - ACTION_HISTORY_MAX);
    log.info("browser", "tool executed", {
      tool: def.name,
      tier: def.tier,
      summary,
      durationMs,
      ok,
      ...(error ? { error: truncate(error, 200) } : {}),
    });
    this.pushState();
  }
}

// ------------------------------------------------------------ helpers

/** CDP Accessibility.AXNode 的最小线型（只取用到的字段）。 */
interface AxNodeWire {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** CDP DOM.Node 的最小线型（pierce:true 后含 contentDocument/shadowRoots）。 */
interface DomNodeWire {
  nodeName: string;
  backendNodeId: number;
  /** 文档节点携带 frameId（loaderId 折算的依据）。 */
  frameId?: string;
  /** 扁平 [name, value, ...] 数组。 */
  attributes?: string[];
  children?: DomNodeWire[];
  contentDocument?: DomNodeWire;
  shadowRoots?: DomNodeWire[];
  templateContent?: DomNodeWire;
}

/** CDP Page.FrameTree 的最小线型。 */
interface FrameTreeWire {
  frame: { id: string; loaderId: string };
  childFrames?: FrameTreeWire[];
}

function axValueText(v: { value?: unknown } | undefined): string {
  const raw = v?.value;
  return raw === undefined || raw === null ? "" : String(raw);
}

/** frameId → loaderId（Page.getFrameTree 递归）。 */
function collectFrameLoaders(
  tree: FrameTreeWire,
  out = new Map<string, string>(),
): Map<string, string> {
  out.set(tree.frame.id, tree.frame.loaderId);
  for (const c of tree.childFrames ?? []) collectFrameLoaders(c, out);
  return out;
}

/** frame 树 loader 签名：frameId+loaderId 全量排序拼串 —— iframe 加载/主帧导航都会变。 */
function loaderSignature(loaders: Map<string, string>): string {
  return [...loaders.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([frameId, loaderId]) => frameId + ":" + loaderId)
    .join("|");
}

/** 走 pierce 后的 DOM 树：backendNodeId → loaderId（文档节点携带 frameId，
 *  子节点继承；根 #document 在新版 Chrome 下可能缺 frameId —— 调用侧传入
 *  主帧 loaderId 兜底）与 password 标记（input type=password 的 value 必须剥离）。 */
function collectDomInfo(
  node: DomNodeWire,
  inheritedLoader: string | undefined,
  loaderByFrame: Map<string, string>,
  out: Map<number, DomInfoEntry>,
): void {
  let loader = inheritedLoader;
  if (
    node.nodeName === "#document" &&
    node.frameId &&
    loaderByFrame.has(node.frameId)
  ) {
    loader = loaderByFrame.get(node.frameId);
  }
  let password = false;
  if (node.nodeName.toUpperCase() === "INPUT" && node.attributes) {
    for (let i = 0; i + 1 < node.attributes.length; i += 2) {
      if (
        node.attributes[i]?.toLowerCase() === "type" &&
        node.attributes[i + 1]?.toLowerCase() === "password"
      ) {
        password = true;
        break;
      }
    }
  }
  out.set(node.backendNodeId, { loaderId: loader, password });
  for (const c of node.children ?? [])
    collectDomInfo(c, loader, loaderByFrame, out);
  if (node.contentDocument)
    collectDomInfo(node.contentDocument, loader, loaderByFrame, out);
  for (const sr of node.shadowRoots ?? [])
    collectDomInfo(sr, loader, loaderByFrame, out);
  if (node.templateContent)
    collectDomInfo(node.templateContent, loader, loaderByFrame, out);
}

function textResult(text: string, isError = false): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** 空白/新标签页判定（日常模式只认领这类页，绝不抢用户正在用的标签）。 */
function isBlankPage(page: Page): boolean {
  const u = page.url();
  return (
    !u ||
    u === "about:blank" ||
    u.startsWith("chrome://newtab") ||
    u.startsWith("edge://newtab")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 给 promise 加硬预算。只用于「卡住也不会取消」的探测路径：超时后调用方先
 *  收口（锁/acting/HTTP 响应都能结束），被放弃的原任务由自身 finally/错误路径
 *  兜底，不得再向调用方写入结果。 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** 坐标参数归一：非有限数回落 0（validateArgs 已拦硬错，这里是防御）。 */
function numArg(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

/** wait_for 超时预算：夹在 500ms 与 TOOL_TIMEOUT_MS 之间。 */
function clampInt(v: unknown, max: number, fallback: number): number {
  const n =
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(1, Math.min(n, max));
}

/** 日志摘要用：URL → 小写 host；非法 URL 返回空。 */
function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function clampWaitMs(v: unknown): number {
  const n =
    typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 10_000;
  return Math.max(500, Math.min(n, TOOL_TIMEOUT_MS));
}

/** extract_content 字符预算：夹在 500 与上限之间。 */
function clampChars(v: unknown, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : max;
  return Math.max(500, Math.min(n, max));
}

/** TOML basic string（codex -c 覆盖值用）：转义反斜杠与双引号。 */
function readBody(
  req: import("node:http").IncomingMessage,
  max: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => {
      buf += d;
      if (buf.length > max) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(buf));
    req.on("error", reject);
  });
}
