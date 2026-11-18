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
  type Dialog,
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
  RemoteInputAction,
} from "@shared/types";

import type { SettingsStore } from "../config/settings";
import { L } from "../i18n";
import { log } from "../log/logger";
import { sleep, withTimeout } from "../util/async";
import { ActingLedger } from "../actingLedger";
import { ApprovalBroker, ApprovalEnvelopeRouter } from "../infra/approvalBroker";
import { MCP_CALL_BODY_MAX, McpLoopback } from "../infra/mcpLoopback";
import { BROWSER_MCP as MCP_SERVER } from "../infra/mcpServerScript";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import {
  attachCdpAppImpl,
  repointAppPageImpl,
  type BrowserCdpAppHost,
} from "./browserCdpApp";
import {
  BUILTIN_CDP_PROBE_TIMEOUT_MS,
  buildBrowserSnapshot,
  clickBrowserUid,
  fillBrowserSelector,
  fillBrowserUid,
  maybeAppendBrowserSnapshot,
  pointerCoordsImpl,
  rectBrowserByUid,
  snapshotResilientImpl,
  type BrowserDomHost,
  type ClickUidOptions,
} from "./browserDomTools";
import { executeBrowserToolImpl, type BrowserExecuteHost, type SessionInfoResolver } from "./browserExecuteGate";
import {
  TOOL_TIMEOUT_MS,
  runBrowserToolBody,
  type BrowserToolRunHost,
  type InlineDialogOptions,
} from "./browserToolRunner";
import {
  actionOutcomeSuffix,
  createActionScope,
  emulationTimeoutMultiplier,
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
import { BrowserScreenshot, type CapturedImageResult, type ScreenshotCaptureOptions } from "./screenshot";
import { VISUAL_COMPARE_MAX_PIXELS } from "./visualCompareTool";
import { dismissPendingDialog } from "./inputTools";
import { approvalDenial } from "./approvalText";
import { createBrowserHost } from "./hostFactory";
import { agentNewTabWithCleanup, isBuiltinHost, selectBuiltinActionTarget, type BrowserHostLike } from "./hostTypes";
import {
  NAV_READY_POLL_MS,
  gotoResolvingLostLifecycle,
  probeNavigatedDocument,
  type NavWaitUntil,
} from "./navProbe";
import { newPageLedger, PageTargetCache, type PageRecord } from "./pageIdentity";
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
  probeInspectContext,
  probeSensitiveSelector,
  resolveProbePage,
  type ActionSensitiveHost,
  type InspectContextSnapshot,
  type ProbePageHost,
} from "./probePage";
import { UidRegistry } from "./snapshot";
import { isBlankPage } from "./snapshotWire";
import {
  runClosePage,
  runListPages,
  runNewPage,
  runSelectPage,
  runShowPage,
  type PageExecutionGuard,
  type PageToolHost,
} from "./pageTools";
import { textResult, type PageToolResult } from "./toolResult";
import {
  clearMockRoutes,
  rebindMockStateOnPageChange,
  resetMockState,
  syncSessionMockRoutesToPage,
} from "./mockTools";
import { runNetworkErrorsTool, runNetworkTool, type NetworkToolHost } from "./networkTool";
import { PwDebugCollector } from "./pwDebugCollector";
import {
  runClearConsoleTool,
  runConsoleErrorsTool,
  runConsoleTool,
  type ConsoleToolHost,
} from "./consoleTool";
import { runStorageTool, type StorageToolHost } from "./storageTool";
import { runAuditPageTool, type AuditToolHost } from "./auditTool";
import { runVerifyPageTool } from "./verifyTool";
import { recentVerifyFailureContext, resolveDomSourceAttribution } from "./sourceAttribution";
import { disposeIssuesCollector } from "./diagnosticsTool";
import { disposeCodeCoverage } from "./coverageTool";
import { disposePerfTrace } from "./performanceTool";
import { disposeAgentRecording } from "./screencastTool";
import { admitSavePath } from "./screenshotTool";
import { createPayloadSpiller, payloadDirOf, writePayloadFile } from "./payloadSpill";
import {
  BUDGET,
  BROWSER_TOOLS,
  GrantMemory,
  requiresPerCallApproval,
  approvalSummary,
  type BrowserToolDef,
} from "./policy";
import { filterBrowserToolsByProfile } from "./schemaProfiles";
import { BrowserScreencast, jpegSize, redactUrlForMeta, type ScreencastFrameOut, type ScreencastProfile, type ScreencastStateOut } from "./browserScreencast";
import { ScreencastRegistry } from "./screencastRegistry";

const APPROVAL_TIMEOUT_MS = 120_000;

/** CDP 接管：等待应用窗口出现的上限（窗口未就绪时应用可能仍在加载）。 */
const APP_ATTACH_WAIT_MS = 5_000;
const APP_ATTACH_POLL_MS = 250;
/** 内置模式：ensureAgentTab（建组/空白页加载/debugger 初始化）的总预算。 */
const BUILTIN_TAB_ENSURE_TIMEOUT_MS = 10_000;
/** 内置模式：CDP attach/detach 探测收尾的短超时，避免旧连接拖住释放。 */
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
  "drag",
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

