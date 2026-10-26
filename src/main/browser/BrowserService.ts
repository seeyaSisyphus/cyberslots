/**
 * BrowserService —— browser use 工具服务层：受管 Chrome / 日常浏览器 / CDP 应用接管 /
 * 内置浏览器四宿主统一入口。分级闸口（read/navigate/write/inspect）、审批卡、MCP
 * loopback、动作审计与多会话 PageRef 分桶都在本类；具体页面编排见 pageTools.ts，
 * 动作作用域见 actionScope.ts，会话锁/代次见 sessionGate.ts。
 */

import { randomUUID } from "node:crypto";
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
  BrowserPanelState,
  BrowserServiceStatus,
  EngineEventEnvelope,
  EngineId,
  PermissionMode,
  RemoteInputAction,
} from "@shared/types";

import type { SettingsStore } from "../config/settings";
import { L } from "../i18n";
import { log } from "../log/logger";
import { sleep, withTimeout } from "../util/async";
import { ActingLedger } from "../actingLedger";
import { ApprovalBroker } from "../infra/approvalBroker";
import { MCP_CALL_BODY_MAX, McpLoopback } from "../infra/mcpLoopback";
import { BROWSER_MCP as MCP_SERVER } from "../infra/mcpServerScript";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import {
  actionConfirmationText,
  actionFailureReceipt,
  actionOutcomeSuffix,
  createActionScope,
  livePageOf,
  refreshActivePage,
  runTrackedAction,
  shouldWatchPopups,
  type ActionAbortSource,
  type ActionKind,
  type ActionScope,
} from "./actionScope";
import { ActionScopeRegistry } from "./actionScopeRegistry";
import { BrowserActionHistory } from "./actionHistory";
import { SessionGate, type ExecutionContext } from "./sessionGate";
import { settleDomQuiet } from "./domQuiet";
import {
  buildActionPreview,
  type ActionPreviewHost,
} from "./actionPreview";
import { runRemoteInput, type RemoteInputHost } from "./remoteInput";
import { BrowserScreenshot } from "./screenshot";
import { approvalDenial } from "./approvalText";
import { createBrowserHost } from "./hostFactory";
import { agentNewTabWithCleanup, isBuiltinHost, selectBuiltinActionTarget, type BrowserHostLike } from "./hostTypes";
import {
  NAV_READY_POLL_MS,
  gotoResolvingLostLifecycle,
  probeNavigatedDocument,
} from "./navProbe";
import { newPageLedger, type PageRecord } from "./pageIdentity";
import type { AttachCdpRequest, AttachCdpResult, BuiltinPageMeta, CdpAppRef, PageRef } from "./pageRef";
import {
  dropPageCdp as dropRuntimePageCdp,
  getPageCdp as getRuntimePageCdp,
  refreshPageInfo as refreshRuntimePageInfo,
  refreshPageInfoAsync as refreshRuntimePageInfoAsync,
  type PageRuntimeHost,
} from "./pageRuntime";
import {
  probeActionSensitive,
  probeContextHost,
  probeSensitiveSelector,
  resolveProbePage,
  sensitiveWriteBlocked,
  SensitiveWriteApprovalRequired,
  type ActionSensitiveHost,
  type ProbePageHost,
} from "./probePage";
import {
  axValueText,
  clampChars,
  clampInt,
  clampWaitMs,
  collectDomInfo,
  collectFrameLoaders,
  hostOf,
  isBlankPage,
  loaderSignature,
  numArg,
  type AxNodeWire,
  type DomInfoEntry,
  type DomNodeWire,
  type FrameTreeWire,
} from "./snapshotWire";
import {
  runClosePage,
  runListPages,
  runNewPage,
  runSelectPage,
  textResult,
  type PageExecutionGuard,
  type PageToolHost,
} from "./pageTools";
import { admitUploadPath, uploadDeniedText } from "./uploadPath";
import {
  countNetworkBodyFailures,
  formatConsoleResult,
  formatErrorEntriesResult,
  formatNetworkResult,
  formatStorageResult,
} from "./dataTools";
import { createPayloadSpiller, writePayloadFile } from "./payloadSpill";
import {
  BUDGET,
  BROWSER_TOOLS,
  GrantMemory,
  decideGate,
  grantKey,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  summarizeArgs,
  approvalSummary,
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
import { BrowserScreencast, jpegSize, redactUrlForMeta, type ScreencastFrameOut, type ScreencastProfile, type ScreencastStateOut } from "./browserScreencast";
import { ScreencastRegistry } from "./screencastRegistry";

const APPROVAL_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = 30_000;

/** CDP 接管：等待应用窗口出现的上限/轮询间隔（窗口未就绪时应用可能仍在加载）。 */
const APP_ATTACH_WAIT_MS = 5_000;
const APP_ATTACH_POLL_MS = 250;
/** 内置模式：ensureAgentTab（建组/空白页加载/debugger 初始化）的总预算。 */
const BUILTIN_TAB_ENSURE_TIMEOUT_MS = 10_000;
/** 内置模式：逐页 Target.getTargetInfo 探测的单候选预算（防单个坏页挂死整个映射）。 */
const BUILTIN_CDP_PROBE_TIMEOUT_MS = 1_000;
const BUILTIN_CDP_DETACH_TIMEOUT_MS = 250;

/** 动作后等待策略（spec §5.1 ActionScope）：动作**前**装监听 → 动作后有界收敛
 *  （延迟导航观察窗 → 导航文档就绪 → DOM 静默 settle；dialog 一律 dismiss），
 *  总预算 4s 到点 abort。禁用 networkidle；等待失败/超时一律不阻塞结果返回。 */
// 统一短观察窗：覆盖动作完成后的延迟导航，长延迟仍由 wait_for 明确等待。
const ACT_NAV_GRACE_MS = 100;
const ACT_TOTAL_POST_CAP_MS = 4_000;
const ACT_DIALOG_CAP_MS = 2_000;
/** 需要「延迟导航」观察窗的动作；fill/fillForm 同样不能漏掉迟发导航。 */
const ACT_GRACE_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "click",
  "clickAt",
  "fill",
  "fillForm",
  "pressKey",
  "evaluate",
  "upload",
]);
const NAV_LOAD_CAP_MS = 10_000;
const DOM_QUIET_CAP_MS = 1_200;
/** 普通写动作回执前的 settle 封顶（≤600ms，见 ActionScope/settleDomQuiet）。 */
const SETTLE_QUIET_CAP_MS = 600;
/** 导航就绪探针（轮询间隔/新文档余量/两原语）已下沉 navProbe.ts（C-4 减法）。 */
/** snapshot 单次 CDP 采集（AX 树/FrameTree/DOM.getDocument）的硬预算：超时走降级链。 */
const SNAPSHOT_COLLECT_TIMEOUT_MS = 10_000;

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
interface ToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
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

/** 内置模式页面解析策略：create = 工具动作可静默建后台页；reuse = 观测旁路只复用已有页。 */
type BuiltinBackgroundMode = "create" | "reuse";

export class BrowserService {
  private host: BrowserHostLike;
  private target: WebContents | undefined;
  private status: BrowserServiceStatus = "off";
  private error: string | undefined;

  private pwBrowser: Browser | undefined;
  /** 连接代次（spec §5.4）：写状态前复读 epoch + 宿主身份。 */
  private connEpoch = 0;
  /** 生命周期代次：只在 stop() 递增。ensure 在首个 await 前捕获它 —— stop 在
   *  await 窗口内发生时，旧调用不得再领取新 epoch（否则会把服务复活成 running）。 */
  private lifecycle = 0;
  /** CDP 接管连接代次 id 发号器（进程内单调，永不复用）。 */
  private cdpConnSeq = 0;
  /** 建连单飞（host→pw→mcp 全链）；必须绑定 epoch，stop/换代后旧 attempt 不得复用。 */
  private ensurePromise?: Promise<BrowserPanelState>;
  private ensurePromiseEpoch = -1;
  /** 清场单飞（ensure 先等它收口再建连）。 */
  private teardownPromise?: Promise<void>;
  /** 当前 pwBrowser 的调试端口（快速复用判据；身份恒为对象比较）。 */
  private connectedPort = 0;
  private readonly actionScopes = new ActionScopeRegistry();
  /** 失败动作的作用域（execute catch 附注/页面重建出口用；错误对象为键，弱引用防泄漏）。 */
  private readonly failedScopes = new WeakMap<object, ActionScope>();
  /** 上传执行段（setInputFiles）抛出的错误：只有这些错误走路径无关脱敏文案，
   *  ensure/审批/snapshot 等前置失败不得被误报成「文件不可读」。 */
  private readonly uploadExecErrors = new WeakSet<object>();
  /** sessionId → 标签页桶（页面/uid/快照全按会话隔离）。 */
  private readonly pages = new Map<string, PageRef>();
  /** 页面身份账本（P0-2）：pageId/owner/builtin 键唯一真源；PageRef 不新增身份字段。 */
  private readonly ledger = newPageLedger();
  /** CDP 接管的桌面应用连接（调试端口 → 连接；与受管 Chrome 的 pwBrowser 相互独立）。 */
  private readonly cdpApps = new Map<number, CdpAppRef>();
  /** 进行中的接管（同端口 + 同生命周期并发 attach 去重，共享同一次连接建立）。 */
  private readonly attachingCdp = new Map<
    number,
    { life: number; sessionId: string; task: Promise<AttachCdpResult> }
  >();
  /** attach 时等待应用窗口出现的上限（可测接缝：测试覆写缩短/清零）。 */
  private appAttachWaitMs = APP_ATTACH_WAIT_MS;
  /** 最近一次有工具活动的会话（getState 的页面信息/截图取自它的桶）。 */
  private focusSessionId: string | undefined;
  /** 会话串行锁 / 代次 / 在途 abort / 动作阶段（叶子模块，BrowserService 只接线）。 */
  private readonly sessionGate = new SessionGate();
  /** 测试探针：锁表归 SessionGate（internals 只读断言用）。 */
  private get locks(): Map<string, Promise<void>> {
    return this.sessionGate.locks;
  }
  /** 进行中工具执行账本（跨会话并发 + 回合结束可强制作废僵尸执行）。 */
  private readonly acting = new ActingLedger(() => this.pushState());
  private readonly actionHistory = new BrowserActionHistory(() => this.pushState());

  /** MCP loopback 出口与注册面（token/端口/endpoint.json/脚本物化状态唯一持有者）。 */
  private readonly mcp = new McpLoopback({
    dir: join(app.getPath("userData"), "browser-mcp"),
    scope: "browser",
    manifestJson: () => this.manifestJson(),
    onCall: (sessionId, name, args) => this.execute(sessionId, name, args),
    serverName: MCP_SERVER.name,
    serverScript: MCP_SERVER.script,
    // browser 工具参数远小于 64KB：沿用原 /call 上限（大 body 只属 vision）。
    maxBodyBytes: MCP_CALL_BODY_MAX,
  });
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  /** 审批挂起通道（发送/挂起/超时/应答/回收收尾的唯一持有者）。 */
  private readonly broker = new ApprovalBroker({
    timeoutMs: APPROVAL_TIMEOUT_MS,
    scope: "browser",
    send: (envelope) => {
      if (!this.target || this.target.isDestroyed()) return;
      this.target.send(IPC.engineEvent, envelope);
      // 远程旁路：与渲染层直发同时发生（不改 16ms 合批时序）。
      this.actionTap?.(envelope);
    },
    grants: this.grants,
  });
  private sessionInfo: SessionInfoResolver | undefined;

