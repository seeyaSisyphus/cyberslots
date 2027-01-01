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
  BrowserRevealResult,
  BrowserServiceStatus,
  BrowserSessionActivity,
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
import type { SecretContextRegistry } from "../infra/secretContextRegistry";
import { MCP_CALL_BODY_MAX, McpLoopback, type BuiltinMcpGatewayServer } from "../infra/mcpLoopback";
import { BROWSER_MCP as MCP_SERVER, MCP_SCRIPT_TIMEOUT_MS } from "../infra/mcpServerScript";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import {
  attachCdpAppImpl,
  repointAppPageImpl,
  type BrowserCdpAppHost,
} from "./browserCdpApp";
import {
  applyBuiltinBackgroundViewportImpl,
  awaitBuiltinFocusEmulationImpl,
  builtinMetaForTargetImpl,
  builtinSessionPageImpl,
  builtinTabIdForPageImpl,
  builtinTargetIdForPageImpl,
  clearBuiltinActionBindingImpl,
  isBackgroundAgentPageImpl,
  setBuiltinActionPageImpl,
  setPageViewportImpl,
  syncBuiltinPageImpl,
  type BrowserBuiltinPagesHost,
  type BuiltinBackgroundMode,
  type BuiltinSessionIntent,
} from "./browserBuiltinPages";
import {
  BUILTIN_CDP_PROBE_TIMEOUT_MS,
  buildBrowserSnapshot,
  clickBrowserUid,
  fillBrowserSelector,
  fillBrowserUid,
  maybeAppendBrowserSnapshot,
  pointerCoordsImpl,
  rectBrowserByUid,
  resolveUidObjectId,
  snapshotResilientImpl,
  type BrowserDomHost,
  type ClickUidOptions,
} from "./browserDomTools";
import type { FillOptions } from "./fillTrusted";
import {
  ToolPipeline,
  awaitBrokerApprovalWithSignal,
  type ApprovalDenialDetails,
  type BrowserApprovalResult,
  type BrowserExecuteHost,
  type SessionInfoResolver,
} from "./toolPipeline";
import {
  TOOL_TIMEOUT_MS,
  runBrowserToolOutcome,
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
import { clearAgentTabClosed, markAgentTabClosed } from "./builtinTargetPlan";
import { ActionEvidenceTracker } from "./actionEvidence";
import { BrowserActionHistory, type RecordActionTaintOptions } from "./actionHistory";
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
import { isBrowserExecutableNotFoundError } from "./chromePaths";
import { createBrowserHost } from "./hostFactory";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { hasBrowserAllWriteGrant } from "./scopedGrantResolver";
import {
  BrowserActivityTracker,
  revealBuiltinSessionPage,
  sessionActivitiesSignature,
} from "./browserActivityProjection";
import {
  NAV_READY_POLL_MS,
  gotoResolvingLostLifecycle,
  probeNavigatedDocument,
  type NavLifecycleOptions,
  type NavWaitUntil,
} from "./navProbe";
import { newPageLedger, PageTargetCache, type PageRecord } from "./pageIdentity";
import type { AttachCdpRequest, AttachCdpResult, BuiltinPageMeta, CdpAppRef } from "./pageRef";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  createSessionBucket,
  toPageRuntimeSession,
  toSessionBucket,
  type SessionBucket,
} from "./sessionBucket";
import { cancelEverydayPendingAttach, connectOverCdpForHost, serviceReadyLogData } from "./connection/devtoolsAuth";
import {
  dropPageCdp as dropRuntimePageCdp,
  clearSnapshotBoxes,
  clearSnapshotCaches,
  dropSnapshotFullTextOnly,
  getPageCdp as getRuntimePageCdp,
  refreshPageInfo as refreshRuntimePageInfo,
  refreshPageInfoAsync as refreshRuntimePageInfoAsync,
  syncEmulationViewportForPage,
  type PageRuntimeHost,
} from "./pageRuntime";
import {
  probeActionSensitive,
  probeActiveElementSensitive,
  probeContextHost,
  probeInspectContext,
  probeSensitiveSelector,
  resolveProbePage,
  type ActionSensitiveHost,
  type InspectContextSnapshot,
  type ProbePageHost,
} from "./probePage";
import { isBlankPage, originKeyOfUrl } from "./snapshotWire";
import {
  runClosePage,
  runListPages,
  runNewPage,
  runSelectPage,
  runShowPage,
  type PageExecutionGuard,
  type PageToolHost,
} from "./pageTools";
import {
  staleSessionText,
  textResult,
  type PageToolResult,
  type ToolRunOutcome,
} from "./toolResult";
import {
  clearMockRoutes,
  listMockRoutes,
  rebindMockStateOnPageChange,
  resetMockState,
  syncSessionMockRoutesToPage,
} from "./mockTools";
import { syncManagedSessionInitScriptsToPage } from "./initScriptManager";
import { routeEarlyMockTool } from "./mockEarlyRouter";
import { prepareExplicitPageTargetImpl } from "./pageTargetRouter";
import { appendEnvironmentToErrorResult } from "./pageEnvironment";
import { runNetworkErrorsTool, runNetworkTool, type NetworkToolHost } from "./networkTool";
import { PwDebugCollector } from "./pwDebugCollector";
import {
  readRecentConsoleSummary,
  runClearConsoleTool,
  runConsoleErrorsTool,
  runConsoleTool,
  sampleBrowserDiagnostics,
  type ConsoleToolHost,
} from "./consoleTool";
import { runStorageTool, type StorageToolHost } from "./storageTool";
import { runAuditPageTool, type AuditToolHost } from "./auditTool";
import { runVerifyPageTool } from "./verifyTool";
import { recentVerifyFailureContext, resolveDomSourceAttribution } from "./sourceAttribution";
import { disposeIssuesCollector } from "./diagnosticsTool";
import { recordCoverageLost, stashCoverageMigrationBeforeGone } from "./coverageMigration";
import { disposeCodeCoverage } from "./coverageTool";
import { runGetCapabilitiesTool } from "./capabilitiesTool";
import { runDownloadsTool, type DownloadsToolHost } from "./downloadTool";
import { disposePerfTrace } from "./performanceTool";
import { disposeAgentRecording } from "./screencastTool";
import { cleanupSessionUploads, cleanupStagedUpload, clearAllInlineUploadTimers } from "./inlineUpload";
import { admitSavePath } from "./screenshotTool";
import { createPayloadSpiller, payloadDirOf, writePayloadFile } from "./payloadSpill";
import {
  BUDGET,
  BROWSER_TOOLS,
  GrantMemory,
  approvalSummary,
  buildBrowserApprovalPolicy,
  type BrowserToolDef,
  type SaveTargetLike,
} from "./policy";
import { httpsOriginOf } from "../util/certificateTrust";
import { isDevtoolsHiddenWhenOff } from "./toolSpec";
import { filterBrowserToolsByProfile } from "./schemaProfiles";
import {
  assertSecretHostEligible,
  buildApprovalPayloadWithTaintGuard,
  buildSanitizedFocusPanelFields,
  captureNowWithTaintGuard,
  executeSecretFill,
  getSecretCredentialsCapability,
  handleBrowserContextTainted,
  isSessionActiveTargetTainted,
  ManagedIsolatedContextTracker,
  resolvePageSecretContextId,
  resolveSessionActiveSecretContextId,
  resolveToolSecretContextId,
  taintedActionSummary,
  wrapScreencastCallbacksForTaint,
  type SecretCredentialsCapability,
  type SecretGuardEnvProbe,
} from "./browserSecretTaintGuard";
import {
  ScopedTestLeaseManager,
  SecretCredentialStore,
  type IssueLeaseRequest,
  type SecretCryptoAdapter,
} from "./secretCredentialStore";
import { BrowserScreencast, type ScreencastFrameOut, type ScreencastProfile, type ScreencastStateOut } from "./browserScreencast";
import { ScreencastRegistry } from "./screencastRegistry";

const APPROVAL_TIMEOUT_MS = 120_000;

/** CDP 接管：等待应用窗口出现的上限（窗口未就绪时应用可能仍在加载）。 */
const APP_ATTACH_WAIT_MS = 5_000;
/** 内置模式：ensureAgentTab（建组/空白页加载/debugger 初始化）的总预算。 */
const BUILTIN_TAB_ENSURE_TIMEOUT_MS = 10_000;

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