/** 工具回执形状：单一真源在 toolResult.ts（契约 202），此处只保留本地别名。 */
type ToolResult = PageToolResult;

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
  /** 已被当前 ActionScope 接收处理的 Dialog 实例（防持久监听与作用域双收）。 */
  private readonly handledDialogs = new WeakSet<Dialog>();
  /** sessionId → 标签页桶（页面/uid/快照全按会话隔离）。 */
  private readonly pages = new Map<string, PageRef>();
  /** 页面身份账本（P0-2）：pageId/owner/builtin 键唯一真源；PageRef 不新增身份字段。 */
  private readonly ledger = newPageLedger();
  /** O(1) targetId <-> Page 缓存（减少 N tab 扫描时的重复 CDP 探测）。 */
  private readonly targetCache = new PageTargetCache();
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
    // mock_route 单步响应体最高支持 1MiB（含 base64/batch 封装）：loopback 放宽至 4MiB 以对齐 schema 承诺。
    maxBodyBytes: Math.max(MCP_CALL_BODY_MAX, 4 * 1024 * 1024),
  });
  /** 后台（managed / everyday / app）模式 Playwright 调试事件采集器。 */
  private readonly pwDebug = new PwDebugCollector();
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  /** 审批挂起通道（发送/挂起/超时/应答/回收收尾的唯一持有者）。 */
  private readonly broker = new ApprovalBroker({
    timeoutMs: APPROVAL_TIMEOUT_MS,
    scope: "browser",
    send: (envelope) => this.envelopeRouter.emit(this.target, IPC.engineEvent, envelope),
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

  private readonly envelopeRouter = new ApprovalEnvelopeRouter();

  /** 注册远程控制旁路回调（RemoteService；undefined = 取消）。 */
  setActionTap(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.envelopeRouter.setActionTap(cb);
  }

  /** 注册主进程统一事件出口，替代服务内裸发 `IPC.engineEvent`。 */
  setExternalEmitter(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.envelopeRouter.setExternalEmitter(cb);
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
    const ref = this.pages.get(sessionId);
    if (ref) void dismissPendingDialog(ref);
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
    this.targetCache.clear();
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
    const mockCleanup = Promise.all(
      [...this.pages.values()]
        .filter((ref) => ref.origin !== "app")
        .flatMap((ref) => [
          clearMockRoutes(ref),
          disposeAgentRecording(ref),
          disposePerfTrace(ref),
          disposeCodeCoverage(ref),
        ]),
    );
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
    await Promise.all([stops, mockCleanup]);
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
    this.targetCache.clear();
    await Promise.all([
      ...[...this.pages.values()].map((ref) => dismissPendingDialog(ref)),
      ...[...this.pages.values()].map((ref) => clearMockRoutes(ref)),
      ...[...this.pages.values()].map((ref) => disposeAgentRecording(ref)),
      ...[...this.pages.values()].map((ref) => disposePerfTrace(ref)),
      ...[...this.pages.values()].map((ref) => disposeCodeCoverage(ref)),
      ...[...this.pages.values()].map((ref) => this.closeIsolatedContexts(ref)),
    ]).then(() => this.closeQuietly(browser, "stop"));
    for (const ref of this.pages.values()) {
      disposeIssuesCollector(ref);
      ref.lastPerfReport = undefined;
    }
    this.pwDebug.detachAll();
    // CDP 接管的 app 连接一并断开（connectOverCDP 的 close 只拆 WebSocket
    // 连接，不杀目标应用进程 —— 见 attachCdpApp 注释）；context 'page' 监听随摘。
    for (const [port, appRef] of this.cdpApps) {
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    await Promise.all([...this.pages.values()].map((ref) => this.dropPageCdp(ref)));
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
      await dismissPendingDialog(ref);
      await clearMockRoutes(ref);
      await disposeAgentRecording(ref);
      await disposePerfTrace(ref);
      await disposeCodeCoverage(ref);
      await this.dropPageCdp(ref);
      await this.closeIsolatedContexts(ref);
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
    this.targetCache.clear();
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

  private closeIsolatedContexts(ref: PageRef): Promise<void> {
    const ctxs = [...(ref.isolatedContexts?.values() ?? [])];
    ref.isolatedContexts?.clear();
    ref.isolatedContextOfPage?.clear();
    if (!ctxs.length) return Promise.resolve();
    return Promise.all(ctxs.map((c) => c.close().catch(() => undefined))).then(() => undefined);
  }

  private async createIsolatedContext(
    sessionId: string,
    ref: PageRef,
    isolatedSpec: boolean | string,
  ): Promise<{ context: BrowserContext; key: string; ephemeral: boolean }> {
    const browser = this.pwBrowser;
    if (!browser || typeof browser.newContext !== "function") {
      throw new Error("当前宿主不支持 isolatedContext（Browser.newContext 不可用）");
    }
    const ephemeral = isolatedSpec === true;
    const key = ephemeral
      ? `ephemeral:${(ref.isolatedSeq = (ref.isolatedSeq ?? 0) + 1)}`
      : `name:${String(isolatedSpec)}`;
    if (!ephemeral) {
      const existing = ref.isolatedContexts?.get(key);
      if (existing) return { context: existing, key, ephemeral };
    }
    const ctx = await browser.newContext();
    if (this.pages.get(sessionId) !== ref) {
      await ctx.close().catch(() => undefined);
      throw this.staleSessionError();
    }
    (ref.isolatedContexts ??= new Map()).set(key, ctx);
    return { context: ctx, key, ephemeral };
  }

  /** 摘账本活记录：ref 当前持有的页（活动页 + app/builtin 多页）全部标 stale。 */
  private releaseRefPages(ref: PageRef, reason: string): void {
    const pages = new Set<Page>();
    if (ref.page) pages.add(ref.page);
    for (const p of ref.appPages) pages.add(p);
    for (const p of ref.isolatedContextOfPage?.keys() ?? []) pages.add(p);
    for (const p of pages) {
      this.pwDebug.detach(p);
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
    resetMockState(ref);
    void dismissPendingDialog(ref);
    ref.emulation = undefined;
    this.releaseRefPages(ref, reason);
    void this.closeIsolatedContexts(ref);
    ref.offPage?.();
    void this.dropPageCdp(ref);
    ref.page = undefined;
    ref.creating = undefined;
    ref.pageUrl = undefined;
    ref.pageTitle = undefined;
    ref.screenshot = undefined;
    ref.screenshotUrl = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.shotClipMap = undefined;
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
    ref.lastSnapshotBoxes = undefined;
    ref.userTabExplicit = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
  }

  /** 页面级 CDP 缓存与 freshness：实现在 pageRuntime.ts 叶子。 */
  private async getPageCdp(ref: PageRef, page: Page): Promise<CDPSession> {
    return getRuntimePageCdp(this as unknown as PageRuntimeHost, ref, page);
  }

  private dropPageCdp(ref: PageRef): Promise<void> {
    disposeIssuesCollector(ref);
    ref.lastPerfReport = undefined;
    return dropRuntimePageCdp(ref, () => [
      ...(ref.recording ? [disposeAgentRecording(ref)] : []),
      ...(ref.perfTrace ? [disposePerfTrace(ref)] : []),
      ...(ref.coverage ? [disposeCodeCoverage(ref)] : []),
    ]);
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
    this.pwDebug.ensureAttached(page);
    const onGone = () => this.onPageGone(sessionId, ref, page);
    const onDialog = (dialog: Dialog) => {
      if (this.handledDialogs.has(dialog)) return;
      this.capturePendingDialog(ref, page, dialog);
    };
    page.on("close", onGone);
    page.on("crash", onGone);
    page.on("dialog", onDialog);
    ref.offPage = () => {
      page.off?.("close", onGone);
      page.off?.("crash", onGone);
      page.off?.("dialog", onDialog);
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
      // 面板在回合中途收起/被遮挡：若 agent 显式选过用户 tab 则原地切换至最近已知视口的后台虚拟视口，
      // 保留该 user tab 登录态与 DOM；否则维持既有静默转 agent 后台页行为。
      if (isBuiltinHost(this.host) && !this.host.agentViewReady(sessionId)) {
        const owner = ref.builtinPageMeta.get(ref.page)?.owner;
        if (owner === "user") {
          if (ref.userTabExplicit) {
            const meta = ref.builtinPageMeta.get(ref.page);
            const lastVp = this.host.agentLastKnownViewport?.(sessionId);
            if (meta) {
              this.host.agentSetBackgroundViewport(
                sessionId,
                meta.tabId,
                lastVp?.width ?? BUDGET.viewport.width,
                lastVp?.height ?? BUDGET.viewport.height,
                { pinned: true },
              );
            }
            return ref.page;
          }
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
    const isVisible = live ? (live.visible ?? (live.active && host.agentViewReady(sessionId))) : false;
    return !isVisible;
  }

  /** 后台 agent 页虚拟视口：0×0 WCV 下给页面正常布局视口（响应式/懒加载/元素
   *  点击都依赖它），不可见属性不变；meta 缺失时静默跳过。 */
  private applyBuiltinBackgroundViewport(
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts?: {
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
      pinned?: boolean;
    },
  ): void {
    const host = this.host;
    if (!isBuiltinHost(host)) return;
    const meta = ref.builtinPageMeta.get(page);
    if (!meta) return;
    const width = opts?.width ?? BUDGET.viewport.width;
    const height = opts?.height ?? BUDGET.viewport.height;
    const hasExtra =
      opts?.deviceScaleFactor !== undefined ||
      opts?.mobile !== undefined ||
      opts?.pinned !== undefined;
    if (hasExtra) {
      host.agentSetBackgroundViewport(sessionId, meta.tabId, width, height, {
        ...(opts?.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
        ...(opts?.mobile !== undefined ? { mobile: opts.mobile } : {}),
        ...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
      });
    } else {
      host.agentSetBackgroundViewport(sessionId, meta.tabId, width, height);
    }
    if (meta.owner === "agent" && ref.emulation?.emulateFocus !== false) {
      void this.getPageCdp(ref, page)
        .then((cdp) => cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }))
        .catch(() => undefined);
    }
  }

  private clearBuiltinViewportOverride(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): void {
    const host = this.host;
    if (!isBuiltinHost(host)) return;
    const meta = ref.builtinPageMeta.get(page);
    if (!meta) return;
    host.agentClearBackgroundViewport?.(sessionId, meta.tabId);
  }

  /** 显式设置当前页逻辑视口（builtin 走 enableDeviceEmulation + CDP；browser 走 setViewportSize + CDP）。 */
  private async setPageViewport(
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void> {
    const width = Math.max(1, Math.min(4096, Math.round(opts.width)));
    const height = Math.max(1, Math.min(4096, Math.round(opts.height)));
    const dsf = opts.deviceScaleFactor ?? 1;
    const mobile = opts.mobile ?? false;
    // 视口/DPR 改变使既有截图像素→CSS 缩放基准失效；清空以防后续 space:"shot" 错算。
    ref.shotScale = undefined;
    ref.shotClipMap = undefined;
    ref.screenshot = undefined;
    ref.screenshotUrl = undefined;
    ref.screenshotAt = 0;
    let applied = false;
    if (isBuiltinHost(this.host) && ref.builtinPageMeta.get(page)) {
      this.applyBuiltinBackgroundViewport(sessionId, ref, page, {
        width,
        height,
        deviceScaleFactor: dsf,
        mobile,
        pinned: true,
      });
      applied = true;
    } else {
      try {
        await page.setViewportSize({ width, height });
        applied = true;
      } catch {
        /* 继续尝试 CDP 覆盖 */
      }
    }
    const cdp = await this.getPageCdp(ref, page).catch(() => undefined);
    if (cdp) {
      const cdpOk = await cdp
        .send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: dsf,
          mobile,
          screenWidth: width,
          screenHeight: height,
        })
        .then(() => true)
        .catch(() => false);
      if (cdpOk) applied = true;
    }
    if (!applied) {
      throw new Error("设置视口失败（页面可能正处于导航或 CDP 未就绪）");
    }
  }

  /** emulate 的视口重置入口：先清截图缓存（与 setPageViewport 同口径），后台页再清 CDP 覆写，
   *  最后交宿主解除 pinned 并恢复默认/组预设视口。 */
  private async clearViewportOverride(sessionId: string, ref: PageRef, page: Page): Promise<void> {
    ref.shotScale = undefined;
    ref.shotClipMap = undefined;
    ref.screenshot = undefined;
    ref.screenshotUrl = undefined;
    ref.screenshotAt = 0;
    if (!isBuiltinHost(this.host)) return;
    if (this.isBackgroundAgentPage(sessionId, ref, page)) {
      const cdp = await this.getPageCdp(ref, page).catch(() => undefined);
      if (cdp) {
        await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      }
    }
    this.clearBuiltinViewportOverride(sessionId, ref, page);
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
      void syncSessionMockRoutesToPage(ref, page);
      return;
    }
    ref.appPages.add(page);
    ref.builtinPageMeta.set(page, { ...meta });
    if (!ref.origin || ref.origin !== "builtin") ref.origin = "builtin";
    void syncSessionMockRoutesToPage(ref, page);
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
          ...(typeof t.visible === "boolean" ? { visible: t.visible } : {}),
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
    ref.screenshotUrl = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.shotClipMap = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.lastSnapshotBoxes = undefined;
    ref.userTabExplicit = undefined;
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
    if (ref.page !== page) {
      void rebindMockStateOnPageChange(ref, page);
    }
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
    const cached = this.targetCache.get(targetId) as Page | undefined;
    if (cached) {
      if (!cached.isClosed() && !claimed.has(cached) && (await this.isPageOperational(cached))) {
        return cached;
      }
      this.targetCache.deletePage(cached);
    }
    for (const p of [...this.context().pages()].reverse()) {
      const mapped = this.targetCache.targetOf(p);
      if (p.isClosed() || claimed.has(p) || (mapped !== undefined && mapped !== targetId)) continue;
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
        const discoveredId = info.targetInfo?.targetId;
        if (discoveredId) this.targetCache.bind(discoveredId, p);
        // targetId 命中只说明「Playwright 知道这个 Page」；CRPage 初始化失败时
        // Page 会带着 dummy frame 出现在 context 里，后续 goto 直接报
        // Frame has been detached。补一次无害 JS 探测，确认 frame 真能执行。
        if (
          discoveredId === targetId &&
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

  /** app 活动页落位：清已关页并换页清 UID/快照；桶空返回 undefined。 */
  private repointAppPage(sessionId: string, ref: PageRef): Page | undefined {
    return repointAppPageImpl(this.cdpAppHost(), sessionId, ref);
  }

  /** 标签页关闭/崩溃事件：受管桶整桶重置（不影响其他会话）；app 多页桶只把
   *  该页清出桶，活动页被关时落位剩余页，桶空才整桶重置（语义同单页：下次
   *  调用回落受管标签页）。焦点桶变动时推送面板。 */
  private onPageGone(sessionId: string, ref: PageRef, page: Page): void {
    this.targetCache.deletePage(page);
    this.pwDebug.detach(page);
    const isoMeta = ref.isolatedContextOfPage?.get(page);
    if (isoMeta) {
      ref.isolatedContextOfPage?.delete(page);
      if (isoMeta.ephemeral && isoMeta.context.pages().filter((p) => !p.isClosed()).length === 0) {
        ref.isolatedContexts?.delete(isoMeta.key);
        void isoMeta.context.close().catch(() => undefined);
      }
    }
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
    if (ref.origin === "browser" && ref.isolatedContexts?.size) {
      const nextRec = this.ledger
        .liveRecords()
        .find((r) => r.owner === sessionId && r.origin === "browser" && r.page !== page && !(r.page as Page).isClosed());
      if (nextRec) {
        this.bindRefPage(sessionId, ref, nextRec.page as Page, nextRec.ownsPage);
        if (this.pages.get(sessionId) === ref && this.focusSessionId === sessionId)
          this.pushState();
        return;
      }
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

  private cdpAppHost(): BrowserCdpAppHost {
    return {
      settings: this.settings,
      sessionGate: this.sessionGate,
      cdpApps: this.cdpApps,
      attachingCdp: this.attachingCdp,
      pages: this.pages,
      ledger: this.ledger,
      broker: this.broker,
      actionScopes: this.actionScopes,
      acting: this.acting,
      getLifecycle: () => this.lifecycle,
      nextConnSeq: () => ++this.cdpConnSeq,
      getAppAttachWaitMs: () => this.appAttachWaitMs,
      getFocusSessionId: () => this.focusSessionId,
      setFocusSessionId: (sessionId) => {
        this.focusSessionId = sessionId;
      },
      refFor: (sessionId) => this.refFor(sessionId),
      resetRef: (ref, reason) => this.resetRef(ref, reason),
      dropPageCdp: (ref) => this.dropPageCdp(ref),
      refreshPageInfo: (ref, page) => this.refreshPageInfo(ref, page),
      pushState: () => this.pushState(),
      onPageGone: (sessionId, ref, page) => this.onPageGone(sessionId, ref, page),
      onAdoptPage: (page) => this.pwDebug.ensureAttached(page),
      closeQuietly: (browser, what) => this.closeQuietly(browser, what),
    };
  }

  /** CDP 应用接管：仅连 127.0.0.1，default context 全页入 app 桶；后续 popup 自动入桶。
   *  同端口连接健在时幂等；关闭只拆 WebSocket，不杀目标应用。 */
  async attachCdpApp(req: AttachCdpRequest): Promise<AttachCdpResult> {
    return attachCdpAppImpl(this.cdpAppHost(), req);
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

  /** 未接线的引擎面（opencode 共享 server / kimi-KAP）—— 降级记录。 */
  logDegraded(engine: EngineId): void {
    log.info(
      "browser",
      "engine MCP surface not wired, browser tools degraded off for this engine",
      { engine },
    );
  }

  /** 全宿主开放调试数据采集工具；devtoolsReadPolicy='off' 时仅隐藏 inspect 档与 clear_console。 */
  private visibleTools(): BrowserToolDef[] {
    const bu = this.settings.get().browserUse;
    let tools = BROWSER_TOOLS;
    if (bu.devtoolsReadPolicy === "off")
      tools = tools.filter((t) => t.tier !== "inspect" && t.name !== "clear_console");
    return filterBrowserToolsByProfile(tools, bu.toolProfile);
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

  private executeHost(): BrowserExecuteHost {
    return {
      settings: this.settings,
      sessionGate: this.sessionGate,
      pages: this.pages,
      uploadExecErrors: this.uploadExecErrors,
      failedScopes: this.failedScopes,
      host: this.host,
      ledger: this.ledger,
      grants: this.grants,
      getStatus: () => this.status,
      getError: () => this.error,
      isConnected: () => !!this.pwBrowser?.isConnected(),
      getSessionInfo: (sessionId) => this.sessionInfo?.(sessionId),
      setFocusSessionId: (sessionId) => {
        this.focusSessionId = sessionId;
      },
      uploadRoots: (sessionId) => this.uploadRoots(sessionId),
      payloadDir: (sessionId) => payloadDirOf(sessionId),
      onChromeGone: () => this.onChromeGone(),
      ensure: () => this.ensure(),
      beginActing: (sessionId) => this.beginActing(sessionId),
      endActing: (sessionId, generation) => this.endActing(sessionId, generation),
      inspectContextHost: (sessionId) => this.inspectContextHost(sessionId),
      inspectContextSnapshot: (sessionId, toolName, args) =>
        this.inspectContextSnapshot(sessionId, toolName, args),
      probeActionSensitive: (sessionId, def, args) =>
        this.probeActionSensitive(sessionId, def, args),
      resolveProbePage: (sessionId) => this.resolveProbePage(sessionId),
      requestApproval: (sessionId, def, args, reason, memKey) =>
        this.requestApproval(sessionId, def, args, reason, memKey),
      deniedByApproval: (summary) => this.deniedByApproval(summary),
      recordAction: (def, summary, ms, ok, error, sessionId) =>
        this.recordAction(def, summary, ms, ok, error, sessionId),
      run: (
        sessionId,
        def,
        args,
        uploadRealPath,
        sensitiveApproved,
        sessionEpoch,
        signal,
        execution,
        expectedPage,
      ) =>
        this.run(
          sessionId,
          def,
          args,
          uploadRealPath,
          sensitiveApproved,
          sessionEpoch,
          signal,
          execution,
          expectedPage,
        ),
    };
  }

  /**
   * 所有动作执行的必经路径（MCP 转发 / 未来面板直调都走这里）：
   * 分级闸口 → 审批（如需要，不持锁）→ 执行段（会话串行锁内 playwright 执行）
   * → 摘要审计 + 历史 + 状态推送。
   */
  execute(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    return executeBrowserToolImpl(this.executeHost(), sessionId, name, args);
  }

  /** 上传授权集（spec §5.8）：会话工作区根 + 应用下载目录（应用自建自写，常量
   *  授权，无需 UI；空串/不存在由准入侧跳过，绝不回落 cwd）。 */
  private uploadRoots(sessionId: string): string[] {
    return [this.sessionInfo?.(sessionId)?.root ?? "", join(app.getPath("downloads"), "CyberSlots")];
  }

  private toolRunHost(): BrowserToolRunHost {
    return {
      host: this.host,
      pages: this.pages,
      ledger: this.ledger,
      sessionGate: this.sessionGate,
      screencasts: this.screencasts,
      payloadSpill: this.payloadSpill,
      uploadExecErrors: this.uploadExecErrors,
      refFor: (sessionId) => this.refFor(sessionId),
      pageGuard: (sessionId, epoch, signal, execution) =>
        this.pageGuard(sessionId, epoch, signal, execution),
      runListPages: (sessionId) => this.runListPages(sessionId),
      runSelectPage: (sessionId, args, guard) =>
        this.runSelectPage(sessionId, args, guard),
      runShowPage: (sessionId, args, guard) =>
        this.runShowPage(sessionId, args, guard),
      runClosePage: (sessionId, args, guard) =>
        this.runClosePage(sessionId, args, guard),
      runNewPageScoped: (sessionId, args, execution, guard) =>
        this.runNewPageScoped(sessionId, args, execution, guard),
      sessionPage: (sessionId, ref) => this.sessionPage(sessionId, ref),
      snapshotResilient: (sessionId, ref, page, args) =>
        this.snapshotResilient(sessionId, ref, page, args),
      beginActionScope: (
        sessionId,
        ref,
        page,
        kind,
        includeSnapshot,
        allowPopups,
        pageLifecycle,
        dialogOpts,
      ) =>
        this.beginActionScope(
          sessionId,
          ref,
          page,
          kind,
          includeSnapshot,
          allowPopups,
          pageLifecycle,
          dialogOpts,
        ),
      scoped: (sessionId, ref, scope, execution, action, opts) =>
        this.scoped(sessionId, ref, scope, execution, action, opts),
      clickByUid: (ref, page, uid, opts) => this.clickByUid(ref, page, uid, opts),
      fillByUid: (ref, page, uid, value) =>
        this.fillByUid(ref, page, uid, value),
      fillBySelector: (page, selector, value) =>
        this.fillBySelector(page, selector, value),
      isBackgroundAgentPage: (sessionId, ref, page) =>
        this.isBackgroundAgentPage(sessionId, ref, page),
      applyBuiltinBackgroundViewport: (sessionId, ref, page) =>
        this.applyBuiltinBackgroundViewport(sessionId, ref, page),
      setPageViewport: (sessionId, ref, page, opts) =>
        this.setPageViewport(sessionId, ref, page, opts),
      clearViewportOverride: (sessionId, ref, page) =>
        this.clearViewportOverride(sessionId, ref, page),
      maybeAppendSnapshot: (ref, page, base, args) =>
        this.maybeAppendSnapshot(ref, page, base, args),
      refreshPageInfo: (ref, page) => this.refreshPageInfo(ref, page),
      pointerCoords: (ref, args) => this.pointerCoords(ref, args),
      rectByUid: (ref, page, uid) => this.rectByUid(ref, page, uid),
      captureJpeg: (ref, page, opts) => this.captureJpeg(ref, page, opts),
      captureImage: (ref, page, opts): Promise<CapturedImageResult> =>
        this.screenshot.captureImage(ref, page, opts),
      visualCodec: {
        decodeImage: (buffer) => {
          const image = nativeImage.createFromBuffer(buffer);
          const { width, height } = image.getSize();
          if (width <= 0 || height <= 0) throw new Error("IMAGE_DECODE_FAILED: 无法解码图片");
          const pixels = width * height;
          if (!Number.isSafeInteger(pixels) || pixels > VISUAL_COMPARE_MAX_PIXELS) {
            throw new Error(`IMAGE_TOO_LARGE: 图片像素 ${pixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`);
          }
          return { width, height, bitmap: image.toBitmap() };
        },
        encodePng: ({ bitmap, width, height }) =>
          nativeImage.createFromBitmap(bitmap, { width, height }).toPNG(),
      },
      cdpSession: (ref, page) => this.getPageCdp(ref, page),
      isCurrentPage: (ref, page) =>
        [...this.pages.values()].includes(ref) && ref.page === page,
      awaitDialogSettle: (sessionId) => this.sessionGate.awaitSessionSettled(sessionId),
      runConsoleErrors: (sessionId, ref, page, args) =>
        runConsoleErrorsTool(
          this as unknown as ConsoleToolHost,
          sessionId,
          ref,
          page,
          args,
        ),
      runNetworkErrors: (sessionId, ref, page, args) =>
        runNetworkErrorsTool(
          this as unknown as NetworkToolHost,
          sessionId,
          ref,
          page,
          args,
        ),
      runClearConsole: (sessionId, ref, page, args) =>
        runClearConsoleTool(
          this as unknown as ConsoleToolHost,
          sessionId,
          ref,
          page,
          args,
        ),
      runGetConsole: (sessionId, ref, page, args, opts) =>
        this.runGetConsole(sessionId, ref, page, args, opts),
      runGetNetwork: (sessionId, ref, page, args, opts) =>
        this.runGetNetwork(sessionId, ref, page, args, opts),
      runGetStorage: (sessionId, ref, page, args, opts) =>
        runStorageTool(
          this as unknown as StorageToolHost,
          sessionId,
          ref,
          page,
          args,
          opts,
        ),
      runAuditPage: (sessionId, ref, page, args) =>
        runAuditPageTool(
          this as unknown as AuditToolHost,
          sessionId,
          ref,
          page,
          args,
        ),
      runVerifyPage: (sessionId, ref, page, args) =>
        runVerifyPageTool(
          {
            payloadSpill: this.payloadSpill,
            cdpSession: (r, p) => this.getPageCdp(r, p),
            builtinWebBrowser: () => this.builtinWebBrowser(),
            builtinTabIdForPage: (sid, r, p) => this.builtinTabIdForPage(sid, r, p),
            pwDebug: this.pwDebug,
            setPageViewport: (sid, r, p, opts) => this.setPageViewport(sid, r, p, opts),
            clearViewportOverride: (sid, r, p) => this.clearBuiltinViewportOverride(sid, r, p),
            isBackgroundAgentPage: (sid, r, p) => this.isBackgroundAgentPage(sid, r, p),
            applyBuiltinBackgroundViewport: (sid, r, p) =>
              this.applyBuiltinBackgroundViewport(sid, r, p),
            isUserTab: (r, p) =>
              r.origin === "builtin" && r.builtinPageMeta.get(p)?.owner === "user",
            resolveSourceAttribution: (p, selector, uid) =>
              resolveDomSourceAttribution({
                page: p,
                selector,
                uid,
                ref,
                cdpSession: (r2, p2) => this.getPageCdp(r2, p2),
                root: this.sessionInfo?.(sessionId)?.root,
              }),
            recentFailureContext: (sid) =>
              recentVerifyFailureContext(this.actionHistory.list(), sid),
          },
          sessionId,
          ref,
          page,
          args,
        ),
      admitSavePath: (sessionId, candidatePath, allowDirectory, requireDirectory) =>
        admitSavePath(candidatePath, {
          roots: [...this.uploadRoots(sessionId), payloadDirOf(sessionId)],
          guardRules: this.settings.get().fsGuard,
          allowDirectory,
          requireDirectory,
        }),
    };
  }

  /** playwright 执行体 —— 每个分支只做动作 + 返回预算内回执，页面正文仅经
   *  snapshot（压缩可访问性树）有限下发。页面/uid/快照全走该会话的桶。
   *  uploadRealPath = 准入判定的真实路径（禁止在执行段再 realpath）。 */
  private run(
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
    return runBrowserToolBody(
      this.toolRunHost(),
      sessionId,
      def,
      args,
      uploadRealPath,
      sensitiveApproved,
      sessionEpoch,
      signal,
      execution,
      expectedPage,
    );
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

  private runShowPage(
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ): Promise<ToolResult> {
    return runShowPage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      guard,
    );
  }

  private syncSessionMocksToPage(ref: PageRef, page: Page): Promise<void> {
    return syncSessionMockRoutesToPage(ref, page);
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
    waitUntil?: NavWaitUntil,
  ): Promise<void> {
    return gotoResolvingLostLifecycle(page, url, timeout, waitUntil);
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

  private async inspectContextSnapshot(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<InspectContextSnapshot> {
    return probeInspectContext(
      this as unknown as ProbePageHost,
      sessionId,
      toolName,
      args,
    );
  }

  private async runGetConsole(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
    opts?: Parameters<typeof runConsoleTool>[5],
  ): Promise<ToolResult> {
    return runConsoleTool(this as unknown as ConsoleToolHost, sessionId, ref, page, args, opts);
  }

  private async runGetNetwork(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
    opts?: Parameters<typeof runNetworkTool>[5],
  ): Promise<ToolResult> {
    return runNetworkTool(this as unknown as NetworkToolHost, sessionId, ref, page, args, opts);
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
    if (ref.page !== page) {
      void rebindMockStateOnPageChange(ref, page);
    }
    void this.dropPageCdp(ref);
    ref.page = page;
    ref.origin = "browser";
    ref.ownsPage = ownsPage;
    ref.screenshot = undefined;
    ref.screenshotUrl = undefined;
    ref.screenshotAt = 0;
    ref.shotScale = undefined;
    ref.shotClipMap = undefined;
    ref.uidRegistry.clear();
    ref.snapPage = undefined;
    ref.lastSnapshotText = undefined;
    ref.lastSnapshotBoxes = undefined;
    ref.userTabExplicit = undefined;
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
    return pointerCoordsImpl(ref, args);
  }

  private async rectByUid(
    ref: PageRef,
    page: Page,
    uid: number,
  ): Promise<
    { x: number; y: number; width: number; height: number } | undefined
  > {
    return rectBrowserByUid(this.domHost(), ref, page, uid);
  }

  // ------------------------------------------------------------ 动作作用域

  private capturePendingDialog(
    ref: PageRef,
    page: Page,
    dialog: Dialog,
  ): "held" {
    if (ref.pendingDialog && ref.pendingDialog.dialog !== dialog) {
      void ref.pendingDialog.dialog.dismiss().catch(() => undefined);
    }
    ref.pendingDialog = {
      page,
      dialog,
      type: dialog.type(),
      openedAt: Date.now(),
    };
    return "held";
  }

  private handleActionDialog(
    ref: PageRef,
    targetPage: Page,
    dialog: Dialog,
    dialogOpts?: InlineDialogOptions,
  ): "handled" | "held" {
    this.handledDialogs.add(dialog);
    if (dialogOpts) {
      if (ref.pendingDialog?.dialog === dialog) ref.pendingDialog = undefined;
      if (dialogOpts.action === "accept") {
        void dialog.accept(dialogOpts.promptText).catch(() => undefined);
      } else {
        void dialog.dismiss().catch(() => undefined);
      }
      return "handled";
    }
    return this.capturePendingDialog(ref, targetPage, dialog);
  }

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
    dialogOpts?: InlineDialogOptions,
  ): ActionScope {
    const startedAt = Date.now();
    const timings = {
      navGraceMs: ACT_GRACE_KINDS.has(kind) ? ACT_NAV_GRACE_MS : 0,
      navLoadCapMs: NAV_LOAD_CAP_MS,
      settleCapMs: includeSnapshot ? DOM_QUIET_CAP_MS : SETTLE_QUIET_CAP_MS,
      totalCapMs: ACT_TOTAL_POST_CAP_MS,
      dialogCapMs: ACT_DIALOG_CAP_MS,
      timeoutMultiplier: emulationTimeoutMultiplier(ref.emulation),
    };
    const scope = createActionScope(page, timings, {
      waitNavigated: (p, signal) =>
        this.waitActionNavigated(p, startedAt, timings.navLoadCapMs, signal),
      settle: (p, capMs, signal) => settleDomQuiet(p, capMs, signal),
      claimPopup: (popup, activate) => this.claimActionPopup(sessionId, ref, popup, activate),
      onDialog: (dialog, targetPage) =>
        this.handleActionDialog(ref, targetPage, dialog, dialogOpts),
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
    void syncSessionMockRoutesToPage(ref, popup);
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
  private domHost(): BrowserDomHost {
    return {
      getPageCdp: (ref, page) => this.getPageCdp(ref, page),
      refreshPageInfo: (ref, page) => this.refreshPageInfo(ref, page),
    };
  }

  private async buildSnapshot(
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<string> {
    return buildBrowserSnapshot(this.domHost(), ref, page, args);
  }

  private async snapshotResilient(
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<string> {
    return snapshotResilientImpl(
      (r, p, a) => this.buildSnapshot(r, p, a),
      sessionId,
      ref,
      page,
      args,
    );
  }

  /** uid 点击（命中测试 + 真实鼠标点击 / force / 双击）；失效返回引导文案，成功返回 undefined。 */
  private async clickByUid(
    ref: PageRef,
    page: Page,
    uid: number,
    opts?: ClickUidOptions,
  ): Promise<string | undefined> {
    return clickBrowserUid(this.domHost(), ref, page, uid, opts);
  }

  /** uid 填值（原生 setter + input/change 事件，兼容受控组件）；语义同 clickByUid。 */
  private async fillByUid(
    ref: PageRef,
    page: Page,
    uid: number,
    value: string,
  ): Promise<string | undefined> {
    return fillBrowserUid(this.domHost(), ref, page, uid, value);
  }

  /** selector 填值/勾选/下拉（fill 与 fill_form 共用）：支持 input/textarea/
   *  contenteditable、select、checkbox/radio；file input 给明确引导。 */
  private async fillBySelector(
    page: Page,
    selector: string,
    value: string,
  ): Promise<string | undefined> {
    return fillBrowserSelector(page, selector, value);
  }

  /** includeSnapshot=true 时在动作回执后附新快照（默认 false，不回灌）。 */
  private async maybeAppendSnapshot(
    ref: PageRef,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    return maybeAppendBrowserSnapshot(
      (r, p, a) => this.buildSnapshot(r, p, a),
      ref,
      page,
      base,
      args,
    );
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
    // 卡片选项恒按「无会话记忆」口径取（省略 mode）：能走到这里的 mock_route 要么是
    // 默认档、要么是免审批档下的 fetchReal / Set-Cookie 凭据级规则，两者 memKey 均为
    // undefined（grantKey 不给 mock 归键），给「本会话允许」只会是说了不记的假按钮。
    const forcedApproval =
      requiresPerCallApproval(def, args);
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
    opts?: ScreenshotCaptureOptions,
  ): Promise<string | undefined> {
    return this.screenshot.captureJpeg(ref, page, opts);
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