  /** 大载荷落盘（判定/写盘/剪枝全在 payloadSpill.ts 叶子模块，这里只持实例）。
   *  write 走实例方法 = 保留「磁盘写失败 → 回落既有出口」的测试注入点。 */
  private readonly payloadSpill = createPayloadSpiller({
    write: (sessionId, tool, text) => this.spillPayload(sessionId, tool, text),
  });
  /** 截图实现与离屏偏好归叶子；Electron 图像解码与 CDP 由宿主注入。 */
  private readonly screenshot = new BrowserScreenshot(
    {
      getPageCdp: (ref, page) => this.getPageCdp(ref, page),
      readImageSize: (buffer) => nativeImage.createFromBuffer(buffer).getSize(),
      isCurrent: (ref, page) =>
        [...this.pages.values()].includes(ref) &&
        ref.page === page &&
        !page.isClosed(),
    },
    BUILTIN_CDP_PROBE_TIMEOUT_MS,
  );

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
    // 退出钩子绑定宿主身份：换宿主后旧宿主的迟到退出不得清新连接。
    this.installExitHook(this.host);
  }

  /** 装退出钩子（捕获宿主做身份判定）。 */
  private installExitHook(host: BrowserHostLike): void {
    host.setExitHook(() => this.onChromeGone(host));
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
      actions: this.actionHistory.list(),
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
   *  僵尸执行晚到的 finally 不会误扣新回合，其他会话的指示不受影响。
   *  source 供 ActionScope 回执标注打断来源（releaseSession 传 sessionReleased）。 */
  turnEnded(
    sessionId: string,
    source: ActionAbortSource = "turnEnded",
  ): void {
    if (!sessionId) return;
    this.sessionGate.abort(sessionId); // 代次 +1 + 中止全部在途 execute（含锁等待者）
    this.actionScopes.abort(sessionId, source); // 本会话在途动作立即收口（不等自身超时）
    this.acting.reset(sessionId);
    // 回合结束回收该会话的 agent tab（用户手动打开的 tab 永不触碰）。
    if (isBuiltinHost(this.host)) {
      // 先捕获 pageId 快照并标 stale，再关 tab：账本 markStale 已摘活页，close
      // 事件不会把记录降级成休眠 id（否则旧 id 可能被下一轮 tab 复用）。
      const agents = this.ledger
        .liveRecords()
        .filter(
          (r) =>
            r.origin === "builtin" &&
            r.ownsPage &&
            r.owner === sessionId,
        );
      for (const rec of agents) {
        this.ledger.markStale(rec.id, "回合结束，agent 标签页已回收");
      }
      this.host.closeAgentTabs(sessionId);
    }
    // reset 在聚合计数未归零时不触发 onEdge —— 显式补推让远程 acting 投影收口。
    this.pushState();
  }

  // ------------------------------------------------------------ 远程画面观测（手机端 screencast 源）

  /** 远程 acting 投影订阅（ScreencastHub）：状态快照 + 各会话进行中计数表。 */
  private readonly stateListeners = new Set<(state: BrowserPanelState, acting: ReadonlyMap<string, number>) => void>();
  /** 正在观测画面流的手机设备数（面板知悉徽标）。 */
  private remoteObservers = 0;
  /** 推流注册表：cast 映射与 start/stop transition 单一持有。 */
  private readonly castRegistry = new ScreencastRegistry();
  private get screencasts(): Map<string, BrowserScreencast> {
    return this.castRegistry.casts;
  }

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
    await this.stopCasts([sessionId]);
    return this.castRegistry.transition(sessionId, async () => {
      // 并发 start 也要先等旧 cast 真正停止，旧 stop 不得晚于新 start。
      await this.castRegistry.stopCurrent(sessionId);
      await this.ensure();
      const ref = this.refFor(sessionId);
      await this.sessionPage(sessionId, ref, "reuse");
      const cast = new BrowserScreencast(
        {
          resolvePage: async () => this.sessionPage(sessionId, ref, "reuse"),
          getMeta: () => ({ title: ref.pageTitle, url: redactUrlForMeta(ref.pageUrl) }),
          overlay: {
            origin: ref.origin,
            uidBox: (page, uid) => this.rectByUid(ref, page, uid),
            point: (args) => this.pointerCoords(ref, args),
          },
        },
        profile,
        cbs.onFrame,
        cbs.onState,
      );
      this.screencasts.set(sessionId, cast);
      const stop = async (): Promise<void> =>
        this.castRegistry.stop(sessionId, cast);
      try {
        await cast.start();
      } catch (err) {
        await this.castRegistry.stopCurrent(sessionId);
        throw err;
      }
      return { stop };
    });
  }

  async stopScreencast(sessionId: string): Promise<void> {
    await this.castRegistry.stop(sessionId);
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

  /** 远程用户触控注入：实现在 remoteInput.ts 叶子，公共签名不变。 */
  async remoteInput(sessionId: string, action: RemoteInputAction): Promise<void> {
    return runRemoteInput(this as unknown as RemoteInputHost, sessionId, action);
  }

  // ------------------------------------------------------------ 生命周期

  /** 宿主换血（spec §5.4）：清场复用 scheduleTeardown，换实现后重装 exitHook。 */
  private async syncHost(): Promise<void> {
    return this.sessionGate.withLock("$host", async () => {
      const mode = this.settings.get().browserUse.mode ?? "managed";
      if ((this.host.mode ?? "managed") === mode) return;
      await this.scheduleTeardown("宿主模式已切换");
      this.host.stop();
      this.host = createBrowserHost(this.settings, this.webBrowser);
      this.installExitHook(this.host);
      log.info("browser", "host mode switched", { mode });
      this.pushState();
    });
  }

  /** 懒启动单飞；running 早退零 RTT（不做宿主探活，spec R1-2）。
   *
   *  生命周期判据必须在**首个 await 前**捕获：`ensure(); stop()` 紧接执行时，
   *  旧调用 resume 后不得再 `++connEpoch` 领取新代（旧实现会在 stop 后把服务
   *  复活成 starting/running）。stop 后全新 ensure 捕获新代，照常启动。 */
  async ensure(): Promise<BrowserPanelState> {
    const life = this.lifecycle;
    const stale = (): boolean => life !== this.lifecycle;
    await this.syncHost();
    // stop 已发生：本调用有界结算为当前（off）状态，不碰任何新代资源。
    if (stale()) return this.getState();
    if (this.teardownPromise) await this.teardownPromise; // 先清场再建连
    if (stale()) return this.getState();
    if (!this.settings.get().browserUse.enabled)
      throw new Error(
        "browser use 未开启（settings.browserUse=false）。请在设置中打开后重试。",
      );
    if (this.status === "running" && this.host.running && this.pwBrowser?.isConnected())
      return this.getState();
    if (this.ensurePromise && this.ensurePromiseEpoch === this.connEpoch)
      return this.ensurePromise;
    const epoch = ++this.connEpoch;
    const p = this.doEnsure(epoch, life).finally(() => {
      if (this.ensurePromise === p) {
        this.ensurePromise = undefined;
        this.ensurePromiseEpoch = -1;
      }
    });
    this.ensurePromise = p;
    this.ensurePromiseEpoch = epoch;
    return p;
  }

  /** 建连主体：每个 await 后复读令牌，迟到 attempt 不写状态。 */
  private async doEnsure(
    epoch: number,
    life: number,
  ): Promise<BrowserPanelState> {
    const host = this.host;
    this.status = "starting";
    this.error = undefined;
    this.pushState();
    try {
      const port = await host.ensure();
      this.assertCurrent(epoch, host, life);
      await this.ensurePw(port, epoch, host, life);
      this.assertCurrent(epoch, host, life);
      await this.mcp.ensure();
      this.assertCurrent(epoch, host, life);
      this.status = "running";
      log.info("browser", "service ready", { debugPort: port, httpPort: this.mcp.port });
    } catch (err) {
      if (epoch === this.connEpoch && host === this.host && life === this.lifecycle) {
        this.status = "error";
        this.error = err instanceof Error ? err.message : String(err);
        log.error("browser", "service start failed", {}, err);
      }
    }
    this.pushState();
    return this.getState();
  }

  /** 令牌复读：代次/生命周期/宿主任一变了即被取代。 */
  private assertCurrent(
    epoch: number,
    host: BrowserHostLike,
    life: number,
  ): void {
    if (epoch === this.connEpoch && host === this.host && life === this.lifecycle)
      return;
    const err = new Error("浏览器连接建立已被新一轮生命周期取代");
    err.name = "AbortError";
    throw err;
  }

  /** 宿主退出：同步清场 + off；旧代宿主退出忽略（身份）。 */
  private onChromeGone(sourceHost?: BrowserHostLike): void {
    if (sourceHost !== undefined && sourceHost !== this.host) return;
    if (!this.pwBrowser && this.status !== "running") return; // stop 后幂等
    log.warn("browser", "managed chrome exited; reset to off", {});
    void this.scheduleTeardown("浏览器已关闭").catch(() => undefined);
  }

  /** 断连清场单飞：先断引用，同步段落清场 + off，再异步收推流/关连接。 */
  private scheduleTeardown(reason: string): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.connEpoch++;
    this.ensurePromise = undefined;
    this.ensurePromiseEpoch = -1;
    const browser = this.pwBrowser;
    this.pwBrowser = undefined;
    this.connectedPort = 0;
    const p = this.teardownMain(reason, browser).finally(() => {
      if (this.teardownPromise === p) this.teardownPromise = undefined;
    });
    this.teardownPromise = p;
    return p;
  }

  /** 关连接（3s 上限，失败只记摘要）。 */
  private async closeQuietly(browser: Browser | undefined, what: string): Promise<void> {
    if (!browser) return;
    try {
      await withTimeout(browser.close(), 3_000, "browser close timed out");
    } catch (err) {
      log.warn("browser", "browser close failed", { what }, err);
    }
  }

  /** 停推流（每路 2s 上限；调用即摘表）。 */
  private stopCasts(sids: Iterable<string>): Promise<void> {
    const stops: Promise<void>[] = [];
    for (const sid of sids)
      stops.push(withTimeout(this.stopScreencast(sid), 2_000, "screencast stop timed out").catch(() => undefined));
    return Promise.all(stops).then(() => undefined);
  }

  /** 非 app 精确清场（app 走独立连接，绝不误伤）；同步段落即时可见。 */
  private async teardownMain(reason: string, browser: Browser | undefined): Promise<void> {
    const sessions = this.nonAppSessions();
    const stops = this.stopCasts([...sessions].filter((sid) => this.screencasts.has(sid)));
    for (const sid of sessions) {
      this.broker.rejectSession(sid); // 断连结算（文案在 execute 侧映射）
      this.acting.reset(sid);
      this.sessionGate.abort(sid);
      this.actionScopes.abort(sid, "disconnected");
    }
    for (const [sid, ref] of [...this.pages]) {
      if (ref.origin === "app") continue;
      // 在途 execute 可能仍持有该 ref：先标 stale + 清 page/uid/快照/DOM 缓存，
      // 迟到回调只写孤儿 ref，不会复活已断开的页面状态。
      this.resetRef(ref, reason);
      this.pages.delete(sid);
    }
    this.ledger.clearWhere((r) => r.origin !== "app", reason);
    this.ledger.clearDormantBuiltin();
    if (this.focusSessionId !== undefined && !this.pages.has(this.focusSessionId))
      this.focusSessionId = undefined;
    this.status = "off";
    this.error = undefined;
    this.pushState();
    await stops;
    await this.closeQuietly(browser, "teardown");
  }

  /** 关停（幂等）：abort/停推流/拒审批/断 CDP/清桶锁/关 HTTP/停宿主 → off。 */
  async stop(): Promise<void> {
    // 生命周期代次先于任何 await 递增：在途 ensure 的 syncHost/teardown 窗口
    // 恢复后即知自己已作废，绝不再领取新 epoch。
    this.lifecycle++;
    this.connEpoch++;
    this.ensurePromise = undefined;
    this.ensurePromiseEpoch = -1;
    this.sessionGate.abortAll();
    this.actionScopes.abort();
    await this.stopCasts([...this.screencasts.keys()]);
    this.broker.rejectAll();
    this.grants.clear();
    const browser = this.pwBrowser;
    this.pwBrowser = undefined;
    this.connectedPort = 0;
    await this.closeQuietly(browser, "stop");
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
    this.ledger.clearWhere(() => true, "服务已停止");
    this.ledger.clearDormantBuiltin();
    this.focusSessionId = undefined;
    // 在途执行段随浏览器关闭自然失败收尾；未终态写屏障仍由 SessionGate 保留。
    this.sessionGate.clearAll();
    await this.mcp.close();
    this.host.stop();
    this.acting.clear();
    this.status = "off";
    this.error = undefined;
    log.info("browser", "service stopped");
    this.pushState();
  }

  /**
   * 会话回收（SessionManager 会话关闭时接线调用；幂等）：
   * 拒掉该会话挂起审批 → 清它的「本会话允许」记忆键 → 关闭该会话标签页并清
   * uid/快照桶 → 清理锁登记（不等待锁尾）。其他会话的页面与授权不受影响。
   */
  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    // 0) 会话关闭先把边缘光账本收口：执行段可能已悬挂，不能等它自然结束。
    this.turnEnded(sessionId, "sessionReleased");
    // 0.5) 远程观测流随会话回收（手机侧页面已销毁/会话不可见）。
    await this.stopScreencast(sessionId);
    // 1) 挂起审批按拒绝收尾（卡片不再悬置；对应 execute 走拒绝路径退出）。
    this.broker.rejectSession(sessionId);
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
      // await 后复读令牌（spec §5.0）：在途 newPage 的收尾可能刚写入
      // origin='browser'/ownsPage=true —— 在 await 前取值会把该页漏成无人认领页。
      const refOwns = ref.origin === "browser" && ref.ownsPage;
      ref.offPage?.();
      this.resetRef(ref);
      if (refOwns && page && !page.isClosed())
        await page.close().catch(() => undefined);
    }
    // creating 已等待结束：首轮 turnEnded 之后才落地的 agent tab 也必须再清一次。
    if (isBuiltinHost(this.host)) this.host.closeAgentTabs(sessionId);
    // 先清桶再捕获其余 owned 页（popup/历史页；await 期间新建的页也已入账）。
    const owned = this.ledger
      .liveRecords()
      .filter(
        (r) => r.owner === sessionId && r.origin === "browser" && r.ownsPage,
      );
    for (const rec of owned) {
      const page = rec.page as Page;
      this.ledger.markStale(rec.id, "会话已回收");
      if (!page.isClosed()) await page.close().catch(() => undefined);
      this.ledger.release(page);
    }
    // 其余记录（用户页/app/builtin 用户 tab）只摘账本，不关页面；builtin agent tab
    // 已由 turnEnded → closeAgentTabs 回收。
    for (const rec of this.ledger.liveRecords()) {
      if (rec.owner !== sessionId) continue;
      if (rec.origin === "browser")
        this.ledger.markStale(rec.id, "会话已回收");
      this.ledger.release(rec.page);
    }
    this.ledger.clearDormantBuiltin(sessionId);
    // 3b) 该会话的 CDP 接管连接随会话回收：断开连接但不杀目标应用进程
    //     （context 'page' 监听随摘；桶内全部 app 页句柄随上面 pages.delete 失效）。
    for (const [port, appRef] of this.cdpApps) {
      if (appRef.sessionId !== sessionId) continue;
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    // 3c) claude --mcp-config 按会话物化文件随会话一并清理（重复开合不堆积）。
    this.mcp.forgetSession(sessionId);
    if (this.focusSessionId === sessionId) this.focusSessionId = undefined;
    // 4) 串行锁：不在这里等待在途执行段；清锁登记不等于取消底层动作，
    //    未终态页面屏障仍由 SessionGate 持有到 actionSettled。
    this.sessionGate.clearSession(sessionId);
    log.info("browser", "session released", { sessionId });
    this.pushState();
  }

  /** 建/复用 CDP 连接（spec §5.4）：先关旧连接，复读令牌后装监听、最后赋值。 */
  private async ensurePw(
    port: number,
    epoch: number,
    host: BrowserHostLike,
    life: number,
  ): Promise<void> {
    if (this.pwBrowser?.isConnected() && this.connectedPort === port) return;
    const old = this.pwBrowser;
    this.pwBrowser = undefined;
    this.connectedPort = 0;
    await this.closeQuietly(old, "reconnect");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: 10_000,
    });
    try {
      this.assertCurrent(epoch, host, life);
    } catch (err) {
      await this.closeQuietly(browser, "stale-connect"); // 迟到旧连接：丢弃
      throw err;
    }
    // 监听先于赋值（断开事件不得落在空窗）；身份不符的迟到旧连接忽略。
    browser?.on("disconnected", () => {
      if (browser !== this.pwBrowser) return;
      log.warn("browser", "cdp disconnected; reset to off", {});
      void this.scheduleTeardown("浏览器连接已断开").catch(() => undefined);
    });
    this.pwBrowser = browser;
    this.connectedPort = port;
    this.clearManagedBuckets("浏览器连接已换代"); // 旧标签页全灭，app 桶不受影响
  }

  /** 摘账本活记录：ref 当前持有的页（活动页 + app/builtin 多页）全部标 stale。 */
  private releaseRefPages(ref: PageRef, reason: string): void {
    const pages = new Set<Page>();
    if (ref.page) pages.add(ref.page);
    for (const p of ref.appPages) pages.add(p);
    for (const p of pages) {
      const rec = this.ledger.recordOf(p);
      if (!rec) continue;
      this.ledger.markStale(rec.id, reason);
      this.ledger.release(p);
    }
  }

  /** 单桶重置：标签页关闭/崩溃/换连接时调用（uid 注册表 + find 底稿 + app 多页一并清）。
   *  reason 透传账本 stale 文案（断连/会话回收各自的失效说明）。 */
  private resetRef(
    ref: PageRef,
    reason = "页面已关闭或连接已换代",
  ): void {
    this.releaseRefPages(ref, reason);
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
    ref.appConnId = undefined;
    for (const off of [...(ref.appPageOff?.values() ?? [])]) off();
    ref.appPages.clear();
    ref.builtinPageMeta.clear();
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
  }

  /** 页面级 CDP 缓存与 freshness：实现在 pageRuntime.ts 叶子。 */
  private async getPageCdp(ref: PageRef, page: Page): Promise<CDPSession> {
    return getRuntimePageCdp(this as unknown as PageRuntimeHost, ref, page);
  }

  private async dropPageCdp(ref: PageRef): Promise<void> {
    return dropRuntimePageCdp(ref);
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
        appConnId: undefined,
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

  /** 挂当前活动页 close/crash 监听（替换旧监听；app/builtin 多页各自挂）。 */
  private watchPage(sessionId: string, ref: PageRef, page: Page): void {
    ref.offPage?.();
    const onGone = () => this.onPageGone(sessionId, ref, page);
    page.on("close", onGone);
    page.on("crash", onGone);
    ref.offPage = () => {
      page.off?.("close", onGone);
      page.off?.("crash", onGone);
    };
  }

  /** 同步认领首个未被占用的已开页（spec §5.3）：候选扫描 + claim + ref.page 写入
   *  在同一个同步块内完成，无 await 窗口；两会话同 tick 竞争时后到者看到 owner
   *  已变，跳过继续找。 */
  private claimFirstUnclaimed(
    sessionId: string,
    ref: PageRef,
  ): Page | undefined {
    if (ref.page) this.resetRef(ref); // 已关未发事件：先清旧桶（含 stale 标记）
    for (const p of this.context().pages()) {
      if (p.isClosed() || this.sessionGate.isPageBlocked(p)) continue;
      const rec = this.ledger.recordOf(p);
      if (rec?.owner && rec.owner !== sessionId) continue;
      if (this.host.mode === "everyday" && !isBlankPage(p)) continue;
      if (rec) {
        if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
          continue;
      } else {
        const r = this.ledger.bind(p, { origin: "browser", ownsPage: false });
        if (!this.ledger.claim(r.id, sessionId)) continue;
      }
      this.watchPage(sessionId, ref, p);
      ref.page = p;
      ref.origin = "browser";
      ref.ownsPage = rec?.ownsPage ?? false;
      return p;
    }
    return undefined;
  }

  /** 解析会话活动页：先复用/认领，再按宿主建页；并发创建共享 ref.creating。
   *  everyday 只认领空白页，app 优先落位桶内活页。 */
  private async sessionPage(
    sessionId: string,
    ref: PageRef,
    builtinBackground: BuiltinBackgroundMode = "create",
  ): Promise<Page> {
    if (ref.page && !ref.page.isClosed()) {
      if (this.sessionGate.isPageBlocked(ref.page))
        throw new Error("页面上一动作仍在收口，请待其真实终态后重试");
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
    // 首个 await 前捕获代次；回收后迟到页不得交付或导航。
    const epoch = this.sessionGate.epochOf(sessionId);
    const life = this.lifecycle;
    if (!ref.creating) {
      const claimed = this.claimFirstUnclaimed(sessionId, ref);
      if (claimed) {
        if (this.host.mode !== "everyday")
          await claimed.setViewportSize(BUDGET.viewport).catch(() => undefined);
        // viewport 是 await：期间会话可能已回收/换代，绝不再把该页交给调用方。
        if (!this.sessionCurrent(sessionId, ref, epoch))
          throw this.staleSessionError();
        return claimed;
      }
      ref.creating = (async () => {
        const page = await this.context().newPage();
        // newPage 返回后立即同步认领；他人 owner 不写桶、不返回、不关页。
        const rec = this.ledger.bind(page, {
          origin: "browser",
          ownsPage: true,
          owner: sessionId,
        });
        if (rec.owner !== undefined && rec.owner !== sessionId)
          throw new Error("页面已被其他会话认领，拒绝绑定");
        if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
          throw new Error("页面已被其他会话认领，拒绝绑定");
        // await 后代次失效：安全丢弃迟到页。
        if (!this.sessionCurrent(sessionId, ref, epoch)) {
          await this.discardLatePage(sessionId, page, life !== this.lifecycle);
          throw this.staleSessionError();
        }
        this.bindRefPage(sessionId, ref, page, true);
        if (this.host.mode !== "everyday")
          await page.setViewportSize(BUDGET.viewport).catch(() => undefined);
        // viewport 后再次复核代次。
        if (!this.sessionCurrent(sessionId, ref, epoch)) {
          await this.discardLatePage(sessionId, page, life !== this.lifecycle);
          throw this.staleSessionError();
        }
        return page;
      })().finally(() => {
        ref.creating = undefined;
      });
    }
    return ref.creating;
  }

  /** 当前桶与会话代次是否仍属于本次执行。 */
  private sessionCurrent(
    sessionId: string,
    ref: PageRef,
    epoch: number,
  ): boolean {
    return (
      this.pages.get(sessionId) === ref &&
      this.sessionGate.epochOf(sessionId) === epoch
    );
  }

  /** 会话已回收/回合已结束的统一错误（AbortError：execute 侧按中断口径收尾）。 */
  private staleSessionError(): Error {
    const err = new Error("会话已回收或回合已结束，动作未执行");
    err.name = "AbortError";
    return err;
  }

  /** 迟到页丢弃：他人页绝不关；stop 强制清，turnEnded 保留当前桶页。 */
  private async discardLatePage(
    sessionId: string,
    page: Page,
    force = false,
  ): Promise<void> {
    const rec = this.ledger.recordOf(page);
    if (rec && rec.owner !== undefined && rec.owner !== sessionId) return;
    const ref = this.pages.get(sessionId);
    // 桶仍在且仍指向该页：新回合可能已经接管，旧守卫不得清桶或关页。
    if (!force && ref && ref.page === page) return;
    if (ref && ref.page === page) this.resetRef(ref, "会话已回收");
    else if (rec) this.ledger.release(page);
    if (!page.isClosed()) await page.close().catch(() => undefined);
  }

  /** builtin：可见操作用户活动 tab；不可见改用 agent 后台 tab（零 bounds）。
   *  reuse 只复用已有页，create 才允许建后台页。 */
  private builtinSessionPage(
    sessionId: string,
    ref: PageRef,
    backgroundMode: BuiltinBackgroundMode,
    carryUrl?: string,
  ): Promise<Page> {
    if (!ref.creating) {
      const epoch = this.sessionGate.epochOf(sessionId);
      ref.creating = (async () => {
        const host = this.host;
        if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
        const root = this.sessionInfo?.(sessionId)?.root ?? "";
        const result = host.agentViewReady(sessionId)
          ? { page: await this.ensureBuiltinVisiblePage(sessionId, ref, root) }
          : await this.ensureBuiltinBackgroundPage(
              sessionId,
              ref,
              root,
              backgroundMode,
              carryUrl,
            );
        if (!this.sessionCurrent(sessionId, ref, epoch)) {
          // 只回收本 attempt 新建的 tab，绝不清掉新回合已经接管的 tab。
          if (result.createdTabId)
            await host.agentCloseTab(sessionId, result.createdTabId);
          throw this.staleSessionError();
        }
        return result.page;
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
  ): Promise<{ page: Page; createdTabId?: string }> {
    const host = this.host;
    if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
    const existing = selectBuiltinActionTarget(host, sessionId);
    let page: Page | undefined;
    let createdTabId: string | undefined;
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
      const created = await agentNewTabWithCleanup(
        host,
        sessionId,
        root,
        BUILTIN_TAB_ENSURE_TIMEOUT_MS,
        "内置浏览器后台标签页创建超时（agentNewTab 未在预算内返回）",
      );
      if (!created)
        throw new Error(
          "内置浏览器后台标签页创建失败（标签页数量已达上限或页面初始化失败）",
        );
      createdTabId = created.tabId;
      page = await this.syncBuiltinPage(sessionId, ref, created.targetId);
      if (!page) {
        await host.agentCloseTab(sessionId, created.tabId);
        throw new Error("内置浏览器后台标签页接入超时（CDP 桥未暴露该目标）");
      }
    }
    this.applyBuiltinBackgroundViewport(sessionId, ref, page);
    await this.carryBuiltinBackgroundUrl(sessionId, ref, page, carryUrl);
    log.info("browser", "builtin background page ready", { sessionId, reused });
    return { page, createdTabId };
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
      await gotoResolvingLostLifecycle(page, carryUrl, TOOL_TIMEOUT_MS);
      await settleDomQuiet(page);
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
    const rec = this.ledger.bind(page, {
      origin: "builtin",
      ownsPage: meta.owner === "agent",
      owner: sessionId,
      // 稳定身份键 = 宿主组代次 + tabId（组重建 epoch 递增 ⇒ 同号 tabId 不复用旧 pageId）。
      builtin: { epoch: meta.epoch, tabId: meta.tabId },
    });
    // 账本已归他人（理论不可达：键含会话级组代次）：绝不把页面挪进本会话桶。
    if (rec.owner !== undefined && rec.owner !== sessionId) return;
    if (rec.owner === undefined) this.ledger.claim(rec.id, sessionId);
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
          epoch: t.epoch,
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

  /** app 页入桶：校验桶/connId/活页，挂 close/crash；不挪活动页。 */
  private adoptAppPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    connId: number,
  ): boolean {
    if (this.pages.get(sessionId) !== ref || ref.origin !== "app") return false;
    // 连接身份单一真源：同会话换 app 后，旧连接迟到的 page 事件绝不入新桶。
    if (ref.appConnId !== connId) return false;
    if (page.isClosed() || ref.appPages.has(page)) return false;
    const rec = this.ledger.bind(page, {
      origin: "app",
      ownsPage: false,
      owner: sessionId,
    });
    if (rec.owner !== undefined && rec.owner !== sessionId) return false;
    if (rec.owner === undefined) this.ledger.claim(rec.id, sessionId);
    ref.appPages.add(page);
    const off = (): void => {
      page.off("close", gone);
      page.off("crash", gone);
      ref.appPageOff?.delete(page);
    };
    const gone = (): void => {
      off();
      this.onPageGone(sessionId, ref, page);
    };
    (ref.appPageOff ??= new Map()).set(page, off);
    page.on("close", gone);
    page.on("crash", gone);
    return true;
  }

  /** app 活动页落位：清已关页并换页清 UID/快照；桶空返回 undefined。 */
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
    const rec = this.ledger.recordOf(page);
    if (rec) {
      if (rec.origin === "builtin") {
        // 跨进程导航会销毁旧 Page 但 tab 仍在：只 release（id 休眠），tab 真消失
        // 时由 resolvePage/list 的 host 探测 markStale。
        this.ledger.release(page);
      } else {
        this.ledger.markStale(rec.id, "页面已关闭");
        this.ledger.release(page);
      }
    }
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

  private context(): BrowserContext {
    if (!this.pwBrowser) throw new Error("CDP 未连接");
    const ctx = this.pwBrowser.contexts()[0];
    if (!ctx) throw new Error("受管 Chrome 无可用上下文");
    return ctx;
  }

  // ------------------------------------------------------------ CDP 应用接管（computer launch cdp:true 委托）

  /** CDP 应用接管：仅连 127.0.0.1，default context 全页入 app 桶；后续 popup 自动入桶。
   *  同端口连接健在时幂等；关闭只拆 WebSocket，不杀目标应用。 */
  async attachCdpApp(req: AttachCdpRequest): Promise<AttachCdpResult> {
    if (!req.sessionId) return { ok: false, error: "缺少 sessionId" };
    if (!this.settings.get().browserUse.enabled) {
      return {
        ok: false,
        error:
          "browser use 未开启（settings.browserUse=false）：CDP 接管依赖 browser 工具集，请在设置中打开后重试",
      };
    }
    // 首个 await 前捕获服务生命周期 + 会话代次：stop/releaseSession 在连接/等窗口
    // 窗口内发生时，迟到的 attach 绝不能再建桶/注册连接/返回 ok。
    const life = this.lifecycle;
    const sessionEpoch = this.sessionGate.epochOf(req.sessionId);
    const existing = this.cdpApps.get(req.port);
    if (existing && existing.browser.isConnected()) {
      if (existing.sessionId !== req.sessionId)
        return { ok: false, error: "该 CDP 端口已由其他会话接管" };
      return { ok: true };
    }
    if (existing) {
      existing.offPage(); // 断线残留：旧 context 'page' 监听随摘，重接走下面全新建立
      this.cdpApps.delete(req.port);
    }
    // 同端口 + 同生命周期的并发 attach 共享同一次连接建立（computer 侧重试/重复
    // 触发去重）；跨生命周期的在途 attempt 绝不复用（stop 后必须重新建连）。
    const inflight = this.attachingCdp.get(req.port);
    if (inflight && inflight.life === life) {
      if (inflight.sessionId !== req.sessionId)
        return { ok: false, error: "该 CDP 端口正在由其他会话接管" };
      return inflight.task;
    }
    const task: Promise<AttachCdpResult> = this.doAttachCdpApp(
      req,
      life,
      sessionEpoch,
    ).finally(() => {
      const cur = this.attachingCdp.get(req.port);
      if (cur?.task === task) this.attachingCdp.delete(req.port);
    });
    this.attachingCdp.set(req.port, { life, sessionId: req.sessionId, task });
    return task;
  }

  private async doAttachCdpApp(
    req: AttachCdpRequest,
    life: number,
    sessionEpoch: number,
  ): Promise<AttachCdpResult> {
    /** 当前 attach 是否仍有效；取消时只关闭本 attempt 的连接。 */
    const current = (): boolean =>
      life === this.lifecycle &&
      this.sessionGate.epochOf(req.sessionId) === sessionEpoch;
    const cancelled = async (
      appBrowser: Browser | undefined,
      stage: string,
    ): Promise<AttachCdpResult> => {
      await this.closeQuietly(appBrowser, "stale-attach");
      log.info("browser", "cdp app attach cancelled by lifecycle", {
        port: req.port,
        label: req.label,
        sessionId: req.sessionId,
        stage,
      });
      return {
        ok: false,
        error: "CDP 接管已取消（会话已回收或服务已停止）",
      };
    };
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
    // 断线监听必须在任何等待之前安装：等待期间退出不得再提交死连接。
    let disconnected = false;
    appBrowser.on("disconnected", () => {
      disconnected = true;
      this.onCdpAppGone(req.port, appBrowser);
    });
    const connected = (): boolean =>
      current() && !disconnected && appBrowser.isConnected();
    if (!connected()) return cancelled(appBrowser, "connect");
    // default context 全页入桶；窗口未就绪时轮询，等待中持续复核生命周期。
    const deadline = Date.now() + this.appAttachWaitMs;
    let ctx = appBrowser.contexts()[0];
    let bucketPages = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
    while (!bucketPages.length && Date.now() < deadline) {
      await sleep(APP_ATTACH_POLL_MS);
      if (!connected()) return cancelled(appBrowser, "wait-pages");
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

    // 与在途的受管标签页创建串行化，避免桶内页面被晚到的 newPage 覆写。
    const pendingRef = this.pages.get(req.sessionId);
    if (pendingRef?.creating)
      await pendingRef.creating.catch(() => undefined);
    if (!connected()) return cancelled(appBrowser, "wait-creating");
    const main = bucketPages[0]!;
    const title = (await main.title().catch(() => "")) || req.label;
    if (!connected()) return cancelled(appBrowser, "title");

    // 换 app：先摘并关闭同会话旧连接；旧事件按 connId 隔离。
    const replaced: CdpAppRef[] = [];
    for (const [port, appRef] of [...this.cdpApps]) {
      if (appRef.sessionId !== req.sessionId) continue;
      this.cdpApps.delete(port);
      appRef.offPage();
      replaced.push(appRef);
    }
    for (const old of replaced) await old.browser.close().catch(() => undefined);
    if (!connected()) return cancelled(appBrowser, "replace-old");
    // 提交前最后读取一次活页：等待期间的新窗口一并入桶，已关闭的主页不再提交。
    bucketPages = ctx.pages().filter((p) => !p.isClosed());
    if (!connected()) return cancelled(appBrowser, "commit");
    if (!bucketPages.length) {
      await appBrowser.close().catch(() => undefined);
      return { ok: false, error: "未找到可接管页面" };
    }
    const committedMain = bucketPages[0]!;

    const connId = ++this.cdpConnSeq;
    const ref = this.refFor(req.sessionId);
    // 接管前清旧桶与缓存；应用/用户窗口一律不关。
    this.resetRef(ref);
    ref.page = committedMain;
    ref.origin = "app";
    ref.appLabel = req.label;
    ref.appConnId = connId;
    ref.pageUrl = committedMain.url();
    ref.pageTitle = committedMain === main ? title : committedMain.url();
    // 注意：不 setViewportSize —— 应用窗口尺寸归用户/应用自己管。
    for (const p of bucketPages)
      this.adoptAppPage(req.sessionId, ref, p, connId);
    // 后续 popup 自动入桶；断开/回收时经 offPage 摘监听。
    const onCtxPage = (p: Page) => {
      if (this.adoptAppPage(req.sessionId, ref, p, connId)) {
        log.info("browser", "cdp app new page adopted", {
          port: req.port,
          label: req.label,
          sessionId: req.sessionId,
        });
      }
    };
    ctx.on("page", onCtxPage);
    // 断线监听已在首个等待前安装；这里只登记当前连接，不重复挂监听。
    this.cdpApps.set(req.port, {
      browser: appBrowser,
      sessionId: req.sessionId,
      port: req.port,
      label: req.label,
      pid: req.pid,
      connId,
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

  /** app 断连：只清当前连接的桶与监听；旧代/换代事件不误伤新连接。 */
  private onCdpAppGone(port: number, browser: Browser): void {
    const appRef = this.cdpApps.get(port);
    if (!appRef) return;
    // 身份校验：端口会复用，只认「当前登记的那条连接」发来的断开事件。
    if (appRef.browser !== browser) return;
    // 同会话已换 app（异端口新连接）：旧连接迟到断开只清理它自己 —— 绝不 abort
    // 新会话执行段、绝不清新桶/新账本（连接身份单一真源 = PageRef.appConnId）。
    const sessionRef = this.pages.get(appRef.sessionId);
    if (
      sessionRef &&
      sessionRef.origin === "app" &&
      sessionRef.appConnId !== appRef.connId
    )
      return;
    // 新 attach 尚未提交时旧连接断开：只摘旧连接，不把新 attempt 的 epoch 也打断。
    const replacing = [...this.attachingCdp.values()].some(
      (attempt) => attempt.sessionId === appRef.sessionId,
    );
    if (replacing && sessionRef?.appConnId === appRef.connId) {
      this.cdpApps.delete(port);
      appRef.offPage();
      return;
    }
    this.cdpApps.delete(port);
    appRef.offPage();
    this.broker.rejectSession(appRef.sessionId); // 只该会话收口
    this.sessionGate.abort(appRef.sessionId);
    this.actionScopes.abort(appRef.sessionId, "disconnected");
    this.acting.reset(appRef.sessionId);
    this.ledger.clearWhere(
      (r) => r.origin === "app" && r.owner === appRef.sessionId,
      "桌面应用连接已断开",
    );
    const ref = this.pages.get(appRef.sessionId);
    if (ref && ref.origin === "app") this.resetRef(ref);
    log.warn("browser", "cdp app disconnected", {
      port,
      label: appRef.label,
      sessionId: appRef.sessionId,
    });
    this.pushState();
  }

  /** 桶清场：只清非 app（app 走独立连接）；焦点桶被清时焦点让位。
   *  删桶前对每个非 app ref 调 resetRef：在途 execute 持有的孤儿 ref 不得保留
   *  页面/uid/快照/DOM 缓存（迟到回调只写孤儿 ref）。 */
  private clearManagedBuckets(reason = "浏览器连接已断开或已换代"): void {
    for (const [sid, ref] of this.pages) {
      if (ref.origin === "app") continue;
      this.resetRef(ref, reason);
      this.pages.delete(sid);
    }
    this.ledger.clearWhere((r) => r.origin !== "app", reason);
    this.ledger.clearDormantBuiltin();
    if (
      this.focusSessionId !== undefined &&
      !this.pages.has(this.focusSessionId)
    )
      this.focusSessionId = undefined;
  }

  /** 非 app 会话集合：页面桶/执行/锁/推流/作用域并集去 app（审批等待在建页之前）。 */
  private nonAppSessions(): Set<string> {
    const app = new Set<string>();
    for (const [sid, ref] of this.pages) if (ref.origin === "app") app.add(sid);
    for (const appRef of this.cdpApps.values()) app.add(appRef.sessionId);
    const all = [
      ...this.pages.keys(),
      ...this.acting.activeByKey.keys(),
      ...this.locks.keys(),
      ...this.screencasts.keys(),
      ...this.actionScopes.sessions(),
    ];
    return new Set(all.filter((sid) => !app.has(sid)));
  }


  // ------------------------------------------------------------ MCP 注册面

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [this.mcp.acpServer(sessionId)];
  }

  /** claude --mcp-config 配置文件路径：与用户 claudeMcpConfig 合并后按会话物化
   *  （per-session 文件：sessionId env 随会话不同，共享文件会互相覆写）。 */
  claudeMcpConfigPath(sessionId: string): string {
    return this.mcp.claudeConfigPath(sessionId, this.settings.get().claudeMcpConfig);
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值一律 smol-toml 序列化，见
   *  mcpProjection；spawn 走 argv 无 shell 转义）。 */
  codexConfigArgs(sessionId: string): string[] {
    return this.mcp.codexArgs(sessionId);
  }

  /** 未接线的引擎面（opencode 共享 server / antigravity / kimi-KAP）—— 降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info(
      "browser",
      "engine MCP surface not wired, browser tools degraded off for this engine",
      { engine },
    );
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
    await this.mcp.ensure();
    log.info("browser", "mcp endpoint warmed", { httpPort: this.mcp.port });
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

    // P0-5 上传准入（spec §5.8）：先判后执行 —— 被拒路径不拉起 Chrome、不进审批，
    // 但仍进动作历史（ok:false）；realPath 是执行段唯一身份（判定与执行同源）。
    let uploadRealPath: string | undefined;
    if (def.name === "upload_file") {
      const verdict = admitUploadPath(String(args.path), {
        roots: this.uploadRoots(sessionId),
        guardRules: this.settings.get().fsGuard,
      });
      if (!verdict.ok) {
        log.warn("browser", "upload path denied", { sessionId, reason: verdict.reason, pathChars: String(args.path).length });
        this.recordAction(def, `上传被拒绝（${verdict.reason}）`, 0, false, undefined, sessionId);
        return textResult(uploadDeniedText(verdict.reason), true);
      }
      uploadRealPath = verdict.realPath;
    }

    const startedAt = Date.now();
    const summary = summarizeArgs(name, args);
    const sessionEpoch = this.sessionGate.epochOf(sessionId);
    const abortCtl = new AbortController();
    this.sessionGate.trackAbort(sessionId, abortCtl);
    const execution = this.sessionGate.beginPhase(
      sessionId,
      def.tier === "write" ||
        def.tier === "navigate" ||
        def.name === "select_page",
    );
    const assertWriteAllowed = (): void => {
      this.sessionGate.assertWriteAllowed(sessionId);
    };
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
      /** 本次动作是否已按敏感目标逐次审批（执行段 fail-closed 复核用）。 */
      let sensitiveApproved = false;

      const sessInfo = this.sessionInfo?.(sessionId);
      const autoMode = isAutoApproveMode(
        sessInfo?.permissionMode,
        sessInfo?.planMode,
      );
      let retryTarget: { page: Page; url: string } | undefined;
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
        const sensitive = await this.probeActionSensitive(sessionId, def, args);
        if (
          (devtoolsBypass ||
            (!forcedApproval && ((autoMode && !networkBody) || remembered))) &&
          !sensitive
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
          if (sensitive && (def.name === "fill" || def.name === "fill_form")) {
            retryTarget = await this.resolveProbePage(sessionId).then((page) =>
              page ? { page, url: page.url() } : undefined,
            );
          }
          const approved = await this.requestApproval(
            sessionId,
            def,
            args,
            gate.reason,
            memKey,
          );
          if (!approved) {
            const denied = this.deniedByApproval(summary);
            error = denied.error;
            return denied.result;
          }
          // 只有「审批时已识别为敏感目标」才算敏感审批：审批后执行段复核到
          // 敏感字段时不得复用普通写审批放行。
          sensitiveApproved = sensitive;
        }
      } else if (
        def.tier === "write" &&
        autoMode
      ) {
        // decideGate 已按 auto/yolo 放行 write；但 password/支付目标仍要拉回审批。
        if (await this.probeActionSensitive(sessionId, def, args)) {
          retryTarget = await this.resolveProbePage(sessionId).then((page) =>
            page ? { page, url: page.url() } : undefined,
          );
          const approved = await this.requestApproval(
            sessionId,
            def,
            args,
            "敏感字段（password/支付）必须逐次审批",
            grantKey(sessionId, def, args),
          );
          if (!approved) {
            const denied = this.deniedByApproval(summary);
            error = denied.error;
            return denied.result;
          }
          sensitiveApproved = true;
        }
      } // 执行段持会话串行锁：同会话整串排队、跨会话并发；审批等待在锁外。
      let sensitiveRetried = false;
      const retryPageCurrent = (page: Page): boolean => {
        const expectedUrl = retryTarget?.url ?? Reflect.get(page, Symbol.for("cs_probe_url"));
        return (
          !abortCtl.signal.aborted &&
          this.sessionGate.epochOf(sessionId) === sessionEpoch &&
          !page.isClosed() &&
          this.pages.get(sessionId)?.page === page &&
          expectedUrl !== undefined &&
          page.url() === expectedUrl
        );
      };
      while (true) {
        assertWriteAllowed();
        try {
          const result = await this.sessionGate.withLock(sessionId, async () => {
            if (
              abortCtl.signal.aborted ||
              this.sessionGate.epochOf(sessionId) !== sessionEpoch
            )
              return textResult("会话已回收或回合已结束，动作未执行", true);
            if (retryTarget && !retryPageCurrent(retryTarget.page))
              return textResult("敏感审批后页面已变化，未执行写入；请重新核对后再试", true);
            assertWriteAllowed();
            if (sessionId) this.focusSessionId = sessionId;
            return this.run(
              sessionId,
              def,
              args,
              uploadRealPath,
              sensitiveApproved,
              sessionEpoch,
              abortCtl.signal,
              execution,
              retryTarget?.page,
            );
          }, abortCtl.signal, execution);
          const actionOutcome = execution.outcome;

          if (!result.isError && actionOutcome?.pageClosed) {
            error = "动作结果未知：页面已关闭/崩溃，请重新核对页面状态后再试";
            return textResult(error, true);
          }
          ok = !result.isError;
          if (!ok)
            error =
              result.content[0]?.type === "text"
                ? result.content[0].text
                : "执行失败";
          return result;
        } catch (err) {
          if (
            !(err instanceof SensitiveWriteApprovalRequired) ||
            sensitiveApproved ||
            sensitiveRetried
          )
            throw err;
          sensitiveRetried = true;
          if (
            abortCtl.signal.aborted ||
            this.sessionGate.epochOf(sessionId) !== sessionEpoch
          ) {
            error = "会话已回收或回合已结束，动作未执行";
            return textResult(error, true);
          }
          if (!retryPageCurrent(err.page)) {
            error = "敏感审批前页面已变化，未执行写入；请重新核对后再试";
            return textResult(error, true);
          }
          // run 已抛出内部信号并退出锁；等待用户期间其他动作可以正常执行。
          const approved = await this.requestApproval(
            sessionId,
            def,
            args,
            "敏感字段（password/支付）必须逐次审批",
            grantKey(sessionId, def, args),
          );
          if (!approved) {
            const denied = this.deniedByApproval(summary);
            error = denied.error;
            return denied.result;
          }
          if (!retryPageCurrent(err.page)) {
            error = abortCtl.signal.aborted ||
              this.sessionGate.epochOf(sessionId) !== sessionEpoch
              ? "会话已回收或回合已结束，动作未执行"
              : "敏感审批后页面已变化，未执行写入；请重新核对后再试";
            return textResult(error, true);
          }
          sensitiveApproved = true;
          retryTarget = { page: err.page, url: err.page.url() };
        }
      }
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err);
      // 失败出口也收敛已观察事件（spec §5.1）：upload 脱敏 / builtin 页面重建成功 /
      // 其余失败附导航·dialog·页面关闭（判据与文案在 actionScope 叶子，热文件零增长）。
      // 只有 setInputFiles 执行段抛出的错误才走 upload 脱敏：ensure/审批/快照失败
      // 若被改写成「文件不可读」会误导用户，且原始错误不落日志。
      const uploadExecFailed =
        def.name === "upload_file" &&
        err !== null &&
        typeof err === "object" &&
        this.uploadExecErrors.has(err);
      const receipt = actionFailureReceipt({
        err,
        failed: this.failedScopes,
        error: rawError,
        uploadPathChars: uploadExecFailed
          ? String(args.path).length
          : undefined,
        suffix: (scope) => actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p)),
        builtinHost: isBuiltinHost(this.host),
      });
      error = receipt.error;
      if (receipt.ok) ok = true;
      return textResult(receipt.text, receipt.isError);
    } finally {
      this.sessionGate.finishPhase(execution);
      this.sessionGate.untrackAbort(sessionId, abortCtl);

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

  /** 上传授权集（spec §5.8）：会话工作区根 + 应用下载目录（应用自建自写，常量
   *  授权，无需 UI；空串/不存在由准入侧跳过，绝不回落 cwd）。 */
  private uploadRoots(sessionId: string): string[] {
    return [this.sessionInfo?.(sessionId)?.root ?? "", join(app.getPath("downloads"), "CyberSlots")];
  }

  /** playwright 执行体 —— 每个分支只做动作 + 返回预算内回执，页面正文仅经
   *  snapshot（压缩可访问性树）有限下发。页面/uid/快照全走该会话的桶。
   *  uploadRealPath = 准入判定的真实路径（禁止在执行段再 realpath）。 */
  private async run(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    uploadRealPath?: string,
    sensitiveApproved = false,
    sessionEpoch?: number,
    signal?: AbortSignal,
    execution: ExecutionContext = { write: true },
    expectedPage?: Page,
  ): Promise<ToolResult> {
    execution.actionScope = undefined;
    execution.actionSettled = false;
    execution.outcome = undefined;
    const stale = (): boolean =>
      signal?.aborted === true ||
      (sessionEpoch !== undefined && this.sessionGate.epochOf(sessionId) !== sessionEpoch);
    if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
    this.sessionGate.assertWriteAllowed(sessionId);
    // 页面身份类工具在取页前分流：list 不建页；select/close/new 按 pageId 解析。
    // 执行守卫把「会话代次 + 桶身份 + abort」带进叶子：每个 await 后与副作用前
    // 复核，releaseSession/stop 后迟到页绝不入账/导航。
    const guard = this.pageGuard(sessionId, sessionEpoch, signal, execution);
    if (def.name === "list_pages") return this.runListPages(sessionId);
    if (def.name === "select_page")
      return this.runSelectPage(sessionId, args, guard);
    if (def.name === "close_page")
      return this.runClosePage(sessionId, args, guard);
    if (def.name === "new_page")
      return this.runNewPageScoped(sessionId, args, execution, guard);
    const ref = this.refFor(sessionId);
    const page = await this.sessionPage(sessionId, ref);
    // 取页可能等待 newPage/桥绑定：await 后复读会话代次，已回收则绝不执行动作。
    if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
    if (
      expectedPage &&
      (page !== expectedPage ||
        expectedPage.isClosed() ||
        this.pages.get(sessionId)?.page !== expectedPage)
    )
      return textResult("敏感审批后页面已变化，未执行写入；请重新核对后再试", true);
    // 手机端画面观测：仅当该会话正在推流时在 cast 页画空间标注；
    // cast 内部有 150ms cap + 全吞异常，绝不改变动作回执。fill 的注入被叶子
    // 阶段门挡下（敏感检查在 fill case 内），审批通过后由 W3 以 committed 画一次。
    await this.screencasts.get(sessionId)?.annotate(page, def.name, args);
    const timeout = TOOL_TIMEOUT_MS;
    switch (def.name) {
      case "navigate_page": {
        const url = String(args.url ?? "");
        if (!/^https?:\/\//i.test(url))
          return textResult(
            "仅允许 http(s) 导航（file:/javascript: 等被禁止）",
            true,
          );
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "navigate",
          false,
          false,
        );
        await this.scoped(
          sessionId,
          ref,
          scope,
          execution,
          () => gotoResolvingLostLifecycle(page, url, timeout),
          { skipWait: () => true },
        );
        // load 等待后补一次有上限 DOM 静默：消除「导航完立刻 snapshot 拿到中间态」。
        await settleDomQuiet(page);
        await this.refreshPageInfo(ref, page);
        return textResult(
          actionConfirmationText(
            `已导航到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p), { skipNav: true }),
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
          const spilled = this.payloadSpill.spillPayloadResult(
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
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "click",
          args.includeSnapshot === true,
        );
        const uidErr =
          uid !== undefined
            ? await this.scoped(sessionId, ref, scope, execution, () => this.clickByUid(ref, page, uid))
            : undefined;
        if (uid === undefined) {
          await this.scoped(sessionId, ref, scope, execution, () =>
            page.click(selector, {
              timeout: 10_000,
              force: this.isBackgroundAgentPage(sessionId, ref, page),
            }),
          );
        }
        // 导航与 uid 失效同时发生，不能证明点击已执行：保留错误，附已观察
        // 事件供核对（旧实现把「导航带走元素」当成功是假成功）。
        if (uidErr)
          return textResult(
            `${uidErr}${actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p))}`,
            true,
          );
        const base =
          (uid !== undefined ? `已点击 uid=${uid}` : `已点击 ${selector}`) +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
        );
      }
      case "fill": {
        const uid = typeof args.uid === "number" ? args.uid : undefined;
        const selector = String(args.selector ?? "");
        const value = String(args.value ?? "");
        if (uid === undefined && !selector)
          return textResult("fill 需要 uid 或 selector 参数", true);
        // 执行段 fail-closed：审批前探测可能漏判；真正写值前用实际 page 复核，
        // 命中敏感且本次未经敏感审批 → 写入前抛出内部信号，由 execute 锁外补审批。
        const sensitiveBlocked = await sensitiveWriteBlocked(
          page,
          def.name,
          args,
          sensitiveApproved,
        );
        if (stale())
          return textResult("会话已回收或回合已结束，动作未执行", true);
        if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
        // 敏感复核通过后才画：W2 对 fill 以未提交阶段调用，被叶子阶段门挡下；
        // 审批通过后的第二次 run 在这里恰好画一次（spec §4.2 W3 / I35）。
        await this.screencasts.get(sessionId)?.annotate(page, "fill", args, "committed");
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "fill",
          args.includeSnapshot === true,
        );
        const uidErr =
          uid !== undefined
            ? await this.scoped(sessionId, ref, scope, execution, () => this.fillByUid(ref, page, uid, value))
            : await this.scoped(sessionId, ref, scope, execution, () =>
                this.fillBySelector(page, selector, value),
              );
        if (uidErr)
          return textResult(
            `${uidErr}${actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p))}`,
            true,
          );
        const base = `已输入 ${uid !== undefined ? `uid=${uid}` : selector}（${value.length} 字符）`;
        return textResult(
          await this.maybeAppendSnapshot(
            ref,
            scope.activePage,
            base + actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p)),
            args,
          ),
        );
      }
      case "fill_form": {
        const fields = Array.isArray(args.fields)
          ? (args.fields as Array<Record<string, unknown>>)
          : [];
        if (!fields.length)
          return textResult("fill_form 需要非空 fields 数组", true);
        // 执行段 fail-closed：任一 selector 命中敏感且未经敏感审批 → 整批暂停在写入前。
        const sensitiveBlocked = await sensitiveWriteBlocked(
          page,
          def.name,
          args,
          sensitiveApproved,
        );
        if (stale())
          return textResult("会话已回收或回合已结束，动作未执行", true);
        if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "fillForm",
          args.includeSnapshot === true,
        );
        const { filled, failures, unattempted } = await this.scoped(sessionId, ref, scope, execution, async () => {
          let done = 0;
          let attempted = 0;
          const failed: string[] = [];
          for (const field of fields) {
            // 逐项中止判据：导航/弹窗/关页/外部 abort → 后续字段不再填。
            // dialog 是用户确认边界：首个字段弹窗后继续填会越过用户意图。
            if (scope.batchInterrupted) break;
            attempted++;
            const value = String(field?.value ?? "");
            const uid =
              typeof field?.uid === "number" ? field.uid : undefined;
            const selector =
              typeof field?.selector === "string" ? field.selector : "";
            if (uid !== undefined) {
              const err = await this.fillByUid(ref, page, uid, value);
              if (err) {
                failed.push(err);
                continue;
              }
            } else if (selector) {
              try {
                const err = await this.fillBySelector(page, selector, value);
                if (err) {
                  failed.push(err);
                  continue;
                }
              } catch (err) {
                failed.push(
                  `${selector}：${err instanceof Error ? err.message : String(err)}`,
                );
                continue;
              }
            } else {
              failed.push("字段缺少 uid/selector");
              continue;
            }
            done++;
          }
          return {
            filled: done,
            failures: failed,
            unattempted: fields.length - attempted,
          };
        });
        const base =
          `已批量填写 ${filled}/${fields.length} 个字段` +
          `（成功 ${filled} 个，失败 ${failures.length} 个，未尝试 ${unattempted} 个）` +
          (scope.batchInterrupted
            ? scope.interrupted
              ? `（被导航中止，剩余 ${unattempted} 个未填）`
              : scope.outcome.dialogTypes.length > 0
                ? `（被弹窗中止，剩余 ${unattempted} 个未填）`
                : `（被中断中止，剩余 ${unattempted} 个未填）`
            : "") +
          (failures.length
            ? `；首个失败：${truncate(failures[0] ?? "", 120)}`
            : "") +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
          failures.length > 0 || unattempted > 0 || filled === 0,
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
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "scroll",
          args.includeSnapshot === true,
        );
        await this.scoped(sessionId, ref, scope, execution, () => page.mouse.wheel(dx, dy));
        const base =
          `已滚动 ${String(args.direction ?? "down")} ${amount}px` +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
        );
      }
      case "go_back": {
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "history",
          false,
          false,
        );
        try {
          await this.scoped(
            sessionId,
            ref,
            scope,
            execution,
            () => page.goBack({ waitUntil: "domcontentloaded", timeout }),
            { skipWait: () => true },
          );
        } catch (err) {
          return textResult(
            `后退失败（可能没有历史）：${err instanceof Error ? err.message : String(err)}${actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p))}`,
            true,
          );
        }
        await this.refreshPageInfo(ref, page);
        return textResult(
          actionConfirmationText(
            `已后退到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p), { skipNav: true }),
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "go_forward": {
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "history",
          false,
          false,
        );
        try {
          await this.scoped(
            sessionId,
            ref,
            scope,
            execution,
            () => page.goForward({ waitUntil: "domcontentloaded", timeout }),
            { skipWait: () => true },
          );
        } catch (err) {
          return textResult(
            `前进失败（可能没有历史）：${err instanceof Error ? err.message : String(err)}${actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p))}`,
            true,
          );
        }
        await this.refreshPageInfo(ref, page);
        return textResult(
          actionConfirmationText(
            `已前进到 ${page.url()}（${ref.pageTitle ?? ""}）`,
            actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p), { skipNav: true }),
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "reload": {
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "reload",
          false,
          false,
        );
        await this.scoped(
          sessionId,
          ref,
          scope,
          execution,
          () => page.reload({ waitUntil: "domcontentloaded", timeout }),
          { skipWait: () => true },
        );
        await settleDomQuiet(page);
        await this.refreshPageInfo(ref, page);
        return textResult(
          actionConfirmationText(
            `已刷新 ${page.url()}（${ref.pageTitle ?? ""}）`,
            actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p), { skipNav: true }),
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "wait_for": {
        const timeoutMs = clampWaitMs(args.timeoutMs, TOOL_TIMEOUT_MS);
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
        const point = this.pointerCoords(ref, args);
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "clickAt",
          args.includeSnapshot === true,
        );
        await this.scoped(sessionId, ref, scope, execution, () => page.mouse.click(point.x, point.y));
        const base =
          `已点击坐标 (${args.x},${args.y})` +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
        );
      }

      case "hover": {
        const uid = typeof args.uid === "number" ? args.uid : undefined;
        const selector =
          typeof args.selector === "string" && args.selector
            ? args.selector
            : undefined;
        const scope = this.beginActionScope(sessionId, ref, page, "hover", false);
        const err = await this.scoped(sessionId, ref, scope, execution, async (): Promise<
          string | undefined
        > => {
          if (uid !== undefined) {
            const rect = await this.rectByUid(ref, page, uid);
            if (!rect)
              return `uid=${uid} 元素已失效，请重新调用 snapshot`;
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
          return undefined;
        });
        if (err) return textResult(err, true);
        return textResult("已悬停" + actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p)));
      }
      case "upload_file": {
        // selector/path 已过 validateArgs + 准入；执行身份只能是准入返回的 realPath
        // （删除原串兜底：任何新调用绕过准入都必须在执行段显式失败）。
        const selector = String(args.selector);
        if (!uploadRealPath)
          return textResult("上传执行缺少准入路径（内部错误）", true);
        const file = uploadRealPath;
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "upload",
          args.includeSnapshot === true,
        );
        await this.scoped(sessionId, ref, scope, execution, async () => {
          try {
            await page.setInputFiles(selector, file, { timeout: 10_000 });
          } catch (err) {
            // 显式标记「执行段失败」：execute catch 只对这类错误做路径无关脱敏。
            if (err !== null && typeof err === "object")
              this.uploadExecErrors.add(err);
            throw err;
          }
        });
        const base =
          `已上传文件（${file.length} 字符路径）到 ${selector}` +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
        );
      }

      case "press_key": {
        const keys = String(args.keys ?? "");
        if (!keys) return textResult("press_key 需要 keys 参数", true);
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "pressKey",
          args.includeSnapshot === true,
        );
        await this.scoped(sessionId, ref, scope, execution, () => page.keyboard.press(keys));
        return textResult(
          truncate(
            `已按键 ${keys}` + actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p)),
            BUDGET.confirmMaxChars,
          ),
        );
      }
      case "scroll_to_text": {
        const text = String(args.text ?? "");
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "scroll",
          args.includeSnapshot === true,
        );
        try {
          await this.scoped(sessionId, ref, scope, execution, () =>
            page
              .getByText(text, { exact: false })
              .first()
              .scrollIntoViewIfNeeded({ timeout: 10_000 }),
          );
        } catch (err) {
          return textResult(
            `未找到文本：${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
        const base =
          `已滚动到文本（${text.length} 字符）` +
          actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
        return textResult(
          await this.maybeAppendSnapshot(ref, scope.activePage, base, args),
        );
      }

      case "take_screenshot": {
        // 截图给模型前瞬时隐藏标注：ring/box 不得进模型视觉输入（spec §4.6 #16）。
        await this.screencasts.get(sessionId)?.hideOverlay();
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
        const timeoutText = `脚本执行超时（${TOOL_TIMEOUT_MS / 1000}s 未返回；脚本内可能有永不 resolve 的 await/轮询）`;
        const scope = this.beginActionScope(
          sessionId,
          ref,
          page,
          "evaluate",
          args.includeSnapshot === true,
        );
        let actionTimedOut = false;
        const value = await this.scoped(
          sessionId,
          ref,
          scope,
          execution,
          () =>
            withTimeout(
              page.evaluate(script),
              TOOL_TIMEOUT_MS,
              timeoutText,
            ).catch((err: unknown) => {
              // 动作本身超时 → 不做动作后等待（skipWait），只清 dialog。
              actionTimedOut =
                (err instanceof Error ? err.message : String(err)) ===
                timeoutText;
              throw err;
            }),
          { skipWait: () => actionTimedOut },
        );
        const text =
          typeof value === "string" ? value : JSON.stringify(value ?? null);
        return textResult(
          await this.maybeAppendSnapshot(
            ref,
            scope.activePage,
            truncate(text, BUDGET.evalResultMaxChars) +
              actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p)),
            args,
          ),
        );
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

  /** PageToolHost 结构注入：未终态页面在跨会话 list/claim/select 中隔离。 */
  private pageActionPending(page: Page, exceptSessionId?: string): boolean {
    return this.sessionGate.isPageBlocked(page, exceptSessionId);
  }

  /** 页面工具编排已下沉 pageTools.ts（热文件零增长，契约 452）；这里只保留结构注入包装。 */
  private runListPages(sessionId: string): Promise<ToolResult> {
    return runListPages(this as unknown as PageToolHost, sessionId);
  }

  private runSelectPage(
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ): Promise<ToolResult> {
    return runSelectPage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      guard,
    );
  }

  /** new_page 只观察旧页 dialog；旧页由动作主动关闭，close/crash 不得 abort 自己。 */
  private async runNewPageScoped(
    sessionId: string,
    args: Record<string, unknown>,
    execution: ExecutionContext,
    guard?: PageExecutionGuard,
  ): Promise<ToolResult> {
    const ref = this.refFor(sessionId);
    try {
      const page = livePageOf(ref.page);
      if (!page) return await this.runNewPage(sessionId, args, guard);
      const scope = this.beginActionScope(
        sessionId,
        ref,
        page,
        "newPage",
        false,
        false,
        false,
      );
      const result = await this.scoped(
        sessionId,
        ref,
        scope,
        execution,
        () => this.runNewPage(sessionId, args, guard),
        { skipWait: () => true },
      );
      // 动作后事件（dialog 等）与其余工具同一出口；无事件时原样返回（文案零变化）。
      const suffix = actionOutcomeSuffix(scope.outcome, isBuiltinHost(this.host), (p) => this.ledger.idOf(p));
      const first = result.content[0];
      if (!suffix || first?.type !== "text") return result;
      return {
        ...result,
        content: [
          { type: "text", text: first.text + suffix },
          ...result.content.slice(1),
        ],
      };
    } finally {
      guard?.finish?.();
    }
  }

  private runNewPage(
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ): Promise<ToolResult> {
    return runNewPage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      TOOL_TIMEOUT_MS,
      BUDGET.viewport,
      BUILTIN_TAB_ENSURE_TIMEOUT_MS,
      guard,
    );
  }

  private runClosePage(
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ): Promise<ToolResult> {
    return runClosePage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      guard,
    );
  }

  /** 页面工具执行守卫：会话代次 + 桶身份 + abort 三判据（只读判据，不持状态）。 */
  private pageGuard(
    sessionId: string,
    epoch: number | undefined,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): PageExecutionGuard {
    const life = this.lifecycle;
    const finishers: Array<() => void> = [];
    return {
      alive: (ref) =>
        signal?.aborted !== true &&
        (epoch === undefined ||
          this.sessionGate.epochOf(sessionId) === epoch) &&
        this.pages.get(sessionId) === ref,
      discard: (page) =>
        this.discardLatePage(sessionId, page, life !== this.lifecycle),
      track: (page) => {
        if (execution?.actionScope) this.sessionGate.trackPage(sessionId, page);
        else finishers.push(this.sessionGate.trackPageBarrier(sessionId, page));
      },
      finish: () => {
        for (const finish of finishers.splice(0)) finish();
      },
    };
  }

  /** PageToolHost 结构注入：DOM 静默等待（实现在 domQuiet.ts 叶子）。 */
  private settleDomQuiet(
    page: Page,
    capMs = SETTLE_QUIET_CAP_MS,
  ): Promise<void> {
    return settleDomQuiet(page, capMs);
  }

  /** PageToolHost 结构注入（new_page 的 carryUrl 导航）：实现在 navProbe.ts 叶子。 */
  private gotoResolvingLostLifecycle(
    page: Page,
    url: string,
    timeout: number,
  ): Promise<void> {
    return gotoResolvingLostLifecycle(page, url, timeout);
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

  /** 审批前 host 归域：只读解析在 probePage.ts 叶子。 */
  private async inspectContextHost(sessionId: string): Promise<string> {
    return probeContextHost(this as unknown as ProbePageHost, sessionId);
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
    return textResult(formatErrorEntriesResult(snap, snap.consoleErrors).text);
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
    return textResult(formatErrorEntriesResult(snap, snap.netErrors).text);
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
    // 整形/脱敏在 dataTools.ts（纯函数）；采集与落盘接线留在本类。
    const out = formatConsoleResult(snap, limit);
    log.info("browser", "console buffer exported", {
      sessionId,
      origin: hostOf(snap.url),
      count: out.count,
    });
    // 大载荷落盘；写文件失败/未超阈值 → 原样返回（既有行为兜底）。
    return textResult(
      this.payloadSpill.spillPayloadResult(
        sessionId,
        "get_console",
        out.text,
        BUDGET.payloadHeadMaxChars,
      ) ?? out.text,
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
    // includeBody：批量取体（缓冲优先/超时/熔断/OOPIF 路由在宿主侧）。
    const bodies = includeBody
      ? await wb.agentNetworkBodies(sessionId, tabId, snap.network.slice(-limit).map((e) => e.id))
      : undefined;
    const out = formatNetworkResult(snap, limit, includeBody, bodies);
    log.info("browser", "network buffer exported", {
      sessionId,
      origin: hostOf(snap.url),
      count: out.count,
      includeBody,
      failures: countNetworkBodyFailures(bodies),
    });
    // 大载荷落盘；写文件失败/未超阈值 → 原样返回（既有行为兜底）。
    return textResult(
      this.payloadSpill.spillPayloadResult(
        sessionId,
        "get_network",
        out.text,
        BUDGET.payloadHeadMaxChars,
      ) ?? out.text,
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
    // 整形在 dataTools.ts（values=false 时不回传 value，只给 key/chars）。
    const out = formatStorageResult(snap, values);
    log.info("browser", "localStorage exported", {
      sessionId,
      origin: snap.origin,
      count: out.count,
      values,
      keys: keys?.length ?? 0,
    });
    return textResult(out.text);
  }

  // ------------------------------------------------------------ 大载荷落盘

  /** 完整载荷写盘（fs 实现在 payloadSpill.ts）：独立成实例方法 = 保留「磁盘写
   *  失败 → 调用方回落既有出口」的测试注入点（BrowserService.test.ts）。 */
  private spillPayload(
    sessionId: string,
    tool: string,
    text: string,
  ): string | undefined {
    return writePayloadFile(sessionId, tool, text);
  }

  /** 把页面绑定为会话活动页（new_page 等新建/切换路径共用）：摘旧监听、失效
   *  旧 CDP 会话与 uid/敏感缓存；不负责关闭旧页（调用方按 ownsPage 决定）。
   *  openerId 仅动作作用域认领 popup 时传入（落账本，供后续落位使用）。 */
  private bindRefPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    ownsPage: boolean,
    openerId?: string,
  ): PageRecord {
    // 桶身份守卫：会话已回收/已换代（pages 里的桶不再是这个 ref）时绝不写桶，
    // 否则迟到绑定会把页面挂到已释放会话上（迟到 newPage 的主要漏口）。
    if (this.pages.get(sessionId) !== ref)
      throw new Error("会话页面桶已回收，拒绝绑定");
    if (this.sessionGate.isPageBlocked(page))
      throw new Error("页面上一动作仍在收口，暂不可认领");
    // 先同步认领/复核归属，再写 ref/watch：任何 await 之后其他会话可能已认领
    // 同一 Page（TOCTOU）。ledger 已归他人时绝不把 ref.page 指过去。
    const rec = this.ledger.bind(page, {
      origin: "browser",
      ownsPage,
      owner: sessionId,
      openerId,
    });
    if (rec.owner !== undefined && rec.owner !== sessionId)
      throw new Error("页面已被其他会话认领，拒绝绑定");
    if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
      throw new Error("页面已被其他会话认领，拒绝绑定");
    this.watchPage(sessionId, ref, page);
    void this.dropPageCdp(ref);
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
    return rec;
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

  // ------------------------------------------------------------ 动作作用域

  /** 创建动作作用域（spec §5.1）：监听先于动作装好，动作后由 afterAction 有界收敛。
   *  快照作用页随 popup 认领切换（scope.activePage），不回落入参页。 */
  private beginActionScope(
    sessionId: string,
    ref: PageRef,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
    allowPopups = true,
    pageLifecycle = true,
  ): ActionScope {
    const startedAt = Date.now();
    const timings = {
      navGraceMs: ACT_GRACE_KINDS.has(kind) ? ACT_NAV_GRACE_MS : 0,
      navLoadCapMs: NAV_LOAD_CAP_MS,
      settleCapMs: includeSnapshot ? DOM_QUIET_CAP_MS : SETTLE_QUIET_CAP_MS,
      totalCapMs: ACT_TOTAL_POST_CAP_MS,
      dialogCapMs: ACT_DIALOG_CAP_MS,
    };
    const scope = createActionScope(page, timings, {
      waitNavigated: (p, signal) =>
        this.waitActionNavigated(p, startedAt, timings.navLoadCapMs, signal),
      settle: (p, capMs, signal) => settleDomQuiet(p, capMs, signal),
      claimPopup: (popup, activate) => this.claimActionPopup(sessionId, ref, popup, activate),
      // builtin 桥无 openerId（静态不可能有 Playwright popup）；app 页由 context 纳管；
      // 导航/新建页档按 spec §5.2 不装 popup（只负责 dialog）。
      popups: shouldWatchPopups(allowPopups, ref.origin, isBuiltinHost(this.host)),
      pageLifecycle,
    });
    // 登记本会话在途作用域：turnEnded/releaseSession/断连可立即 abort（spec Δ7）。
    this.actionScopes.add(sessionId, scope);
    return scope;
  }

  /** 动作体统一收口：outcome 只写本 execute 的上下文；页面屏障等真实 actionSettled。 */
  private async scoped<T>(
    sessionId: string,
    ref: PageRef,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ): Promise<T> {
    execution.actionScope = scope;
    execution.actionSettled = false;
    void scope.actionSettled.then(() => {
      if (execution.actionScope === scope) execution.actionSettled = true;
    });
    if (execution.write) this.sessionGate.trackWrite(sessionId, scope);
    try {
      return await runTrackedAction(scope, action, this.failedScopes);
    } finally {
      this.sessionGate.recordOutcome(execution, scope.outcome);
      try {
        await scope.afterAction({ skipWait: opts?.skipWait?.() === true });
      } finally {
        // 只在作用页仍是活动页时刷新（new_page 等动作会把 ref.page 换成新页）。
        refreshActivePage(ref.page, scope, (page) =>
          this.refreshPageInfoAsync(ref, page, sessionId),
        );
        await scope.dispose();
        this.actionScopes.remove(sessionId, scope);
      }
    }
  }

  /** popup 事件回调内的同步认领（spec §5.1）：绑账本/桶 + 挂 close/crash；无 await 窗口。 */
  private claimActionPopup(
    sessionId: string,
    ref: PageRef,
    popup: Page,
    activate: boolean,
  ): void {
    // 会话桶已被回收/换代：迟到 popup 绝不入账（更不得写回已释放会话）。
    if (this.pages.get(sessionId) !== ref) return;
    const openerId = this.ledger.idOf(ref.page);
    if (activate) {
      this.bindRefPage(
        sessionId,
        ref,
        popup,
        this.host.mode === "managed",
        openerId,
      );
    } else {
      // 后续 popup：只入账 + 挂 close/crash，不抢 ref.page；关闭时释放账本。
      const rec = this.ledger.bind(popup, {
        origin: "browser",
        ownsPage: this.host.mode === "managed",
        owner: sessionId,
        openerId,
      });
      // popup 也可能已被其他会话先认领：绝不把对方页面挂进本会话监听。
      if (rec.owner !== undefined && rec.owner !== sessionId) return;
      if (rec.owner === undefined) this.ledger.claim(rec.id, sessionId);
      const onGone = (): void => {
        this.ledger.markStale(rec.id, "页面已关闭");
        this.ledger.release(popup);
      };
      popup.once("close", onGone);
      popup.once("crash", onGone);
    }
    this.sessionGate.trackPage(sessionId, popup);
    void this.refreshPageInfo(ref, popup);
    log.info("browser", "popup claimed during action", {
      sessionId,
      pageId: this.ledger.idOf(popup),
    });
  }

  /** 等本次动作的文档就绪：managed/everyday 用 waitForLoadState（导航已 commit 时
   *  立即返回，P3-D）；builtin 桥在跨域重定向链丢 Page.lifecycleEvent，改轮询文档
   *  探针（同 gotoResolvingLostLifecycle 的兜底，但不要「文档年龄」判据 —— 动作期
   *  已观察到导航，见 probeNavigatedDocument 的 requireFresh）。 */
  private async waitActionNavigated(
    page: Page,
    startedAt: number,
    capMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!isBuiltinHost(this.host)) {
      await page.waitForLoadState("domcontentloaded", {
        signal,
        timeout: capMs,
      });
      return;
    }
    let targetHost = "";
    try {
      targetHost = new URL(page.url()).hostname.toLowerCase();
    } catch {
      return; // 不可解析（about:blank 等）：没有可等的文档
    }
    const deadline = startedAt + capMs;
    while (!signal.aborted && Date.now() < deadline) {
      if (
        await probeNavigatedDocument(
          page,
          targetHost,
          Date.now() - startedAt,
          false,
        )
      )
        return;
      await sleep(NAV_READY_POLL_MS);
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
    // 审批面摘要（title + preview.summary）与审计面分离：upload 只给 basename，
    // 完整路径不出主进程（手机端 ActionPreview 渲染 summary，spec §5.8）。
    const approvalText = approvalSummary(def.name, args);
    const preview = await this.buildPreview(def, args, approvalText, sessionId);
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
        title: `${L('[浏览器]', '[Browser]')} ${approvalText}`,
        body: reason,
        options: approvalOptions,
        origin: "browser",
        browserAction: preview,
      },
    };
    const grantOnAllow =
      def.tier === "inspect" &&
      !forcedApproval &&
      this.settings.get().browserUse.devtoolsReadPolicy === "session";
    // 发送/挂起/超时收尾统一交给 ApprovalBroker（叶子模块，见 infra/approvalBroker）。
    const approved = this.broker.request({
      sessionId,
      envelope,
      memKey,
      grantOnAllow,
    });
    log.info("browser", "approval requested", {
      requestId,
      sessionId,
      tool: def.name,
      tier: def.tier,
    });
    return approved;
  }
  /** 审批未通过出口（断连/拒绝文案见 approvalText.ts）。 */
  private deniedByApproval(summary: string): { error: string; result: ToolResult } {
    const d = approvalDenial(summary, !!this.pwBrowser?.isConnected());
    return { error: d.error, result: textResult(d.text, true) };
  }

  /** SessionManager 应答路由的落点（requestId 前缀 `browser:` 已被拦截判定）。
   *  'allow'/'allow_session' 判通过；'allow_session' 额外把本动作写入「本会话
   *  允许」记忆（有 memKey 可归键时）。 */
  answerPermission(requestId: string, optionId?: string): void {
    this.broker.answer(requestId, optionId);
  }

  /** 审批卡动作回放素材：实现在 actionPreview.ts 叶子，门面签名不变。 */
  private async buildPreview(
    def: BrowserToolDef,
    args: Record<string, unknown>,
    summary: string,
    sessionId: string,
  ): Promise<BrowserActionPreview> {
    return buildActionPreview(
      this as unknown as ActionPreviewHost,
      def,
      args,
      summary,
      sessionId,
    );
  }

  /** fill/fill_form 敏感目标探测（password/支付字段）：直通豁免判定与审批卡
   *  高亮共用同一份逻辑。uid 走最近快照重建的 sensitiveUids 集合（零 CDP 开销），
   *  selector 走「只读解析现有页」探测（含未认领页 / builtin 活动 tab，不建页）。 */
  private async probeActionSensitive(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    return probeActionSensitive(
      this as unknown as ActionSensitiveHost,
      sessionId,
      def,
      args,
    );
  }

  /** 审批前只读页面解析（实现与 fail-closed 探测在 probePage.ts 叶子）。 */
  private resolveProbePage(sessionId: string): Promise<Page | undefined> {
    return resolveProbePage(this as unknown as ProbePageHost, sessionId);
  }

  /** fill/fill_form 敏感字段探测：只读解析现有页后探测；无页返回 false。 */
  private async probeSensitive(
    sessionId: string,
    selector: string,
  ): Promise<boolean> {
    try {
      const page = await this.resolveProbePage(sessionId);
      return page ? await probeSensitiveSelector(page, selector) : false;
    } catch {
      return false;
    }
  }

  /** 截图与离屏降级：实现在 screenshot.ts 叶子，测试注入点签名不变。 */
  private async captureJpeg(
    ref: PageRef,
    page: Page,
  ): Promise<string | undefined> {
    return this.screenshot.captureJpeg(ref, page);
  }

  /** 页面信息刷新：实现在 pageRuntime.ts 叶子，迟到结果不写回。 */
  private async refreshPageInfo(ref: PageRef, page: Page): Promise<void> {
    return refreshRuntimePageInfo(this as unknown as PageRuntimeHost, ref, page);
  }

  private refreshPageInfoAsync(
    ref: PageRef,
    page: Page,
    sessionId: string,
  ): void {
    return refreshRuntimePageInfoAsync(
      this as unknown as PageRuntimeHost,
      ref,
      page,
      sessionId,
    );
  }

  // ------------------------------------------------------------ 审计

  /** 动作历史：实现在 actionHistory.ts 叶子，门面签名不变。 */
  private recordAction(
    def: BrowserToolDef,
    summary: string,
    durationMs: number,
    ok: boolean,
    error?: string,
    sessionId?: string,
  ): void {
    return this.actionHistory.record(def, summary, durationMs, ok, error, sessionId);
  }
}
