/**
 * browserExecuteGate —— 从 BrowserService.execute 拆出的工具调用前置校验、
 * 分级审批闸门与会话锁执行协调器（保持 run / 测试私有 hook 完全走宿主动态分派）。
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
import { log } from "../log/logger";
import { actionFailureReceipt, actionOutcomeSuffix, type ActionScope } from "./actionScope";
import { appendEvidenceDeltaToResult } from "./actionEvidence";
import {
  buildOutcomeUnknownResult,
  isOutcomeUnknownResult,
  resolveActionReceiptDecision,
} from "./actionReceipt";
import { approvalPageChangedText } from "./browserToolRunner";
import {
  formatBuiltinNewPageError,
  sameBuiltinTargetIdentity,
  type BuiltinTargetIdentity,
} from "./builtinTargetPlan";
import { isBuiltinHost, type BrowserHostLike } from "./hostTypes";
import { isMockToolName } from "./mockRouteSpec";
import { earlyMockToolResult, mockToolErrorText } from "./mockTools";
import type { PageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import {
  GrantMemory,
  decideGate,
  grantKey,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  summarizeArgs,
  toolDef,
  validateArgs,
  type BrowserToolDef,
} from "./policy";
import {
  SensitiveWriteApprovalRequired,
  type InspectContextSnapshot,
} from "./probePage";
import { originKeyOfUrl } from "./snapshotWire";
import { appendEnvironmentToErrorResult, markSkipErrorEnvProbe } from "./pageEnvironment";
import {
  isNonScopeWriteTool,
  isWriteBarrierBlockedError,
  isWriteLikeBrowserTool,
  type ExecutionContext,
  type SessionGate,
} from "./sessionGate";
import { staleSessionResult, staleSessionText, textResult, type PageToolResult } from "./toolResult";
import { inferRecordingFormat } from "./screencastTool";
import { admitSavePath, saveDeniedText } from "./screenshotTool";
import { INIT_SCRIPT_MAX_BYTES } from "./frameTools";
import { cleanupSessionUploads, cleanupStagedUpload, prevalidateInlineUpload, stageInlineUpload } from "./inlineUpload";
import { admitAuthorizedScriptFile, admitUploadPath, readAuthorizedScriptFile, uploadDeniedText } from "./uploadPath";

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
  denialReason?: ApprovalDenialReason;
}
export interface ApprovalDenialDetails {
  action: string;
  denialReason?: ApprovalDenialReason;
  policyReason?: string;
}

export interface BrowserExecuteHost {
  readonly settings: SettingsStore;
  readonly sessionGate: SessionGate;
  readonly pages: Map<string, PageRef>;
  readonly uploadExecErrors: WeakSet<object>;
  readonly failedScopes: WeakMap<object, ActionScope>;
  readonly host: BrowserHostLike;
  readonly ledger: PageLedger;
  readonly grants: GrantMemory;
  getStatus: () => BrowserServiceStatus;
  getError: () => string | undefined;
  isConnected: () => boolean;
  getSessionInfo: (sessionId: string) => ReturnType<SessionInfoResolver>;
  setFocusSessionId: (sessionId: string) => void;
  uploadRoots: (sessionId: string) => string[];
  payloadDir: (sessionId: string) => string;
  onChromeGone: () => void;
  ensure: () => Promise<BrowserPanelState>;
  beginActing: (sessionId: string) => number;
  endActing: (sessionId: string, generation: number) => void;
  beginInFlightAction?: (sessionId: string, tool: string, summary: string) => number;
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
  requestApproval: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    reason: string,
    memKey?: string,
  ) => Promise<BrowserApprovalResult>;
  deniedByApproval: (
    summary: string,
    hint: string | undefined,
    details: ApprovalDenialDetails,
  ) => { error: string; result: PageToolResult };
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
  ) => void;
  trackStagedUpload?: (sessionId: string, stagingDir: string) => void;
  clearStagedUploads?: (sessionId: string) => void;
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
  ) => Promise<PageToolResult>;
}

const SAVE_PATH_TOOLS: ReadonlySet<string> = new Set([
  "take_screenshot",
  "visual_compare",
  "screencast_start",
  "screencast_stop",
  "performance_stop_trace",
  "memory_snapshot",
]);

function precheckCapability(
  h: BrowserExecuteHost,
  sessionId: string,
  def: BrowserToolDef,
): PageToolResult | undefined {
  if (def.name !== "new_page") return undefined;
  const ref = h.pages.get(sessionId);
  if (ref?.origin === "app") {
    return textResult(JSON.stringify({
      ok: false,
      errorCode: "CAPABILITY_UNSUPPORTED",
      action: def.name,
      reason: L("桌面应用接管会话不支持 new_page", "new_page is not supported in desktop app takeover sessions"),
    }), true);
  }
  if (!isBuiltinHost(h.host)) return undefined;
  if (!h.settings.get().browserUse.agentTabs) {
    return textResult(JSON.stringify({
      ok: false,
      errorCode: "CAPABILITY_UNSUPPORTED",
      action: def.name,
      reason: L("内置浏览器单页模式不支持 new_page", "new_page is not supported in built-in single-tab mode"),
    }), true);
  }
  const quota = h.host.agentTabQuota?.(sessionId);
  if (quota && quota.remaining <= 0) {
    return textResult(JSON.stringify({
      ok: false,
      errorCode: "TAB_LIMIT_REACHED",
      action: def.name,
      quota,
      error: formatBuiltinNewPageError({
        ...quota,
        lastFailure: {
          reason: "tab-limit",
          current: quota.current,
          limit: quota.limit,
          agentCount: quota.agentCount,
          userCount: quota.userCount,
        },
      }),
    }), true);
  }
  return undefined;
}

/** browser use 统一执行入口（校验 → 上传准入 → 审批 → 串行锁执行 → 失败收口审计）。 */
export async function executeBrowserToolImpl(
  h: BrowserExecuteHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  externalSignal?: AbortSignal,
): Promise<PageToolResult> {
  const def = toolDef(name);
  if (!def) return textResult(L(`未知工具：${name}`, `Unknown tool: ${name}`), true);
  if (!h.settings.get().browserUse.enabled)
    return textResult(L("browser use 未开启", "browser use is disabled"), true);
  const browserUse = h.settings.get().browserUse;
  if (def.tier === "inspect" && browserUse.devtoolsReadPolicy === "off")
    return textResult(L(`未知工具：${name}`, `Unknown tool: ${name}`), true);

  const argError = validateArgs(def, args);
  if (argError) return textResult(argError, true);

  let uploadRealPath: string | undefined;
  let pendingInlineUpload: { contentBase64: string; fileName: string } | undefined;
  let pendingScriptRead: { kind: "init" | "eval"; rawPath: string } | undefined;
  let stagedUploadDir: string | undefined;
  const cleanupPendingStagedUpload = (): void => {
    if (!stagedUploadDir) return;
    if (execution.barrier && !execution.barrier.isSettled) {
      const deferredDir = stagedUploadDir;
      stagedUploadDir = undefined;
      uploadRealPath = undefined;
      execution.barrier.onSettled(() => cleanupStagedUpload(sessionId, deferredDir));
      return;
    }
    cleanupStagedUpload(sessionId, stagedUploadDir);
    stagedUploadDir = undefined;
    uploadRealPath = undefined;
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
        h.recordAction(def, L(`上传被拒绝（${verdict.reason}）`, `Upload denied (${verdict.reason})`), 0, false, undefined, sessionId);
        return textResult(uploadDeniedText(verdict.reason), true);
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
        return textResult(pre.error, true);
      }
      pendingInlineUpload = { contentBase64: args.contentBase64, fileName: args.fileName };
    }
  }
  if (
    (def.name === "navigate_page" || def.name === "reload" || def.name === "new_page" || def.name === "go_back" || def.name === "go_forward") &&
    typeof args.initScriptPath === "string" &&
    args.initScriptPath.trim()
  ) {
    const pre = admitAuthorizedScriptFile(args.initScriptPath, {
      roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
      guardRules: h.settings.get().fsGuard,
      maxBytes: INIT_SCRIPT_MAX_BYTES,
      label: "initScriptPath",
    });
    if (!pre.ok) return textResult(pre.error, true);
    pendingScriptRead = { kind: "init", rawPath: args.initScriptPath };
  }
  if (def.name === "evaluate_script" && typeof args.scriptPath === "string" && args.scriptPath.trim()) {
    const pre = admitAuthorizedScriptFile(args.scriptPath, {
      roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
      guardRules: h.settings.get().fsGuard,
      maxBytes: 256 * 1024,
      label: "scriptPath",
    });
    if (!pre.ok) return textResult(pre.error, true);
    pendingScriptRead = { kind: "eval", rawPath: args.scriptPath };
  }
  if (SAVE_PATH_TOOLS.has(def.name) && typeof args.filePath === "string") {
    const isFramesDir =
      (def.name === "screencast_start" || def.name === "screencast_stop") &&
      inferRecordingFormat(args.filePath, args.format) === "frames";
    const verdict = admitSavePath(args.filePath, {
      roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
      guardRules: h.settings.get().fsGuard,
      allowDirectory: isFramesDir,
      requireDirectory: isFramesDir,
    });
    if (!verdict.ok) {
      log.warn("browser", "save path denied", {
        tool: def.name,
        sessionId,
        reason: verdict.reason,
        pathChars: args.filePath.length,
      });
      h.recordAction(def, L(`保存文件被拒绝（${verdict.reason}）`, `Save path denied (${verdict.reason})`), 0, false, undefined, sessionId);
      return textResult(saveDeniedText(verdict.reason), true);
    }
    uploadRealPath = verdict.realPath;
  } else if (def.name === "get_network" && typeof args.responseFilePath === "string" && args.responseFilePath.trim()) {
    const verdict = admitSavePath(args.responseFilePath, {
      roots: [...h.uploadRoots(sessionId), h.payloadDir(sessionId)],
      guardRules: h.settings.get().fsGuard,
    });
    if (!verdict.ok) {
      log.warn("browser", "save path denied", {
        tool: def.name,
        sessionId,
        reason: verdict.reason,
        pathChars: args.responseFilePath.length,
      });
      h.recordAction(def, L(`保存文件被拒绝（${verdict.reason}）`, `Save path denied (${verdict.reason})`), 0, false, undefined, sessionId);
      return textResult(saveDeniedText(verdict.reason), true);
    }
    uploadRealPath = verdict.realPath;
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
  sessionAbortCtl.signal.addEventListener("abort", onSessionAbort, { once: true });
  externalSignal?.addEventListener("abort", onCallAbort, { once: true });
  h.sessionGate.trackAbort(sessionId, sessionAbortCtl);
  const execution = h.sessionGate.beginPhase(
    sessionId,
    isWriteLikeBrowserTool(def, args),
  );
  if (externalSignal?.aborted) abortCtl.abort();
  const isSessionStale = (): boolean =>
    sessionAbortCtl.signal.aborted || h.sessionGate.epochOf(sessionId) !== sessionEpoch;
  const isCallAborted = (): boolean => externalSignal?.aborted === true;
  const callCancelledText = (): string =>
    L("调用已取消，请先核对页面状态后再试", "Call was cancelled; re-check page state before retrying");
  let ok = false;
  let error: string | undefined;
  let actingGeneration: number | undefined;
  let inFlightToken: number | undefined;
  try {
    if (isMockToolName(def.name) && def.name !== "mock_route") {
      const earlyMock = await h.sessionGate.withLock(
        sessionId,
        async () => earlyMockToolResult(def.name, h.pages.get(sessionId), args),
        abortCtl.signal,
        execution,
      );
      if (earlyMock) {
        ok = !earlyMock.isError;
        error = mockToolErrorText(earlyMock);
        return earlyMock;
      }
    }
    if (h.getStatus() === "running" && !h.isConnected())
      h.onChromeGone();
    if (h.getStatus() !== "running" && def.name !== "set_mock_enabled" && def.name !== "clear_mocks")
      await h.ensure();
    if (h.getStatus() !== "running" && def.name !== "set_mock_enabled" && def.name !== "clear_mocks") {
      error = L(`受管浏览器未就绪：${h.getError() ?? h.getStatus()}`, `Managed browser is not ready: ${h.getError() ?? h.getStatus()}`);
      return textResult(error, true);
    }
    const capabilityError = precheckCapability(h, sessionId, def);
    if (capabilityError) {
      error = capabilityError.content[0]?.type === "text" ? capabilityError.content[0].text : "capability unsupported";
      return capabilityError;
    }
    inFlightToken = h.beginInFlightAction?.(sessionId, def.name, summary);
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
        error = targetError.content[0]?.type === "text" ? targetError.content[0].text : "target page unavailable";
        return targetError;
      }
    }
    let sensitiveApproved = false;

    const sessInfo = h.getSessionInfo(sessionId);
    const autoMode = isAutoApproveMode(sessInfo?.permissionMode, sessInfo?.planMode);
    const isYoloMode = sessInfo?.permissionMode === "yolo" && !sessInfo?.planMode;
    let retryTarget:
      | { page: Page; url: string; builtinTarget?: BuiltinTargetIdentity }
      | undefined;
    let inspectSnap: InspectContextSnapshot | undefined;
    let usedDevtoolsBypass = false;
    const captureRetryTarget = async (page: Page) => {
      const url = page.url();
      if (!isBuiltinHost(h.host) || !h.inspectContextSnapshot) return { page, url };
      const snap = await h.inspectContextSnapshot(sessionId, def.name, args).catch(() => undefined);
      return {
        page,
        url,
        ...(snap?.builtinTarget ? { builtinTarget: snap.builtinTarget } : {}),
      };
    };
    const gate = decideGate(
      def,
      args,
      browserUse.navWhitelist,
      sessInfo?.permissionMode,
      sessInfo?.planMode,
    );
    if (gate.decision === "approve") {
      if (def.tier === "inspect") {
        inspectSnap = h.inspectContextSnapshot
          ? await h.inspectContextSnapshot(sessionId, def.name, args)
          : { host: await h.inspectContextHost(sessionId), origin: "", hadPage: false };
        if (inspectSnap.hadPage) execution.expectedInspectOrigin = inspectSnap.origin;
        if (inspectSnap.builtinTarget) execution.expectedBuiltinTarget = inspectSnap.builtinTarget;
      }
      const contextHost = inspectSnap?.host;
      const devtoolsBypass = isDevtoolsWhitelisted(
        def,
        contextHost ?? "",
        browserUse.devtoolsWhitelist ?? [],
      );
      const memKey = grantKey(sessionId, def, args, contextHost);
      const remembered = !!memKey && h.grants.has(memKey);
      const forcedApproval = requiresPerCallApproval(
        def,
        args,
        sessInfo?.permissionMode,
        sessInfo?.planMode,
      );
      const networkBody =
        def.name === "get_network" &&
        (args.includeBody === true || typeof args.responseFilePath === "string");
      const sensitive = await h.probeActionSensitive(sessionId, def, args);
      if (
        (devtoolsBypass ||
          (!forcedApproval && ((autoMode && !networkBody) || remembered))) &&
        !sensitive
      ) {
        usedDevtoolsBypass = devtoolsBypass;
        const usedHostScopedBypass =
          devtoolsBypass || ((!autoMode || networkBody) && remembered);
        if (def.name === "get_network" && usedHostScopedBypass && !isYoloMode) {
          execution.networkOriginFilter = {
            expectedOrigin: inspectSnap?.origin ?? "",
            ...(devtoolsBypass ? { whitelist: browserUse.devtoolsWhitelist ?? [] } : {}),
          };
        }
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
        if (def.name === "mock_route" || (sensitive && (def.name === "fill" || def.name === "fill_form"))) {
          const probe = await h.resolveProbePage(sessionId, def.name, args);
          retryTarget = probe ? await captureRetryTarget(probe) : undefined;
        }
        const approval = await h.requestApproval(
          sessionId,
          def,
          args,
          gate.reason,
          memKey,
        );
        if (!approval.approved) {
          const denied = h.deniedByApproval(
            summary,
            networkBody
              ? L(
                  "读取网络响应体受权限闸保护；可改用 includeBody=false 读取请求头/状态码，或在内置浏览器设置中将该域名加入 devtoolsWhitelist / 手动批准审批卡",
                  "Reading network response bodies is guarded by permission policy; use includeBody=false for headers/status codes, add the domain to devtoolsWhitelist in Built-in Browser settings, or approve the prompt",
                )
              : undefined,
            {
              action: networkBody ? "readResponseBody" : def.name,
              denialReason: approval.denialReason,
              policyReason: gate.reason,
            },
          );
          error = denied.error;
          return denied.result;
        }
        sensitiveApproved = sensitive;
      }
    } else if (def.tier === "write" && autoMode) {
      if (await h.probeActionSensitive(sessionId, def, args)) {
        const probe = await h.resolveProbePage(sessionId, def.name, args);
        retryTarget = probe ? await captureRetryTarget(probe) : undefined;
        const approval = await h.requestApproval(
          sessionId,
          def,
          args,
          L("敏感字段（password/支付）必须逐次审批", "Sensitive fields (password/payment) require per-call approval"),
          grantKey(sessionId, def, args),
        );
        if (!approval.approved) {
          const denied = h.deniedByApproval(summary, undefined, {
            action: "fillSensitiveField",
            denialReason: approval.denialReason,
            policyReason: L("敏感字段（password/支付）必须逐次审批", "Sensitive fields (password/payment) require per-call approval"),
          });
          error = denied.error;
          return denied.result;
        }
        sensitiveApproved = true;
      }
    }

    let sensitiveRetried = false;
    const retryPageCurrent = async (page: Page): Promise<boolean> => {
      const expectedUrl = retryTarget?.url ?? Reflect.get(page, Symbol.for("cs_probe_url"));
      if (
        isSessionStale() ||
        isCallAborted() ||
        page.isClosed() ||
        expectedUrl === undefined ||
        page.url() !== expectedUrl
      ) {
        return false;
      }
      const targetIdentity = retryTarget?.builtinTarget;
      if (targetIdentity && h.inspectContextSnapshot) {
        const liveSnap = await h
          .inspectContextSnapshot(sessionId, def.name, args)
          .catch(() => undefined);
        return sameBuiltinTargetIdentity(liveSnap?.builtinTarget, targetIdentity);
      }
      const bound = h.pages.get(sessionId)?.page;
      return bound === page || (bound === undefined && def.name === "mock_route");
    };

    while (true) {
      h.sessionGate.assertWriteAllowed(sessionId, def.name);
      try {
        const result = await h.sessionGate.withLock(
          sessionId,
          async () => {
            if (isSessionStale()) return staleSessionResult();
            if (isCallAborted()) return textResult(callCancelledText(), true);
            if (retryTarget && !(await retryPageCurrent(retryTarget.page)))
              return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name), true));
            if (def.tier === "inspect" && inspectSnap) {
              const liveSnap = h.inspectContextSnapshot
                ? await h.inspectContextSnapshot(sessionId, def.name, args)
                : undefined;
              if (inspectSnap.page) {
                const bound =
                  def.name === "code_coverage" && args.action === "stop"
                    ? (h.pages.get(sessionId)?.coverage?.page ?? h.pages.get(sessionId)?.page)
                    : h.pages.get(sessionId)?.page;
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
                  return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name), true));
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
                  return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name), true));
                }
              } else if (!inspectSnap.hadPage && liveSnap?.hadPage) {
                if (
                  /^https?:/.test(liveSnap.origin) ||
                  (inspectSnap.expectCreateAgent && liveSnap.builtinTarget?.owner === "user")
                ) {
                  return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name), true));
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
                  )
                ) {
                  return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name), true));
                }
                if (execution.networkOriginFilter) {
                  execution.networkOriginFilter = {
                    ...execution.networkOriginFilter,
                    whitelist: currentWhitelist,
                  };
                }
              }
            }
            h.sessionGate.assertWriteAllowed(sessionId, def.name);
            if (sessionId) h.setFocusSessionId(sessionId);
            if (pendingInlineUpload && !uploadRealPath) {
              const staged = stageInlineUpload(
                sessionId,
                pendingInlineUpload.contentBase64,
                pendingInlineUpload.fileName,
              );
              if (!staged.ok) {
                log.warn("browser", "inline upload staging denied", {
                  sessionId,
                  base64Chars: pendingInlineUpload.contentBase64.length,
                });
                return textResult(staged.error, true);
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
              if (!loaded.ok) return textResult(loaded.error, true);
              scriptOverride =
                pendingScriptRead.kind === "init"
                  ? { initScript: loaded.text }
                  : { script: loaded.text };
            }
            const runArgs = scriptOverride ? { ...args, ...scriptOverride } : args;
            const invokeRun = (): Promise<PageToolResult> =>
              h.run(
                sessionId,
                def,
                runArgs,
                uploadRealPath,
                sensitiveApproved,
                sessionEpoch,
                abortCtl.signal,
                execution,
                retryTarget?.page ?? inspectSnap?.page,
              );
            const sessionRef = h.pages.get(sessionId);
            const targetPage =
              def.name === "handle_dialog"
                ? (sessionRef?.pendingDialog?.page ?? sessionRef?.page)
                : def.name === "code_coverage" && args.action === "stop"
                  ? (sessionRef?.coverage?.page ?? sessionRef?.page)
                  : (retryTarget?.page ?? inspectSnap?.page ?? sessionRef?.page);
            if (targetPage && isNonScopeWriteTool(def, args)) {
              return h.sessionGate.withManagedBarrier(sessionId, targetPage, (barrier) => {
                execution.barrier = barrier;
                barrier.markDispatched();
                return invokeRun();
              });
            }
            return invokeRun();
          },
          abortCtl.signal,
          execution,
        );
        const actionOutcome = execution.outcome;
        const resultPage = h.pages.get(sessionId)?.page ?? retryTarget?.page ?? inspectSnap?.page;
        const receiptDecision = resolveActionReceiptDecision({
          result,
          pageClosed: Boolean(actionOutcome?.pageClosed),
          dialogOpen: Boolean(actionOutcome?.dialogOpen),
          abortSource: actionOutcome?.abortSource,
          writeDispatched: Boolean(actionOutcome?.dispatched || execution.barrier?.isDispatched),
          settled: execution.actionSettled !== false && (!execution.barrier || execution.barrier.isSettled),
          succeeded: !result.isError,
          timedOut: Boolean(actionOutcome?.timedOut),
          builtinHost: isBuiltinHost(h.host),
          pageId: resultPage ? h.ledger.idOf(resultPage) : undefined,
          action: def.name,
        });
        if (receiptDecision.kind === "outcome-unknown") {
          cleanupPendingStagedUpload();
          error = receiptDecision.error;
          return receiptDecision.result;
        }
        ok = receiptDecision.ok;
        if (!ok) {
          cleanupPendingStagedUpload();
          error =
            result.content[0]?.type === "text"
              ? result.content[0].text
              : L("执行失败", "Execution failed");
          return appendEnvironmentToErrorResult(result, resultPage, {
            skip:
              isSessionStale() ||
              isCallAborted() ||
              isOutcomeUnknownResult(result) ||
              Boolean(actionOutcome?.pageClosed) ||
              Boolean(actionOutcome?.dialogOpen) ||
              Boolean(actionOutcome?.abortSource),
            pageId: resultPage ? h.ledger.idOf(resultPage) : undefined,
          });
        } else {
          // 成功路径：DOM.setFileInputFiles 仅登记路径，页面通常在后续 submit 才真正读盘；
          // 统一交 trackStagedUpload 保留至会话清理/clear，绝不在 actionSettled 瞬间早删。
          if (stagedUploadDir) {
            if (h.trackStagedUpload) {
              h.trackStagedUpload(sessionId, stagedUploadDir);
              stagedUploadDir = undefined;
            } else {
              stagedUploadDir = undefined;
            }
          }
          if (def.name === "upload_file" && args.clear === true) {
            if (h.clearStagedUploads) h.clearStagedUploads(sessionId);
            else cleanupSessionUploads(sessionId);
          }
        }
        return receiptDecision.result.isError
          ? receiptDecision.result
          : appendEvidenceDeltaToResult(
              receiptDecision.result,
              execution.evidenceDiff,
              execution.write,
            );
      } catch (err) {
        cleanupPendingStagedUpload();
        if (
          !(err instanceof SensitiveWriteApprovalRequired) ||
          sensitiveApproved ||
          sensitiveRetried
        )
          throw err;
        sensitiveRetried = true;
        if (isSessionStale()) {
          error = staleSessionText();
          return textResult(error, true);
        }
        if (isCallAborted()) {
          error = callCancelledText();
          return textResult(error, true);
        }
        if (!(await retryPageCurrent(err.page))) {
          error = L("敏感审批前页面已变化，未执行写入；请重新核对后再试", "Page changed before sensitive approval; write skipped. Please re-verify and retry");
          return textResult(error, true);
        }
        const approval = await h.requestApproval(
          sessionId,
          def,
          args,
          L("敏感字段（password/支付）必须逐次审批", "Sensitive fields (password/payment) require per-call approval"),
          grantKey(sessionId, def, args),
        );
        if (!approval.approved) {
          const denied = h.deniedByApproval(summary, undefined, {
            action: "fillSensitiveField",
            denialReason: approval.denialReason,
            policyReason: L("敏感字段（password/支付）必须逐次审批", "Sensitive fields (password/payment) require per-call approval"),
          });
          error = denied.error;
          return denied.result;
        }
        if (!(await retryPageCurrent(err.page))) {
          error = isSessionStale()
            ? staleSessionText()
            : isCallAborted()
              ? callCancelledText()
              : L("敏感审批后页面已变化，未执行写入；请重新核对后再试", "Page changed after sensitive approval; write skipped. Please re-verify and retry");
          return textResult(error, true);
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
      uploadPathChars: uploadExecFailed
        ? String(args.path).length
        : undefined,
      suffix: (scope) =>
        actionOutcomeSuffix(scope.outcome, isBuiltinHost(h.host), (p) => h.ledger.idOf(p)),
      builtinHost: isBuiltinHost(h.host),
    });
    error = receipt.error;
    if (receipt.ok) ok = true;
    const failedScope = err && typeof err === "object" ? h.failedScopes.get(err as object) : undefined;
    const errPage = failedScope?.activePage ?? h.pages.get(sessionId)?.page;
    const errPageId = errPage ? h.ledger.idOf(errPage) : undefined;
    const dispatchedUnsettled =
      Boolean(
        execution.barrier &&
        !execution.barrier.isSettled &&
        (execution.barrier.isDispatched ||
          execution.actionScope?.outcome.dispatched ||
          failedScope?.outcome.dispatched),
      );
    const abortedCatch = isSessionStale() || isCallAborted() || Boolean(failedScope?.outcome.abortSource);
    const skipEnvProbe =
      isWriteBarrierBlockedError(err) ||
      isSessionStale() ||
      isCallAborted() ||
      Boolean(failedScope?.outcome.pageClosed) ||
      Boolean(failedScope?.outcome.dialogOpen) ||
      Boolean(failedScope?.outcome.abortSource);
    const result = failedScope?.outcome.pageClosed || (dispatchedUnsettled && abortedCatch)
      ? buildOutcomeUnknownResult({
          reason: receipt.text,
          action: def.name,
          pageId: errPageId,
        })
      : textResult(receipt.text, receipt.isError);
    return appendEnvironmentToErrorResult(
      result,
      errPage,
      { skip: skipEnvProbe, pageId: errPageId },
    );
  } finally {
    cleanupPendingStagedUpload();
    sessionAbortCtl.signal.removeEventListener("abort", onSessionAbort);
    externalSignal?.removeEventListener("abort", onCallAbort);
    h.sessionGate.finishPhase(execution);
    h.sessionGate.untrackAbort(sessionId, sessionAbortCtl);

    if (inFlightToken !== undefined)
      h.endInFlightAction?.(sessionId, inFlightToken);
    if (actingGeneration !== undefined)
      h.endActing(sessionId, actingGeneration);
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
    );
  }
}
