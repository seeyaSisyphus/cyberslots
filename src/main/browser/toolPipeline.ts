/**
 * toolPipeline —— 浏览器 MCP 唯一执行管线（L1 洋葱组合根）。
 *
 * 阶段顺序（Wave 1 边界：保留单会话串行锁与既有页绑定语义）：
 * 1. 参数 / 策略 / 开关预检（错误默认跳过 15 字段 `[env]`）
 * 2. 上传 / 脚本 / 落盘路径准入与 `saveTarget` 构造
 * 3. 早分发（仅非 `mock_route` 只读/控制 mock 工具）→ 宿主就绪 → 能力预检 → `preparePageTarget`
 * 4. 分级审批闸门（无锁：含 `devtoolsWhitelist`、`grantKey`、敏感探测与 XAgent 审批）
 * 5. 会话串行锁内复核（会话代次 / 调用取消 / 目标页漂移 / `saveTarget` 覆写漂移 /
 *    `inspect` 源站漂移 / 写屏障 / 统一 `pendingDialog` 守卫（豁免内联 `dialogAction`））
 *    → 经注入的 `ToolHandlerRegistry.dispatch` 执行
 * 6. 终态收口：经 `BrowserToolResponse` 统一处理 `OUTCOME_UNKNOWN`、只读诊断摘要（`sampleDiagnostics`）、
 *    `[delta]` 差量头、`[env]` 探针以及暂存上传清理与动作审计。
 */

import type { Page } from "playwright-core";

import type {
  BrowserPanelState,
  BrowserServiceStatus,
  EngineId,
  PermissionMode,
} from "@shared/types";

import type { SettingsStore } from "../config/settings";
import { L } from "../i18n";
import type { ApprovalOutcome, ApprovalRequest } from "../infra/approvalBroker";
import type { SecretContextRegistry } from "../infra/secretContextRegistry";
import { log } from "../log/logger";
import type { RecordActionTaintOptions } from "./actionHistory";
import {
  checkSecretPlaceholderUsage,
  evaluateInLockTaintTransition,
  evaluateTaintedToolPolicy,
  extractSanitizedErrorCode,
  prepareSecretFill,
  recheckTaintBeforeDispatch,
  resolveEndedTaintState,
  resolveToolResultContext,
  resolveToolSecretContextId,
  sanitizeTaintedToolResult,
  taintedActionSummary,
  taintedApprovalReason,
  verifyRetryNoneTargetClean,
  type SecretGuardEnvProbe,
} from "./browserSecretTaintGuard";
import {
  parseSecretLeaseRef,
  type ScopedTestLeaseManager,
  type SecretCredentialStore,
} from "./secretCredentialStore";
import { actionFailureReceipt, actionOutcomeSuffix, type ActionScope } from "./actionScope";
import {
  buildOutcomeUnknownResult,
  isOutcomeUnknownResult,
  resolveActionReceiptDecision,
} from "./actionReceipt";
import {
  approvalPageChangedText,
  resolveApprovalDenialAction,
} from "./approvalText";
import {
  admitSavePathAsync,
  cleanupSessionUploads,
  cleanupStagedUpload,
  reserveIsolatedOutputPath,
  saveDeniedText,
  stageUploadFile,
  type ReservedIsolatedPath,
  type SavePathDeps,
} from "./artifactBroker";
import { INIT_SCRIPT_MAX_BYTES } from "./budget";
import {
  formatBuiltinNewPageError,
  sameBuiltinTargetIdentity,
  type BuiltinTargetIdentity,
} from "./builtinTargetPlan";
import type { ErrorEnvelopeDiagnostics } from "./errorEnvelope";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { prevalidateInlineUpload } from "./inlineUploadArgs";
import { parseKeySequence, unsupportedKeyEnvelope } from "./keyAlias";
import { isMockToolName } from "./mockRouteSpec";
import {
  certGroupChangedResult,
  extractToolErrorText,
  hasCertFingerprintArg,
  precheckCertificateFingerprintSupport,
} from "./certApproval";
import type { PageLedger } from "./pageIdentity";
import type { SessionBucket } from "./sessionBucket";
import {
  GrantMemory,
  decideGate,
  effectiveTier,
  grantKey,
  hasSavePathArg,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  summarizeArgs,
  toolDef,
  validateArgs,
  type BrowserToolDef,
  type SaveTargetLike,
} from "./policy";
import type { InspectContextSnapshot } from "./probePage";
import { shouldPinTargetBeforeApproval } from "./scopedGrant";
import {
  buildApprovalDenialMeta,
  isAutoOrAllBypassStillValid,
  requestCoalescedApprovalWithMeta,
  resolveApproveBranchDecision,
  resolveSensitiveBypassOrKey,
  type ActiveAutoOrAllBypass,
} from "./scopedGrantResolver";
import { requiresScopedApprovalSpec } from "./toolSpec";
import {
  buildSaveTarget,
  hasSaveTargetDrifted,
  refreshSaveTarget,
} from "./saveTarget";
import {
  isNonScopeWriteTool,
  isWriteBarrierBlockedError,
  isWriteLikeBrowserTool,
  type ExecutionContext,
  type SessionGate,
} from "./sessionGate";
import { originKeyOfUrl } from "./snapshotWire";
import { inferRecordingFormat } from "./toolArgSpecs/mediaPerfArgs";
import {
  BrowserToolResponse,
  canAttachDiagnosticsToErrorResult,
  evaluatePendingDialogGuard,
} from "./toolResponse";
import {
  hasSkipErrorEnvProbe,
  isDeferredOutcome,
  normalizeToolRunOutcome,
  SensitiveWriteApprovalRequired,
  staleSessionResult,
  staleSessionText,
  type PageToolResult,
  type ToolRunOutcome,
} from "./toolResult";
import { SAVE_PATH_TOOL_NAMES, toolSpec, type ToolConcurrencyClass } from "./toolSpec";
import {
  admitAuthorizedScriptFile,
  admitUploadPath,
  readAuthorizedScriptFile,
  uploadDeniedText,
} from "./uploadPath";

export type SessionInfoResolver = (
  sessionId: string,
) =>
  | {
      engine: EngineId;
      permissionMode?: PermissionMode;
      planMode?: boolean;
      root?: string;
      hostSessionId?: string;
      hostLabel?: string;
      hostRoot?: string;
    }
  | undefined;

export type ApprovalDenialReason = "denied" | "timeout" | "cancelled" | "unavailable";
export interface BrowserApprovalResult {
  approved: boolean;
  optionId?: string;
  denialReason?: ApprovalDenialReason;
}

/** 审批挂起与单调用 AbortSignal 联调：abort 时立即撤单并结算，避免 120s 僵尸审批卡与资源占坑。 */
export async function awaitBrokerApprovalWithSignal(
  broker: {
    request(o: ApprovalRequest): Promise<boolean>;
    requestWithOutcome?(o: ApprovalRequest): Promise<ApprovalOutcome>;
    answer(requestId: string, optionId?: string): boolean;
  },
  request: ApprovalRequest,
  requestId: string,
  meta: {
    signal?: AbortSignal;
    startedAt: number;
    timeoutMs: number;
    isCancelled: () => boolean;
    onSettled?: () => void;
  },
): Promise<BrowserApprovalResult> {
  if (meta.signal?.aborted) {
    return { approved: false, denialReason: "cancelled" };
  }
  const onAbort = (): void => {
    broker.answer(requestId, undefined);
  };
  meta.signal?.addEventListener("abort", onAbort, { once: true });
  let outcome: ApprovalOutcome = { approved: false };
  try {
    outcome = broker.requestWithOutcome
      ? await broker.requestWithOutcome(request)
      : { approved: await broker.request(request) };
  } finally {
    meta.signal?.removeEventListener("abort", onAbort);
  }
  meta.onSettled?.();
  if (outcome.approved) return { approved: true, optionId: outcome.optionId };
  const cancelled = Boolean(meta.signal?.aborted) || meta.isCancelled();
  const timedOut = Date.now() - meta.startedAt >= meta.timeoutMs;
  const denialReason =
    outcome.optionId === "reject"
      ? "denied"
      : cancelled
        ? "cancelled"
        : timedOut
          ? "timeout"
          : outcome.optionId === undefined
            ? "cancelled"
            : "denied";
  return {
    approved: false,
    optionId: outcome.optionId,
    denialReason,
  };
}
export interface ApprovalDenialDetails {
  action: string;
  denialReason?: ApprovalDenialReason;
  policyReason?: string;
  grantEstablished?: boolean;
  grantScope?: "origin" | "session_all";
}