/** 只读复用模式下无可用页面的哨兵错误（managed/everyday 区分"无页可看"与其它故障）。 */
export class ReuseNoPageError extends Error {
  override readonly name = "ReuseNoPageError";
}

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
  /** sessionId → 会话跨页持久桶（逐页易失态归 PageRuntimeSession，零双写）。 */
  private readonly pages = new Map<string, SessionBucket>();
  /** 页面身份账本（P0-2）：pageId/owner/ownsPage/builtin 键唯一真源。 */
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
  /** 会话树形并发锁 / 代次 / 在途 abort / 动作阶段（叶子模块，BrowserService 只接线）。 */
  private readonly sessionGate = new SessionGate();
  /** 进行中工具执行账本（跨会话并发 + 回合结束可强制作废僵尸执行）。 */
  private readonly acting = new ActingLedger(
    () => this.pushState(),
    ({ key, active, globalEdge }) => {
      if (!active) this.activityTracker.clearInFlight(key);
      if (!globalEdge) this.pushState();
    },
  );
  private readonly actionHistory = new BrowserActionHistory(() => this.pushState());
  /** 多会话活动投影跟踪（首次入桶序 / 在途动作摘要 / 页面标题缓存）。 */
  private readonly activityTracker = new BrowserActivityTracker();
  private lastPushedSessionSig = "";
  /** 某模式下确认本机未装 Chrome/Edge（prewarm 不再反复探测刷屏；显式 ensure 仍重试）。 */
  private missingExecutableMode: string | undefined;

  /** MCP loopback 出口与注册面（token/端口/endpoint.json/脚本物化状态唯一持有者）。 */
  private readonly mcp = new McpLoopback({
    dir: join(app.getPath("userData"), "browser-mcp"),
    scope: "browser",
    manifestJson: () => this.manifestJson(),
    onCall: (sessionId, name, args, meta) => this.execute(sessionId, name, args, meta?.signal),
    forwardMeta: true,
    serverName: MCP_SERVER.name,
    serverScript: () => MCP_SERVER.script,
    // mock_route 单步响应体最高支持 1MiB（含 base64/batch 封装）：loopback 放宽至 4MiB 以对齐 schema 承诺。
    maxBodyBytes: Math.max(MCP_CALL_BODY_MAX, 4 * 1024 * 1024),
  });
  /** 后台（managed / everyday / app）模式 Playwright 调试事件采集器。 */
  private readonly pwDebug = new PwDebugCollector();
  private readonly actionEvidence = new ActionEvidenceTracker();
  /** 「本会话允许」授权记忆（内存态，stop 清空；键见 policy.grantKey）。 */
  private readonly grants = new GrantMemory();
  /** 审批挂起通道（发送/挂起/超时/应答/回收收尾的唯一持有者）。 */
  private readonly broker = new ApprovalBroker({
    timeoutMs: APPROVAL_TIMEOUT_MS,
    scope: "browser",
    send: (envelope) => this.envelopeRouter.emit(this.target, IPC.engineEvent, envelope),
    grants: this.grants,
    onPendingChange: () => this.pushState(),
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
      isCurrent: (ps, page) =>
        [...this.pages.values()].includes(ps.bucket) &&
        ps.bucket.activePage() === page &&
        !page.isClosed(),
      captureDiagnostics: (ps, page) => {
        const driver = resolvePageDriver(this.host);
        if (!driver.isBuiltin) return undefined;
        const tabId = ps.bucket.builtinPageMeta.get(page)?.tabId;
        if (!tabId) return undefined;
        for (const [sid, r] of this.pages.entries()) {
          if (r === ps.bucket) return driver.captureDiagnostics(sid, tabId);
        }
        return undefined;
      },
    },
    BUILTIN_CDP_PROBE_TIMEOUT_MS,
  );

  private readonly envelopeRouter = new ApprovalEnvelopeRouter();
  private readonly secretStore: SecretCredentialStore;
  private readonly secretLeaseManager: ScopedTestLeaseManager;
  private readonly secretGuardProbe?: SecretGuardEnvProbe;
  private readonly isolatedTracker: ManagedIsolatedContextTracker;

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
    /** 跨模块污点注册表（D17 叶子，装配层单实例注入，可选以兼容单测）。 */
    private readonly secretRegistry?: SecretContextRegistry,
    /** 测试/装配层可选注入秘密凭据存储与运行环境探针。 */
    secretOpts?: {
      store?: SecretCredentialStore;
      storeFilePath?: string;
      crypto?: SecretCryptoAdapter;
      nowFn?: () => number;
      probe?: SecretGuardEnvProbe;
    },
  ) {
    this.host = createBrowserHost(settings, webBrowser, secretRegistry);
    this.secretGuardProbe = secretOpts?.probe;
    this.secretStore =
      secretOpts?.store ??
      new SecretCredentialStore({
        ...(secretOpts?.storeFilePath ? { filePath: secretOpts.storeFilePath } : {}),
        ...(secretOpts?.crypto ? { crypto: secretOpts.crypto } : {}),
      });
    this.secretLeaseManager = new ScopedTestLeaseManager(
      this.secretStore,
      secretOpts?.nowFn,
      () =>
        assertSecretHostEligible({
          host: this.host,
          secretRegistry: this.secretRegistry,
          store: this.secretStore,
          probe: this.secretGuardProbe,
        }),
    );
    this.isolatedTracker = new ManagedIsolatedContextTracker(secretRegistry);
    this.secretRegistry?.onTainted((ctxId) =>
      handleBrowserContextTainted(
        {
          pages: this.pages,
          host: this.host,
          rejectBrokerContext: (id) => this.broker.rejectContext(id),
          purgeActionHistoryContext: (id) => {
            this.actionHistory.purgeContext(id);
          },
          sanitizeInFlightForSession: (sid) =>
            this.activityTracker.sanitizeInFlightForSession(sid, taintedActionSummary),
          stopScreencastForSession: (sid) => this.castRegistry.stop(sid),
          disposeCollectorsForPage: (ps) => {
            void disposeAgentRecording(ps);
            void disposePerfTrace(ps);
            void disposeCodeCoverage(ps);
          },
          pushState: () => this.pushState(),
        },
        ctxId,
      ),
    );
    // 退出钩子绑定宿主身份：换宿主后旧宿主的迟到退出不得清新连接。
    this.installExitHook(this.host);
  }

  /** 查询当前宿主与运行环境是否满足秘密凭据能力前置。 */
  secretCredentialsCapability(secretContextId?: string): SecretCredentialsCapability {
    return getSecretCredentialsCapability({
      host: this.host,
      secretRegistry: this.secretRegistry,
      secretContextId,
      store: this.secretStore,
      probe: this.secretGuardProbe,
    });
  }

  /** 签发纯内存短 TTL 测试凭据租约（签发前强制五重准入硬检）。 */
  issueSecretLease(req: IssueLeaseRequest & Record<string, unknown>) {
    return this.secretLeaseManager.issueLease(req);
  }

  listSecretCredentials() {
    return this.secretStore.list();
  }

  saveSecretCredential(input: { id?: string; label: string; origin: string; secret: string }) {
    return this.secretStore.saveCredential(input);
  }

  deleteSecretCredential(id: string) {
    return this.secretStore.deleteCredential(id);
  }

  /** 装退出钩子与 builtin 目标变动同步钩子（捕获宿主做身份判定）。 */
  private installExitHook(host: BrowserHostLike): void {
    host.setExitHook(() => this.onChromeGone(host));
    host.setTargetsChangedHook?.(() => this.onBuiltinTargetsChanged(host));
  }

  private onBuiltinTargetsChanged(sourceHost: BrowserHostLike): void {
    if (sourceHost !== this.host || this.status !== "running" || this.pages.size === 0) return;
    const sessions = this.buildSessionActivities();
    const sig = sessionActivitiesSignature(sessions);
    if (sig === this.lastPushedSessionSig) return;
    this.pushState(sessions);
  }

  attach(target: WebContents): void {
    this.target = target;
  }

  /** 注入会话信息解析器（审批卡「发往哪个模型端点」知悉）。 */
  bindSessionResolver(fn: SessionInfoResolver): void {
    this.sessionInfo = fn;
  }

  // ------------------------------------------------------------ 状态面板

  private buildSessionActivities(actions = this.actionHistory.list()): BrowserSessionActivity[] {
    return this.activityTracker.buildSessions({
      host: this.host,
      pages: this.pages,
      ledger: this.ledger,
      acting: this.acting,
      pendingApprovals: this.broker.pendingSnapshot(),
      actions,
      secretRegistry: this.secretRegistry,
      sessionInfo: this.sessionInfo,
    });
  }

  getState(): BrowserPanelState {
    return this.buildState();
  }

  private buildState(prebuiltSessions?: BrowserSessionActivity[]): BrowserPanelState {
    // 页面信息/截图取「最近一次有工具活动的会话」的桶；桶已回收则不带焦点。
    const focus =
      this.focusSessionId !== undefined
        ? this.pages.get(this.focusSessionId)
        : undefined;
    const focusPs = focus?.activePageSession();
    const actions = this.actionHistory.list();
    return {
      mode: this.host.mode,
      status: this.status,
      ...(focus && this.focusSessionId !== undefined
        ? { focusSessionId: this.focusSessionId }
        : {}),
      ...buildSanitizedFocusPanelFields(
        focus,
        focusPs,
        this.ledger,
        this.secretRegistry,
        this.host,
        this.focusSessionId,
      ),
      actions,
      acting: this.acting.active,
      ...(this.remoteObservers > 0 ? { remoteObservers: this.remoteObservers } : {}),
      error: this.error,
      sessions: prebuiltSessions ?? this.buildSessionActivities(actions),
    };
  }

  /** 只读查看内置浏览器会话目标页（不改 Agent 动作页绑定）。 */
  revealSessionPage(sessionId: string, expectedPageId?: string): BrowserRevealResult {
    return revealBuiltinSessionPage(
      this.host,
      this.pages,
      this.ledger,
      sessionId,
      expectedPageId,
      this.sessionInfo?.(sessionId)?.hostSessionId,
      this.secretRegistry,
    );
  }

  private pushState(prebuiltSessions?: BrowserSessionActivity[]): void {
    try {
      const state = this.buildState(prebuiltSessions);
      this.lastPushedSessionSig = sessionActivitiesSignature(state.sessions ?? []);
      if (this.target && !this.target.isDestroyed()) {
        this.target.send(IPC.browserEvent, state);
      }
      if (this.stateListeners.size > 0) {
        const actingSessions = this.acting.activeByKey;
        for (const cb of this.stateListeners) cb(state, actingSessions);
      }
    } catch (err) {
      log.error("browser", "pushState failed", undefined, err);
    }
  }

  /** 标记一次工具执行开始；返回 generation 供结束/回合作废配对。 */
  private beginActing(sessionId: string): number {
    this.castRegistry.notifyActivity(sessionId);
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
    this.activityTracker.clearInFlight(sessionId);
    this.activityTracker.noteTurnEnded(sessionId);
    this.acting.reset(sessionId);
    // 回合结束回收该会话的 agent tab（用户手动打开的 tab 及 keepAlive:true 保活页不触碰；releaseSession 全量回收）。
    const turnDriver = resolvePageDriver(this.host);
    if (turnDriver.isBuiltin) {
      const ref = this.pages.get(sessionId);
      const preserveTabIds = new Set<string>();
      if (source !== "sessionReleased" && ref?.keepAliveTabs?.size) {
        const tabs = turnDriver.listTabs(sessionId, { includeFrozen: true });
        for (const t of tabs) {
          if (t.owner === "agent" && ref.keepAliveTabs.has(`${t.epoch}:${t.tabId}`)) {
            preserveTabIds.add(t.tabId);
          }
        }
      }
      const activePage = ref?.activePage();
      const boundMeta = activePage ? ref?.builtinPageMeta.get(activePage) : undefined;
      const hadBoundNonPreservedAgent =
        Boolean(boundMeta && boundMeta.owner === "agent" && !preserveTabIds.has(boundMeta.tabId));
      if (hadBoundNonPreservedAgent && ref) {
        this.clearBuiltinActionBinding(ref);
        if (!ref.activePage()) {
          void rebindMockStateOnPageChange(ref, undefined);
        }
        if (preserveTabIds.size === 0) markAgentTabClosed(ref);
      }
      // 先捕获 pageId 快照并标 stale，再关 tab：账本 markStale 已摘活页，close
      // 事件不会把记录降级成休眠 id（否则旧 id 可能被下一轮 tab 复用）。
      const agents = this.ledger
        .liveRecords()
        .filter(
          (r) =>
            r.origin === "builtin" &&
            r.ownsPage &&
            r.owner === sessionId &&
            (!r.builtin || !preserveTabIds.has(r.builtin.tabId)),
        );
      if (agents.length > 0 && ref && preserveTabIds.size === 0) markAgentTabClosed(ref);
      const turnEndReason = L("回合结束，agent 标签页已回收", "Turn ended; agent tab recycled");
      for (const rec of agents) {
        this.ledger.markStale(rec.id, turnEndReason);
      }
      if (preserveTabIds.size === 0) {
        this.ledger.clearDormantBuiltin(sessionId, turnEndReason, { onlyOwned: true });
        turnDriver.closeAgentTabs(sessionId);
      } else {
        this.ledger.clearDormantBuiltin(sessionId, turnEndReason, {
          onlyOwned: true,
          preserveTabIds,
        });
        turnDriver.closeAgentTabs(sessionId, { preserveTabIds });
      }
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
      let castRef: BrowserScreencast | undefined;
      const guarded = wrapScreencastCallbacksForTaint({
        sessionId,
        ref,
        host: this.host,
        secretRegistry: this.secretRegistry,
        onFrame: cbs.onFrame,
        stopCast: () => (castRef ? this.castRegistry.stop(sessionId, castRef) : this.castRegistry.stop(sessionId)),
      });
      guarded.assertNotTainted();
      const initialPage = await this.sessionPage(sessionId, ref, "reuse");
      guarded.assertNotTainted(initialPage);
      const cast = new BrowserScreencast(
        {
          resolvePage: async () => {
            const p = await this.sessionPage(sessionId, ref, "reuse");
            guarded.assertNotTainted(p);
            return p;
          },
          getMeta: guarded.getMeta,
          origin: ref.origin,
          overlay: {
            origin: ref.origin,
            uidBox: (page, uid) => this.rectByUid(ref.ensurePageSession(page), page, uid).catch(() => undefined),
            point: (args) => {
              const activePs = ref.activePageSession();
              return activePs ? this.pointerCoords(activePs, args) : { x: Number(args.x ?? 0), y: Number(args.y ?? 0) };
            },
          },
        },
        profile,
        guarded.onFrame,
        cbs.onState,
      );
      castRef = cast;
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

  /** 手动高质量单帧（手机端下拉刷新兜底）：复用工具链截图路径（含离屏回退与污点三重复核）。 */
  async captureNow(sessionId: string): Promise<{ data: string; width: number; height: number } | undefined> {
    return captureNowWithTaintGuard({
      sessionId,
      host: this.host,
      secretRegistry: this.secretRegistry,
      ensure: () => this.ensure(),
      refFor: (sid) => this.refFor(sid),
      sessionPage: (sid, ref) => this.sessionPage(sid, ref, "reuse"),
      isReuseNoPageError: (err) => err instanceof ReuseNoPageError,
      pageIdOf: (page) => this.ledger.idOf(page),
      captureJpeg: (ps, page) => this.captureJpeg(ps, page),
    });
  }

  /** 远程用户触控注入：实现在 remoteInput.ts 叶子，公共签名不变。 */
  async remoteInput(sessionId: string, action: RemoteInputAction): Promise<void> {
    return runRemoteInput(this as unknown as RemoteInputHost, sessionId, action);
  }

  private isPageTainted(sessionId: string, ref: SessionBucket, page?: Page): boolean {
    const ctxId = resolvePageSecretContextId(ref, page, resolvePageDriver(this.host), sessionId);
    return Boolean(ctxId && this.secretRegistry?.isContextTainted(ctxId));
  }

  /** 供 ScreencastHub 查询目标会话当前活动页的跨层秘密上下文 ID（仅主进程内部消费，永不出主机）。 */
  activeSecretContextId(sessionId: string): string | undefined {
    return resolveSessionActiveSecretContextId(this.pages, this.host, sessionId);
  }

  /** 供 ScreencastHub 判定目标会话当前活动页是否处于受保护 tainted 态。 */
  isTargetTainted(sessionId: string): boolean {
    return isSessionActiveTargetTainted(this.pages, this.host, this.secretRegistry, sessionId);
  }

  /** 触控输入或前台恢复时提示观测流立即补帧。 */
  nudgeScreencast(sessionId: string): void {
    this.castRegistry.nudge(sessionId);
  }

  // ------------------------------------------------------------ 生命周期

  /** 清空「未装系统 Chrome/Edge」缓存（设置关闭再启用 browserUse 等路径调用，让后续 prewarm 恢复探测）。 */
  clearMissingExecutable(): void {
    this.missingExecutableMode = undefined;
  }

  /** 宿主换血（spec §5.4）：清场复用 scheduleTeardown，换实现后重装 exitHook。 */
  private async syncHost(): Promise<void> {
    return this.sessionGate.runHostExclusive(async () => {
      const mode = this.settings.get().browserUse.mode ?? "managed";
      if ((this.host.mode ?? "managed") === mode) return;
      await this.scheduleTeardown(L("宿主模式已切换", "Host mode switched"));
      this.host.setTargetsChangedHook?.(null);
      this.host.stop();
      this.host = createBrowserHost(this.settings, this.webBrowser, this.secretRegistry);
      this.missingExecutableMode = undefined;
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
    if (!this.settings.get().browserUse.enabled) {
      this.missingExecutableMode = undefined;
      throw new Error(
        L(
          "browser use 未开启（settings.browserUse=false）。请在设置中打开后重试。",
          "browser use is disabled (settings.browserUse=false). Enable it in Settings and retry.",
        ),
      );
    }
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
    // stop() 会清除 targetsChangedHook，同宿主再次 ensure 时必须重装（幂等）。
    this.installExitHook(host);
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
      this.missingExecutableMode = undefined;
      log.info("browser", "service ready", serviceReadyLogData(port, this.mcp.port));
    } catch (err) {
      if (epoch === this.connEpoch && host === this.host && life === this.lifecycle) {
        this.status = "error";
        this.error = err instanceof Error ? err.message : String(err);
        if (isBrowserExecutableNotFoundError(err)) {
          const mode = host.mode ?? "managed";
          this.missingExecutableMode = mode;
          log.warn("browser", "chrome executable unavailable", { mode }, err);
        } else {
          log.error("browser", "service start failed", {}, err);
        }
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
    const err = new Error(
      L(
        "浏览器连接建立已被新一轮生命周期取代",
        "Browser connection setup was superseded by a newer lifecycle",
      ),
    );
    err.name = "AbortError";
    throw err;
  }

  /** 宿主退出：同步清场 + off；旧代宿主退出忽略（身份）。 */
  private onChromeGone(sourceHost?: BrowserHostLike): void {
    if (sourceHost !== undefined && sourceHost !== this.host) return;
    if (!this.pwBrowser && this.status !== "running") return; // stop 后幂等
    log.warn("browser", "managed chrome exited; reset to off", {});
    void this.scheduleTeardown(L("浏览器已关闭", "Browser closed")).catch(() => undefined);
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
      this.activityTracker.clearInFlight(sid);
      this.activityTracker.clearSessionError(sid);
      this.acting.reset(sid);
      this.sessionGate.abort(sid);
      this.actionScopes.abort(sid, "disconnected");
    }
    const mockCleanup = Promise.all(
      [...this.pages.values()]
        .filter((ref) => ref.origin !== "app")
        .flatMap((ref) => [
          clearMockRoutes(ref),
          ...ref.allPageSessions().flatMap((ps) => [
            disposeAgentRecording(ps),
            disposePerfTrace(ps),
            disposeCodeCoverage(ps),
          ]),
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
    this.ledger.clearDormantBuiltin(undefined, reason);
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
    cancelEverydayPendingAttach(this.host);
    this.sessionGate.abortAll();
    this.actionScopes.abort();
    await this.stopCasts([...this.screencasts.keys()]);
    this.broker.rejectAll();
    this.grants.clear();
    this.builtinWebBrowser()?.agentClearAllSessionCertificates?.();
    const browser = this.pwBrowser;
    this.pwBrowser = undefined;
    this.connectedPort = 0;
    this.targetCache.clear();
    await Promise.all([
      ...[...this.pages.values()].map((ref) => dismissPendingDialog(ref)),
      ...[...this.pages.values()].map((ref) => clearMockRoutes(ref)),
      ...[...this.pages.values()].flatMap((ref) =>
        ref.allPageSessions().flatMap((ps) => [
          disposeAgentRecording(ps),
          disposePerfTrace(ps),
          disposeCodeCoverage(ps),
        ]),
      ),
      ...[...this.pages.values()].map((ref) => this.closeIsolatedContexts(ref)),
      this.isolatedTracker.retryFailedCloses(),
    ]).then(() => this.closeQuietly(browser, "stop"));
    for (const [sid, ref] of this.pages) {
      for (const ps of ref.allPageSessions()) {
        ps.offPage?.();
        disposeIssuesCollector(ps);
        ps.lastPerfReport = undefined;
      }
      for (const off of [...(ref.appPageOff?.values() ?? [])]) off();
      void this.clearRefStagedUploads(sid, ref);
      void cleanupSessionUploads(sid);
    }
    clearAllInlineUploadTimers();
    this.pwDebug.detachAll();
    // CDP 接管的 app 连接一并断开（connectOverCDP 的 close 只拆 WebSocket
    // 连接，不杀目标应用进程 —— 见 attachCdpApp 注释）；context 'page' 监听随摘。
    for (const [port, appRef] of this.cdpApps) {
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    await Promise.all(
      [...this.pages.values()].flatMap((ref) =>
        ref.allPageSessions().map((ps) => this.dropPageCdp(ps)),
      ),
    );
    this.pages.clear();
    this.ledger.clearWhere(() => true, L("服务已停止", "Service stopped"));
    this.ledger.clearDormantBuiltin(undefined, L("服务已停止", "Service stopped"));
    this.focusSessionId = undefined;
    // 在途执行段随浏览器关闭自然失败收尾；未终态写屏障仍由 SessionGate 保留。
    this.sessionGate.clearAll();
    await this.mcp.close();
    this.host.setTargetsChangedHook?.(null);
    this.host.stop();
    this.activityTracker.clearAll();
    this.acting.clear();
    this.status = "off";
    this.error = undefined;
    this.missingExecutableMode = undefined;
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
    this.builtinWebBrowser()?.agentClearSessionCertificates(sessionId);
    this.secretLeaseManager.revokeSession(sessionId);
    // 3) 关标签页 + 清桶（先关页让在途执行段快速失败，再清桶；在途 newPage 也兜底关掉）。
    //    app 桶只断开接管不关页面 —— page.close 会连目标应用的窗口一起关掉；
    //    日常模式接管的用户原有标签同样不关（只摘监听，见 ownsPage）。
    const ref = this.pages.get(sessionId);
    if (ref) {
      this.pages.delete(sessionId);
      let page = ref.activePage();
      if (!page && ref.creatingInitialPage)
        page = await ref.creatingInitialPage.catch(() => undefined);
      // await 后复读令牌（spec §5.0）：在途 newPage 的收尾可能刚写入
      // origin='browser'/ownsPage=true —— 在 await 前取值会把该页漏成无人认领页。
      const refOwns =
        ref.origin === "browser" && Boolean(page && this.ledger.recordOf(page)?.ownsPage);
      await dismissPendingDialog(ref);
      await clearMockRoutes(ref);
      await Promise.all(
        ref.allPageSessions().flatMap((ps) => {
          ps.offPage?.();
          return [
            disposeAgentRecording(ps),
            disposePerfTrace(ps),
            disposeCodeCoverage(ps),
            this.dropPageCdp(ps),
          ];
        }),
      );
      await this.closeIsolatedContexts(ref);
      this.resetRef(ref, undefined, false, false, false, sessionId);
      if (refOwns && page && !page.isClosed())
        await page.close().catch(() => undefined);
    }
    // creating 已等待结束：首轮 turnEnded 之后才落地的 agent tab 也必须再清一次。
    resolvePageDriver(this.host).closeAgentTabs(sessionId);
    // 先清桶再捕获其余 owned 页（popup/历史页；await 期间新建的页也已入账）。
    const owned = this.ledger
      .liveRecords()
      .filter(
        (r) => r.owner === sessionId && r.origin === "browser" && r.ownsPage,
      );
    for (const rec of owned) {
      const page = rec.page as Page;
      this.ledger.markStale(rec.id, L("会话已回收", "Session recycled"));
      if (!page.isClosed()) await page.close().catch(() => undefined);
      this.ledger.release(page);
    }
    // 其余记录（用户页/app/builtin 用户 tab）只摘账本，不关页面；builtin agent tab
    // 已由 turnEnded → closeAgentTabs 回收。
    for (const rec of this.ledger.liveRecords()) {
      if (rec.owner !== sessionId) continue;
      if (rec.origin === "browser")
        this.ledger.markStale(rec.id, L("会话已回收", "Session recycled"));
      this.ledger.release(rec.page);
    }
    this.ledger.clearDormantBuiltin(sessionId, L("会话已回收", "Session recycled"));
    // 3b) 该会话的 CDP 接管连接随会话回收：断开连接但不杀目标应用进程
    //     （context 'page' 监听随摘；桶内全部 app 页句柄随上面 pages.delete 失效）。
    for (const [port, appRef] of this.cdpApps) {
      if (appRef.sessionId !== sessionId) continue;
      this.cdpApps.delete(port);
      appRef.offPage();
      await appRef.browser.close().catch(() => undefined);
    }
    // 3c) claude --mcp-config 按会话物化文件及内联上传暂存随会话一并清理（重复开合不堆积）。
    this.mcp.forgetSession(sessionId);
    void cleanupSessionUploads(sessionId);
    if (this.focusSessionId === sessionId) this.focusSessionId = undefined;
    // 4) 串行锁：不在这里等待在途执行段；清锁登记不等于取消底层动作，
    //    未终态页面屏障仍由 SessionGate 持有到 actionSettled。
    this.sessionGate.clearSession(sessionId);
    this.activityTracker.forgetSession(sessionId);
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
    // 含 builtin 零 TCP 进程内连接（port === 0）：先校验 `pwBrowser.isConnected()` 再复用，
    // 切宿主/stop 会先置 `pwBrowser = undefined` 并清场，因此不会把旧连接误复用到新宿主。
    if (this.pwBrowser?.isConnected() && this.connectedPort === port) return;
    const old = this.pwBrowser;
    this.pwBrowser = undefined;
    this.connectedPort = 0;
    this.targetCache.clear();
    await this.closeQuietly(old, "reconnect");
    const browser = await connectOverCdpForHost(host, port, 10_000);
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
      void this.scheduleTeardown(L("浏览器连接已断开", "Browser disconnected")).catch(() => undefined);
    });
    this.pwBrowser = browser;
    this.connectedPort = port;
    this.clearManagedBuckets(L("浏览器连接已换代", "Browser connection replaced")); // 旧标签页全灭，app 桶不受影响
  }

  private closeIsolatedContexts(ref: SessionBucket): Promise<void> {
    return this.isolatedTracker.closeAllInBucket(ref);
  }

  private closeIsolatedContext(
    ref: SessionBucket,
    meta: { context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string },
  ): Promise<void> {
    return this.isolatedTracker.closeContextAndRelease(ref, meta);
  }

  private createIsolatedContext(
    sessionId: string,
    ref: SessionBucket,
    isolatedSpec: boolean | string,
  ): Promise<{ context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string }> {
    return this.isolatedTracker.createOrReuse({
      sessionId,
      ref,
      isolatedSpec,
      browser: this.pwBrowser,
      isBucketCurrent: () => this.pages.get(sessionId) === ref,
      staleSessionError: () => this.staleSessionError(),
    });
  }

  /** 摘账本活记录：ref 当前持有的页（活动页 + app/builtin 多页）全部标 stale（后台托管页交 releaseSession/clearWhere 闭页后再摘）。 */
  private releaseRefPages(ref: SessionBucket, reason: string): void {
    const pages = new Set<Page>();
    const active = ref.activePage();
    if (active) pages.add(active);
    for (const p of ref.appPages) pages.add(p);
    for (const p of ref.isolatedContextOfPage?.keys() ?? []) pages.add(p);
    for (const p of pages) {
      this.actionEvidence.onPageClosing(p, this.pwDebug);
      this.pwDebug.detach(p);
      const rec = this.ledger.recordOf(p);
      if (!rec) continue;
      this.ledger.markStale(rec.id, reason);
      this.ledger.release(p);
    }
  }

  /** 单桶重置：标签页关闭/崩溃/换连接时调用（uid 注册表 + find 底稿 + app 多页一并清）。
   *  preserveAlive=true（仅单活动页关闭时）保留仍存活且归属本会话的后台托管页监听；
   *  preserveSessionMocks=true（builtin 单页关闭/跨进程换页时）保留 scope:'session' 的 Mock 规则。 */
  private clearRefStagedUploads(sessionId: string | undefined, ref: SessionBucket): Promise<void> {
    if (!ref.stagedUploadDirs?.size) return Promise.resolve();
    const dirs = [...ref.stagedUploadDirs];
    ref.stagedUploadDirs.clear();
    if (!sessionId) return Promise.resolve();
    return Promise.all(dirs.map((dir) => cleanupStagedUpload(sessionId, dir))).then(() => undefined);
  }

  private resetRef(
    ref: SessionBucket,
    reason = L("页面已关闭或连接已换代", "Page closed or connection replaced"),
    preserveAlive = false,
    preserveSessionMocks = false,
    preserveCoverageLost = false,
    sessionId?: string,
  ): void {
    const ownerSid =
      sessionId ?? [...this.pages.entries()].find(([, r]) => r === ref)?.[0];
    void this.clearRefStagedUploads(ownerSid, ref);
    if (preserveSessionMocks) {
      void rebindMockStateOnPageChange(ref, undefined);
    } else {
      resetMockState(ref);
    }
    clearAgentTabClosed(ref);
    void dismissPendingDialog(ref);
    this.releaseRefPages(ref, reason);
    void this.closeIsolatedContexts(ref);
    ref.resetPageSessions((ps) => {
      void this.dropPageCdp(ps);
      clearSnapshotCaches(ps);
    }, preserveCoverageLost);
    ref.creatingInitialPage = undefined;
    ref.origin = undefined;
    ref.appLabel = undefined;
    ref.appConnId = undefined;
    for (const [p, off] of [...(ref.appPageOff?.entries() ?? [])]) {
      if (!preserveAlive || p.isClosed() || this.ledger.ownerOf(p) === undefined) {
        off();
      }
    }
    ref.appPages.clear();
    ref.builtinPageMeta.clear();
    ref.builtinTabViewports?.clear();
    ref.tabInitScripts?.clear();
    ref.keepAliveTabs?.clear();
    ref.userTabExplicit = undefined;
    ref.lastReconnectNotice = undefined;
  }

  /** 页面级 CDP 缓存与 freshness：实现在 pageRuntime.ts 叶子。 */
  private pageRuntimeHost(): PageRuntimeHost {
    return {
      pages: this.pages,
      ledger: this.ledger,
      sessionGate: this.sessionGate,
      focusSessionId: this.focusSessionId,
      notePageTitle: (page, title) => this.activityTracker.notePageTitle(page, title),
      pushState: () => this.pushState(),
    };
  }

  private async getPageCdp(ps: PageRuntimeSession, page: Page): Promise<CDPSession> {
    return getRuntimePageCdp(this.pageRuntimeHost(), ps, page);
  }

  private dropPageCdp(ps: PageRuntimeSession | undefined): Promise<void> {
    if (!ps) return Promise.resolve();
    if (ps.coverage && !ps.coverage.stopping && !ps.pendingCoverageMigration && !ps.lastCoverageLost) {
      recordCoverageLost(
        ps,
        "page-switched",
        ps.coverage.expectedOrigin ?? originKeyOfUrl(ps.pageUrl ?? ""),
      );
    }
    disposeIssuesCollector(ps);
    ps.lastPerfReport = undefined;
    return dropRuntimePageCdp(ps, () => [
      ...(ps.recording ? [disposeAgentRecording(ps)] : []),
      ...(ps.perfTrace ? [disposePerfTrace(ps)] : []),
      ...(ps.coverage ? [disposeCodeCoverage(ps)] : []),
    ]);
  }

  /** 取/建会话跨页持久桶（只建数据结构不开页；page 由 sessionPage 惰性创建）。 */
  private refFor(sessionId: string): SessionBucket {
    let ref = this.pages.get(sessionId);
    if (!ref) {
      ref = createSessionBucket();
      this.pages.set(sessionId, ref);
    }
    return ref;
  }

  /** 为托管页/后台 popup 幂等挂载 close/crash/framenavigated 监听，登记到 ref.appPageOff 统一清理。 */
  private ensurePageLifecycleWatch(sessionId: string, ref: SessionBucket, page: Page): void {
    if (ref.appPageOff?.has(page)) return;
    const onGone = (): void => this.onPageGone(sessionId, ref, page);
    const onFrameNavigated = (frame: unknown): void => {
      if (this.pages.get(sessionId) !== ref) return;
      if (typeof page.mainFrame === "function" && frame && frame !== page.mainFrame()) return;
      const ps = ref.ensurePageSession(page, this.ledger.idOf(page));
      if (ref.activePage() === page) {
        this.refreshPageInfoAsync(ps, page, sessionId);
        return;
      }
      if (this.ledger.ownerOf(page) === sessionId) {
        void this.refreshTrackedPageInfo(ps, page, sessionId);
      }
    };
    const off = (): void => {
      page.off?.("close", onGone);
      page.off?.("crash", onGone);
      page.off?.("framenavigated", onFrameNavigated);
      ref.appPageOff?.delete(page);
    };
    (ref.appPageOff ??= new Map()).set(page, off);
    page.on("close", onGone);
    page.on("crash", onGone);
    page.on("framenavigated", onFrameNavigated);
  }

  /** 挂页面 dialog 监听（按 PageRuntimeSession 独立持有 offPage）并确保周期监听留在 appPageOff 上。 */
  private watchPage(sessionId: string, ref: SessionBucket, page: Page): void {
    const ps = ref.ensurePageSession(page, this.ledger.idOf(page));
    ps.offPage?.();
    this.pwDebug.ensureAttached(page);
    this.ensurePageLifecycleWatch(sessionId, ref, page);
    const onDialog = (dialog: Dialog) => {
      if (this.handledDialogs.has(dialog)) return;
      this.capturePendingDialog(ref, page, dialog, sessionId);
    };
    page.on("dialog", onDialog);
    ps.offPage = () => {
      page.off?.("dialog", onDialog);
    };
  }

  /** 同步认领首个未被占用的已开页（spec §5.3）：候选扫描 + claim + setActivePage 写入
   *  在同一个同步块内完成，无 await 窗口；两会话同 tick 竞争时后到者看到 owner
   *  已变，跳过继续找。 */
  private claimFirstUnclaimed(
    sessionId: string,
    ref: SessionBucket,
  ): Page | undefined {
    if (ref.activePage()) this.resetRef(ref); // 已关未发事件：先清旧桶（含 stale 标记）
    for (const p of this.context().pages()) {
      if (p.isClosed() || this.sessionGate.isPageBlocked(p, undefined, sessionId)) continue;
      const rec = this.ledger.recordOf(p);
      if (rec?.owner && rec.owner !== sessionId) continue;
      if (this.host.mode === "everyday" && !isBlankPage(p)) continue;
      let boundId = rec?.id;
      if (rec) {
        if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
          continue;
      } else {
        const r = this.ledger.bind(p, { origin: "browser", ownsPage: false });
        if (!this.ledger.claim(r.id, sessionId)) continue;
        boundId = r.id;
      }
      this.watchPage(sessionId, ref, p);
      ref.setActivePage(p, boundId);
      ref.origin = "browser";
      return p;
    }
    return undefined;
  }

  /** 解析会话活动页：先复用/认领，再按宿主建页；并发创建共享 ref.creatingInitialPage。
   *  everyday 只认领空白页，app 优先落位桶内活页。 */
  private async sessionPage(
    sessionId: string,
    ref: SessionBucket,
    builtinBackground: BuiltinBackgroundMode = "create",
    intent?: BuiltinSessionIntent,
  ): Promise<Page> {
    const activePage = ref.activePage();
    if (activePage && !activePage.isClosed()) {
      if (this.sessionGate.isPageBlocked(activePage, undefined, sessionId))
        throw new Error(
          L(
            "页面上一动作仍在收口，请待其真实终态后重试",
            "Previous action on this page is still settling; wait for it to finish and retry",
          ),
        );
    }
    if (resolvePageDriver(this.host).isBuiltin) {
      return this.builtinSessionPage(sessionId, ref, builtinBackground, intent);
    }
    if (activePage && !activePage.isClosed()) {
      return activePage;
    }
    if (ref.origin === "app") {
      const next = this.repointAppPage(sessionId, ref);
      if (next) return next;
    }
    // 非 builtin 模式下 "reuse"（投屏/手动拉帧/远程触控）严禁静默认领陌生页或新建空白页。
    if (builtinBackground === "reuse") {
      const owned = this.ledger
        .liveRecords()
        .find((r) => r.owner === sessionId && !(r.page as Page).isClosed());
      if (owned) {
        const ownedPage = owned.page as Page;
        this.bindRefPage(sessionId, ref, ownedPage, owned.ownsPage);
        return ownedPage;
      }
      throw new ReuseNoPageError(
        L("当前会话没有可观测的浏览器页面", "No active browser page is observable for this session"),
      );
    }
    // 首个 await 前捕获代次；回收后迟到页不得交付或导航。
    const epoch = this.sessionGate.epochOf(sessionId);
    const life = this.lifecycle;
    if (!ref.creatingInitialPage) {
      const claimed = this.claimFirstUnclaimed(sessionId, ref);
      if (claimed) {
        if (this.host.mode !== "everyday")
          await claimed.setViewportSize(BUDGET.viewport).catch(() => undefined);
        // viewport 是 await：期间会话可能已回收/换代，绝不再把该页交给调用方。
        if (!this.sessionCurrent(sessionId, ref, epoch))
          throw this.staleSessionError();
        return claimed;
      }
      ref.creatingInitialPage = (async () => {
        const page = await this.context().newPage();
        // newPage 返回后立即同步认领；他人 owner 不写桶、不返回、不关页。
        const rec = this.ledger.bind(page, {
          origin: "browser",
          ownsPage: true,
          owner: sessionId,
        });
        if (rec.owner !== undefined && rec.owner !== sessionId)
          throw new Error(L("页面已被其他会话认领，拒绝绑定", "Page already claimed by another session; binding rejected"));
        if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
          throw new Error(L("页面已被其他会话认领，拒绝绑定", "Page already claimed by another session; binding rejected"));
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
        ref.creatingInitialPage = undefined;
      });
    }
    return ref.creatingInitialPage;
  }

  /** 当前桶与会话代次是否仍属于本次执行。 */
  private sessionCurrent(
    sessionId: string,
    ref: SessionBucket,
    epoch: number,
  ): boolean {
    return (
      this.pages.get(sessionId) === ref &&
      this.sessionGate.epochOf(sessionId) === epoch
    );
  }

  /** 会话已回收/回合已结束的统一错误（AbortError：execute 侧按中断口径收尾）。 */
  private staleSessionError(): Error {
    const err = new Error(staleSessionText());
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
    if (!force && ref && ref.activePage() === page) return;
    if (ref && ref.activePage() === page) this.resetRef(ref, L("会话已回收", "Session recycled"));
    else if (rec) this.ledger.release(page);
    if (!page.isClosed()) await page.close().catch(() => undefined);
  }

  private builtinPagesHost(): BrowserBuiltinPagesHost {
    const svc = this;
    return {
      get host() {
        return svc.host;
      },
      pages: this.pages,
      ledger: this.ledger,
      targetCache: this.targetCache,
      sessionGate: this.sessionGate,
      agentTabs: this.settings.get().browserUse.agentTabs ?? true,
      builtinTabEnsureTimeoutMs: BUILTIN_TAB_ENSURE_TIMEOUT_MS,
      toolTimeoutMs: TOOL_TIMEOUT_MS,
      getSessionRoot: (sessionId) => this.sessionInfo?.(sessionId)?.root ?? "",
      context: () => this.context(),
      sessionCurrent: (sessionId, ref, epoch) =>
        this.sessionCurrent(sessionId, ref, epoch),
      staleSessionError: () => this.staleSessionError(),
      syncBuiltinPage: (sessionId, ref, targetId) =>
        this.syncBuiltinPage(sessionId, ref, targetId),
      setBuiltinActionPage: (sessionId, ref, page) =>
        this.setBuiltinActionPage(sessionId, ref, page),
      dropPageCdp: (ps) => this.dropPageCdp(ps),
      getPageCdp: (ps, page) => this.getPageCdp(ps, page),
      refreshPageInfo: (ps, page) => this.refreshPageInfo(ps, page),
      gotoResolvingLostLifecycle: (page, url, timeout) =>
        this.gotoResolvingLostLifecycle(page, url, timeout),
      settleDomQuiet: (page) => this.settleDomQuiet(page),
      onPageGone: (sessionId, ref, page) => this.onPageGone(sessionId, ref, page),
    };
  }

  /** builtin 目标解析与绑定（见 browserBuiltinPages.ts）。 */
  private builtinSessionPage(
    sessionId: string,
    ref: SessionBucket,
    backgroundMode: BuiltinBackgroundMode,
    intent?: BuiltinSessionIntent,
  ): Promise<Page> {
    return builtinSessionPageImpl(
      this.builtinPagesHost(),
      sessionId,
      ref,
      backgroundMode,
      intent,
    );
  }

  /** 后台 agent 页判定：实现在 browserBuiltinPages.ts。 */
  private isBackgroundAgentPage(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
  ): boolean {
    return isBackgroundAgentPageImpl(
      this.builtinPagesHost(),
      sessionId,
      ref,
      page,
    );
  }

  /** 后台 agent 页虚拟视口：实现在 browserBuiltinPages.ts。 */
  private applyBuiltinBackgroundViewport(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
    opts?: {
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
      pinned?: boolean;
    },
  ): void {
    applyBuiltinBackgroundViewportImpl(
      this.builtinPagesHost(),
      sessionId,
      ref,
      page,
      opts,
    );
  }

  private clearBuiltinViewportOverride(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
  ): void {
    const meta = toSessionBucket(ref).builtinPageMeta.get(page);
    if (!meta) return;
    resolvePageDriver(this.host).clearBackgroundViewport(sessionId, meta.tabId);
  }

  /** 显式设置当前页逻辑视口：实现在 browserBuiltinPages.ts。 */
  private setPageViewport(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void> {
    return setPageViewportImpl(
      this.builtinPagesHost(),
      sessionId,
      ref,
      page,
      opts,
    );
  }

  /** emulate 的视口重置入口：先清截图缓存（与 setPageViewport 同口径），builtin 先清 CDP 覆写再
   *  交宿主解除 pinned 并恢复默认/组预设视口（返回 true 表示已由内置宿主接管，调用方勿再补发 CDP 清除）。 */
  private async clearViewportOverride(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
  ): Promise<boolean> {
    const ps = toPageRuntimeSession(ref, page, this.ledger.idOf(page));
    clearSnapshotBoxes(ps);
    ps.shotScale = undefined;
    ps.shotClipMap = undefined;
    ps.lastScreenshotProvenanceRecord = undefined;
    ps.screenshot = undefined;
    ps.screenshotUrl = undefined;
    ps.screenshotAt = 0;
    if (!resolvePageDriver(this.host).isBuiltin) return false;
    const cdp = await this.getPageCdp(ps, page).catch(() => undefined);
    if (cdp) {
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
    }
    this.clearBuiltinViewportOverride(sessionId, ps, page);
    return true;
  }

  /** 同步桥目标到 builtin 多页桶：实现在 browserBuiltinPages.ts。 */
  private syncBuiltinPage(
    sessionId: string,
    ref: SessionBucket,
    targetId: string,
    opts?: { bindActiveIfEmpty?: boolean },
  ): Promise<Page | undefined> {
    return syncBuiltinPageImpl(
      this.builtinPagesHost(),
      sessionId,
      ref,
      targetId,
      opts,
    );
  }

  private builtinMetaForTarget(
    sessionId: string,
    targetId: string,
  ): BuiltinPageMeta | undefined {
    return builtinMetaForTargetImpl(this.host, sessionId, targetId);
  }

  /** 清 builtin 动作页绑定与页级缓存：实现在 browserBuiltinPages.ts。 */
  private clearBuiltinActionBinding(ref: SessionBucket): void {
    clearBuiltinActionBindingImpl(this.builtinPagesHost(), ref);
  }

  /** 切换 builtin 动作目标页：实现在 browserBuiltinPages.ts。 */
  private setBuiltinActionPage(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
  ): void {
    setBuiltinActionPageImpl(this.builtinPagesHost(), ref, page);
    void this.castRegistry.retarget(sessionId, page, ref.origin);
  }

  /** app 活动页落位：清已关页并换页清 UID/快照；桶空返回 undefined。 */
  private repointAppPage(sessionId: string, ref: SessionBucket): Page | undefined {
    const next = repointAppPageImpl(this.cdpAppHost(), sessionId, ref);
    if (next) void this.castRegistry.retarget(sessionId, next, ref.origin);
    return next;
  }

  /** 标签页关闭/崩溃事件：受管桶整桶重置（不影响其他会话）；app 多页桶只把
   *  该页清出桶，活动页被关时落位剩余页，桶空才整桶重置（语义同单页：下次
   *  调用回落受管标签页）。焦点桶变动时推送面板。 */
  private onPageGone(sessionId: string, ref: SessionBucket, page: Page): void {
    this.targetCache.deletePage(page);
    const driver = resolvePageDriver(this.host);
    this.actionEvidence.onPageClosing(page, this.pwDebug, {
      markClosed: driver.marksClosingOnGone,
    });
    this.pwDebug.detach(page);
    const ps = ref.sessionFor(page);
    ps?.offPage?.();
    const isoMeta = ref.isolatedContextOfPage?.get(page);
    if (isoMeta) {
      ref.isolatedContextOfPage?.delete(page);
      void this.isolatedTracker.closeContextAndRelease(ref, isoMeta);
    }
    ref.appPageOff?.get(page)?.();
    const rec = this.ledger.recordOf(page);
    const ownedBeforeRelease = rec?.owner === sessionId;
    if (rec) {
      if (rec.origin === "builtin") {
        // 跨进程导航会销毁旧 Page 但 tab 仍在：只 release（id 休眠），tab 真消失
        // 时由 resolvePage/list 的 host 探测 markStale。
        this.ledger.release(page);
      } else {
        this.ledger.markStale(rec.id, L("页面已关闭", "Page closed"));
        this.ledger.release(page);
      }
    }
    if (ref.origin === "builtin" || driver.isBuiltin) {
      const wasActive = ref.activePage() === page;
      const closedMeta = ref.builtinPageMeta.get(page);
      const inAppPages = ref.appPages.delete(page);
      ref.builtinPageMeta.delete(page);
      const stillLiveTab = closedMeta
        ? driver
            .listTabs(sessionId)
            .some((t) => t.epoch === closedMeta.epoch && t.tabId === closedMeta.tabId)
        : false;
      this.actionEvidence.markPageClosedIfGone(page, stillLiveTab);
      if (!inAppPages && !wasActive) return;
      if (!stillLiveTab && closedMeta) {
        const key = `${closedMeta.epoch}:${closedMeta.tabId}`;
        ref.builtinTabViewports?.delete(key);
        ref.tabInitScripts?.delete(key);
        ref.keepAliveTabs?.delete(key);
      }
      if (wasActive) {
        if (ps?.coverage && ps.coverage.page === page) {
          if (stillLiveTab && closedMeta) {
            stashCoverageMigrationBeforeGone(ps, page, `${closedMeta.epoch}:${closedMeta.tabId}`);
          } else {
            recordCoverageLost(ps, "page-closed", ps.coverage.expectedOrigin ?? "");
          }
        }
        clearBuiltinActionBindingImpl(this.builtinPagesHost(), ref, {
          preserveUserTabExplicit: stillLiveTab,
        });
        const nextAgent =
          closedMeta?.owner === "agent"
            ? [...ref.appPages].find(
                (p) => !p.isClosed() && ref.builtinPageMeta.get(p)?.owner === "agent",
              )
            : undefined;
        if (nextAgent) {
          if (!stillLiveTab) ref.deletePageSession(page);
          this.setBuiltinActionPage(sessionId, ref, nextAgent);
        } else if (stillLiveTab) {
          void rebindMockStateOnPageChange(ref, undefined, {
            previousPage: page,
            keepPreviousPageMocks: true,
          });
        } else {
          if (!ps?.lastCoverageLost) ref.deletePageSession(page);
          if (ref.appPages.size === 0) this.resetRef(ref, undefined, false, true, true);
          if (closedMeta?.owner === "agent") markAgentTabClosed(ref);
        }
      } else if (!stillLiveTab) {
        if (ps) {
          ps.emulation = undefined;
          void this.dropPageCdp(ps);
        }
        ref.deletePageSession(page);
        if (ref.appPages.size === 0 && !ref.activePage()) {
          this.resetRef(ref, undefined, false, true, true);
        }
      }
      log.info(
        "browser",
        "builtin page closed/crashed, removed from bucket",
        { sessionId, active: wasActive },
      );
      if (this.pages.get(sessionId) === ref) this.pushState();
      return;
    }
    if (ref.origin === "app") {
      const wasActive = ref.activePage() === page;
      if (!ref.appPages.delete(page)) return; // 不在桶内：桶已回收/竞态已清，旧事件忽略
      ref.builtinPageMeta.delete(page);
      void this.dropPageCdp(ps);
      if (this.repointAppPage(sessionId, ref)) {
        ref.deletePageSession(page);
        log.info(
          "browser",
          "cdp app page closed/crashed, removed from bucket",
          { sessionId, active: wasActive },
        );
        if (this.pages.get(sessionId) === ref) this.pushState();
        return;
      }
      ref.deletePageSession(page);
      // 桶空：落入下面整桶重置
    } else if (ref.activePage() !== page) {
      void this.dropPageCdp(ps);
      ref.deletePageSession(page);
      if (ownedBeforeRelease && this.pages.get(sessionId) === ref) this.pushState();
      return; // 桶已换页/已回收或后台托管页已关闭，不破坏当前活动页
    }
    if (ref.origin === "browser" && ref.isolatedContexts?.size) {
      const nextRec = this.ledger
        .liveRecords()
        .find((r) => r.owner === sessionId && r.origin === "browser" && r.page !== page && !(r.page as Page).isClosed());
      if (nextRec) {
        ref.deletePageSession(page);
        this.bindRefPage(sessionId, ref, nextRec.page as Page, nextRec.ownsPage);
        if (this.pages.get(sessionId) === ref) this.pushState();
        return;
      }
    }
    if (ps?.coverage?.page === page) {
      recordCoverageLost(ps, "page-closed", ps.coverage.expectedOrigin ?? "");
    }
    this.resetRef(ref, undefined, true, true, true);
    log.info("browser", "session tab closed/crashed, bucket reset", {
      sessionId,
    });
    if (this.pages.get(sessionId) === ref) this.pushState();
  }

  private context(): BrowserContext {
    if (!this.pwBrowser) throw new Error(L("CDP 未连接", "CDP is not connected"));
    const ctx = this.pwBrowser.contexts()[0];
    if (!ctx) throw new Error(L("受管 Chrome 无可用上下文", "Managed Chrome has no available context"));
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
      dropPageCdp: (ps) => this.dropPageCdp(ps),
      refreshPageInfo: (ps, page) => this.refreshPageInfo(ps, page),
      pushState: () => this.pushState(),
      onPageGone: (sessionId, ref, page) => this.onPageGone(sessionId, ref, page),
      onAdoptPage: (page) => {
        this.pwDebug.ensureAttached(page);
        const owner = this.ledger.ownerOf(page);
        const ref = owner ? this.pages.get(owner) : undefined;
        if (ref) {
          const ps = ref.ensurePageSession(page, this.ledger.idOf(page));
          if (ref.activePage() === page && ps.pageTitle) {
            this.activityTracker.notePageTitle(page, ps.pageTitle);
          } else if (ref.activePage() !== page) {
            void this.refreshPageInfo(ps, page);
          }
        }
      },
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
  private clearManagedBuckets(
    reason = L("浏览器连接已断开或已换代", "Browser disconnected or connection replaced"),
  ): void {
    for (const [sid, ref] of this.pages) {
      if (ref.origin === "app") continue;
      this.activityTracker.clearInFlight(sid);
      this.resetRef(ref, reason);
      this.pages.delete(sid);
    }
    this.ledger.clearWhere((r) => r.origin !== "app", reason);
    this.ledger.clearDormantBuiltin(undefined, reason);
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
      ...this.sessionGate.inFlightSessionIds(),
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

  /** OMP host tools 进程内直调规格（免派生 CyberSlots 子进程与 loopback 回环）。 */
  ompHostMcpServers(sessionId: string): ReturnType<McpLoopback['inProcessHostServer']>[] {
    return [this.mcp.inProcessHostServer(sessionId)];
  }

  /** 共享宿主 Streamable HTTP 网关服务句柄（不自结算 DeliveryLatch）。 */
  gatewayMcpServer(): BuiltinMcpGatewayServer {
    return this.mcp.gatewayServer('browser', MCP_SCRIPT_TIMEOUT_MS);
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

  /** 全宿主开放调试数据采集工具；devtoolsReadPolicy='off' 时仅隐藏 inspect 档与 clear_console（单一真源：toolSpec）。 */
  private visibleTools(): BrowserToolDef[] {
    const bu = this.settings.get().browserUse;
    let tools = BROWSER_TOOLS;
    if (bu.devtoolsReadPolicy === "off")
      tools = tools.filter((t) => !isDevtoolsHiddenWhenOff(t));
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
    const bu = this.settings.get().browserUse;
    if (!bu.enabled) {
      this.missingExecutableMode = undefined;
      return;
    }
    if (!bu.warmStart)
      return;
    const mode = bu.mode ?? "managed";
    if (mode !== "managed")
      return;
    if (this.status === "running" || this.status === "starting") return;
    if (this.missingExecutableMode === mode) return;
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
    const svc = this;
    return {
      settings: this.settings,
      sessionGate: this.sessionGate,
      pages: this.pages,
      uploadExecErrors: this.uploadExecErrors,
      failedScopes: this.failedScopes,
      get host() {
        return svc.host;
      },
      ledger: this.ledger,
      grants: this.grants,
      secretRegistry: this.secretRegistry,
      secretStore: this.secretStore,
      secretLeaseManager: this.secretLeaseManager,
      secretGuardProbe: this.secretGuardProbe,
      getStatus: () => this.status,
      getError: () => this.error,
      isConnected: () => !!this.pwBrowser?.isConnected(),
      getSessionInfo: (sessionId) => this.sessionInfo?.(sessionId),
      setFocusSessionId: (sessionId) => {
        this.focusSessionId = sessionId;
      },
      uploadRoots: (sessionId) => this.uploadRoots(sessionId),
      workspaceRoots: (sessionId) => this.workspaceRoots(sessionId),
      downloadsRoot: () => join(app.getPath("downloads"), "CyberSlots"),
      payloadDir: (sessionId) => payloadDirOf(sessionId),
      onChromeGone: () => this.onChromeGone(),
      ensure: () => this.ensure(),
      beginActing: (sessionId) => this.beginActing(sessionId),
      endActing: (sessionId, generation) => this.endActing(sessionId, generation),
      beginInFlightAction: (sessionId, tool, summary) => {
        const hadActive = (this.acting.activeByKey.get(sessionId) ?? 0) > 0;
        const token = this.activityTracker.beginInFlight(sessionId, tool, summary);
        if (hadActive) this.pushState();
        return token;
      },
      updateInFlightSummary: (sessionId, token, summary) => {
        this.activityTracker.updateInFlightSummary(sessionId, token, summary);
        this.pushState();
      },
      endInFlightAction: (sessionId, token) => this.activityTracker.endInFlight(sessionId, token),
      inspectContextHost: (sessionId) => this.inspectContextHost(sessionId),
      inspectContextSnapshot: (sessionId, toolName, args) =>
        this.inspectContextSnapshot(sessionId, toolName, args),
      probeActionSensitive: (sessionId, def, args) =>
        this.probeActionSensitive(sessionId, def, args),
      resolveProbePage: (sessionId, toolName, args) =>
        this.resolveProbePage(sessionId, toolName, args),
      isCertificateTrusted: (sessionId, def, args, explicitTarget) =>
        this.isCertificateTrustedForCall(sessionId, def, args, explicitTarget),
      captureCertGroupToken: (sessionId) => this.captureCertGroupToken(sessionId),
      requestApproval: (sessionId, def, args, reason, memKey, saveTarget, signal) =>
        this.requestApproval(sessionId, def, args, reason, memKey, saveTarget, signal),
      deniedByApproval: (summary, hint, details) => this.deniedByApproval(summary, hint, details),
      isConnectionAlive: () => this.pwBrowser?.isConnected() === true,
      preparePageTarget: (sid, def, args, execution, signal) =>
        this.prepareExplicitPageTarget(sid, def, args, execution, signal),
      recordAction: (def, summary, ms, ok, error, sessionId, turnStale, args, taintOpts) =>
        this.recordAction(def, summary, ms, ok, error, sessionId, turnStale, args, taintOpts),
      trackStagedUpload: (sessionId, stagingDir) => {
        const ref = this.refFor(sessionId);
        if (!ref.stagedUploadDirs) ref.stagedUploadDirs = new Set();
        ref.stagedUploadDirs.add(stagingDir);
      },
      clearStagedUploads: async (sessionId) => {
        const ref = this.pages.get(sessionId);
        if (ref) await this.clearRefStagedUploads(sessionId, ref);
        await cleanupSessionUploads(sessionId);
      },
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
        saveTarget,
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
          saveTarget,
        ),
    };
  }

  private toolPipeline(): ToolPipeline {
    return new ToolPipeline(
      this.executeHost(),
      {
        dispatch: (call) =>
          this.run(
            call.sessionId,
            call.def,
            call.args,
            call.uploadRealPath,
            call.sensitiveApproved,
            call.sessionEpoch,
            call.signal,
            call.execution,
            call.expectedPage,
            call.saveTarget,
          ),
      },
      {
        sampleDiagnostics: (sessionId, page) => {
          const bucket = this.pages.get(sessionId);
          const ps = page ? bucket?.sessionFor(page) : bucket?.activePageSession();
          return sampleBrowserDiagnostics(
            this as unknown as ConsoleToolHost,
            sessionId,
            ps,
            page,
          );
        },
        earlyMockResult: (sid, tool, ref, args) => {
          const svc = this;
          return routeEarlyMockTool(
            {
              get host() {
                return svc.host;
              },
              ledger: this.ledger,
              pages: this.pages,
            },
            sid,
            tool,
            ref,
            args,
            listMockRoutes,
          );
        },
        attachErrorEnvironment: appendEnvironmentToErrorResult,
      },
    );
  }

  /**
   * 所有动作执行的必经路径（MCP 转发 / 未来面板直调都走这里）：
   * 经组合根 `ToolPipeline` 统一执行：分级闸口 → 审批（无锁）→ 会话串行锁 + pendingDialog 守卫
   * → 注入 HandlerRegistry 分派 → `BrowserToolResponse` 收口审计。
   */
  execute(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    return this.toolPipeline().execute(sessionId, name, args, signal);
  }

  /**
   * 显式 pageId 是非粘性动作目标：在敏感探测/审批预览前经 pageTargetRouter 直达目标
   * PageRuntimeSession（支持归属、stale 墓碑、后台无抢焦解冻与下载 originTabKey 解析），
   * 绝不修改 selectedPageId 或用户 UI 活动页签。
   */
  private prepareExplicitPageTarget(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    execution: ExecutionContext,
    signal: AbortSignal,
  ): Promise<ToolResult | undefined> {
    const svc = this;
    return prepareExplicitPageTargetImpl(
      {
        get host() {
          return svc.host;
        },
        ledger: this.ledger,
        pages: this.pages,
        refFor: (sid) => this.refFor(sid),
        watchPage: (sid, ref, page) => this.watchPage(sid, ref, page),
        syncBuiltinPage: (sid, ref, targetId, opts) =>
          this.syncBuiltinPage(sid, ref, targetId, opts),
        syncSessionMocksToPage: (ref, page) => syncSessionMockRoutesToPage(ref, page),
        settleDomQuiet: (page) => this.settleDomQuiet(page),
        pageActionPending: (page, exceptSid) => this.pageActionPending(page, exceptSid),
        getPageCdp: (ps, page) => this.getPageCdp(ps, page),
        setPageViewport: (sid, ref, page, vp) => this.setPageViewport(sid, ref, page, vp),
        withSessionLock: (sid, fn, sig, ex) =>
          this.sessionGate.runPrepareTarget(
            sid,
            def.name,
            args,
            fn,
            sig,
            ex as ExecutionContext,
          ),
        pageGuard: (sid, sig, ex) =>
          this.pageGuard(sid, this.sessionGate.epochOf(sid), sig, ex as ExecutionContext),
      },
      sessionId,
      def,
      args,
      execution,
      signal,
    );
  }

  /** 当前会话工作区根目录（供 saveTarget 按最长匹配根区分 workspace 与 downloads）。 */
  private workspaceRoots(sessionId: string): string[] {
    const info = this.sessionInfo?.(sessionId);
    return [info?.root ?? "", info?.hostRoot ?? ""];
  }

  /** 上传授权集（spec §5.8）：会话工作区根 + 应用下载目录（应用自建自写，常量
   *  授权，无需 UI；空串/不存在由准入侧跳过，绝不回落 cwd）。 */
  private uploadRoots(sessionId: string): string[] {
    return [
      ...this.workspaceRoots(sessionId),
      join(app.getPath("downloads"), "CyberSlots"),
    ];
  }

  private toolRunHost(): BrowserToolRunHost {
    const svc = this;
    return {
      get host() {
        return svc.host;
      },
      pages: this.pages,
      ledger: this.ledger,
      sessionGate: this.sessionGate,
      screencasts: this.screencasts,
      secretRegistry: this.secretRegistry,
      payloadSpill: this.payloadSpill,
      uploadExecErrors: this.uploadExecErrors,
      refFor: (sessionId) => this.refFor(sessionId),
      pageGuard: (sessionId, epoch, signal, execution) =>
        this.pageGuard(sessionId, epoch, signal, execution),
      runListPages: (sessionId, args) => this.runListPages(sessionId, args),
      runGetCapabilities: (sessionId) => runGetCapabilitiesTool({
        sessionId,
        host: svc.host,
        browserUse: this.settings.get().browserUse,
        permissionMode: this.sessionInfo?.(sessionId)?.permissionMode,
        planMode: this.sessionInfo?.(sessionId)?.planMode,
        sessionAllowAll: hasBrowserAllWriteGrant(this.grants, sessionId),
        appTakeover: this.pages.get(sessionId)?.origin === "app",
        approvalChannelAvailable: Boolean(this.target && !this.target.isDestroyed()),
        secretCredentials: this.secretCredentialsCapability(),
      }),
      runSecretFill: (sessionId, prepared, ps, args, pageId) =>
        executeSecretFill({
          sessionId,
          prepared,
          args,
          ps,
          pageId,
          host: svc.host,
          secretRegistry: this.secretRegistry!,
          store: this.secretStore,
          leaseManager: this.secretLeaseManager,
          getPageCdp: (r, p) => this.getPageCdp(r, p),
          resolveUidObjectId: (r, cdp, uid) => resolveUidObjectId(r, cdp, uid),
          probe: this.secretGuardProbe,
        }),
      runDownloads: (sessionId, args, signal, originTabKey) =>
        runDownloadsTool(svc.host as DownloadsToolHost, sessionId, args, signal, originTabKey),
      runSelectPage: (sessionId, args, guard) =>
        this.runSelectPage(sessionId, args, guard),
      runShowPage: (sessionId, args, guard) =>
        this.runShowPage(sessionId, args, guard),
      runClosePage: (sessionId, args, guard) =>
        this.runClosePage(sessionId, args, guard),
      runNewPageScoped: (sessionId, args, execution, guard) =>
        this.runNewPageScoped(sessionId, args, execution, guard),
      sessionPage: (sessionId, ref, intent) =>
        this.sessionPage(sessionId, ref, "create", intent),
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
      fillByUid: (ref, page, uid, value, opts) =>
        this.fillByUid(ref, page, uid, value, opts),
      fillBySelector: (page, selector, value, opts) =>
        this.fillBySelector(page, selector, value, opts),
      isBackgroundAgentPage: (sessionId, ref, page) =>
        this.isBackgroundAgentPage(sessionId, ref, page),
      applyBuiltinBackgroundViewport: (sessionId, ref, page) =>
        this.applyBuiltinBackgroundViewport(sessionId, ref, page),
      awaitBuiltinFocusEmulation: (sessionId, ref, page) =>
        awaitBuiltinFocusEmulationImpl(this.builtinPagesHost(), sessionId, ref, page),
      setPageViewport: (sessionId, ref, page, opts) =>
        this.setPageViewport(sessionId, ref, page, opts),
      clearViewportOverride: (sessionId, ref, page) =>
        this.clearViewportOverride(sessionId, ref, page),
      maybeAppendSnapshot: (ref, page, base, args) =>
        this.maybeAppendSnapshot(ref, page, base, args),
      refreshPageInfo: (ref, page) => this.refreshPageInfo(ref, page),
      advanceDocumentSeq: (sessionId, ref, page, phase) =>
        this.advanceDocumentSeq(sessionId, ref, page, phase),
      pointerCoords: (ref, args) => this.pointerCoords(ref, args),
      rectByUid: (ref, page, uid) => this.rectByUid(ref, page, uid),
      captureJpeg: (ref, page, opts) => this.captureJpeg(ref, page, opts),
      captureImage: (ref, page, opts): Promise<CapturedImageResult> =>
        this.screenshot.captureImage(ref, page, opts),
      visualCodec: {
        decodeImage: (buffer) => {
          const image = nativeImage.createFromBuffer(buffer);
          const { width, height } = image.getSize();
          if (width <= 0 || height <= 0)
            throw new Error(L("IMAGE_DECODE_FAILED: 无法解码图片", "IMAGE_DECODE_FAILED: Failed to decode image"));
          const pixels = width * height;
          if (!Number.isSafeInteger(pixels) || pixels > VISUAL_COMPARE_MAX_PIXELS) {
            throw new Error(
              L(
                `IMAGE_TOO_LARGE: 图片像素 ${pixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`,
                `IMAGE_TOO_LARGE: Image pixels (${pixels}) exceed limit (${VISUAL_COMPARE_MAX_PIXELS})`,
              ),
            );
          }
          return { width, height, bitmap: image.toBitmap() };
        },
        encodePng: ({ bitmap, width, height }) =>
          nativeImage.createFromBitmap(bitmap, { width, height }).toPNG(),
        resizeImage: (buffer, opts) => {
          const image = nativeImage.createFromBuffer(buffer);
          const { width: origWidth, height: origHeight } = image.getSize();
          if (origWidth <= 0 || origHeight <= 0) {
            throw new Error(L("IMAGE_DECODE_FAILED: 无法解码图片", "IMAGE_DECODE_FAILED: Failed to decode image"));
          }
          const resized = image.resize({
            width: Math.max(1, Math.round(opts.width)),
            height: Math.max(1, Math.round(opts.height)),
            quality: "good",
          });
          const { width, height } = resized.getSize();
          const outBuf =
            opts.format === "png"
              ? resized.toPNG()
              : resized.toJPEG(Math.max(1, Math.min(100, Math.round(opts.quality ?? 85))));
          return { buffer: outBuf, width, height, origWidth, origHeight };
        },
      },
      cdpSession: (ref, page) => this.getPageCdp(ref, page),
      certificateError: (sessionId, origin, identity) =>
        this.builtinWebBrowser()?.agentCertificateError(sessionId, origin, identity),
      invalidateBuiltinTab: (sessionId, tabId) =>
        this.builtinWebBrowser()?.agentInvalidate(sessionId, tabId),
      isCertificateTrusted: (sessionId, origin, fingerprint, identity) =>
        this.builtinWebBrowser()?.agentIsCertificateTrusted(sessionId, origin, fingerprint, identity) ?? false,
      trustCertificate: (sessionId, origin, fingerprint, identity, opts) =>
        this.trustCertificate(sessionId, origin, fingerprint, identity, opts),
      isCurrentPage: (ps, page) =>
        [...this.pages.values()].includes(ps.bucket) && ps.bucket.activePage() === page,
      awaitDialogSettle: (sessionId, opts) => this.awaitDialogSettle(sessionId, opts),
      runConsoleErrors: (sessionId, ref, page, args) =>
        runConsoleErrorsTool(
          this as unknown as ConsoleToolHost,
          sessionId,
          ref,
          page,
          args,
          { pageId: this.ledger.idOf(page) },
        ),
      runNetworkErrors: (sessionId, ref, page, args) =>
        runNetworkErrorsTool(
          this as unknown as NetworkToolHost,
          sessionId,
          ref,
          page,
          args,
          { pageId: this.ledger.idOf(page) },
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
          { ...opts, pageId: this.ledger.idOf(page) },
        ),
      runAuditPage: (sessionId, ref, page, args) =>
        runAuditPageTool(
          this as unknown as AuditToolHost,
          sessionId,
          ref,
          page,
          args,
          { pageId: this.ledger.idOf(page) },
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
            clearViewportOverride: (sid, r, p) => this.clearViewportOverride(sid, r, p),
            isBackgroundAgentPage: (sid, r, p) => this.isBackgroundAgentPage(sid, r, p),
            applyBuiltinBackgroundViewport: (sid, r, p) =>
              this.applyBuiltinBackgroundViewport(sid, r, p),
            isUserTab: (r, p) =>
              r.bucket.origin === "builtin" && r.bucket.builtinPageMeta.get(p)?.owner === "user",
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
          { pageId: this.ledger.idOf(page) },
        ),
      recentConsoleSummary: (sessionId, ref, page, limit) =>
        readRecentConsoleSummary(this as unknown as ConsoleToolHost, sessionId, ref, page, limit),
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
    saveTarget?: SaveTargetLike,
  ): Promise<ToolRunOutcome | ToolResult> {
    return runBrowserToolOutcome(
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
      saveTarget,
    );
  }

  /** PageToolHost 结构注入：未终态页面在跨会话 list/claim/select 中隔离。 */
  private pageActionPending(page: Page, exceptSessionId?: string): boolean {
    return this.sessionGate.isPageBlocked(page, exceptSessionId);
  }

  /** 页面工具编排已下沉 pageTools.ts（热文件零增长，契约 452）；这里只保留结构注入包装。 */
  private runListPages(sessionId: string, args?: Record<string, unknown>): Promise<ToolResult> {
    return runListPages(this as unknown as PageToolHost, sessionId, args);
  }

  private runSelectPage(
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
    options?: { preserveOwnedPage?: boolean },
  ): Promise<ToolResult> {
    return runSelectPage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      guard,
      options,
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

  private syncSessionMocksToPage(ref: SessionBucket, page: Page): Promise<void> {
    return syncSessionMockRoutesToPage(ref, page);
  }

  private syncSessionInitScriptsToPage(ref: SessionBucket, page: Page): Promise<void> {
    return syncManagedSessionInitScriptsToPage(
      ref,
      page,
      (ps, p) => this.getPageCdp(ps, p),
      this.ledger.idOf(page),
    );
  }

  private certificateError(
    sessionId: string,
    origin: string,
    identity: { epoch: number; tabId: string },
  ) {
    return this.builtinWebBrowser()?.agentCertificateError(sessionId, origin, identity);
  }

  private captureCertGroupToken(sessionId: string): string | undefined {
    return this.builtinWebBrowser()?.agentCertGroupToken?.(sessionId);
  }

  private isCertificateTrustedForCall(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    explicitTarget?: ExecutionContext["explicitTarget"],
  ): boolean {
    const wb = this.builtinWebBrowser();
    if (!wb) return false;
    const origin = httpsOriginOf(String(args.url ?? ""));
    const fp = typeof args.certificateFingerprint === "string" ? args.certificateFingerprint.trim() : "";
    if (!origin || !fp) return false;
    if (def.name === "new_page") {
      if (args.isolatedContext) return false;
      return wb.agentIsCertificateTrusted(sessionId, origin, fp);
    }
    const bucket = this.pages.get(sessionId);
    const page = explicitTarget?.page ?? bucket?.activePage();
    const meta = page ? bucket?.builtinPageMeta.get(page) : undefined;
    const identity = meta ? { epoch: meta.epoch, tabId: meta.tabId } : undefined;
    return wb.agentIsCertificateTrusted(sessionId, origin, fp, identity);
  }

  private trustCertificate(
    sessionId: string,
    origin: string,
    fingerprint: string,
    identity: { epoch: number; tabId: string },
    opts?: { sessionScope?: boolean },
  ) {
    return (
      this.builtinWebBrowser()?.agentTrustCertificate(sessionId, origin, fingerprint, identity, {
        sessionScope: opts?.sessionScope === true,
      }) ?? {
        ok: false as const,
        reason: "not-found" as const,
      }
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
      const page = livePageOf(ref.activePage());
      if (!page) return await this.runNewPage(sessionId, args, guard, execution.approvedCertSessionScope);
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
        () => this.runNewPage(sessionId, args, guard, execution.approvedCertSessionScope),
        { skipWait: () => true },
      );
      // 动作后事件（dialog 等）与其余工具同一出口；无事件时原样返回（文案零变化）。
      const suffix = actionOutcomeSuffix(scope.outcome, resolvePageDriver(this.host).isBuiltin, (p) => this.ledger.idOf(p));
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
    certSessionScope?: boolean,
  ): Promise<ToolResult> {
    return runNewPage(
      this as unknown as PageToolHost,
      sessionId,
      args,
      TOOL_TIMEOUT_MS,
      BUDGET.viewport,
      BUILTIN_TAB_ENSURE_TIMEOUT_MS,
      guard,
      certSessionScope,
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
      signal,
      alive: (ref) =>
        signal?.aborted !== true &&
        (epoch === undefined ||
          this.sessionGate.epochOf(sessionId) === epoch) &&
        this.pages.get(sessionId) === ref,
      discard: (page) =>
        this.discardLatePage(sessionId, page, life !== this.lifecycle),
      track: (page) => {
        const pid = this.ledger.idOf(page);
        if (execution?.actionScope) {
          this.sessionGate.trackPage(
            sessionId,
            page,
            pid,
            this.sessionGate.barrierIdForScope(execution.actionScope),
          );
        } else {
          finishers.push(this.sessionGate.trackPageBarrier(sessionId, page, execution, pid));
        }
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
    opts?: NavLifecycleOptions,
  ): Promise<void> {
    return gotoResolvingLostLifecycle(page, url, timeout, waitUntil, opts);
  }

  // ------------------------------------------------------------ 数据采集工具（只读出口接入既有采集缓冲）

  private builtinWebBrowser(): WebBrowserService | undefined {
    if (!resolvePageDriver(this.host).isBuiltin || !this.webBrowser) return undefined;
    return this.webBrowser;
  }

  private builtinTabIdForPage(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
  ): Promise<string | undefined> {
    return builtinTabIdForPageImpl(this.builtinPagesHost(), sessionId, ref, page);
  }

  private builtinTargetIdForPage(
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
  ): Promise<string | undefined> {
    return builtinTargetIdForPageImpl(this.builtinPagesHost(), ref, page);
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
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
    opts?: Parameters<typeof runConsoleTool>[5],
  ): Promise<ToolResult> {
    return runConsoleTool(this as unknown as ConsoleToolHost, sessionId, ref, page, args, {
      ...opts,
      pageId: this.ledger.idOf(page),
    });
  }

  private async runGetNetwork(
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
    opts?: Parameters<typeof runNetworkTool>[5],
  ): Promise<ToolResult> {
    return runNetworkTool(this as unknown as NetworkToolHost, sessionId, ref, page, args, {
      ...opts,
      pageId: this.ledger.idOf(page),
    });
  }

  // ------------------------------------------------------------ 大载荷落盘

  /** 完整载荷写盘（fs 实现在 payloadSpill.ts）：独立成实例方法 = 保留「磁盘写
   *  失败 → 调用方回落既有出口」的测试注入点（BrowserService.test.ts）。 */
  private spillPayload(
    sessionId: string,
    tool: string,
    text: string,
  ): Promise<string | undefined> | string | undefined {
    return writePayloadFile(sessionId, tool, text);
  }

  /** 把页面绑定为会话活动页（new_page 等新建/切换路径共用）：摘旧监听、失效
   *  旧 CDP 会话与 uid/敏感缓存；不负责关闭旧页（调用方按 ownsPage 决定）。
   *  openerId 仅动作作用域认领 popup 时传入（落账本，供后续落位使用）。 */
  private bindRefPage(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    ownsPage: boolean,
    openerId?: string,
  ): PageRecord {
    // 桶身份守卫：会话已回收/已换代（pages 里的桶不再是这个 ref）时绝不写桶，
    // 否则迟到绑定会把页面挂到已释放会话上（迟到 newPage 的主要漏口）。
    if (this.pages.get(sessionId) !== ref)
      throw new Error(L("会话页面桶已回收，拒绝绑定", "Session page bucket recycled; binding rejected"));
    if (this.sessionGate.isPageBlocked(page, undefined, sessionId))
      throw new Error(L("页面上一动作仍在收口，暂不可认领", "Previous action on this page is still settling; cannot claim yet"));
    // 先同步认领/复核归属，再写 ref/watch：任何 await 之后其他会话可能已认领
    // 同一 Page（TOCTOU）。ledger 已归他人时绝不把 ref 活动页指过去。
    const rec = this.ledger.bind(page, {
      origin: "browser",
      ownsPage,
      owner: sessionId,
      openerId,
    });
    if (rec.owner !== undefined && rec.owner !== sessionId)
      throw new Error(L("页面已被其他会话认领，拒绝绑定", "Page already claimed by another session; binding rejected"));
    if (rec.owner === undefined && !this.ledger.claim(rec.id, sessionId))
      throw new Error(L("页面已被其他会话认领，拒绝绑定", "Page already claimed by another session; binding rejected"));
    this.watchPage(sessionId, ref, page);
    const prevPage = ref.activePage();
    const prevPs = prevPage ? ref.sessionFor(prevPage) : undefined;
    if (prevPage && prevPage !== page) {
      if (prevPs?.coverage && !prevPs.coverage.stopping && !prevPs.pendingCoverageMigration && !prevPs.lastCoverageLost) {
        let toOrigin = "";
        try {
          toOrigin = originKeyOfUrl(page.url());
        } catch {
          toOrigin = "";
        }
        recordCoverageLost(
          prevPs,
          "page-switched",
          prevPs.coverage.expectedOrigin ?? originKeyOfUrl(prevPs.pageUrl ?? ""),
          toOrigin || undefined,
        );
      }
      void rebindMockStateOnPageChange(ref, page, { previousPage: prevPage });
    } else if (prevPage !== page) {
      void rebindMockStateOnPageChange(ref, page, { previousPage: prevPage });
    }
    void this.dropPageCdp(prevPs);
    const ps = ref.setActivePage(page, rec.id)!;
    ref.origin = "browser";
    ps.screenshot = undefined;
    ps.screenshotUrl = undefined;
    ps.screenshotAt = 0;
    ps.shotScale = undefined;
    ps.shotClipMap = undefined;
    ps.lastScreenshotProvenanceRecord = undefined;
    clearSnapshotCaches(ps);
    ref.userTabExplicit = undefined;
    syncEmulationViewportForPage(ps, page);
    void this.castRegistry.retarget(sessionId, page, ref.origin);
    return rec;
  }

  /** 页面坐标归一：默认把「最近截图像素坐标」换算回 CSS 视口；space='css' 原样。 */
  private pointerCoords(
    ref: PageRuntimeSession,
    args: Record<string, unknown>,
  ): { x: number; y: number } {
    return pointerCoordsImpl(ref, args);
  }

  private async rectByUid(
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
  ): Promise<
    { x: number; y: number; width: number; height: number } | undefined
  > {
    return rectBrowserByUid(this.domHost(), ref, page, uid);
  }

  // ------------------------------------------------------------ 动作作用域

  private capturePendingDialog(
    ref: SessionBucket,
    page: Page,
    dialog: Dialog,
    sessionId?: string,
  ): "held" {
    const existing = ref.pendingDialogForPage(page);
    if (existing && existing.dialog !== dialog) {
      void existing.dialog.dismiss().catch(() => undefined);
    }
    const owningBarrierId = sessionId
      ? this.sessionGate.barrierIdForPage(sessionId, page)
      : undefined;
    ref.registerPendingDialog(page, dialog, {
      pageId: this.ledger.idOf(page),
      ...(owningBarrierId ? { owningBarrierId } : {}),
    });
    return "held";
  }

  private markHandledDialog(dialog: Dialog): void {
    this.handledDialogs.add(dialog);
  }

  private async awaitDialogSettle(
    sessionId: string,
    opts?: { page?: Page; pageId?: string; owningBarrierId?: string },
  ): Promise<void> {
    if (opts?.owningBarrierId) {
      await this.sessionGate.awaitBarrierSettled(opts.owningBarrierId, 400);
    }
    if (opts?.page) {
      await this.sessionGate.awaitPageSettled(sessionId, opts.page, 400);
      return;
    }
    await this.sessionGate.awaitSessionSettled(sessionId, 400);
  }

  private handleActionDialog(
    sessionId: string,
    ref: SessionBucket,
    targetPage: Page,
    dialog: Dialog,
    dialogOpts?: InlineDialogOptions,
  ): "handled" | "held" {
    this.handledDialogs.add(dialog);
    if (dialogOpts) {
      ref.clearPendingDialog(targetPage, dialog);
      if (dialogOpts.action === "accept") {
        void dialog.accept(dialogOpts.promptText).catch(() => undefined);
      } else {
        void dialog.dismiss().catch(() => undefined);
      }
      return "handled";
    }
    return this.capturePendingDialog(ref, targetPage, dialog, sessionId);
  }

  /** 创建动作作用域（spec §5.1）：监听先于动作装好，动作后由 afterAction 有界收敛。
   *  快照作用页随 popup 认领切换（scope.activePage），不回落入参页。 */
  private beginActionScope(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
    allowPopups = true,
    pageLifecycle = true,
    dialogOpts?: InlineDialogOptions,
  ): ActionScope {
    const bucket = toSessionBucket(ref);
    const ps = toPageRuntimeSession(ref, page, this.ledger.idOf(page));
    const openerIsoMeta = bucket.isolatedContextOfPage?.get(page);
    const startedAt = Date.now();
    const timings = {
      navGraceMs: ACT_GRACE_KINDS.has(kind) ? ACT_NAV_GRACE_MS : 0,
      navLoadCapMs: NAV_LOAD_CAP_MS,
      settleCapMs: includeSnapshot ? DOM_QUIET_CAP_MS : SETTLE_QUIET_CAP_MS,
      totalCapMs: ACT_TOTAL_POST_CAP_MS,
      dialogCapMs: ACT_DIALOG_CAP_MS,
      timeoutMultiplier: emulationTimeoutMultiplier(ps.emulation),
    };
    const scope = createActionScope(page, timings, {
      waitNavigated: (p, signal) =>
        this.waitActionNavigated(p, startedAt, timings.navLoadCapMs, signal),
      settle: (p, capMs, signal) => settleDomQuiet(p, capMs, signal),
      claimPopup: (popup, activate) =>
        this.claimActionPopup(sessionId, bucket, page, popup, activate, openerIsoMeta),
      onDialog: (dialog, targetPage) =>
        this.handleActionDialog(sessionId, bucket, targetPage, dialog, dialogOpts),
      // builtin 桥无 openerId（静态不可能有 Playwright popup）；app 页由 context 纳管；
      // 导航/新建页档按 spec §5.2 不装 popup（只负责 dialog）。
      popups: shouldWatchPopups(allowPopups, bucket.origin, resolvePageDriver(this.host).isBuiltin),
      pageLifecycle,
    });
    // 登记本会话在途作用域：turnEnded/releaseSession/断连可立即 abort（spec Δ7）。
    this.actionScopes.add(sessionId, scope);
    return scope;
  }

  /** 动作体统一收口：outcome 只写本 execute 的上下文；页面屏障等真实 actionSettled。 */
  private async scoped<T>(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ): Promise<T> {
    const bucket = toSessionBucket(ref);
    execution.actionScope = scope;
    execution.actionSettled = false;
    void scope.actionSettled.then(() => {
      if (execution.actionScope === scope) execution.actionSettled = true;
    });
    if (execution.write) {
      this.sessionGate.trackWrite(sessionId, scope, execution, this.ledger.idOf(scope.activePage));
    }
    const evHandle = this.actionEvidence.begin(sessionId, scope.activePage, bucket, this.host, this.pwDebug);
    try {
      return await runTrackedAction(scope, action, this.failedScopes);
    } finally {
      this.sessionGate.recordOutcome(execution, scope.outcome);
      try {
        await scope.afterAction({ skipWait: opts?.skipWait?.() === true });
      } finally {
        execution.evidenceDiff = this.actionEvidence.finish(evHandle, this.host, this.pwDebug);
        // 只在作用页仍是活动页时刷新（new_page 等动作会把活动页换成新页）。
        refreshActivePage(bucket.activePage(), scope, (page) =>
          this.refreshPageInfoAsync(
            bucket.ensurePageSession(page, this.ledger.idOf(page)),
            page,
            sessionId,
          ),
        );
        await scope.dispose();
        this.actionScopes.remove(sessionId, scope);
      }
    }
  }

  /** popup 事件回调内的同步认领（spec §5.1 / 契约 879）：绑账本/桶 + 挂 close/crash + 同步挂入写屏障；无 await 窗口。 */
  private claimActionPopup(
    sessionId: string,
    ref: SessionBucket,
    sourcePage: Page,
    popup: Page,
    activate: boolean,
    openerIsoMeta?: { context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string },
  ): void {
    // 会话桶已被回收/换代：迟到 popup 绝不入账（更不得写回已释放会话）。
    if (this.pages.get(sessionId) !== ref) return;
    if (this.isolatedTracker.applyToClaimedPopup(ref, popup, openerIsoMeta)) return;
    const openerId = this.ledger.idOf(sourcePage);
    const openerBarrierId =
      this.sessionGate.barrierIdForPage(sessionId, sourcePage) ??
      this.sessionGate.barrierIdForPage(sessionId, ref.activePage() ?? sourcePage);
    // 显式非活动 pageId 动作触发的 popup 绝不抢占 selectedPageId 或清掉活动页 pageMocks
    const effectiveActivate = activate && sourcePage === ref.activePage();
    if (effectiveActivate) {
      this.bindRefPage(
        sessionId,
        ref,
        popup,
        this.host.mode === "managed",
        openerId,
      );
    } else {
      // 后续 popup / 显式非活动页 popup：只入账 + 挂周期监听，不抢活动页；关闭或导航时释放账本并刷新面板。
      const rec = this.ledger.bind(popup, {
        origin: "browser",
        ownsPage: this.host.mode === "managed",
        owner: sessionId,
        openerId,
      });
      // popup 也可能已被其他会话先认领：绝不把对方页面挂进本会话监听。
      if (rec.owner !== undefined && rec.owner !== sessionId) return;
      if (rec.owner === undefined) this.ledger.claim(rec.id, sessionId);
      this.ensurePageLifecycleWatch(sessionId, ref, popup);
      this.pwDebug.ensureAttached(popup);
    }
    this.sessionGate.trackPage(sessionId, popup, this.ledger.idOf(popup), openerBarrierId, {
      broadcastIfUnknown: false,
    });
    void syncSessionMockRoutesToPage(ref, popup);
    void this.refreshPageInfo(ref.ensurePageSession(popup, this.ledger.idOf(popup)), popup);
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
    if (!resolvePageDriver(this.host).isBuiltin) {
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
      pageIdOf: (page) => this.ledger.idOf(page),
    };
  }

  private async buildSnapshot(
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ): Promise<string> {
    return buildBrowserSnapshot(this.domHost(), ref, page, args);
  }

  private async snapshotResilient(
    sessionId: string,
    ref: PageRuntimeSession,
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
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
    opts?: ClickUidOptions,
  ): Promise<string | undefined> {
    return clickBrowserUid(this.domHost(), ref, page, uid, opts);
  }

  /** uid 填值（原生 setter + input/change 事件，兼容受控组件）；语义同 clickByUid。 */
  private async fillByUid(
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
    value: string,
    opts?: FillOptions,
  ): Promise<string | undefined> {
    return fillBrowserUid(this.domHost(), ref, page, uid, value, opts);
  }

  /** selector 填值/勾选/下拉（fill 与 fill_form 共用）：支持 input/textarea/
   *  contenteditable、select、checkbox/radio；file input 给明确引导。 */
  private async fillBySelector(
    page: Page,
    selector: string,
    value: string,
    opts?: FillOptions,
  ): Promise<string | undefined> {
    return fillBrowserSelector(page, selector, value, opts);
  }

  /** includeSnapshot=true 时在动作回执后附新快照（默认 false，不回灌）。 */
  private async maybeAppendSnapshot(
    ref: PageRuntimeSession,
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
    saveTarget?: SaveTargetLike,
    signal?: AbortSignal,
  ): Promise<BrowserApprovalResult> {
    const startedAt = Date.now();
    const startEpoch = this.sessionGate.epochOf(sessionId);
    if (!sessionId || !this.target || this.target.isDestroyed()) {
      log.warn(
        "browser",
        "write action denied: no session context for approval",
        { tool: def.name },
      );
      return { approved: false, denialReason: "unavailable" };
    }
    // 审批面摘要（title + preview.summary）与审计面分离：upload 只给 basename，
    // 完整路径不出主进程；受保护上下文经通道 B 三重锁净化并携带 secretContextId 支持并发撤卡。
    const payload = await buildApprovalPayloadWithTaintGuard({
      sessionId,
      def,
      args,
      defaultApprovalText: approvalSummary(def.name, args, saveTarget),
      reason,
      host: this.host,
      pages: this.pages,
      ledger: this.ledger,
      secretRegistry: this.secretRegistry,
      engine: this.sessionInfo?.(sessionId)?.engine,
      buildNormalPreview: (text) => this.buildPreview(def, args, text, sessionId),
    });
    if (!this.target || this.target.isDestroyed()) {
      log.warn("browser", "write action denied: approval target destroyed during preview", {
        tool: def.name,
        sessionId,
      });
      return { approved: false, denialReason: "unavailable" };
    }
    const approvalPolicy = buildBrowserApprovalPolicy(
      def,
      args,
      payload.tainted ? undefined : memKey,
      this.settings.get().browserUse.devtoolsReadPolicy,
      saveTarget,
      {
        sessionId,
        tainted: payload.tainted,
        planMode: this.sessionInfo?.(sessionId)?.planMode,
      },
    );
    const requestId = `browser:${randomUUID()}`;
    const envelope: EngineEventEnvelope = {
      sessionId,
      ts: Date.now(),
      event: {
        type: "permission.request",
        turnId: 0,
        requestId,
        isQuestion: false,
        title: `${L('[浏览器]', '[Browser]')} ${payload.approvalText}`,
        body: payload.reason,
        options: [...approvalPolicy.options],
        origin: "browser",
        browserAction: payload.preview,
      },
    };
    const startCertGroupToken = approvalPolicy.deferGrantCommit
      ? this.captureCertGroupToken(sessionId)
      : undefined;
    // 发送/挂起/超时收尾统一交给 ApprovalBroker（叶子模块，见 infra/approvalBroker）。
    return awaitBrokerApprovalWithSignal(
      this.broker,
      {
        sessionId,
        envelope,
        summary: payload.approvalText,
        memKey: approvalPolicy.effectiveMemKey,
        allKey: approvalPolicy.allKey,
        grantOnAllow: approvalPolicy.grantOnAllow,
        deferGrantCommit: approvalPolicy.deferGrantCommit,
        secretContextId: payload.secretContextId,
      },
      requestId,
      {
        signal,
        startedAt,
        timeoutMs: APPROVAL_TIMEOUT_MS,
        isCancelled: () =>
          this.sessionGate.epochOf(sessionId) !== startEpoch ||
          !this.pwBrowser?.isConnected() ||
          (startCertGroupToken !== undefined &&
            this.captureCertGroupToken(sessionId) !== startCertGroupToken),
        onSettled: () =>
          log.info("browser", "approval requested", {
            requestId,
            sessionId,
            tool: def.name,
            tier: approvalPolicy.tier,
          }),
      },
    );
  }
  /** 审批未通过出口（断连/拒绝文案见 approvalText.ts）。 */
  private deniedByApproval(
    summary: string,
    hint: string | undefined,
    details: ApprovalDenialDetails,
  ): { error: string; result: ToolResult } {
    const d = approvalDenial(
      summary,
      !!this.pwBrowser?.isConnected(),
      hint,
      details.denialReason,
    );
    const reason = details.denialReason ?? "denied";
    const retryable = !this.pwBrowser?.isConnected() || reason === "timeout" || reason === "cancelled";
    return {
      error: d.error,
      result: textResult(JSON.stringify({
        ok: false,
        errorCode: "POLICY_DENIED",
        category: "policy",
        retryable,
        approvalState: "denied",
        action: details.action,
        denialReason: reason,
        grantEstablished: details.grantEstablished === true,
        ...(details.grantScope ? { grantScope: details.grantScope } : {}),
        ...(details.policyReason ? { policyReason: details.policyReason } : {}),
        ...(hint ? { hint } : {}),
        error: d.text,
      }), true),
    };
  }

  /** SessionManager 应答路由的落点（requestId 前缀 `browser:` 已被拦截判定）。
   *  'allow'/'allow_session' 判通过；'allow_session' 额外把本动作写入「本会话
   *  允许」记忆（有 memKey 可归键时）。 */
  answerPermission(requestId: string, optionId?: string): void {
    this.broker.answer(requestId, optionId);
  }

  private isActionContextTainted(
    sessionId: string,
    args: Record<string, unknown>,
    toolName?: string,
  ): boolean {
    const ctxId = resolveToolSecretContextId(
      this.host,
      this.pages,
      this.ledger,
      sessionId,
      args,
      undefined,
      toolName,
      this.secretRegistry,
    );
    return Boolean(ctxId && this.secretRegistry?.isContextTainted(ctxId));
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
  private resolveProbePage(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<Page | undefined> {
    return resolveProbePage(
      this as unknown as ProbePageHost,
      sessionId,
      toolName,
      args,
    );
  }

  /** fill/fill_form 敏感字段探测：只读解析现有页后探测；无页返回 false。 */
  private async probeSensitive(
    sessionId: string,
    selector: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const page = await this.resolveProbePage(sessionId, toolName, args);
      return page ? await probeSensitiveSelector(page, selector) : false;
    } catch {
      return false;
    }
  }

  /** press_key 敏感目标探测：只读解析现有页并检查聚焦元素（含 Shadow DOM 与同源 iframe）。 */
  private async probeSensitiveActiveElement(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const page = await this.resolveProbePage(sessionId, toolName, args);
      return page ? await probeActiveElementSensitive(page) : false;
    } catch {
      return false;
    }
  }

  /** 静态 HTML 注入推进文档代次（支持 begin/commit/abort 两阶段对齐同步触发事件）。 */
  private advanceDocumentSeq(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    phase?: "begin" | "commit" | "abort",
  ): void {
    const driver = resolvePageDriver(this.host);
    if (driver.isBuiltin) {
      const meta = ref.builtinPageMeta.get(page);
      if (meta) driver.advanceDocumentSeq?.(sessionId, meta.epoch, meta.tabId, phase);
      return;
    }
    this.pwDebug.advanceSyntheticDocumentSeq(page, phase);
  }

  /** 截图与离屏降级：实现在 screenshot.ts 叶子，测试注入点签名不变。 */
  private async captureJpeg(
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ): Promise<string | undefined> {
    return this.screenshot.captureJpeg(ref, page, opts);
  }

  /** 页面信息刷新：实现在 pageRuntime.ts 叶子，迟到结果不写回。 */
  private async refreshPageInfo(ref: PageRuntimeSession, page: Page): Promise<void> {
    await refreshRuntimePageInfo(this.pageRuntimeHost(), ref, page);
  }

  /** 非活动托管页主框导航后的轻量刷新：URL 变化但标题未变时也补推一次面板状态。 */
  private async refreshTrackedPageInfo(
    ref: PageRuntimeSession,
    page: Page,
    sessionId: string,
  ): Promise<void> {
    const pushedOnTitle = await refreshRuntimePageInfo(this.pageRuntimeHost(), ref, page);
    if (
      !pushedOnTitle &&
      this.pages.get(sessionId) === ref.bucket &&
      this.ledger.ownerOf(page) === sessionId &&
      !page.isClosed()
    ) {
      this.pushState();
    }
  }

  private refreshPageInfoAsync(
    ref: PageRuntimeSession,
    page: Page,
    sessionId: string,
  ): void {
    return refreshRuntimePageInfoAsync(
      this.pageRuntimeHost(),
      ref,
      page,
      sessionId,
    );
  }

  reclaimMemory(severe = false): {
    pagesTouched: number;
    reclaimedWsBytes: number;
    droppedResponses: number;
    clearedSnapshots: number;
    clearedScreenshots: number;
  } {
    const pw = this.pwDebug.reclaimMemory(severe);
    let clearedSnapshots = 0;
    let clearedScreenshots = 0;
    for (const [sid, ref] of this.pages.entries()) {
      for (const ps of ref.allPageSessions()) {
        if ((severe || sid !== this.focusSessionId) && dropSnapshotFullTextOnly(ps)) {
          clearedSnapshots += 1;
        }
        if (severe && sid !== this.focusSessionId && (ps.screenshot !== undefined || ps.screenshotUrl !== undefined)) {
          ps.screenshot = undefined;
          ps.screenshotUrl = undefined;
          ps.screenshotAt = 0;
          clearedScreenshots += 1;
        }
      }
    }
    return { ...pw, clearedSnapshots, clearedScreenshots };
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
    turnStale = false,
    args?: Record<string, unknown>,
    taintOpts?: RecordActionTaintOptions,
  ): void {
    this.activityTracker.noteRecordedOutcome(sessionId, ok, turnStale);
    return this.actionHistory.record(def, summary, durationMs, ok, error, sessionId, args, taintOpts);
  }
}