export interface BrowserExecuteHost {
  readonly settings: SettingsStore;
  readonly sessionGate: SessionGate;
  readonly pages: Map<string, SessionBucket>;
  readonly uploadExecErrors: WeakSet<object>;
  readonly failedScopes: WeakMap<object, ActionScope>;
  readonly host: BrowserHostLike;
  readonly ledger: PageLedger;
  readonly grants: GrantMemory;
  readonly secretRegistry?: SecretContextRegistry;
  readonly secretStore?: SecretCredentialStore;
  readonly secretLeaseManager?: ScopedTestLeaseManager;
  readonly secretGuardProbe?: SecretGuardEnvProbe;
  getStatus: () => BrowserServiceStatus;
  getError: () => string | undefined;
  isConnected: () => boolean;
  getSessionInfo: (sessionId: string) => ReturnType<SessionInfoResolver>;
  setFocusSessionId: (sessionId: string) => void;
  uploadRoots: (sessionId: string) => string[];
  workspaceRoots?: (sessionId: string) => string[];
  downloadsRoot?: () => string;
  payloadDir: (sessionId: string) => string;
  onChromeGone: () => void;
  ensure: () => Promise<BrowserPanelState>;
  beginActing: (sessionId: string) => number;
  endActing: (sessionId: string, generation: number) => void;
  beginInFlightAction?: (sessionId: string, tool: string, summary: string) => number;
  updateInFlightSummary?: (sessionId: string, token: number, summary: string) => void;
  endInFlightAction?: (sessionId: string, token: number) => void;
  inspectContextHost: (sessionId: string) => Promise<string>;
  inspectContextSnapshot?: (
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<InspectContextSnapshot>;
  probeActionSensitive: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ) => Promise<boolean>;
  resolveProbePage: (
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ) => Promise<Page | undefined>;
  /** 判定目标页签/会话是否已信任该自签证书指纹（同页签或会话已信任时幂等跳过重复审批）。 */
  isCertificateTrusted?: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    explicitTarget?: ExecutionContext["explicitTarget"],
  ) => boolean | Promise<boolean>;
  /** 采集内置浏览器组证书生命周期令牌（用于作废跨组销毁/重建的在途 new_page 证书审批）。 */
  captureCertGroupToken?: (sessionId: string) => string | undefined;
  requestApproval: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    reason: string,
    memKey?: string,
    saveTarget?: SaveTargetLike,
    signal?: AbortSignal,
  ) => Promise<BrowserApprovalResult>;
  deniedByApproval: (
    summary: string,
    hint: string | undefined,
    details: ApprovalDenialDetails,
  ) => { error: string; result: PageToolResult };
  /** 浏览器连接是否仍在线：断连时审批结算必须映射成「连接已断开，审批未作答（可重试）」
   *  （见 approvalText.ts），不能被统一 stale 文案吞掉。 */
  isConnectionAlive?: () => boolean;
  /** 显式 pageId 在审批探测前绑定真实目标；成功继续原动作，失败返回结构化页错误。 */
  preparePageTarget?: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    execution: ExecutionContext,
    signal: AbortSignal,
  ) => Promise<PageToolResult | undefined>;
  recordAction: (
    def: BrowserToolDef,
    summary: string,
    ms: number,
    ok: boolean,
    error: string | undefined,
    sessionId: string,
    turnStale?: boolean,
    args?: Record<string, unknown>,
    taintOpts?: RecordActionTaintOptions,
  ) => void;
  trackStagedUpload?: (sessionId: string, stagingDir: string) => void;
  clearStagedUploads?: (sessionId: string) => void | Promise<void>;
  run: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    uploadRealPath?: string,
    sensitiveApproved?: boolean,
    sessionEpoch?: number,
    signal?: AbortSignal,
    execution?: ExecutionContext,
    expectedPage?: Page,
    saveTarget?: SaveTargetLike,
  ) => Promise<PageToolResult | ToolRunOutcome>;
}

export interface ToolHandlerCall {
  readonly sessionId: string;
  readonly def: BrowserToolDef;
  readonly args: Record<string, unknown>;
  readonly uploadRealPath?: string;
  readonly sensitiveApproved: boolean;
  readonly sessionEpoch: number;
  readonly signal: AbortSignal;
  readonly execution: ExecutionContext;
  readonly expectedPage?: Page;
  readonly saveTarget?: SaveTargetLike;
}

export interface ToolHandlerRegistry {
  dispatch: (call: ToolHandlerCall) => Promise<ToolRunOutcome | PageToolResult>;
}

/** 供错误信封附着只读脱敏诊断摘要（由组合根注入，零页面求值）。 */
export type DiagnosticSampler = (
  sessionId: string,
  page: Page | undefined,
) => Promise<ErrorEnvelopeDiagnostics | undefined>;

/** 非 `mock_route` 只读/空控 mock 早退分发回调（由组合根注入，保持 L1-Gate 零 L3 依赖）。 */
export type EarlyMockDispatcher = (
  sessionId: string,
  tool: string,
  ref: SessionBucket | undefined,
  args: Record<string, unknown>,
) => PageToolResult | undefined;

/** 错误回执实时 `[env]` 探针附加回调（由组合根注入，保持 L1-Gate 零 L3 依赖）。 */
export type ErrorEnvAttacher = (
  result: PageToolResult,
  page: Page | undefined,
  opts?: { skip?: boolean; pageId?: string },
) => Promise<PageToolResult>;

export interface ToolPipelineOptions {
  readonly sampleDiagnostics?: DiagnosticSampler;
  readonly earlyMockResult?: EarlyMockDispatcher;
  readonly attachErrorEnvironment?: ErrorEnvAttacher;
}

function mockEarlyErrorText(result: PageToolResult): string | undefined {
  if (!result.isError) return undefined;
  const first = result.content[0];
  return first?.type === "text" ? first.text : L("执行失败", "Execution failed");
}

function precheckCapability(
  h: BrowserExecuteHost,
  sessionId: string,
  def: BrowserToolDef,
): PageToolResult | undefined {
  if (def.name !== "new_page") return undefined;
  const ref = h.pages.get(sessionId);
  if (ref?.origin === "app") {
    const reason = L(
      "桌面应用接管会话不支持 new_page",
      "new_page is not supported in desktop app takeover sessions",
    );
    return BrowserToolResponse.error({
      errorCode: "CAPABILITY_UNSUPPORTED",
      category: "policy",
      recoverable: false,
      error: reason,
      extra: { action: def.name, reason },
    })
      .skipEnvProbe()
      .finalize();
  }
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return undefined;
  if (!h.settings.get().browserUse.agentTabs) {
    const reason = L(
      "内置浏览器单页模式不支持 new_page",
      "new_page is not supported in built-in single-tab mode",
    );
    return BrowserToolResponse.error({
      errorCode: "CAPABILITY_UNSUPPORTED",
      category: "policy",
      recoverable: false,
      error: reason,
      extra: { action: def.name, reason },
    })
      .skipEnvProbe()
      .finalize();
  }
  const quota = driver.tabQuota(sessionId);
  if (quota && quota.remaining <= 0) {
    const message = formatBuiltinNewPageError({
      ...quota,
      lastFailure: {
        reason: "tab-limit",
        current: quota.current,
        limit: quota.limit,
        agentCount: quota.agentCount,
        userCount: quota.userCount,
      },
    });
    return BrowserToolResponse.error({
      errorCode: "TAB_LIMIT_REACHED",
      category: "policy",
      recoverable: true,
      error: message,
      extra: { action: def.name, quota },
    })
      .skipEnvProbe()
      .finalize();
  }
  return undefined;
}

export class ToolPipeline {
  constructor(
    private readonly host: BrowserExecuteHost,
    private readonly handlers: ToolHandlerRegistry,
    private readonly opts?: ToolPipelineOptions,
  ) {}

  async execute(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    externalSignal?: AbortSignal,
  ): Promise<PageToolResult> {
    const h = this.host;
    const def = toolDef(name);
    if (!def) {
      return BrowserToolResponse.text(L(`未知工具：${name}`, `Unknown tool: ${name}`), true)
        .skipEnvProbe()
        .finalize();
    }
    if (!h.settings.get().browserUse.enabled) {
      return BrowserToolResponse.text(L("browser use 未开启", "browser use is disabled"), true)
        .skipEnvProbe()
        .finalize();
    }
    const browserUse = h.settings.get().browserUse;
    const tier = effectiveTier(def, args);
    if (tier === "inspect" && browserUse.devtoolsReadPolicy === "off") {
      return BrowserToolResponse.text(L(`未知工具：${name}`, `Unknown tool: ${name}`), true)
        .skipEnvProbe()
        .finalize();
    }

    const argError = validateArgs(def, args);
    if (argError) {
      return BrowserToolResponse.text(argError, true).skipEnvProbe().finalize();
    }
    // press_key 非法键名在启动浏览器与审批卡之前即快速结构化失败（防默认档非法按键先弹审批卡）
    if (def.name === "press_key") {
      const parsedKeys = parseKeySequence(String(args.keys ?? ""));
      if (!parsedKeys.ok) {
        return BrowserToolResponse.fromResult(unsupportedKeyEnvelope(parsedKeys))
          .skipEnvProbe()
          .finalize();
      }
    }
    const placeholderErr = checkSecretPlaceholderUsage(def.name, args);
    if (placeholderErr) {
      return BrowserToolResponse.fromResult(placeholderErr).skipEnvProbe().finalize();
    }

    let uploadRealPath: string | undefined;
    let saveTarget: SaveTargetLike | undefined;
    let pendingSaveAdmit:
      | { rawPath: string; deps: SavePathDeps; isolatedRoot: string }
      | undefined;
    let saveReservation: ReservedIsolatedPath | undefined;
    let pendingInlineUpload: { contentBase64: string; fileName: string } | undefined;
    let pendingScriptRead: { kind: "init" | "eval"; rawPath: string } | undefined;
    let stagedUploadDir: string | undefined;
    const cleanupPendingStagedUpload = async (): Promise<void> => {
      if (!stagedUploadDir) return;
      if (execution.barrier && !execution.barrier.isSettled) {
        const deferredDir = stagedUploadDir;
        stagedUploadDir = undefined;
        uploadRealPath = undefined;
        execution.barrier.onSettled(() => {
          void cleanupStagedUpload(sessionId, deferredDir);
        });
        return;
      }
      const dir = stagedUploadDir;
      stagedUploadDir = undefined;
      uploadRealPath = undefined;
      await cleanupStagedUpload(sessionId, dir);
    };
    let scriptOverride: Record<string, unknown> | undefined;
    if (def.name === "upload_file" && args.clear !== true) {
      if (typeof args.path === "string" && args.path) {
        const verdict = admitUploadPath(String(args.path), {
          roots: h.uploadRoots(sessionId),
          guardRules: h.settings.get().fsGuard,
        });
        if (!verdict.ok) {
          log.warn("browser", "upload path denied", {
            sessionId,
            reason: verdict.reason,
            pathChars: String(args.path).length,
          });
          h.recordAction(
            def,
            L(`上传被拒绝（${verdict.reason}）`, `Upload denied (${verdict.reason})`),
            0,
            false,
            undefined,
            sessionId,
          );
          return BrowserToolResponse.text(uploadDeniedText(verdict.reason), true)
            .skipEnvProbe()
            .finalize();
        }
        uploadRealPath = verdict.realPath;
      } else if (typeof args.contentBase64 === "string" && typeof args.fileName === "string") {
        const pre = prevalidateInlineUpload(args.contentBase64, args.fileName);
        if (!pre.ok) {
          log.warn("browser", "inline upload staging denied", {
            sessionId,
            base64Chars: args.contentBase64.length,
          });
          h.recordAction(def, L("内联上传被拒绝", "Inline upload denied"), 0, false, undefined, sessionId);
          return BrowserToolResponse.text(pre.error, true).skipEnvProbe().finalize();
        }
        pendingInlineUpload = { contentBase64: args.contentBase64, fileName: args.fileName };
      }
    }
    if (
      (def.name === "navigate_page" ||
        def.name === "reload" ||
        def.name === "new_page" ||
        def.name === "go_back" ||
        def.name === "go_forward") &&
      typeof args.initScriptPath === "string" &&
      args.initScriptPath.trim()
    ) {
      const pre = admitAuthorizedScriptFile(args.initScriptPath, {
        roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
        guardRules: h.settings.get().fsGuard,
        maxBytes: INIT_SCRIPT_MAX_BYTES,
        label: "initScriptPath",
      });
      if (!pre.ok) {
        return BrowserToolResponse.text(pre.error, true).skipEnvProbe().finalize();
      }
      pendingScriptRead = { kind: "init", rawPath: args.initScriptPath };
    }
    if (def.name === "evaluate_script" && typeof args.scriptPath === "string" && args.scriptPath.trim()) {
      const pre = admitAuthorizedScriptFile(args.scriptPath, {
        roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
        guardRules: h.settings.get().fsGuard,
        maxBytes: 256 * 1024,
        label: "scriptPath",
      });
      if (!pre.ok) {
        return BrowserToolResponse.text(pre.error, true).skipEnvProbe().finalize();
      }
      pendingScriptRead = { kind: "eval", rawPath: args.scriptPath };
    }
    if (SAVE_PATH_TOOL_NAMES.has(def.name) && typeof args.filePath === "string") {
      const isFramesDir =
        (def.name === "screencast_start" || def.name === "screencast_stop") &&
        inferRecordingFormat(args.filePath, args.format) === "frames";
      const sessionPayloadDir = h.payloadDir(sessionId);
      const admitDeps: SavePathDeps = {
        roots: [...h.uploadRoots(sessionId), sessionPayloadDir],
        guardRules: h.settings.get().fsGuard,
        allowDirectory: isFramesDir,
        requireDirectory: isFramesDir,
      };
      const verdict = await admitSavePathAsync(args.filePath, admitDeps);
      if (!verdict.ok) {
        log.warn("browser", "save path denied", {
          tool: def.name,
          sessionId,
          reason: verdict.reason,
          pathChars: args.filePath.length,
        });
        h.recordAction(
          def,
          L(`保存文件被拒绝（${verdict.reason}）`, `Save path denied (${verdict.reason})`),
          0,
          false,
          undefined,
          sessionId,
          false,
          args,
        );
        return BrowserToolResponse.text(saveDeniedText(verdict.reason), true)
          .skipEnvProbe()
          .finalize();
      }
      uploadRealPath = verdict.realPath;
      saveTarget = await buildSaveTarget(
        verdict.realPath,
        sessionPayloadDir,
        h.downloadsRoot?.(),
        h.workspaceRoots?.(sessionId),
      );
      pendingSaveAdmit = { rawPath: args.filePath, deps: admitDeps, isolatedRoot: sessionPayloadDir };
    } else if (
      def.name === "get_network" &&
      typeof args.responseFilePath === "string" &&
      args.responseFilePath.trim()
    ) {
      const sessionPayloadDir = h.payloadDir(sessionId);
      const admitDeps: SavePathDeps = {
        roots: [...h.uploadRoots(sessionId), sessionPayloadDir],
        guardRules: h.settings.get().fsGuard,
      };
      const verdict = await admitSavePathAsync(args.responseFilePath, admitDeps);
      if (!verdict.ok) {
        log.warn("browser", "save path denied", {
          tool: def.name,
          sessionId,
          reason: verdict.reason,
          pathChars: args.responseFilePath.length,
        });
        h.recordAction(
          def,
          L(`保存文件被拒绝（${verdict.reason}）`, `Save path denied (${verdict.reason})`),
          0,
          false,
          undefined,
          sessionId,
          false,
          args,
        );
        return BrowserToolResponse.text(saveDeniedText(verdict.reason), true)
          .skipEnvProbe()
          .finalize();
      }
      uploadRealPath = verdict.realPath;
      saveTarget = await buildSaveTarget(
        verdict.realPath,
        sessionPayloadDir,
        h.downloadsRoot?.(),
        h.workspaceRoots?.(sessionId),
      );
      pendingSaveAdmit = {
        rawPath: args.responseFilePath,
        deps: admitDeps,
        isolatedRoot: sessionPayloadDir,
      };
    } else if (def.name === "evaluate_script" && args.saveToFile === true) {
      const sessionPayloadDir = h.payloadDir(sessionId);
      const admitDeps: SavePathDeps = {
        roots: [...h.uploadRoots(sessionId), sessionPayloadDir],
        guardRules: h.settings.get().fsGuard,
      };
      saveReservation = reserveIsolatedOutputPath(
        sessionId,
        "eval-result",
        "txt",
        sessionPayloadDir,
      );
      try {
        uploadRealPath = saveReservation.path;
        saveTarget = await buildSaveTarget(
          saveReservation.path,
          sessionPayloadDir,
          h.downloadsRoot?.(),
          h.workspaceRoots?.(sessionId),
        );
        pendingSaveAdmit = {
          rawPath: saveReservation.path,
          deps: admitDeps,
          isolatedRoot: sessionPayloadDir,
        };
      } catch (err) {
        saveReservation.release();
        saveReservation = undefined;
        throw err;
      }
    } else if (
      def.name === "evaluate_script" &&
      typeof args.saveToFile === "string" &&
      args.saveToFile.trim()
    ) {
      const sessionPayloadDir = h.payloadDir(sessionId);
      const admitDeps: SavePathDeps = {
        roots: [...h.uploadRoots(sessionId), sessionPayloadDir],
        guardRules: h.settings.get().fsGuard,
      };
      const verdict = await admitSavePathAsync(args.saveToFile, admitDeps);
      if (!verdict.ok) {
        log.warn("browser", "save path denied", {
          tool: def.name,
          sessionId,
          reason: verdict.reason,
          pathChars: args.saveToFile.length,
        });
        h.recordAction(
          def,
          L(`保存文件被拒绝（${verdict.reason}）`, `Save path denied (${verdict.reason})`),
          0,
          false,
          undefined,
          sessionId,
          false,
          args,
        );
        return BrowserToolResponse.text(saveDeniedText(verdict.reason), true)
          .skipEnvProbe()
          .finalize();
      }
      uploadRealPath = verdict.realPath;
      saveTarget = await buildSaveTarget(
        verdict.realPath,
        sessionPayloadDir,
        h.downloadsRoot?.(),
        h.workspaceRoots?.(sessionId),
      );
      pendingSaveAdmit = {
        rawPath: args.saveToFile,
        deps: admitDeps,
        isolatedRoot: sessionPayloadDir,
      };
    }

    const startedAt = Date.now();
    const summary = summarizeArgs(name, args);
    const sessionEpoch = h.sessionGate.epochOf(sessionId);
    const sessionAbortCtl = new AbortController();
    const abortCtl = new AbortController();
    const onSessionAbort = (): void => abortCtl.abort();
    const onCallAbort = (): void => {
      h.sessionGate.markCallAborted(execution);
      abortCtl.abort();
    };
    let execution!: ExecutionContext;
    try {
      sessionAbortCtl.signal.addEventListener("abort", onSessionAbort, { once: true });
      externalSignal?.addEventListener("abort", onCallAbort, { once: true });
      h.sessionGate.trackAbort(sessionId, sessionAbortCtl);
      execution = h.sessionGate.beginPhase(
        sessionId,
        isWriteLikeBrowserTool(def, args),
      );
      if (pendingSaveAdmit) {
        execution.saveAdmitDeps = pendingSaveAdmit.deps;
        execution.saveIsolatedRoot = pendingSaveAdmit.isolatedRoot;
      }
      if (externalSignal?.aborted) abortCtl.abort();
    } catch (initErr) {
      saveReservation?.release();
      saveReservation = undefined;
      sessionAbortCtl.signal.removeEventListener("abort", onSessionAbort);
      externalSignal?.removeEventListener("abort", onCallAbort);
      h.sessionGate.untrackAbort(sessionId, sessionAbortCtl);
      throw initErr;
    }
    const isSessionStale = (): boolean =>
      sessionAbortCtl.signal.aborted || h.sessionGate.epochOf(sessionId) !== sessionEpoch;
    const isCallAborted = (): boolean => externalSignal?.aborted === true;
    const callCancelledText = (): string =>
      L("调用已取消，请先核对页面状态后再试", "Call was cancelled; re-check page state before retrying");
    let ok = false;
    let error: string | undefined;
    let actingGeneration: number | undefined;
    let inFlightToken: number | undefined;
    let releaseSecretWrite: (() => void) | undefined;
    let executedTargetPage: Page | undefined;
    const isSecretFillCall = def.name === "fill" && parseSecretLeaseRef(args.value).kind === "valid";
    let secretCtxId = resolveToolSecretContextId(
      h.host,
      h.pages,
      h.ledger,
      sessionId,
      args,
      undefined,
      def.name,
      h.secretRegistry,
    );
    let taintedCall = isSecretFillCall || Boolean(secretCtxId && h.secretRegistry?.isContextTainted(secretCtxId));
    const syncTaintToExecution = (): void => {
      execution.secretContextId = secretCtxId;
      execution.taintedContext = taintedCall || undefined;
    };
    syncTaintToExecution();
    const concurrencyClass: ToolConcurrencyClass =
      toolSpec(def.name)?.concurrencyPlan(args) ?? "page-scoped";
    const runScheduled = <T>(
      mode: ToolConcurrencyClass,
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (mode === "session-exclusive") {
        return h.sessionGate.runSessionExclusive(sessionId, fn, abortCtl.signal, execution);
      }
      if (mode === "dialog-rescue") {
        return h.sessionGate.runDialogRescue(sessionId, fn, abortCtl.signal, execution);
      }
      if (mode === "session-read") {
        return h.sessionGate.runSessionRead(sessionId, fn, abortCtl.signal, execution);
      }
      return h.sessionGate.runOnPage(
        sessionId,
        () => {
          const pageKey =
            execution.explicitTarget?.pageId ??
            (typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined) ??
            h.pages.get(sessionId)?.selectedPageId ??
            "__default__";
          h.sessionGate.assertWriteAllowed(
            sessionId,
            def.name,
            args,
            pageKey === "__default__" ? undefined : pageKey,
          );
          return pageKey;
        },
        fn,
        abortCtl.signal,
        execution,
      );
    };
    const assertWriteForPlan = (): void => {
      const pageScopedId =
        concurrencyClass === "page-scoped"
          ? (execution.explicitTarget?.pageId ??
            (typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined) ??
            h.pages.get(sessionId)?.selectedPageId)
          : undefined;
      h.sessionGate.assertWriteAllowed(sessionId, def.name, args, pageScopedId);
    };
    try {
      if (isMockToolName(def.name) && def.name !== "mock_route" && this.opts?.earlyMockResult) {
        const earlyMock = await runScheduled(concurrencyClass, async () =>
          this.opts!.earlyMockResult!(sessionId, def.name, h.pages.get(sessionId), args),
        );
        if (earlyMock) {
          ok = !earlyMock.isError;
          error = mockEarlyErrorText(earlyMock);
          return BrowserToolResponse.fromResult(earlyMock).finalize();
        }
      }
      if (h.getStatus() === "running" && !h.isConnected()) h.onChromeGone();
      if (
        h.getStatus() !== "running" &&
        def.name !== "set_mock_enabled" &&
        def.name !== "clear_mocks"
      ) {
        await h.ensure();
      }
      if (
        h.getStatus() !== "running" &&
        def.name !== "set_mock_enabled" &&
        def.name !== "clear_mocks"
      ) {
        error = L(
          `受管浏览器未就绪：${h.getError() ?? h.getStatus()}`,
          `Managed browser is not ready: ${h.getError() ?? h.getStatus()}`,
        );
        return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
      }
      const certPrecheckErr = precheckCertificateFingerprintSupport({
        host: h.host,
        pages: h.pages,
        ledger: h.ledger,
        sessionId,
        def,
        args,
        beforeTargetBind: true,
      });
      if (certPrecheckErr) {
        error = extractToolErrorText(certPrecheckErr, "capability unsupported");
        return certPrecheckErr;
      }
      const capabilityError = precheckCapability(h, sessionId, def);
      if (capabilityError) {
        error = extractToolErrorText(capabilityError, "capability unsupported");
        return capabilityError;
      }
      inFlightToken = h.beginInFlightAction?.(
        sessionId,
        def.name,
        taintedCall ? taintedActionSummary(def.name) : summary,
      );
      actingGeneration = h.beginActing(sessionId);
      if (h.preparePageTarget) {
        const targetError = await h.preparePageTarget(
          sessionId,
          def,
          args,
          execution,
          abortCtl.signal,
        );
        if (targetError) {
          error = extractToolErrorText(targetError, "target page unavailable");
          return BrowserToolResponse.fromResult(targetError).finalize();
        }
      }
      const certTargetErr = precheckCertificateFingerprintSupport({
        host: h.host,
        pages: h.pages,
        ledger: h.ledger,
        sessionId,
        def,
        args,
        explicitPage: execution.explicitTarget?.page,
      });
      if (certTargetErr) {
        error = extractToolErrorText(certTargetErr, "capability unsupported");
        return certTargetErr;
      }
      secretCtxId = resolveToolSecretContextId(
        h.host,
        h.pages,
        h.ledger,
        sessionId,
        args,
        execution.explicitTarget?.page,
        def.name,
        h.secretRegistry,
      );
      taintedCall =
        isSecretFillCall || Boolean(secretCtxId && h.secretRegistry?.isContextTainted(secretCtxId));
      if (isSecretFillCall) {
        const secretTargetPage =
          execution.explicitTarget?.page ??
          (await h.resolveProbePage(sessionId, def.name, args)) ??
          h.pages.get(sessionId)?.activePage();
        const writerCtxId =
          resolveToolSecretContextId(
            h.host,
            h.pages,
            h.ledger,
            sessionId,
            args,
            secretTargetPage,
            def.name,
            h.secretRegistry,
          ) ??
          secretCtxId;
        if (writerCtxId && h.sessionGate.acquireSecretContextWrite) {
          // 写者优先排他锁：严格先于 prepareSecretFill(markTainted) 排空同上下文全部在途跨页动作；
          // markTainted 落稳后立即释放排他写锁（绝不跨人工审批挂起阻塞 list_pages / close_page / handle_dialog）。
          releaseSecretWrite = await h.sessionGate.acquireSecretContextWrite(
            writerCtxId,
            abortCtl.signal,
          );
          execution.holdsSecretContextWrite = true;
        }
        let prep: ReturnType<typeof prepareSecretFill>;
        try {
          prep = prepareSecretFill({
            sessionId,
            args,
            host: h.host,
            pages: h.pages,
            page: secretTargetPage,
            secretRegistry: h.secretRegistry,
            store: h.secretStore,
            leaseManager: h.secretLeaseManager,
            probe: h.secretGuardProbe,
          });
        } finally {
          releaseSecretWrite?.();
          releaseSecretWrite = undefined;
          execution.holdsSecretContextWrite = false;
        }
        if (!prep.ok) {
          error = prep.errorCode;
          return prep.result;
        }
        execution.preparedSecretFill = prep.prepared;
        secretCtxId = prep.prepared.secretContextId;
        taintedCall = true;
      }
      syncTaintToExecution();
      if (taintedCall) {
        if (inFlightToken !== undefined) {
          h.updateInFlightSummary?.(sessionId, inFlightToken, taintedActionSummary(def.name));
        }
        const preTaintVerdict = evaluateTaintedToolPolicy(
          def.name,
          args,
          execution.explicitTarget?.pageId ??
            (typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined),
        );
        if (!preTaintVerdict.allowed) {
          error = preTaintVerdict.errorCode;
          return preTaintVerdict.result;
        }
      }
      let sensitiveApproved = false;

      const sessInfo = h.getSessionInfo(sessionId);
      const autoMode = isAutoApproveMode(sessInfo?.permissionMode, sessInfo?.planMode);
      const isYoloMode = sessInfo?.permissionMode === "yolo" && !sessInfo?.planMode;
      type PinnedRetryTarget =
        | {
            kind: "pinned";
            page: Page;
            url: string;
            origin: string;
            explicitPageId?: string;
            wasUnbound: boolean;
            builtinTarget?: BuiltinTargetIdentity;
          }
        | { kind: "none" };
      let retryTarget: PinnedRetryTarget | undefined;
      let inspectSnap: InspectContextSnapshot | undefined;
      let usedDevtoolsBypass = false;
      let activeAutoBypass: ActiveAutoOrAllBypass | undefined;
      const captureRetryTarget = async (page: Page): Promise<PinnedRetryTarget> => {
        const url = page.url();
        const origin = originKeyOfUrl(url);
        const explicitPageId =
          typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined;
        const wasUnbound = !execution.explicitTarget && h.pages.get(sessionId)?.activePage() === undefined;
        if (!resolvePageDriver(h.host).isBuiltin || !h.inspectContextSnapshot) {
          return { kind: "pinned", page, url, origin, explicitPageId, wasUnbound };
        }
        const snap = await h.inspectContextSnapshot(sessionId, def.name, args).catch(() => undefined);
        return {
          kind: "pinned",
          page,
          url,
          origin,
          explicitPageId,
          wasUnbound,
          ...(snap?.builtinTarget ? { builtinTarget: snap.builtinTarget } : {}),
        };
      };
      const gate = execution.preparedSecretFill
        ? { decision: "approve" as const, reason: taintedApprovalReason(def.name) }
        : decideGate(
            def,
            args,
            browserUse.navWhitelist,
            sessInfo?.permissionMode,
            sessInfo?.planMode,
            saveTarget,
          );
      let certGroupToken: string | undefined;
      if (gate.decision === "approve") {
        if (tier === "inspect") {
          inspectSnap = h.inspectContextSnapshot
            ? await h.inspectContextSnapshot(sessionId, def.name, args)
            : { host: await h.inspectContextHost(sessionId), origin: "", hadPage: false };
          if (inspectSnap.hadPage) execution.expectedInspectOrigin = inspectSnap.origin;
          if (inspectSnap.builtinTarget) execution.expectedBuiltinTarget = inspectSnap.builtinTarget;
        }
        const contextHost = inspectSnap?.host;
        const devtoolsBypass =
          !taintedCall &&
          isDevtoolsWhitelisted(
            def,
            contextHost ?? "",
            browserUse.devtoolsWhitelist ?? [],
            args,
            saveTarget,
          );
        const defaultMemKey = taintedCall
          ? undefined
          : grantKey(sessionId, def, args, contextHost, saveTarget);
        const certTrustCall = hasCertFingerprintArg(def.name, args);
        const forcedApproval =
          Boolean(execution.preparedSecretFill) ||
          requiresPerCallApproval(
            def,
            args,
            sessInfo?.permissionMode,
            sessInfo?.planMode,
            saveTarget,
          );
        const hasNetResponseFile = def.name === "get_network" && hasSavePathArg(def, args);
        const networkBody =
          def.name === "get_network" && (args.includeBody === true || hasNetResponseFile);
        const certAlreadyTrusted = Boolean(
          certTrustCall &&
            !taintedCall &&
            h.isCertificateTrusted &&
            (await h.isCertificateTrusted(sessionId, def, args, execution.explicitTarget)),
        );
        const sensitive =
          Boolean(execution.preparedSecretFill) ||
          (!taintedCall && (await h.probeActionSensitive(sessionId, def, args)));
        // 一次性固定目标快照：直通与弹卡共用同一份 pinnedPage 派生 memKey 与 retryTarget，
        // 彻底闭合「先算 key 再抓 pin」及「命中记忆跳过锁内漂移复核」两处竞态。
        const pinTarget = shouldPinTargetBeforeApproval(tier, def.name);
        const prePinnedPage = pinTarget
          ? await h.resolveProbePage(sessionId, def.name, args).catch(() => undefined)
          : undefined;
        if (pinTarget) {
          retryTarget = prePinnedPage ? await captureRetryTarget(prePinnedPage) : { kind: "none" };
        }
        const dlOriginTabKey =
          execution.explicitDownloadOriginTabKey ??
          (inspectSnap?.builtinTarget
            ? `${inspectSnap.builtinTarget.epoch}:${inspectSnap.builtinTarget.tabId}`
            : undefined);
        const approveDecision = await resolveApproveBranchDecision({
          host: h.host,
          sessionId,
          def,
          args,
          browserUse,
          permissionMode: sessInfo?.permissionMode,
          planMode: sessInfo?.planMode,
          tainted: taintedCall || Boolean(execution.preparedSecretFill),
          devtoolsBypass,
          certAlreadyTrusted,
          forcedApproval,
          autoMode,
          isYoloMode,
          requiresOriginGrant: networkBody || requiresScopedApprovalSpec(def, args),
          certTrustCall,
          sensitive,
          networkBody,
          hasNetResponseFile,
          defaultMemKey,
          originTabKey: dlOriginTabKey,
          inspectOrigin: inspectSnap?.origin,
          grants: h.grants,
          resolveProbePage: () =>
            pinTarget
              ? Promise.resolve(prePinnedPage)
              : h.resolveProbePage(sessionId, def.name, args),
        });
        const memKey = approveDecision.memKey;
        if (approveDecision.bypass) {
          if (sensitive) sensitiveApproved = true;
          usedDevtoolsBypass = devtoolsBypass;
          activeAutoBypass = approveDecision.activeAutoBypass;
          // 落盘导出（responseFilePath）或白名单自动放行时强制域过滤，严禁跨域名外带正文。
          if (approveDecision.applyNetworkOriginFilter) {
            execution.networkOriginFilter = {
              expectedOrigin: inspectSnap?.origin ?? "",
              ...(devtoolsBypass ? { whitelist: browserUse.devtoolsWhitelist ?? [] } : {}),
            };
          }
          log.debug("browser", "approval bypassed", {
            tool: def.name,
            tier,
            mode: sessInfo?.permissionMode,
            devtoolsBypass,
            autoBypass: activeAutoBypass?.kind,
            sessionId,
          });
        } else {
          if (certTrustCall) certGroupToken = h.captureCertGroupToken?.(sessionId);
          const approval = await requestCoalescedApprovalWithMeta({
            grants: h.grants,
            sessionId,
            memKey,
            scopeTag: sensitive ? "sensitive" : def.name,
            page: prePinnedPage,
            pageIdOf: (p) => h.ledger.idOf(p),
            rawPageId: args.pageId,
            coalesce: !certTrustCall && !forcedApproval && !taintedCall && !execution.preparedSecretFill,
            signal: abortCtl.signal,
            run: () =>
              h.requestApproval(
                sessionId,
                def,
                args,
                gate.reason,
                memKey,
                saveTarget,
                abortCtl.signal,
              ),
          });
          if (!approval.approved) {
            // 断连结算不吞成 stale 文案：连接已断时交给 deniedByApproval 映射
            // 「浏览器连接已断开，审批未作答（可重试）」，用户才知道是断连而非会话被回收。
            if (isSessionStale() && h.isConnectionAlive?.() !== false) {
              error = staleSessionText();
              return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
            }
            const denied = h.deniedByApproval(
              summary,
              networkBody
                ? L(
                    "读取网络响应体受权限闸保护；可改用 includeBody=false 读取请求头/状态码，或在内置浏览器设置中将该域名加入 devtoolsWhitelist / 手动批准审批卡",
                    "Reading network response bodies is guarded by permission policy; use includeBody=false for headers/status codes, add the domain to devtoolsWhitelist in Built-in Browser settings, or approve the prompt",
                  )
                : undefined,
              buildApprovalDenialMeta(
                resolveApprovalDenialAction(def.name, networkBody, sensitive),
                gate.reason,
                approval,
              ),
            );
            error = denied.error;
            return BrowserToolResponse.fromResult(denied.result).skipEnvProbe().finalize();
          }
          sensitiveApproved = sensitive;
          if (approval.sharedAutoBypass) activeAutoBypass = approval.sharedAutoBypass;
          if (!approval.sharedGrant) execution.explicitlyApproved = true;
          if (certTrustCall) {
            execution.approvedCertSessionScope = approval.optionId === "allow_session";
          }
        }
      } else if (tier === "write" && autoMode) {
        if (await h.probeActionSensitive(sessionId, def, args)) {
          const probe = await h.resolveProbePage(sessionId, def.name, args);
          retryTarget = probe ? await captureRetryTarget(probe) : { kind: "none" };
          const sensRes = await resolveSensitiveBypassOrKey({
            host: h.host,
            sessionId,
            def,
            args,
            page: probe,
            browserUse,
            permissionMode: sessInfo?.permissionMode,
            planMode: sessInfo?.planMode,
            tainted: taintedCall || Boolean(execution.preparedSecretFill),
            grants: h.grants,
          });
          if (sensRes.bypassed) {
            sensitiveApproved = true;
            activeAutoBypass = sensRes.activeAutoBypass;
          } else {
            const sensReason = L(
              "敏感字段（password/支付）需要审批（可按该源站本会话授权）",
              "Sensitive fields (password/payment) require approval (can be granted per origin for this session)",
            );
            const approval = await requestCoalescedApprovalWithMeta({
              grants: h.grants,
              sessionId,
              memKey: sensRes.memKey,
              scopeTag: "sensitive",
              page: probe,
              pageIdOf: (p) => h.ledger.idOf(p),
              rawPageId: args.pageId,
              coalesce: !taintedCall && !execution.preparedSecretFill,
              signal: abortCtl.signal,
              run: () =>
                h.requestApproval(
                  sessionId,
                  def,
                  args,
                  sensReason,
                  sensRes.memKey,
                  saveTarget,
                  abortCtl.signal,
                ),
            });
            if (!approval.approved) {
              // 断连结算不吞成 stale 文案：连接已断时交给 deniedByApproval 映射
              // 「浏览器连接已断开，审批未作答（可重试）」，用户才知道是断连而非会话被回收。
              if (isSessionStale() && h.isConnectionAlive?.() !== false) {
                error = staleSessionText();
                return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
              }
              const denied = h.deniedByApproval(
                summary,
                undefined,
                buildApprovalDenialMeta("fillSensitiveField", sensReason, approval),
              );
              error = denied.error;
              return BrowserToolResponse.fromResult(denied.result).skipEnvProbe().finalize();
            }
            sensitiveApproved = true;
            if (approval.sharedAutoBypass) activeAutoBypass = approval.sharedAutoBypass;
            if (!approval.sharedGrant) execution.explicitlyApproved = true;
          }
        }
      }

      let sensitiveRetried = false;
      const retryPageCurrent = async (page: Page): Promise<boolean> => {
        const pinned = retryTarget?.kind === "pinned" ? retryTarget : undefined;
        const expectedUrl = pinned?.url ?? Reflect.get(page, Symbol.for("cs_probe_url"));
        const expectedOrigin =
          pinned?.origin ??
          (typeof expectedUrl === "string" ? originKeyOfUrl(expectedUrl) : undefined);
        if (
          isSessionStale() ||
          isCallAborted() ||
          page.isClosed() ||
          expectedUrl === undefined ||
          page.url() !== expectedUrl ||
          (expectedOrigin !== undefined && originKeyOfUrl(page.url()) !== expectedOrigin)
        ) {
          return false;
        }
        const targetIdentity = pinned?.builtinTarget;
        if (targetIdentity && h.inspectContextSnapshot) {
          const liveSnap = await h
            .inspectContextSnapshot(sessionId, def.name, args)
            .catch(() => undefined);
          return sameBuiltinTargetIdentity(liveSnap?.builtinTarget, targetIdentity);
        }
        if (execution.explicitTarget) {
          return (
            execution.explicitTarget.page === page &&
            h.ledger.idOf(page) === execution.explicitTarget.pageId
          );
        }
        if (pinned?.explicitPageId) {
          // `close_page`/`select_page`/`show_page` 等显式 `pageId` 工具不经过 `execution.explicitTarget`，
          // 允许作用于非活动后台页：按 ledger 身份与归属复核目标页，而非要求等于 `activePage()`。
          const liveId = h.ledger.idOf(page);
          const rec = liveId ? h.ledger.get(liveId) : undefined;
          return (
            liveId === pinned.explicitPageId &&
            rec !== undefined &&
            (rec.owner === undefined || rec.owner === sessionId)
          );
        }
        const bound = h.pages.get(sessionId)?.activePage();
        if (
          pinned?.wasUnbound &&
          (def.name === "navigate_page" || pinned.url === "" || pinned.url === "about:blank")
        ) {
          return bound === undefined || bound === page;
        }
        return bound === page || (bound === undefined && def.name === "mock_route");
      };
      const retryNoneStillClean = (): Promise<boolean> =>
        verifyRetryNoneTargetClean({
          host: h.host,
          pages: h.pages,
          ledger: h.ledger,
          sessionId,
          toolName: def.name,
          args,
          isSessionStale,
          isCallAborted,
          inspectContextSnapshot: h.inspectContextSnapshot
            ? (sid, tn, a) => h.inspectContextSnapshot!(sid, tn, a)
            : undefined,
        });

      const hasExplicitPageId =
        Boolean(execution.explicitTarget?.pageId) ||
        (typeof args.pageId === "string" && args.pageId.trim().length > 0);
      while (true) {
        if (
          concurrencyClass !== "page-scoped" ||
          hasExplicitPageId ||
          !h.sessionGate.hasPendingSessionWriter?.(sessionId)
        ) {
          assertWriteForPlan();
        }
        try {
          const outcome = await runScheduled(concurrencyClass, async (): Promise<ToolRunOutcome> => {
              if (isSessionStale()) return normalizeToolRunOutcome(staleSessionResult());
              if (isCallAborted()) {
                return normalizeToolRunOutcome(
                  BrowserToolResponse.text(callCancelledText(), true).skipEnvProbe().finalize(),
                );
              }
              if (
                retryTarget &&
                (retryTarget.kind === "pinned"
                  ? !(await retryPageCurrent(retryTarget.page))
                  : !(await retryNoneStillClean()))
              ) {
                return normalizeToolRunOutcome(
                  BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                    .skipEnvProbe()
                    .finalize(),
                );
              }
              const certGroupErr = certGroupChangedResult(
                certGroupToken,
                h.captureCertGroupToken?.(sessionId),
                def.name,
                args,
              );
              if (certGroupErr) return normalizeToolRunOutcome(certGroupErr);
              let liveSaveTarget: SaveTargetLike | undefined;
              if (saveTarget) {
                if (pendingSaveAdmit) {
                  const reVerdict = await admitSavePathAsync(
                    pendingSaveAdmit.rawPath,
                    pendingSaveAdmit.deps,
                  );
                  if (!reVerdict.ok) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(saveDeniedText(reVerdict.reason), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                  if (reVerdict.realPath !== saveTarget.canonicalRealPath) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                  liveSaveTarget = await refreshSaveTarget(saveTarget);
                  if (pendingSaveAdmit.isolatedRoot) {
                    const checked = await buildSaveTarget(
                      reVerdict.realPath,
                      pendingSaveAdmit.isolatedRoot,
                      h.downloadsRoot?.(),
                      h.workspaceRoots?.(sessionId),
                    );
                    liveSaveTarget = { ...liveSaveTarget, isolated: checked.isolated, rootKind: checked.rootKind };
                  }
                } else {
                  liveSaveTarget = await refreshSaveTarget(saveTarget);
                }
                if (hasSaveTargetDrifted(saveTarget, liveSaveTarget)) {
                  return normalizeToolRunOutcome(
                    BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                      .skipEnvProbe()
                      .finalize(),
                  );
                }
              }
              if (tier === "inspect" && inspectSnap) {
                const liveSnap = h.inspectContextSnapshot
                  ? await h.inspectContextSnapshot(sessionId, def.name, args)
                  : undefined;
                if (inspectSnap.page) {
                  const bucket = h.pages.get(sessionId);
                  const bound = execution.explicitTarget
                    ? execution.explicitTarget.page
                    : def.name === "code_coverage" && args.action === "stop"
                      ? (bucket?.activePageSession()?.coverage?.page ?? bucket?.activePage())
                      : bucket?.activePage();
                  const builtinMismatch =
                    inspectSnap.builtinTarget !== undefined &&
                    !sameBuiltinTargetIdentity(liveSnap?.builtinTarget, inspectSnap.builtinTarget);
                  const nonBuiltinBoundChanged =
                    inspectSnap.builtinTarget === undefined &&
                    bound !== undefined &&
                    bound !== inspectSnap.page;
                  if (
                    inspectSnap.page.isClosed() ||
                    nonBuiltinBoundChanged ||
                    builtinMismatch ||
                    originKeyOfUrl(inspectSnap.page.url()) !== inspectSnap.origin
                  ) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                } else if (inspectSnap.hadPage && liveSnap) {
                  const targetMismatch = inspectSnap.builtinTarget
                    ? !sameBuiltinTargetIdentity(liveSnap.builtinTarget, inspectSnap.builtinTarget)
                    : !liveSnap.hadPage ||
                      liveSnap.origin !== inspectSnap.origin ||
                      (inspectSnap.builtinTargetId &&
                        liveSnap.builtinTargetId &&
                        liveSnap.builtinTargetId !== inspectSnap.builtinTargetId);
                  if (targetMismatch) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                } else if (!inspectSnap.hadPage && liveSnap?.hadPage) {
                  if (
                    /^https?:/.test(liveSnap.origin) ||
                    (inspectSnap.expectCreateAgent && liveSnap.builtinTarget?.owner === "user")
                  ) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                  execution.expectedInspectOrigin = liveSnap.origin;
                  if (liveSnap.builtinTarget) {
                    execution.expectedBuiltinTarget = liveSnap.builtinTarget;
                  }
                }
                if (usedDevtoolsBypass) {
                  let currentHost = liveSnap?.host ?? "";
                  if (!currentHost && inspectSnap.page) {
                    try {
                      currentHost = new URL(inspectSnap.page.url()).hostname.toLowerCase();
                    } catch {
                      /* ignore */
                    }
                  }
                  const currentWhitelist = h.settings.get().browserUse.devtoolsWhitelist ?? [];
                  if (
                    !isDevtoolsWhitelisted(
                      def,
                      currentHost,
                      currentWhitelist,
                      args,
                      liveSaveTarget,
                    )
                  ) {
                    return normalizeToolRunOutcome(
                      BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                        .skipEnvProbe()
                        .finalize(),
                    );
                  }
                  if (execution.networkOriginFilter) {
                    execution.networkOriginFilter = {
                      ...execution.networkOriginFilter,
                      whitelist: currentWhitelist,
                    };
                  }
                }
              }
              assertWriteForPlan();
              if (sessionId) h.setFocusSessionId(sessionId);

              const sessionBucket = h.pages.get(sessionId);
              const activePage = sessionBucket?.activePage();
              const activePs = sessionBucket?.activePageSession();
              const liveDialogs = sessionBucket?.livePendingDialogs() ?? [];
              const targetPage = execution.explicitTarget
                ? execution.explicitTarget.page
                : def.name === "handle_dialog"
                  ? liveDialogs.length === 1
                    ? liveDialogs[0]!.page
                    : liveDialogs.length > 1
                      ? undefined
                      : activePage
                  : def.name === "code_coverage" && args.action === "stop"
                    ? (activePs?.coverage?.page ?? activePage)
                    : ((retryTarget?.kind === "pinned" ? retryTarget.page : undefined) ?? inspectSnap?.page ?? activePage);
              const targetPs = execution.explicitTarget
                ? execution.explicitTarget.ps
                : targetPage
                  ? sessionBucket?.sessionFor(targetPage)
                  : activePs;
              executedTargetPage = targetPage;

              // 统一 pendingDialog 守卫（豁免 dialogSafe、非 DOM 停采/新建与内联 dialogAction）
              const dialogBlocked = evaluatePendingDialogGuard(targetPs, targetPage, def.name, args);
              if (dialogBlocked) return normalizeToolRunOutcome(dialogBlocked);

              const lockTaint = evaluateInLockTaintTransition({
                host: h.host,
                pages: h.pages,
                ledger: h.ledger,
                sessionId,
                toolName: def.name,
                args,
                explicitTargetPage: execution.explicitTarget?.page,
                explicitTargetPageId: execution.explicitTarget?.pageId,
                targetPage,
                preLockSecretCtx: secretCtxId,
                hasPreparedSecretFill: Boolean(execution.preparedSecretFill),
                secretRegistry: h.secretRegistry,
              });
              secretCtxId = lockTaint.secretCtxId;
              taintedCall = lockTaint.tainted;
              syncTaintToExecution();
              if (lockTaint.blockedResult) {
                return normalizeToolRunOutcome(lockTaint.blockedResult);
              }

              if (pendingInlineUpload && !uploadRealPath) {
                const staged = await stageUploadFile(
                  sessionId,
                  pendingInlineUpload.contentBase64,
                  pendingInlineUpload.fileName,
                );
                if (!staged.ok) {
                  log.warn("browser", "inline upload staging denied", {
                    sessionId,
                    base64Chars: pendingInlineUpload.contentBase64.length,
                  });
                  return normalizeToolRunOutcome(
                    BrowserToolResponse.text(staged.error, true).skipEnvProbe().finalize(),
                  );
                }
                uploadRealPath = staged.realPath;
                stagedUploadDir = staged.stagingDir;
              }
              if (pendingScriptRead && !scriptOverride) {
                const maxBytes = pendingScriptRead.kind === "init" ? INIT_SCRIPT_MAX_BYTES : 256 * 1024;
                const label = pendingScriptRead.kind === "init" ? "initScriptPath" : "scriptPath";
                const loaded = readAuthorizedScriptFile(pendingScriptRead.rawPath, {
                  roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
                  guardRules: h.settings.get().fsGuard,
                  maxBytes,
                  label,
                });
                if (!loaded.ok) {
                  return normalizeToolRunOutcome(
                    BrowserToolResponse.text(loaded.error, true).skipEnvProbe().finalize(),
                  );
                }
                scriptOverride =
                  pendingScriptRead.kind === "init"
                    ? { initScript: loaded.text }
                    : { script: loaded.text };
              }
              const baseRunArgs = scriptOverride ? { ...args, ...scriptOverride } : args;
              const runArgs = taintedCall ? { ...baseRunArgs, includeSnapshot: false } : baseRunArgs;
              const call: ToolHandlerCall = {
                sessionId,
                def,
                args: runArgs,
                uploadRealPath,
                sensitiveApproved,
                sessionEpoch,
                signal: abortCtl.signal,
                execution,
                expectedPage:
                  (retryTarget?.kind === "pinned" ? retryTarget.page : undefined) ??
                  inspectSnap?.page,
                // 严禁传 liveSaveTarget 覆写审批期不可变快照，否则下游 ArtifactBroker 的漂移/非覆写防线将被洗白。
                saveTarget,
              };
              const postLockTaint = recheckTaintBeforeDispatch({
                secretCtxId,
                secretRegistry: h.secretRegistry,
                toolName: def.name,
                args,
                pageId:
                  execution.explicitTarget?.pageId ??
                  (typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined),
              });
              if (postLockTaint.blocked && postLockTaint.result) {
                taintedCall = true;
                syncTaintToExecution();
                return normalizeToolRunOutcome(postLockTaint.result);
              }
              if (
                activeAutoBypass &&
                !isAutoOrAllBypassStillValid({
                  bypass: activeAutoBypass,
                  sessionId,
                  browserUse: h.settings.get().browserUse,
                  permissionMode: h.getSessionInfo(sessionId)?.permissionMode,
                  planMode: h.getSessionInfo(sessionId)?.planMode,
                  tainted: taintedCall,
                  grants: h.grants,
                })
              ) {
                return normalizeToolRunOutcome(
                  BrowserToolResponse.text(approvalPageChangedText(def.name, args), true)
                    .skipEnvProbe()
                    .finalize(),
                );
              }
              const invokeRun = async (): Promise<ToolRunOutcome> =>
                normalizeToolRunOutcome(await this.handlers.dispatch(call));
              if (targetPage && isNonScopeWriteTool(def, args)) {
                const targetPageId = execution.explicitTarget?.pageId ?? h.ledger.idOf(targetPage);
                return h.sessionGate.withManagedBarrier(
                  sessionId,
                  targetPage,
                  (barrier) => {
                    execution.barrier = barrier;
                    barrier.markDispatched();
                    return invokeRun();
                  },
                  execution,
                  targetPageId,
                );
              }
              const runOutcome = await invokeRun();
              // 上传暂存登记与 clear 销毁严格落在锁内完成（upload_file(clear:true) 持 session-exclusive 锁，防锁释放后与并发页级上传撞车）
              if (runOutcome.kind === "complete" && !runOutcome.result.isError) {
                if (stagedUploadDir) {
                  h.trackStagedUpload?.(sessionId, stagedUploadDir);
                  stagedUploadDir = undefined;
                }
                if (def.name === "upload_file" && args.clear === true) {
                  if (h.clearStagedUploads) await h.clearStagedUploads(sessionId);
                  else await cleanupSessionUploads(sessionId);
                }
              }
              return runOutcome;
            });
          // 两段延续：锁与 Phase 1 写屏障已释放后，若返回 deferred 再在锁外执行 Phase 2 `resume()`
          const result: PageToolResult = isDeferredOutcome(outcome)
            ? await outcome.resume()
            : outcome.result;
          const actionOutcome = execution.outcome;
          const resultCtx = resolveToolResultContext({
            explicitTargetPage: execution.explicitTarget?.page,
            explicitTargetPageId: execution.explicitTarget?.pageId,
            executedTargetPage,
            toolName: def.name,
            args,
            bucket: h.pages.get(sessionId),
            ledger: h.ledger,
            retryTargetPage: retryTarget?.kind === "pinned" ? retryTarget.page : undefined,
            inspectSnapPage: inspectSnap?.page,
          });
          const resultPage = resultCtx.page;
          const resultPageId = resultCtx.pageId;
          const receiptDecision = resolveActionReceiptDecision({
            result,
            pageClosed: Boolean(actionOutcome?.pageClosed),
            dialogOpen: Boolean(actionOutcome?.dialogOpen),
            abortSource: actionOutcome?.abortSource,
            writeDispatched: Boolean(actionOutcome?.dispatched || execution.barrier?.isDispatched),
            settled: execution.actionSettled !== false && (!execution.barrier || execution.barrier.isSettled),
            succeeded: !result.isError,
            timedOut: Boolean(actionOutcome?.timedOut),
            builtinHost: resolvePageDriver(h.host).isBuiltin,
            pageId: resultPageId,
            action: def.name,
          });
          if (receiptDecision.kind === "outcome-unknown") {
            await cleanupPendingStagedUpload();
            const endedTaint = resolveEndedTaintState({
              host: h.host,
              pages: h.pages,
              secretRegistry: h.secretRegistry,
              sessionId,
              initialSecretCtx: secretCtxId,
              startedTainted: taintedCall,
              resultPage,
            });
            if (endedTaint.tainted) {
              taintedCall = true;
              secretCtxId = endedTaint.secretContextId;
              const sanitized = sanitizeTaintedToolResult(receiptDecision.result, resultPageId);
              error = sanitized.errorCode;
              return sanitized.result;
            }
            error = receiptDecision.error;
            return BrowserToolResponse.fromResult(receiptDecision.result).skipEnvProbe().finalize();
          }
          ok = receiptDecision.ok;
          const endedTaint = resolveEndedTaintState({
            host: h.host,
            pages: h.pages,
            secretRegistry: h.secretRegistry,
            sessionId,
            initialSecretCtx: secretCtxId,
            startedTainted: taintedCall,
            resultPage,
          });
          if (!secretCtxId && endedTaint.secretContextId) {
            secretCtxId = endedTaint.secretContextId;
          }
          if (endedTaint.tainted) {
            taintedCall = true;
            secretCtxId = endedTaint.secretContextId;
            if (!ok) await cleanupPendingStagedUpload();
            else if (stagedUploadDir) {
              h.trackStagedUpload?.(sessionId, stagedUploadDir);
              stagedUploadDir = undefined;
            }
            const sanitized = sanitizeTaintedToolResult(receiptDecision.result, resultPageId);
            error = sanitized.errorCode;
            return sanitized.result;
          }
          if (!ok) {
            await cleanupPendingStagedUpload();
            const skipEnv =
              isSessionStale() ||
              isCallAborted() ||
              isOutcomeUnknownResult(result) ||
              hasSkipErrorEnvProbe(result) ||
              Boolean(actionOutcome?.pageClosed) ||
              Boolean(actionOutcome?.dialogOpen) ||
              Boolean(actionOutcome?.abortSource);
            let diagnostics: ErrorEnvelopeDiagnostics | undefined;
            if (
              !skipEnv &&
              browserUse.devtoolsReadPolicy !== "off" &&
              this.opts?.sampleDiagnostics &&
              resultPage &&
              !resultPage.isClosed() &&
              canAttachDiagnosticsToErrorResult(result)
            ) {
              diagnostics = await this.opts
                .sampleDiagnostics(sessionId, resultPage)
                .catch(() => undefined);
            }
            const finalized = BrowserToolResponse.fromResult(result)
              .withDiagnostics(diagnostics)
              .finalize();
            error =
              finalized.content[0]?.type === "text"
                ? finalized.content[0].text
                : L("执行失败", "Execution failed");
            return this.opts?.attachErrorEnvironment
              ? this.opts.attachErrorEnvironment(finalized, resultPage, {
                  skip: skipEnv,
                  pageId: resultPage ? h.ledger.idOf(resultPage) : undefined,
                })
              : finalized;
          } else {
            // 兜底：若 deferred 分支成功归位且尚有未移交的 stagedUploadDir，仍登记保存
            if (stagedUploadDir) {
              h.trackStagedUpload?.(sessionId, stagedUploadDir);
              stagedUploadDir = undefined;
            }
          }
          return BrowserToolResponse.fromResult(receiptDecision.result)
            .withThawNotice(execution.explicitTarget)
            .withEvidenceDelta(execution.evidenceDiff, execution.write)
            .finalize();
        } catch (err) {
          await cleanupPendingStagedUpload();
          if (
            !(err instanceof SensitiveWriteApprovalRequired) ||
            sensitiveApproved ||
            sensitiveRetried
          ) {
            throw err;
          }
          sensitiveRetried = true;
          if (isSessionStale()) {
            error = staleSessionText();
            return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
          }
          if (isCallAborted()) {
            error = callCancelledText();
            return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
          }
          if (!(await retryPageCurrent(err.page))) {
            error = L(
              "敏感审批前页面已变化，未执行写入；请重新核对后再试",
              "Page changed before sensitive approval; write skipped. Please re-verify and retry",
            );
            return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
          }
          const sensRes = await resolveSensitiveBypassOrKey({
            host: h.host,
            sessionId,
            def,
            args,
            page: err.page,
            browserUse: h.settings.get().browserUse,
            permissionMode: h.getSessionInfo(sessionId)?.permissionMode,
            planMode: h.getSessionInfo(sessionId)?.planMode,
            tainted: taintedCall || Boolean(execution.preparedSecretFill),
            grants: h.grants,
          });
          if (sensRes.bypassed) {
            activeAutoBypass = sensRes.activeAutoBypass;
          } else {
            const sensReason = L(
              "敏感字段（password/支付）需要审批（可按该源站本会话授权）",
              "Sensitive fields (password/payment) require approval (can be granted per origin for this session)",
            );
            const approval = await requestCoalescedApprovalWithMeta({
              grants: h.grants,
              sessionId,
              memKey: sensRes.memKey,
              scopeTag: "sensitive",
              page: err.page,
              pageIdOf: (p) => h.ledger.idOf(p),
              rawPageId: args.pageId,
              coalesce: !taintedCall && !execution.preparedSecretFill,
              signal: abortCtl.signal,
              run: () =>
                h.requestApproval(
                  sessionId,
                  def,
                  args,
                  sensReason,
                  sensRes.memKey,
                  saveTarget,
                  abortCtl.signal,
                ),
            });
            if (!approval.approved) {
              // 断连结算不吞成 stale 文案：连接已断时交给 deniedByApproval 映射
              // 「浏览器连接已断开，审批未作答（可重试）」，用户才知道是断连而非会话被回收。
              if (isSessionStale() && h.isConnectionAlive?.() !== false) {
                error = staleSessionText();
                return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
              }
              const denied = h.deniedByApproval(
                summary,
                undefined,
                buildApprovalDenialMeta("fillSensitiveField", sensReason, approval),
              );
              error = denied.error;
              return BrowserToolResponse.fromResult(denied.result).skipEnvProbe().finalize();
            }
            if (approval.sharedAutoBypass) activeAutoBypass = approval.sharedAutoBypass;
            if (!approval.sharedGrant) execution.explicitlyApproved = true;
          }
          if (!(await retryPageCurrent(err.page))) {
            error = isSessionStale()
              ? staleSessionText()
              : isCallAborted()
                ? callCancelledText()
                : L(
                    "敏感审批后页面已变化，未执行写入；请重新核对后再试",
                    "Page changed after sensitive approval; write skipped. Please re-verify and retry",
                  );
            return BrowserToolResponse.text(error, true).skipEnvProbe().finalize();
          }
          sensitiveApproved = true;
          retryTarget = await captureRetryTarget(err.page);
        }
      }
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err);
      const uploadExecFailed =
        def.name === "upload_file" &&
        err !== null &&
        typeof err === "object" &&
        h.uploadExecErrors.has(err);
      const receipt = actionFailureReceipt({
        err,
        failed: h.failedScopes,
        error: rawError,
        uploadPathChars: uploadExecFailed ? String(args.path).length : undefined,
        suffix: (scope) =>
          actionOutcomeSuffix(scope.outcome, resolvePageDriver(h.host).isBuiltin, (p) => h.ledger.idOf(p)),
        builtinHost: resolvePageDriver(h.host).isBuiltin,
      });
      error = receipt.error;
      if (receipt.ok) ok = true;
      const failedScope = err && typeof err === "object" ? h.failedScopes.get(err as object) : undefined;
      const errPage =
        failedScope?.activePage ??
        execution.explicitTarget?.page ??
        h.pages.get(sessionId)?.activePage();
      const errPageId = errPage ? h.ledger.idOf(errPage) : undefined;
      const dispatchedUnsettled = Boolean(
        execution.barrier &&
          !execution.barrier.isSettled &&
          (execution.barrier.isDispatched ||
            execution.actionScope?.outcome.dispatched ||
            failedScope?.outcome.dispatched),
      );
      const abortedCatch =
        isSessionStale() || isCallAborted() || Boolean(failedScope?.outcome.abortSource);
      const skipEnvProbe =
        isWriteBarrierBlockedError(err) ||
        isSessionStale() ||
        isCallAborted() ||
        Boolean(failedScope?.outcome.pageClosed) ||
        Boolean(failedScope?.outcome.dialogOpen) ||
        Boolean(failedScope?.outcome.abortSource);
      const result =
        failedScope?.outcome.pageClosed || (dispatchedUnsettled && abortedCatch)
          ? BrowserToolResponse.fromResult(
              buildOutcomeUnknownResult({
                reason: receipt.text,
                action: def.name,
                pageId: errPageId,
              }),
            )
              .skipEnvProbe()
              .finalize()
          : BrowserToolResponse.text(receipt.text, receipt.isError).finalize();
      const catchTaint = resolveEndedTaintState({
        host: h.host,
        pages: h.pages,
        secretRegistry: h.secretRegistry,
        sessionId,
        initialSecretCtx: secretCtxId,
        startedTainted: taintedCall,
        resultPage: errPage,
      });
      if (catchTaint.tainted) {
        taintedCall = true;
        secretCtxId = catchTaint.secretContextId;
        const sanitized = sanitizeTaintedToolResult(result, errPageId);
        error = sanitized.errorCode;
        return sanitized.result;
      }
      return this.opts?.attachErrorEnvironment
        ? this.opts.attachErrorEnvironment(result, errPage, {
            skip: skipEnvProbe,
            pageId: errPageId,
          })
        : result;
    } finally {
      releaseSecretWrite?.();
      saveReservation?.release();
      await cleanupPendingStagedUpload();
      sessionAbortCtl.signal.removeEventListener("abort", onSessionAbort);
      externalSignal?.removeEventListener("abort", onCallAbort);
      h.sessionGate.finishPhase(execution);
      h.sessionGate.untrackAbort(sessionId, sessionAbortCtl);

      if (inFlightToken !== undefined) h.endInFlightAction?.(sessionId, inFlightToken);
      if (actingGeneration !== undefined) h.endActing(sessionId, actingGeneration);
      // turnStale 仅认会话级过期/回合结束，绝不被单调用取消污染
      const turnStale = isSessionStale();
      h.recordAction(
        def,
        summary,
        Date.now() - startedAt,
        ok,
        error,
        sessionId,
        turnStale,
        args,
        secretCtxId || taintedCall
          ? {
              ...(secretCtxId ? { secretContextId: secretCtxId } : {}),
              tainted: taintedCall,
              ...(taintedCall && !ok ? { errorCode: extractSanitizedErrorCode(error) } : {}),
            }
          : undefined,
      );
    }
  }
}
