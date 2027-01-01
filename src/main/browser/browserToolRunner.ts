/**
 * browserToolRunner —— BrowserService.run 的核心工具分发实现（页面导航 /
 * DOM 交互 / 截图 / 脚本求值 / 采集与 Mock 路由）。
 */

import type { CDPSession, Page } from "playwright-core";

import type { AgentCertificateError, AgentCertificateTrustResult, AgentTabIdentity } from "../util/certificateTrust";
import { httpsOriginOf } from "../util/certificateTrust";
import {
  appendCertTrustScopeNote,
  buildCertTrustFailureResult,
  certRetryHintText,
  type CertTrustScope,
} from "./certApproval";
import { L, mainLang } from "../i18n";
import type { SecretContextRegistry } from "../infra/secretContextRegistry";
import { withTimeout } from "../util/async";
import {
  isCollectorTaintInterrupted,
  resolvePageSecretContextId,
  type PreparedSecretFill,
} from "./browserSecretTaintGuard";
import { approvalPageChangedText } from "./approvalText";
export { approvalPageChangedText };
import type { SavePathDeps } from "./artifactBroker";
import { buildOutcomeUnknownIfAny } from "./actionReceipt";
import {
  actionConfirmationText,
  actionOutcomeSuffix,
  type ActionKind,
  type ActionScope,
} from "./actionScope";
import { checkPageIdGuard, formatPageTargetTag, sanitizeTargetUrl } from "./actionTargetEcho";
import { isIncludeSnapshotRequested } from "./actionDeltaHeader";
import type { BrowserScreencast } from "./browserScreencast";
import { SnapshotTargetStaleError, type ClickUidOptions } from "./browserDomTools";
import { extractFillOptions, type FillOptions } from "./fillTrusted";
import { sameBuiltinTargetIdentity } from "./builtinTargetPlan";
import { runGetCssStylesTool } from "./cssStylesTool";
import { buildDomProbeScript, redactDomProbeResult } from "./domProbe";
import { settleDomQuiet } from "./domQuiet";
import { runEmulateTool } from "./emulateTool";
import {
  evaluateInFrame,
  evaluateWithArgs,
  extractContentInFrames,
  fillInFrames,
  getExtractContentFrameHint,
  resolveTargetFrameForEval,
  waitForSelectorInFrames,
  waitForTextInFrames,
  withNavEnhancements,
} from "./frameTools";
import { runInitScriptCrudAction } from "./initScriptManager";
import { runSpaSoftNavigation } from "./spaRouteNav";
import { runClickAtTool } from "./hitTestProbe";
import { runHoverAction } from "./hoverAction";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import {
  runClickTool,
  runDragTool,
  runHandleDialogToolOutcome,
  runPressKeyTool,
  runUploadFileTool,
  type InputToolsHost,
} from "./inputTools";
import { errorEnvelopeResult } from "./errorEnvelope";
import {
  evaluatePendingDialogGuard,
  extractInlineDialogOpts,
  resolvePreexistingPendingDialog,
} from "./toolResponse";
import { createMockBodyPathReader, runMockToolOutcome } from "./mockTools";
import {
  degradedNavErrorResult,
  historyNavResolvingLostLifecycle,
  isAllowedNavUrl,
  nextNavInitMarker,
  parseNavWaitUntil,
  runNavOrReloadAction,
  verifyPostNavigationState,
} from "./navProbe";
import { formatNetworkQuietNotice, type NetworkQuietResult } from "./networkQuietWait";
import { formatSnapshotTargetErrorJson } from "./snapshotSelector";
import { withNavCoverageMigration } from "./coverageMigration";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import type { PageLedger } from "./pageIdentity";
import { markSkipErrorEnvProbe, probePageEnvironment } from "./pageEnvironment";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import { clearSnapshotBoxes, clearSnapshotCaches, getPinnedPageViewport, setPinnedPageViewport } from "./pageRuntime";
import {
  buildMockToolTargetOpts,
  isExpectedPageDrifted,
  resolveRunnerDialogTarget,
  resolveRunnerPageSessionOrMismatch,
} from "./pageTargetRouter";
import type { PageExecutionGuard } from "./pageTools";
import type { SaveTargetLike } from "../infra/approvalGate";
import { payloadDirOf, type createPayloadSpiller } from "./payloadSpill";
import { truncate } from "@shared/text";
import { BUDGET } from "./budget";
import type { BrowserToolDef } from "./toolDefs";
import { effectiveTier } from "./toolSpec";
import { SensitiveWriteApprovalRequired, sensitiveWriteBlocked } from "./probePage";
import type { CapturedImageResult, ScreenshotCaptureOptions } from "./screenshot";
import { runTakeScreenshotTool } from "./screenshotTool";
import {
  deliverEvalResultText,
  runScrollPageTool,
  waitForLateEvalNavigation,
} from "./scrollPageTool";
import { runGetIssuesTool, runMemorySnapshotTool } from "./diagnosticsTool";
import { runCodeCoverageTool } from "./coverageTool";
import {
  runPerformanceAnalyzeInsight,
  runPerformanceStartTrace,
  runPerformanceStopTrace,
} from "./performanceTool";
import { runScreencastStart, runScreencastStop, type SavePathAdmitter } from "./screencastTool";
import { runVisualCompareTool, type VisualCompareHost } from "./visualCompareTool";
import type { ExecutionContext, SessionGate } from "./sessionGate";
import { searchSnapshot } from "./snapshot";
import { clampChars, clampWaitMs, originKeyOfUrl } from "./snapshotWire";
import {
  appendEvalSourceUrl,
  buildEvalTimeoutResult,
  buildUserEvalExpression,
  classifyStructuredEvalError,
  stringifyEvalResult,
  unwrapUnserializableEvalResult,
} from "./pageEval";
import {
  normalizeToolRunOutcome,
  staleSessionResult,
  staleSessionText,
  textResult,
  type PageToolResult,
  type ToolRunOutcome,
} from "./toolResult";

export const TOOL_TIMEOUT_MS = 30_000;

function safeErrMsg(err: unknown): string {
  return maskSensitiveInlineText(redactTextUrls(err instanceof Error ? err.message : String(err), "full"));
}

async function appendCertificateEvidence(
  h: BrowserToolRunHost,
  sessionId: string,
  result: PageToolResult,
  origin: string,
  identity: AgentTabIdentity | undefined,
): Promise<PageToolResult> {
  if (!origin || !identity || !result.isError || !h.certificateError) return result;
  const first = result.content.findIndex((item) => item.type === "text");
  if (first < 0) return result;
  const item = result.content[first]!;
  if (item.type !== "text") return result;
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(item.text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    payload = parsed as Record<string, unknown>;
  } catch {
    return result;
  }
  if (payload.errorCode !== "DEGRADED_PAGE") return result;
  const certificate = await h.certificateError(sessionId, origin, identity);
  if (!certificate) return result;
  const safeCertificate = {
    origin: certificate.origin,
    host: certificate.host,
    fingerprint: certificate.fingerprint,
    error: maskSensitiveInlineText(redactTextUrls(certificate.error, "full")),
    retryUrl: redactUrlForTool(certificate.retryUrl),
  };
  const hint = certRetryHintText("navigate_page");
  return {
    ...result,
    content: result.content.map((entry, index) =>
      index === first && entry.type === "text"
        ? { ...entry, text: JSON.stringify({ ...payload, certificate: safeCertificate, trustCertificateHint: hint }) }
        : entry,
    ),
  };
}

export interface InlineDialogOptions {
  action: "accept" | "dismiss";
  promptText?: string;
}

export interface BrowserToolRunHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, SessionBucket>;
  readonly ledger: PageLedger;
  readonly sessionGate: SessionGate;
  readonly screencasts: Map<string, BrowserScreencast>;
  readonly secretRegistry?: SecretContextRegistry;
  readonly payloadSpill: ReturnType<typeof createPayloadSpiller>;
  readonly uploadExecErrors: WeakSet<object>;
  refFor: (sessionId: string) => SessionBucket;
  pageGuard: (
    sessionId: string,
    epoch: number | undefined,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ) => PageExecutionGuard;
  runListPages: (sessionId: string, args?: Record<string, unknown>) => Promise<PageToolResult>;
  runGetCapabilities: (sessionId: string) => PageToolResult;
  runDownloads: (
    sessionId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    originTabKey?: string,
  ) => Promise<PageToolResult>;
  runSelectPage: (
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  runShowPage: (
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  runClosePage: (
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  runNewPageScoped: (
    sessionId: string,
    args: Record<string, unknown>,
    execution: ExecutionContext,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  sessionPage: (
    sessionId: string,
    ref: SessionBucket,
    intent?: { toolName?: string; args?: Record<string, unknown> },
  ) => Promise<Page>;
  snapshotResilient: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<string>;
  beginActionScope: (
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
    allowPopups?: boolean,
    pageLifecycle?: boolean,
    dialogOpts?: InlineDialogOptions,
  ) => ActionScope;
  scoped: <T>(
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ) => Promise<T>;
  clickByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
    opts?: ClickUidOptions,
  ) => Promise<string | undefined>;
  fillByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
    value: string,
    opts?: FillOptions,
  ) => Promise<string | undefined>;
  fillBySelector: (
    page: Page,
    selector: string,
    value: string,
    opts?: FillOptions,
  ) => Promise<string | undefined>;
  isBackgroundAgentPage: (sessionId: string, ref: SessionBucket | PageRuntimeSession, page: Page) => boolean;
  applyBuiltinBackgroundViewport: (sessionId: string, ref: SessionBucket | PageRuntimeSession, page: Page) => void;
  awaitBuiltinFocusEmulation?: (sessionId: string, ref: SessionBucket | PageRuntimeSession, page: Page) => Promise<void>;
  setPageViewport: (
    sessionId: string,
    ref: SessionBucket | PageRuntimeSession,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ) => Promise<void>;
  clearViewportOverride?: (sessionId: string, ref: SessionBucket | PageRuntimeSession, page: Page) => boolean | void | Promise<boolean | void>;
  maybeAppendSnapshot: (
    ref: PageRuntimeSession,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ) => Promise<string>;
  refreshPageInfo: (ref: PageRuntimeSession, page: Page) => Promise<void>;
  advanceDocumentSeq?: (sessionId: string, ref: SessionBucket, page: Page, phase?: "begin" | "commit" | "abort") => void;
  pointerCoords: (ref: PageRuntimeSession, args: Record<string, unknown>) => { x: number; y: number };
  rectByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  captureJpeg: (
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<string | undefined>;
  captureImage: (
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<CapturedImageResult>;
  cdpSession: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  certificateError?: (
    sessionId: string,
    origin: string,
    identity: AgentTabIdentity,
  ) => AgentCertificateError | undefined | Promise<AgentCertificateError | undefined>;
  invalidateBuiltinTab?: (sessionId: string, tabId: string) => boolean | void;
  isCertificateTrusted?: (
    sessionId: string,
    origin: string,
    fingerprint: string,
    identity?: AgentTabIdentity,
  ) => boolean | Promise<boolean>;
  trustCertificate?: (
    sessionId: string,
    origin: string,
    fingerprint: string,
    identity: AgentTabIdentity,
    opts?: { sessionScope?: boolean },
  ) => AgentCertificateTrustResult | Promise<AgentCertificateTrustResult>;
  isCurrentPage: (ref: PageRuntimeSession, page: Page) => boolean;
  awaitDialogSettle?: (
    sessionId: string,
    opts?: { page?: Page; pageId?: string; owningBarrierId?: string },
  ) => Promise<void>;
  runConsoleErrors: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runNetworkErrors: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runClearConsole: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runGetConsole: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
    opts?: {
      assertContext?: () => string | undefined;
      expectedOrigin?: string;
      signal?: AbortSignal;
      approvedResponseFilePath?: string;
    },
  ) => Promise<PageToolResult>;
  runGetNetwork: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
    opts?: {
      assertContext?: () => string | undefined;
      expectedOrigin?: string;
      originFilter?: { expectedOrigin: string; whitelist?: readonly string[] };
      signal?: AbortSignal;
      approvedResponseFilePath?: string;
      saveTarget?: SaveTargetLike;
      admitDeps?: SavePathDeps;
      isolatedRoot?: string;
    },
  ) => Promise<PageToolResult>;
  runGetStorage: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
    opts?: { expectedOrigin?: string; signal?: AbortSignal },
  ) => Promise<PageToolResult>;
  runAuditPage: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runVerifyPage: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  recentConsoleSummary?: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    limit?: number,
  ) => Promise<ReadonlyArray<{ level: string; text: string; ts: number }> | undefined>;
  runSecretFill?: (
    sessionId: string,
    prepared: PreparedSecretFill,
    ps: PageRuntimeSession,
    args: Record<string, unknown>,
    pageId?: string,
  ) => Promise<PageToolResult>;
  admitSavePath?: (
    sessionId: string,
    candidatePath: string,
    allowDirectory?: boolean,
    requireDirectory?: boolean,
  ) => ReturnType<SavePathAdmitter>;
  visualCodec?: Pick<VisualCompareHost, "decodeImage" | "encodePng"> & {
    resizeImage?: (
      buffer: Buffer,
      opts: { width: number; height: number; format: "png" | "jpeg"; quality?: number },
    ) => { buffer: Buffer; width: number; height: number; origWidth: number; origHeight: number };
  };
}

function sessionSpill(
  h: BrowserToolRunHost,
  sessionId: string,
): (tool: string, text: string) => Promise<string> {
  return async (tool, text) =>
    (await h.payloadSpill.spillPayloadResult(
      sessionId,
      tool,
      text,
      BUDGET.payloadHeadMaxChars,
    )) ?? text;
}

async function annotateRecordingAndRemote(
  h: BrowserToolRunHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  toolName: string,
  args: Record<string, unknown>,
  phase?: "committed",
): Promise<void> {
  const ctxId = resolvePageSecretContextId(ref.bucket, page, resolvePageDriver(h.host), sessionId);
  if (ctxId && h.secretRegistry?.isContextTainted(ctxId)) return;
  const sc = h.screencasts.get(sessionId);
  const rc = ref.recording?.cast;
  await Promise.all(
    phase !== undefined
      ? [sc?.annotate(page, toolName, args, phase), rc?.annotate(page, toolName, args, phase)]
      : [sc?.annotate(page, toolName, args), rc?.annotate(page, toolName, args)],
  );
}

async function runCollectorStopGuarded(
  h: BrowserToolRunHost,
  sessionId: string,
  ps: PageRuntimeSession | undefined,
  fn: () => Promise<PageToolResult>,
): Promise<PageToolResult> {
  const ctxId = ps
    ? resolvePageSecretContextId(ps.bucket, ps.page, resolvePageDriver(h.host), sessionId)
    : undefined;
  const genBefore = h.secretRegistry?.taintedGeneration() ?? 0;
  if (isCollectorTaintInterrupted(h.secretRegistry, ctxId, genBefore)) {
    return textResult(JSON.stringify({ ok: false, errorCode: "TAINTED_CONTEXT_BLOCKED" }), true);
  }
  const res = await fn();
  if (isCollectorTaintInterrupted(h.secretRegistry, ctxId, genBefore)) {
    return textResult(JSON.stringify({ ok: false, errorCode: "TAINTED_CONTEXT_BLOCKED" }), true);
  }
  return res;
}

async function hideRecordingAndRemoteOverlays(
  h: BrowserToolRunHost,
  sessionId: string,
  ref: PageRuntimeSession,
): Promise<void> {
  await Promise.all([
    h.screencasts.get(sessionId)?.hideOverlay(),
    ref.recording?.cast.hideOverlay(),
  ]);
}

/** 在会话/页级调度锁内分发并执行单个 browser 工具动作，保证代次/桶/敏感复核不旁路。 */
async function runBrowserToolBodyDispatch(
  h: BrowserToolRunHost,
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
): Promise<ToolRunOutcome | PageToolResult> {
  execution.actionScope = undefined;
  execution.actionSettled = false;
  execution.outcome = undefined;
  const stale = (): boolean =>
    signal?.aborted === true ||
    (sessionEpoch !== undefined && h.sessionGate.epochOf(sessionId) !== sessionEpoch);
  if (stale()) return staleSessionResult();
  const canonicalPageId = execution.explicitTarget?.pageId ?? h.pages.get(sessionId)?.selectedPageId;
  h.sessionGate.assertWriteAllowed(sessionId, def.name, args, canonicalPageId);

  const guard = h.pageGuard(sessionId, sessionEpoch, signal, execution);
  if (def.name === "list_pages") return h.runListPages(sessionId, args);
  if (def.name === "select_page")
    return h.runSelectPage(sessionId, args, guard);
  if (def.name === "show_page")
    return h.runShowPage(sessionId, args, guard);
  if (def.name === "close_page")
    return h.runClosePage(sessionId, args, guard);
  if (def.name === "new_page")
    return h.runNewPageScoped(sessionId, args, execution, guard);
  if (def.name === "get_capabilities") return h.runGetCapabilities(sessionId);
  if (def.name === "downloads" && args.action !== "read")
    return h.runDownloads(sessionId, args, signal, execution.explicitDownloadOriginTabKey);

  const tier = effectiveTier(def, args);
  const ref = h.refFor(sessionId);
  const inspectGuardError = (targetPage: Page | undefined): string | undefined => {
    if (stale() || h.pages.get(sessionId) !== ref) {
      return staleSessionText();
    }
    if (!targetPage || targetPage.isClosed()) {
      return approvalPageChangedText(def.name, args);
    }
    if (isExpectedPageDrifted(h.pages, sessionId, targetPage, expectedPage, execution)) {
      return approvalPageChangedText(def.name, args);
    }
    if (
      tier === "inspect" &&
      execution.expectedInspectOrigin !== undefined &&
      originKeyOfUrl(targetPage.url()) !== execution.expectedInspectOrigin
    ) {
      return approvalPageChangedText(def.name, args);
    }
    return undefined;
  };
  const driver = resolvePageDriver(h.host);
  const outcomeSuffix = (scope: ActionScope, opts?: { skipNav?: boolean }): string =>
    actionOutcomeSuffix(scope.outcome, driver.isBuiltin, (p) => h.ledger.idOf(p), opts);
  const inputHost: InputToolsHost = {
    beginActionScope: (sid, r, p, k, snap) => h.beginActionScope(sid, r, p, k, snap),
    scoped: (sid, r, s, ex, act, opts) => h.scoped(sid, r, s, ex, act, opts),
    outcomeSuffix: (s) => outcomeSuffix(s),
    maybeAppendSnapshot: (r, p, base, a) => h.maybeAppendSnapshot(r, p, base, a),
    rectByUid: (r, p, uid) => h.rectByUid(r, p, uid),
    pointerCoords: (r, a) => h.pointerCoords(r, a),
    clickByUid: (r, p, uid, opts) => h.clickByUid(r, p, uid, opts),
    cdpSession: (r, p) => h.cdpSession(r, p),
    uploadExecErrors: h.uploadExecErrors,
    awaitDialogSettle: (sid, opts) => h.awaitDialogSettle?.(sid, opts) ?? Promise.resolve(),
    refreshPageInfo: (r, p) => h.refreshPageInfo(r, p),
    pageIdOf: (p) => h.ledger.idOf(p),
    getPageTitle: (r) => r.pageTitle,
  };

  if (def.name === "handle_dialog") {
    const resolved = resolveRunnerDialogTarget(ref, h.ledger, execution);
    if (resolved.kind === "ambiguous") return resolved.result;
    const { page: dialogTargetPage, ps: dialogPs, entry: dialogRegEntry } = resolved;
    const dialogMismatch = await checkPageIdGuard(
      args.pageId,
      dialogTargetPage,
      dialogTargetPage ? h.ledger.idOf(dialogTargetPage) : undefined,
      dialogPs?.pageTitle,
    );
    if (dialogMismatch) return textResult(dialogMismatch, true);
    return runHandleDialogToolOutcome(inputHost, sessionId, dialogPs, args, {
      isCurrent: () => !stale() && h.pages.get(sessionId) === ref,
      dialogEpoch: dialogRegEntry?.dialogEpoch,
      owningBarrierId: dialogRegEntry?.owningBarrierId,
      runOnPage: (pid, fn) => h.sessionGate.runOnPage(sessionId, () => pid, fn, signal, execution),
    });
  }
  if (def.name === "set_mock_enabled" || def.name === "clear_mocks") {
    const mockTargetPage = execution.explicitTarget?.page ?? ref.activePage();
    return runMockToolOutcome(
      sessionId,
      ref,
      mockTargetPage,
      def.name,
      args,
      () => !stale() && h.pages.get(sessionId) === ref,
      undefined,
      { ...buildMockToolTargetOpts(execution, h.ledger, mockTargetPage), signal },
    );
  }
  if (def.name === "performance_analyze_insight") {
    const target = resolveRunnerPageSessionOrMismatch(ref, h.ledger, execution, (s) => Boolean(s.lastPerfReport));
    if ("mismatchError" in target) return target.mismatchError;
    const res = runPerformanceAnalyzeInsight(target.ps, args);
    const first = res.content[0];
    if (!res.isError && first?.type === "text") {
      return textResult(await sessionSpill(h, sessionId)("performance_analyze_insight", first.text));
    }
    return res;
  }
  if (def.name === "screencast_stop") {
    const target = resolveRunnerPageSessionOrMismatch(ref, h.ledger, execution, (s) => Boolean(s.recording));
    if ("mismatchError" in target) return target.mismatchError;
    const admitFinalSave: SavePathAdmitter | undefined = h.admitSavePath
      ? (candidate, allowDir, requireDir) => h.admitSavePath!(sessionId, candidate, allowDir, requireDir)
      : undefined;
    return runCollectorStopGuarded(h, sessionId, target.ps, () =>
      runScreencastStop(
        sessionId,
        target.ps,
        args,
        uploadRealPath,
        payloadDirOf(sessionId),
        admitFinalSave,
        saveTarget,
        execution.saveAdmitDeps,
        execution.saveIsolatedRoot,
      ),
    );
  }
  if (def.name === "performance_stop_trace") {
    const target = resolveRunnerPageSessionOrMismatch(ref, h.ledger, execution, (s) => Boolean(s.perfTrace));
    if ("mismatchError" in target) return target.mismatchError;
    return runCollectorStopGuarded(h, sessionId, target.ps, () =>
      runPerformanceStopTrace(
        sessionId,
        target.ps,
        args,
        uploadRealPath,
        payloadDirOf(sessionId),
        sessionSpill(h, sessionId),
        saveTarget,
        execution.saveAdmitDeps,
        execution.saveIsolatedRoot,
        signal,
      ),
    );
  }
  if (def.name === "code_coverage" && args.action === "stop") {
    const target = resolveRunnerPageSessionOrMismatch(ref, h.ledger, execution, (s) =>
      Boolean(s.coverage || s.lastCoverageLost),
    );
    if ("mismatchError" in target) return target.mismatchError;
    const covPs = target.ps;
    const covPage = (covPs?.coverage?.page ?? covPs?.page ?? ref.activePage()) as Page | undefined;
    const covMismatch = await checkPageIdGuard(
      args.pageId,
      covPage,
      covPage ? h.ledger.idOf(covPage) : undefined,
      covPs?.pageTitle,
    );
    if (covMismatch) return textResult(covMismatch, true);
    if (
      isExpectedPageDrifted(h.pages, sessionId, covPage, expectedPage, execution) ||
      (execution.expectedInspectOrigin !== undefined &&
        covPage &&
        originKeyOfUrl(covPage.url()) !== execution.expectedInspectOrigin)
    ) {
      return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name, args), true));
    }
    if (covPage && execution.expectedInspectOrigin === undefined) {
      execution.expectedInspectOrigin = originKeyOfUrl(covPage.url());
    }
    return runCodeCoverageTool(
      {
        cdpSession: (r, p) => h.cdpSession(r, p),
        refreshPageInfo: (r, p) => h.refreshPageInfo(r, p),
        spill: sessionSpill(h, sessionId),
      },
      covPs,
      covPage,
      args,
      TOOL_TIMEOUT_MS,
      signal,
      {
        expectedOrigin: execution.expectedInspectOrigin,
        assertContext: () => inspectGuardError(covPage),
        pageId: covPage ? h.ledger.idOf(covPage) : undefined,
      },
    );
  }
  const dialogOpts: InlineDialogOptions | undefined = extractInlineDialogOpts(def.name, args);
  const preDialogEntry = dialogOpts
    ? execution.explicitTarget
      ? ref.pendingDialogForPage(execution.explicitTarget.page)
      : (ref.pendingDialogForPage(ref.activePage()) ?? ref.livePendingDialogs()[0])
    : undefined;
  if (dialogOpts && preDialogEntry) {
    const pendingPageId = h.ledger.idOf(preDialogEntry.page);
    const reqPageId = typeof args.pageId === "string" ? args.pageId.trim() : "";
    if (!reqPageId || !pendingPageId || pendingPageId === reqPageId) {
      const preDialogErr = await resolvePreexistingPendingDialog(
        ref.ensurePageSession(preDialogEntry.page, pendingPageId),
        preDialogEntry.page,
        dialogOpts,
        () => h.awaitDialogSettle?.(sessionId),
      );
      if (preDialogErr) return preDialogErr;
    }
  }
  const page = execution.explicitTarget
    ? execution.explicitTarget.page
    : await h.sessionPage(sessionId, ref, { toolName: def.name, args });
  if (stale()) return staleSessionResult();
  if (
    (execution.explicitTarget && page.isClosed()) ||
    isExpectedPageDrifted(h.pages, sessionId, page, expectedPage, execution)
  )
    return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name, args), true));
  const ps = ref.ensurePageSession(page, h.ledger.idOf(page));
  const psOf = (p: Page): PageRuntimeSession =>
    p === page ? ps : ref.ensurePageSession(p, h.ledger.idOf(p));
  if (execution.expectedBuiltinTarget) {
    const meta = ref.builtinPageMeta.get(page);
    const liveIdentity = meta
      ? {
          epoch: meta.epoch,
          tabId: meta.tabId,
          targetId: meta.targetId,
          owner: meta.owner,
          url: page.url(),
          origin: originKeyOfUrl(page.url()),
        }
      : undefined;
    if (!sameBuiltinTargetIdentity(liveIdentity, execution.expectedBuiltinTarget)) {
      return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name, args), true));
    }
  }
  if (
    tier === "inspect" &&
    execution.expectedInspectOrigin !== undefined &&
    originKeyOfUrl(page.url()) !== execution.expectedInspectOrigin
  ) {
    return markSkipErrorEnvProbe(textResult(approvalPageChangedText(def.name, args), true));
  }
  if (tier === "inspect" && execution.expectedInspectOrigin === undefined) {
    execution.expectedInspectOrigin = originKeyOfUrl(page.url());
  }
  const pageMismatch = await checkPageIdGuard(args.pageId, page, h.ledger.idOf(page), ps.pageTitle);
  if (pageMismatch) return textResult(pageMismatch, true);
  const targetTagOf = (p: Page): string => formatPageTargetTag(p, h.ledger.idOf(p), psOf(p).pageTitle);
  h.applyBuiltinBackgroundViewport(sessionId, ref, page);
  if (tier === "write" || def.name === "hover") {
    await h.awaitBuiltinFocusEmulation?.(sessionId, ref, page);
  }

  const dialogBlocked = evaluatePendingDialogGuard(ps, page, def.name, args);
  if (dialogBlocked) return dialogBlocked;

  await annotateRecordingAndRemote(h, sessionId, ps, page, def.name, args);
  const timeout = TOOL_TIMEOUT_MS;
  const postDialogErr = await resolvePreexistingPendingDialog(
    ps,
    page,
    dialogOpts,
    () => h.awaitDialogSettle?.(sessionId),
  );
  if (postDialogErr) return postDialogErr;

  switch (def.name) {
    case "navigate_page":
    case "reload": {
      const isReload = def.name === "reload";
      const waitUntil = parseNavWaitUntil(args.waitUntil);
      const ignoreCache = args.ignoreCache === true;
      const persistInitScript = args.persistInitScript === true;
      const initScript =
        typeof args.initScript === "string" && args.initScript.trim()
          ? args.initScript
          : undefined;
      const pageId = h.ledger.idOf(page);
      const builtinMeta = ref.builtinPageMeta.get(page);
      const pinnedVp = getPinnedPageViewport(ref, page);
      if (!isReload && args.routeMode === "spa") {
        let spaScope: ActionScope | undefined;
        return runSpaSoftNavigation(
          {
            pageId,
            scopedRun: (fn) => {
              spaScope = h.beginActionScope(sessionId, ref, page, "navigate", false, false, true, dialogOpts);
              return h.scoped(sessionId, ref, spaScope, execution, fn, { skipWait: () => true });
            },
            settleDomQuiet,
            refreshPageInfo: () => h.refreshPageInfo(ps, page),
            getPageTitle: () => ps.pageTitle,
            outcomeSuffix: () => (spaScope ? outcomeSuffix(spaScope, { skipNav: true }) : ""),
            clearSnapshotCaches: () => clearSnapshotCaches(ps),
          },
          page,
          String(args.url ?? ""),
        );
      }
      const scope = h.beginActionScope(
        sessionId,
        ref,
        page,
        isReload ? "reload" : "navigate",
        false,
        false,
        true,
        dialogOpts,
      );
      const shouldMigrateCoverage =
        isReload ||
        (typeof args.html === "string" && args.html.trim().length > 0) ||
        isAllowedNavUrl(String(args.url ?? ""));
      const certificateOrigin = isReload ? "" : httpsOriginOf(String(args.url ?? ""));
      const certificateIdentity = builtinMeta ? { epoch: builtinMeta.epoch, tabId: builtinMeta.tabId } : undefined;
      let appliedCertTrustScope: CertTrustScope | undefined;
      if (!isReload && typeof args.certificateFingerprint === "string") {
        const fp = args.certificateFingerprint.trim();
        const alreadyTrusted = Boolean(
          h.isCertificateTrusted &&
            certificateIdentity &&
            (await h.isCertificateTrusted(sessionId, certificateOrigin, fp, certificateIdentity)),
        );
        if (!alreadyTrusted) {
          const wantSessionScope = execution.approvedCertSessionScope === true;
          const trusted = h.trustCertificate && certificateIdentity
            ? await h.trustCertificate(sessionId, certificateOrigin, fp, certificateIdentity, {
                sessionScope: wantSessionScope,
              })
            : { ok: false as const, reason: "not-found" as const };
          if (!trusted.ok) {
            return buildCertTrustFailureResult(certificateOrigin, trusted.reason, false);
          }
          appliedCertTrustScope = trusted.scope ?? (wantSessionScope ? "session" : "tab");
        }
      }
      const result = await withNavCoverageMigration(
        { cdpSession: (r, p) => h.cdpSession(r, p), refreshPageInfo: (r, p) => h.refreshPageInfo(r, p) },
        ps,
        page,
        () => (scope.activePage && !scope.activePage.isClosed() ? scope.activePage : ref.activePage()),
        () =>
          runNavOrReloadAction(
            {
              pageId,
              scopedRun: (fn) => h.scoped(sessionId, ref, scope, execution, fn, { skipWait: () => true }),
              withEnhancements: (marker, action) =>
                withNavEnhancements(
                  (r, p) => h.cdpSession(r, p),
                  ps,
                  page,
                  {
                    ignoreCache,
                    initScript,
                    persistInitScript,
                    ...(marker ? { initMarkerKey: marker.key, initMarkerValue: marker.value } : {}),
                  },
                  action,
                ),
              settleDomQuiet,
              applyBuiltinBackgroundViewport: () => h.applyBuiltinBackgroundViewport(sessionId, ref, page),
              pinnedViewport: pinnedVp,
              setPageViewport: (vp) => h.setPageViewport(sessionId, ref, page, vp),
              refreshPageInfo: () => h.refreshPageInfo(ps, page),
              getPageTitle: () => ps.pageTitle,
              outcomeSuffix: () => outcomeSuffix(scope, { skipNav: true }),
              getCdp: (p) => h.cdpSession(psOf(p), p),
              getDroppedMocks: () => ps.droppedPageMockIds ?? [],
              clearSnapshotCaches: () => clearSnapshotCaches(ps),
              advanceDocumentSeq: (phase) => h.advanceDocumentSeq?.(sessionId, ref, page, phase),
              setSyntheticDocument: (identity) => {
                ps.syntheticDocumentUrl = identity?.documentUrl;
                ps.syntheticDocumentHash = identity?.contentHash;
              },
              ...(isReload && (builtinMeta?.pendingUrl || builtinMeta?.lastValidUrl)
                ? { recoveryUrl: builtinMeta.pendingUrl ?? builtinMeta.lastValidUrl }
                : {}),
            },
            page,
            {
              kind: isReload ? "reload" : "navigate",
              url: isReload ? undefined : String(args.url ?? ""),
              html: !isReload && typeof args.html === "string" && args.html.trim() ? args.html : undefined,
              ignoreCache,
              initScript,
              waitUntil,
              timeoutMs: timeout,
              signal,
            },
          ),
        shouldMigrateCoverage,
      );
      return appendCertTrustScopeNote(
        await appendCertificateEvidence(h, sessionId, result, certificateOrigin, certificateIdentity),
        result.isError ? undefined : appliedCertTrustScope,
      );
    }
    case "snapshot": {
      try {
        return textResult(await h.snapshotResilient(sessionId, ps, page, args));
      } catch (err) {
        if (err instanceof SnapshotTargetStaleError) {
          return textResult(
            formatSnapshotTargetErrorJson({
              requestedUid: err.requestedUid,
              requestedSelector: err.requestedSelector,
              pageId: h.ledger.idOf(page),
              url: redactUrlForTool(typeof page.url === "function" ? page.url() : ""),
              message: err.message,
            }),
            true,
          );
        }
        throw err;
      }
    }
    case "extract_content": {
      const selector =
        typeof args.selector === "string" && args.selector.trim()
          ? args.selector.trim()
          : "";
      const maxChars = clampChars(args.maxChars, BUDGET.extractMaxChars);
      try {
        const rawText = await extractContentInFrames(page, selector);
        if (typeof rawText !== "string")
          return textResult(L("extract_content：未找到目标内容", "extract_content: target content not found"), true);
        const frameHint = getExtractContentFrameHint(page, selector);
        const hintSuffix = frameHint ? `\n\n${frameHint}` : "";
        if (!rawText) {
          return textResult(L("extract_content：目标区域没有可见文本", "extract_content: no visible text in target area") + hintSuffix);
        }
        const spilled = await h.payloadSpill.spillPayloadResult(
          sessionId,
          "extract_content",
          rawText,
          Math.min(maxChars, BUDGET.payloadHeadMaxChars),
          { pageId: h.ledger.idOf(page) },
        );
        if (spilled) return textResult(spilled + hintSuffix);
        return textResult(truncate(rawText, maxChars, mainLang()) + hintSuffix);
      } catch (err) {
        return textResult(
          L(
            `extract_content 失败：${safeErrMsg(err)}`,
            `extract_content failed: ${safeErrMsg(err)}`,
          ),
          true,
        );
      }
    }
    case "find": {
      const query = String(args.query ?? "");
      if (!query) return textResult(L("find 需要 query 参数", "find requires query parameter"), true);
      let searchable = ps.lastSnapshotFullText ?? ps.lastSnapshotText;
      if (!searchable) {
        await h.snapshotResilient(sessionId, ps, page, {});
        searchable = ps.lastSnapshotFullText ?? ps.lastSnapshotText;
      }
      if (!searchable)
        return textResult(JSON.stringify({
          ok: false,
          errorCode: "SNAPSHOT_REQUIRED",
          items: [],
          hint: L("自动快照未产生可搜索内容；请先调用 snapshot 核对页面状态", "Automatic snapshot produced no searchable content; call snapshot to inspect the page first"),
        }), true);
      let found;
      try {
        found = searchSnapshot(searchable, query, {
          regex: args.regex === true,
          maxChars: BUDGET.findResultMaxChars,
        });
      } catch (err) {
        return textResult(
          L(
            `正则非法：${err instanceof Error ? err.message : String(err)}`,
            `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
          ),
          true,
        );
      }
      if (!found.matches) {
        const ceilingHint = ps.lastSnapshotFullTruncated
          ? L(
              "（注意：上次 snapshot 全量索引已达上限截断，目标节点可能超出索引范围；请先收窄范围 snapshot({ target }) 或用 evaluate_script 查询）",
              " (note: the full snapshot index reached its truncation ceiling; matching nodes may exist beyond the index cap — try snapshot({ target }) or evaluate_script)",
            )
          : "";
        return textResult(
          L("最近快照中无匹配行（可先重新 snapshot 再试）", "No matching lines in the latest snapshot (try taking a fresh snapshot)") +
            ceilingHint,
        );
      }
      return textResult(found.text);
    }
    case "click": {
      return runClickTool(
        {
          beginActionScope: (sid, r, p, k, inc) => h.beginActionScope(sid, r, p, k, inc),
          scoped: (sid, r, s, ex, fn) => h.scoped(sid, r, s, ex, fn),
          isBackgroundAgentPage: (sid, r, p) => h.isBackgroundAgentPage(sid, r, p),
          clickByUid: (pSession, p, u, o) => h.clickByUid(pSession, p, u, o),
          outcomeSuffix: (s) => outcomeSuffix(s),
          targetTagOf,
          psOf,
          maybeAppendSnapshot: (pSession, p, b, a) => h.maybeAppendSnapshot(pSession, p, b, a),
        },
        sessionId,
        ref,
        ps,
        page,
        args,
        execution,
        signal,
      );
    }
    case "fill": {
      if (execution.preparedSecretFill && h.runSecretFill) {
        return h.runSecretFill(
          sessionId,
          execution.preparedSecretFill as PreparedSecretFill,
          ps,
          args,
          h.ledger.idOf(page),
        );
      }
      const uid = typeof args.uid === "number" ? args.uid : undefined;
      const selector = String(args.selector ?? "");
      const value = String(args.value ?? "");
      const fillOpts = extractFillOptions(args);
      if (uid === undefined && !selector)
        return textResult(L("fill 需要 uid 或 selector 参数", "fill requires uid or selector parameter"), true);
      const sensitiveBlocked = await sensitiveWriteBlocked(page, def.name, args, sensitiveApproved);
      if (stale()) return staleSessionResult();
      if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
      await annotateRecordingAndRemote(h, sessionId, ps, page, "fill", args, "committed");
      const scope = h.beginActionScope(sessionId, ref, page, "fill", isIncludeSnapshotRequested(args.includeSnapshot));
      const uidErr =
        uid !== undefined
          ? await h.scoped(sessionId, ref, scope, execution, () => h.fillByUid(ps, page, uid, value, fillOpts))
          : await h.scoped(sessionId, ref, scope, execution, () =>
              fillInFrames(page, selector, value, (p, s, v, o) => h.fillBySelector(p, s, v, o), fillOpts),
            );
      if (uidErr) {
        return textResult(uidErr.startsWith("{") ? uidErr : `${uidErr}${outcomeSuffix(scope)}`, true);
      }
      const target = uid !== undefined ? `uid=${uid}` : selector;
      const base = L(
        `已输入 ${target}（${value.length} 字符）`,
        `Filled ${target} (${value.length} chars)`,
      );
      return textResult(
        await h.maybeAppendSnapshot(
          psOf(scope.activePage),
          scope.activePage,
          base + outcomeSuffix(scope) + targetTagOf(scope.activePage),
          args,
        ),
      );
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
      if (!fields.length) return textResult(L("fill_form 需要非空 fields 数组", "fill_form requires a non-empty fields array"), true);
      const sensitiveBlocked = await sensitiveWriteBlocked(page, def.name, args, sensitiveApproved);
      if (stale()) return staleSessionResult();
      if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
      const scope = h.beginActionScope(sessionId, ref, page, "fillForm", isIncludeSnapshotRequested(args.includeSnapshot));
      const { filled, failures, unattempted } = await h.scoped(sessionId, ref, scope, execution, async () => {
        let done = 0;
        let attempted = 0;
        const failed: string[] = [];
        for (const field of fields) {
          if (scope.batchInterrupted) break;
          attempted++;
          const value = String(field?.value ?? "");
          const uid = typeof field?.uid === "number" ? field.uid : undefined;
          const selector = typeof field?.selector === "string" ? field.selector : "";
          const fieldOpts = extractFillOptions(args, field);
          if (uid !== undefined) {
            const err = await h.fillByUid(ps, page, uid, value, fieldOpts);
            if (err) {
              failed.push(err);
              continue;
            }
          } else if (selector) {
            try {
              const err = await fillInFrames(
                page,
                selector,
                value,
                (p, s, v, o) => h.fillBySelector(p, s, v, o),
                fieldOpts,
              );
              if (err) {
                failed.push(err);
                continue;
              }
            } catch (err) {
              failed.push(`${selector}：${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
          } else {
            failed.push(L("字段缺少 uid/selector", "Field missing uid/selector"));
            continue;
          }
          done++;
        }
        return { filled: done, failures: failed, unattempted: fields.length - attempted };
      });
      const base =
        L(
          `已批量填写 ${filled}/${fields.length} 个字段` +
            `（成功 ${filled} 个，失败 ${failures.length} 个，未尝试 ${unattempted} 个）`,
          `Filled ${filled}/${fields.length} fields (${filled} succeeded, ${failures.length} failed, ${unattempted} skipped)`,
        ) +
        (scope.batchInterrupted
          ? scope.interrupted
            ? L(`（被导航中止，剩余 ${unattempted} 个未填）`, ` (interrupted by navigation, ${unattempted} remaining)`)
            : scope.outcome.dialogTypes.length > 0
              ? L(`（被弹窗中止，剩余 ${unattempted} 个未填）`, ` (interrupted by dialog, ${unattempted} remaining)`)
              : L(`（被中断中止，剩余 ${unattempted} 个未填）`, ` (aborted, ${unattempted} remaining)`)
          : "") +
        (failures.length
          ? L(
              `；首个失败：${truncate(failures[0] ?? "", 120, mainLang())}`,
              `; first failure: ${truncate(failures[0] ?? "", 120, mainLang())}`,
            )
          : "") +
        outcomeSuffix(scope) +
        targetTagOf(scope.activePage);
      const unknownBatch = buildOutcomeUnknownIfAny(failures, base, "fill_form", h.ledger.idOf(scope.activePage));
      if (unknownBatch) return unknownBatch;
      return textResult(
        await h.maybeAppendSnapshot(psOf(scope.activePage), scope.activePage, base, args),
        failures.length > 0 || unattempted > 0 || filled === 0,
      );
    }
    case "scroll_page": {
      const scope = h.beginActionScope(sessionId, ref, page, "scroll", isIncludeSnapshotRequested(args.includeSnapshot));
      return runScrollPageTool(
        {
          scoped: (act) => h.scoped(sessionId, ref, scope, execution, act),
          outcomeSuffix: () => outcomeSuffix(scope),
          maybeAppendSnapshot: (base, a) => h.maybeAppendSnapshot(psOf(scope.activePage), scope.activePage, base, a),
          pageId: h.ledger.idOf(page),
          pageTitle: ps.pageTitle,
        },
        page,
        args,
      );
    }
    case "go_back":
    case "go_forward": {
      const isBack = def.name === "go_back";
      const label = isBack ? L("后退", "Back") : L("前进", "Forward");
      const pageId = h.ledger.idOf(page);
      const waitUntil = parseNavWaitUntil(args.waitUntil) ?? "domcontentloaded";
      const initScript =
        typeof args.initScript === "string" && args.initScript.trim()
          ? args.initScript
          : undefined;
      const persistInitScript = args.persistInitScript === true;
      const initMarker = initScript ? nextNavInitMarker() : undefined;
      const pinnedVp = getPinnedPageViewport(ps, page);
      const scope = h.beginActionScope(
        sessionId,
        ref,
        page,
        "history",
        false,
        false,
        true,
        dialogOpts,
      );
      let historyQuietResult: NetworkQuietResult | undefined;
      return withNavCoverageMigration(
        { cdpSession: (r, p) => h.cdpSession(r, p), refreshPageInfo: (r, p) => h.refreshPageInfo(r, p) },
        ps,
        page,
        () => (scope.activePage && !scope.activePage.isClosed() ? scope.activePage : ref.activePage()),
        async () => {
          try {
            await h.scoped(
              sessionId,
              ref,
              scope,
              execution,
              () =>
                withNavEnhancements(
                  (r, p) => h.cdpSession(r, p),
                  ps,
                  page,
                  {
                    initScript,
                    persistInitScript,
                    tagSourceUrl: true,
                    ...(initMarker ? { initMarkerKey: initMarker.key, initMarkerValue: initMarker.value } : {}),
                  },
                  () =>
                    historyNavResolvingLostLifecycle(page, isBack ? "back" : "forward", timeout, waitUntil, {
                      signal,
                      onNetworkQuiet: (r) => {
                        historyQuietResult = r;
                      },
                    }),
                ),
              { skipWait: () => true },
            );
          } catch (err) {
            const isAbort = err instanceof Error && err.name === "AbortError";
            const curUrl = typeof page.url === "function" ? page.url() : "";
            if (!isAbort && curUrl.toLowerCase().startsWith("chrome-error://")) {
              await withTimeout(h.refreshPageInfo(ps, page), 250, "refresh degraded").catch(() => undefined);
              return degradedNavErrorResult(pageId, redactUrlForTool(curUrl));
            }
            const safeErr = safeErrMsg(err);
            return textResult(
              L(
                `${label}失败（可能没有历史）：${safeErr}${outcomeSuffix(scope)}`,
                `${label} failed (history may be empty): ${safeErr}${outcomeSuffix(scope)}`,
              ),
              true,
            );
          }
          h.applyBuiltinBackgroundViewport(sessionId, ref, page);
          if (pinnedVp) {
            await h.setPageViewport(sessionId, ref, page, pinnedVp).catch(() => undefined);
          }
          await h.refreshPageInfo(ps, page);
          clearSnapshotCaches(ps);
          const postNav = await verifyPostNavigationState(page, initMarker?.key, initMarker?.value, { waitUntil });
          const curUrl = postNav.currentUrl;
          if (postNav.degradedPage) {
            return degradedNavErrorResult(pageId, postNav.redactedUrl);
          }
          const pageIdNote = pageId ? ` pageId=${pageId}` : "";
          const markerNote = postNav.initScriptExecuted !== undefined
            ? ` initScriptExecuted=${postNav.initScriptExecuted}`
            : "";
          const safeUrl = redactUrlForTool(curUrl);
          const safeTitle = maskSensitiveInlineText(redactTextUrls(ps.pageTitle ?? "", "full"));
          const quietNote = formatNetworkQuietNotice(historyQuietResult);
          return textResult(
            actionConfirmationText(
              L(
                `已${label}到 ${safeUrl}（${safeTitle}）${pageIdNote}${markerNote}${quietNote}`,
                `Navigated ${isBack ? "back" : "forward"} to ${safeUrl} (${safeTitle})${pageIdNote}${markerNote}${quietNote}`,
              ),
              outcomeSuffix(scope, { skipNav: true }),
              BUDGET.confirmMaxChars,
            ) + targetTagOf(page),
          );
        },
      );
    }
    case "set_viewport": {
      const pageId = h.ledger.idOf(page);
      const builtinMeta = driver.isBuiltin ? ref.builtinPageMeta.get(page) : undefined;
      const appliedTo = builtinMeta ? (builtinMeta.owner === "agent" ? "agent" : "pinned") : "browser";
      const width = Math.max(1, Math.min(4096, Math.round(Number(args.width))));
      const height = Math.max(1, Math.min(4096, Math.round(Number(args.height))));
      const deviceScaleFactor =
        typeof args.deviceScaleFactor === "number" && Number.isFinite(args.deviceScaleFactor)
          ? Math.max(0.25, Math.min(4, args.deviceScaleFactor))
          : undefined;
      const mobile = typeof args.mobile === "boolean" ? args.mobile : undefined;
      const prevVp = getPinnedPageViewport(ref, page);
      const nextVp = {
        width,
        height,
        ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
        ...(mobile !== undefined ? { mobile } : {}),
      };
      try {
        await h.setPageViewport(sessionId, ref, page, nextVp);
        setPinnedPageViewport(ps, page, nextVp);
        clearSnapshotBoxes(ps);
      } catch (err) {
        setPinnedPageViewport(ps, page, prevVp);
        return textResult(
          JSON.stringify({
            errorCode: "ZERO_VIEWPORT",
            ...(pageId ? { pageId } : {}),
            scope: "current-page",
            appliedTo: "none",
            error: safeErrMsg(err),
          }),
          true,
        );
      }
      await settleDomQuiet(page);
      const probed = await probePageEnvironment(page, { pageId });
      const hasProbe = Boolean(
        probed && typeof probed.innerWidth === "number" && typeof probed.innerHeight === "number",
      );
      if (hasProbe && (probed!.innerWidth === 0 || probed!.innerHeight === 0)) {
        setPinnedPageViewport(ps, page, prevVp);
        if (prevVp) {
          await h.setPageViewport(sessionId, ref, page, prevVp).catch(() => undefined);
        } else {
          const clearedOverride = await h.clearViewportOverride?.(sessionId, ref, page);
          if (h.isBackgroundAgentPage(sessionId, ref, page)) {
            h.applyBuiltinBackgroundViewport(sessionId, ref, page);
          } else if (clearedOverride !== true) {
            const cdp = await h.cdpSession(ps, page).catch(() => undefined);
            await cdp?.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
          }
        }
        return textResult(
          JSON.stringify({
            errorCode: "ZERO_VIEWPORT",
            ...(pageId ? { pageId } : {}),
            scope: "current-page",
            appliedTo: "none",
            width,
            height,
            innerWidth: probed!.innerWidth,
            innerHeight: probed!.innerHeight ?? 0,
            error: L(
              "set_viewport 下发后页面 innerWidth/innerHeight 仍为 0（可能正在跨进程导航或宿主未挂载）",
              "Page innerWidth/innerHeight remained 0 after set_viewport (may be mid cross-process navigation or host unmounted)",
            ),
          }),
          true,
        );
      }
      return textResult(
        JSON.stringify({
          ...(pageId ? { pageId } : {}),
          scope: "current-page",
          width,
          height,
          appliedTo,
          ...(builtinMeta
            ? {
                visible:
                  driver.listTabs(sessionId).find((t) => t.tabId === builtinMeta.tabId)?.visible ??
                  builtinMeta.visible ??
                  (builtinMeta.active && driver.viewReady(sessionId)),
              }
            : {}),
          ...(probed
            ? {
                env: {
                  pageVisible: probed.pageVisible,
                  readyState: probed.readyState,
                  innerWidth: probed.innerWidth,
                  innerHeight: probed.innerHeight,
                  devicePixelRatio: probed.devicePixelRatio,
                },
              }
            : {}),
          ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
          ...(mobile !== undefined ? { mobile } : {}),
          ...(hasProbe
            ? {
                innerWidth: probed!.innerWidth,
                innerHeight: probed!.innerHeight,
                devicePixelRatio: probed!.devicePixelRatio,
              }
            : {}),
        }),
      );
    }
    case "wait_for": {
      const timeoutMs = clampWaitMs(args.timeoutMs, TOOL_TIMEOUT_MS);
      const rawState = typeof args.state === "string" ? args.state : "visible";
      const state: "attached" | "visible" | "hidden" | "detached" | "stable" =
        rawState === "attached" ||
        rawState === "visible" ||
        rawState === "hidden" ||
        rawState === "detached" ||
        rawState === "stable"
          ? rawState
          : "visible";
      const startUrl = sanitizeTargetUrl(typeof page.url === "function" ? page.url() : "");
      try {
        if (typeof args.selector === "string" && args.selector) {
          const waited = await waitForSelectorInFrames(
            page,
            args.selector,
            state,
            timeoutMs,
            () => h.applyBuiltinBackgroundViewport(sessionId, ref, page),
          );
          if (!waited.ok) {
            if ("zeroViewport" in waited) {
              if (state === "visible" && waited.attached) {
                return textResult(
                  JSON.stringify({
                    ok: false,
                    state: "attached",
                    degraded: "zero-viewport",
                    attached: true,
                    visible: false,
                    innerWidth: 0,
                    innerHeight: waited.innerHeight,
                    selector: truncate(args.selector, BUDGET.confirmMaxChars, mainLang()),
                    warning: L(
                      "元素已附着，但页面视口为 0，不能据此断言可见；已按 attached 降级等待。请检查虚拟视口或 show_page 后再做视觉结论。",
                      "Element is attached, but page viewport is 0 so visibility cannot be asserted; fell back to state='attached'. Check virtual viewport or show_page before drawing visual conclusions.",
                    ),
                  }),
                  true,
                );
              }
              return textResult(
                JSON.stringify({
                  ok: false,
                  degraded: "zero-viewport",
                  attached: waited.attached,
                  innerWidth: 0,
                  innerHeight: waited.innerHeight,
                  selector: truncate(args.selector, BUDGET.confirmMaxChars, mainLang()),
                  hint: L(
                    "当前页面视口宽度为 0（innerWidth=0），元素可见性受影响；请先调用 set_viewport/show_page 或传入 wait_for({ state: 'attached' })",
                    "Current page viewport width is 0 (innerWidth=0), affecting visibility checks; call set_viewport/show_page first or pass wait_for({ state: 'attached' })",
                  ),
                }),
                true,
              );
            }
            return textResult(waited.reason, waited.isErrorText);
          }
          const label =
            state === "attached"
              ? L("已附着 DOM", "attached to DOM")
              : state === "hidden"
                ? L("已隐藏", "hidden")
                : state === "detached"
                  ? L("已移出 DOM", "detached from DOM")
                  : state === "stable"
                    ? L("已稳定可见", "visible and stable")
                    : L("可见", "visible");
          const sel = truncate(args.selector, BUDGET.confirmMaxChars, mainLang());
          return textResult(
            L(`已等到选择器${label}：${sel}`, `Selector is now ${label}: ${sel}`) + targetTagOf(page),
          );
        }
        const text = String(args.text ?? "");
        const expectAbsent = state === "hidden" || state === "detached";
        await waitForTextInFrames(page, text, state, timeoutMs);
        return textResult(
          (expectAbsent
            ? L(`已等到页面文本消失（${text.length} 字符）`, `Text disappeared from page (${text.length} chars)`)
            : L(`已等到页面出现文本（${text.length} 字符）`, `Text appeared on page (${text.length} chars)`)) +
            targetTagOf(page),
        );
      } catch (err) {
        const currentUrl = sanitizeTargetUrl(typeof page.url === "function" ? page.url() : "");
        return errorEnvelopeResult({
          errorCode: "WAIT_TIMEOUT",
          category: "timeout",
          recoverable: true,
          pageId: h.ledger.idOf(page),
          url: currentUrl,
          error: L(
            `等待超时/失败（${startUrl} -> ${currentUrl}）：${safeErrMsg(err)}`,
            `Wait timed out or failed (${startUrl} -> ${currentUrl}): ${safeErrMsg(err)}`,
          ),
          extra: {
            startUrl,
            currentUrl,
            timeoutMs,
            state,
            ...(typeof args.selector === "string" && args.selector
              ? { selector: truncate(args.selector, BUDGET.confirmMaxChars, mainLang()) }
              : {}),
          },
        });
      }
    }
    case "click_at":
      return runClickAtTool(
        {
          pageIdOf: (p) => h.ledger.idOf(p),
          pointerCoords: (r, a) => h.pointerCoords(r, a),
          beginScope: (r, p, inc) => h.beginActionScope(sessionId, r, p, "clickAt", inc),
          scoped: (r, sc, ex, act) => h.scoped(sessionId, r, sc, ex, act),
          outcomeSuffix: (sc) => outcomeSuffix(sc),
          targetTagOf: (p) => targetTagOf(p),
          maybeAppendSnapshot: (r, p, base, a) => h.maybeAppendSnapshot(r, p, base, a),
        },
        ps,
        page,
        args,
        execution,
      );
    case "hover": {
      const scope = h.beginActionScope(
        sessionId,
        ref,
        page,
        "hover",
        isIncludeSnapshotRequested(args.includeSnapshot),
      );
      const result = await h.scoped(sessionId, ref, scope, execution, () =>
        runHoverAction(sessionId, ps, page, args, {
          rectByUid: (r, p, uid) => h.rectByUid(r, p, uid),
          pointerCoords: (r, a) => h.pointerCoords(r, a),
          isBackgroundAgentPage: (sid, r, p) => h.isBackgroundAgentPage(sid, r, p),
        }),
      );
      if (result.error) return textResult(result.error, true);
      const base = L("已悬停", "Hovered") + outcomeSuffix(scope) + targetTagOf(scope.activePage) + (result.hitEcho ?? "");
      return textResult(await h.maybeAppendSnapshot(psOf(scope.activePage), scope.activePage, base, args));
    }
    case "upload_file":
      return runUploadFileTool(inputHost, sessionId, ps, page, args, uploadRealPath, execution);
    case "drag":
      return runDragTool(inputHost, sessionId, ps, page, args, execution);
    case "get_css_styles":
      return runGetCssStylesTool(
        {
          cdpSession: (r, p) => h.cdpSession(r, p),
          spillText: async (text) =>
            (await h.payloadSpill.spillPayloadResult(
              sessionId,
              "get_css_styles",
              text,
              BUDGET.payloadHeadMaxChars,
            )) ?? text,
        },
        ps,
        page,
        args,
      );
    case "emulate":
      return runEmulateTool(
        {
          cdpSession: (r, p) => h.cdpSession(r, p),
          setPageViewport: (sid, r, p, opts) => h.setPageViewport(sid, r, p, opts),
          isBackgroundAgentPage: (sid, r, p) => h.isBackgroundAgentPage(sid, r, p),
          applyBuiltinBackgroundViewport: (sid, r, p) => h.applyBuiltinBackgroundViewport(sid, r, p),
          clearViewportOverride: (sid, r, p) => h.clearViewportOverride?.(sid, r, p),
          pageId: h.ledger.idOf(page),
          pageTitle: ps.pageTitle,
        },
        sessionId,
        ps,
        page,
        args,
      );
    case "press_key":
      return runPressKeyTool(inputHost, sessionId, ps, page, args, execution, sensitiveApproved);
    case "scroll_to_text": {
      const text = String(args.text ?? "");
      const scope = h.beginActionScope(sessionId, ref, page, "scroll", isIncludeSnapshotRequested(args.includeSnapshot));
      try {
        await h.scoped(sessionId, ref, scope, execution, () =>
          page.getByText(text, { exact: false }).first().scrollIntoViewIfNeeded({ timeout: 10_000 }),
        );
      } catch (err) {
        return textResult(
          L(
            `未找到文本：${safeErrMsg(err)}`,
            `Text not found: ${safeErrMsg(err)}`,
          ),
          true,
        );
      }
      const base =
        L(`已滚动到文本（${text.length} 字符）`, `Scrolled to text (${text.length} chars)`) +
        outcomeSuffix(scope) +
        targetTagOf(scope.activePage);
      return textResult(await h.maybeAppendSnapshot(psOf(scope.activePage), scope.activePage, base, args));
    }
    case "visual_compare": {
      if (!h.visualCodec || !h.admitSavePath)
        return textResult(
          L(
            "visual_compare 图像编解码或路径准入不可用",
            "visual_compare image codec or path admission is unavailable",
          ),
          true,
        );
      await hideRecordingAndRemoteOverlays(h, sessionId, ps);
      return runVisualCompareTool(
        {
          captureImage: (r, p, opts) => h.captureImage(r, p, opts),
          decodeImage: h.visualCodec.decodeImage,
          encodePng: h.visualCodec.encodePng,
          admitReadPath: (sid, candidate) => h.admitSavePath!(sid, candidate),
          cdpSession: (r, p) => h.cdpSession(r, p),
          maxInlineChars: BUDGET.screenshotDataUrlMaxChars,
          pageIdOf: (p) => h.ledger.idOf(p),
          captureDiagnostics: (r, p) => {
            const tabId = r.bucket.builtinPageMeta.get(p)?.tabId;
            return tabId ? driver.captureDiagnostics(sessionId, tabId) : undefined;
          },
        },
        sessionId,
        ps,
        page,
        args,
        uploadRealPath,
        saveTarget,
        execution.saveAdmitDeps,
        execution.saveIsolatedRoot,
      );
    }
    case "take_screenshot": {
      await hideRecordingAndRemoteOverlays(h, sessionId, ps);
      return runTakeScreenshotTool(
        {
          cdpSession: (r, p) => h.cdpSession(r, p),
          captureJpeg: (r, p, opts) => h.captureJpeg(r, p, opts),
          captureImage: (r, p, opts) => h.captureImage(r, p, opts),
          isCurrent: (r, p) => h.isCurrentPage(r, p),
          maxInlineChars: BUDGET.screenshotDataUrlMaxChars,
          pageIdOf: (p) => h.ledger.idOf(p),
          decodeImage: h.visualCodec?.decodeImage,
          encodePng: h.visualCodec?.encodePng,
          resizeImage: h.visualCodec?.resizeImage,
          captureDiagnostics: (r, p) => {
            const tabId = r.bucket.builtinPageMeta.get(p)?.tabId;
            return tabId ? driver.captureDiagnostics(sessionId, tabId) : undefined;
          },
          refreshCompositor: (r, p) => {
            if (!driver.isBuiltin) return;
            const tabId = r.bucket.builtinPageMeta.get(p)?.tabId;
            if (tabId) h.invalidateBuiltinTab?.(sessionId, tabId);
          },
          explicitlyApproved: execution.explicitlyApproved,
        },
        ps,
        page,
        args,
        uploadRealPath,
        sessionId,
        saveTarget,
        execution.saveAdmitDeps,
        execution.saveIsolatedRoot,
      );
    }
    case "evaluate_script": {
      if (args.initScriptAction !== undefined) {
        return runInitScriptCrudAction({
          ref,
          ps,
          page,
          pageId: h.ledger.idOf(page),
          args,
          getCdp: (r, p) => h.cdpSession(r, p),
          pageIdOf: (p) => h.ledger.idOf(p),
        });
      }
      const script = args.mode === "dom-probe" ? buildDomProbeScript(args) : String(args.script ?? "");
      const evalTimeoutMs =
        typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.max(1_000, Math.min(120_000, Math.round(args.timeoutMs)))
          : TOOL_TIMEOUT_MS;
      const timeoutSeconds = Math.round(evalTimeoutMs / 100) / 10;
      const timeoutText = L(
        `脚本执行超时（${timeoutSeconds}s 未返回；脚本内可能有永不 resolve 的 await/轮询）`,
        `Script evaluation timed out (did not settle within ${timeoutSeconds}s; there may be a pending await/timer)`,
      );
      const scope = h.beginActionScope(
        sessionId,
        ref,
        page,
        "evaluate",
        isIncludeSnapshotRequested(args.includeSnapshot),
        true,
        true,
        dialogOpts,
      );
      const beforeUrl = page.url();
      let actionTimedOut = false;
      let destroyedErr: unknown;
      const evalArgs = Array.isArray(args.args) ? (args.args as unknown[]) : undefined;
      const frameSelector =
        typeof args.frameSelector === "string" && args.frameSelector.trim()
          ? args.frameSelector.trim()
          : undefined;
      const afterNavigate =
        args.afterNavigate === "return" || args.afterNavigate === "wait" ? args.afterNavigate : undefined;
      const pageId = h.ledger.idOf(page);
      const evalStartedAt = Date.now();
      const runEval = async (): Promise<unknown> => {
        if (frameSelector) {
          const targetFrame = await resolveTargetFrameForEval(page, frameSelector);
          return evaluateInFrame(targetFrame, script, evalArgs, evalTimeoutMs, timeoutText);
        }
        return evalArgs && evalArgs.length > 0
          ? evaluateWithArgs(
              (r, p) => h.cdpSession(r, p),
              ps,
              page,
              script,
              evalArgs,
              evalTimeoutMs,
              timeoutText,
            )
          : withTimeout(
              page.evaluate(appendEvalSourceUrl(buildUserEvalExpression(script))),
              evalTimeoutMs,
              timeoutText,
            );
      };
      let value: unknown;
      try {
        value = await h.scoped(
          sessionId,
          ref,
          scope,
          execution,
          () =>
            runEval().catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              actionTimedOut = msg === timeoutText;
              if (
                !page.isClosed() &&
                !scope.outcome.pageClosed &&
                /Execution context was destroyed|Cannot find context with specified id/i.test(msg)
              ) {
                destroyedErr = err;
                return undefined;
              }
              throw err;
            }),
          { skipWait: () => actionTimedOut },
        );
      } catch (err) {
        if (actionTimedOut) {
          const builtinMeta = driver.isBuiltin ? ref.builtinPageMeta.get(scope.activePage) : undefined;
          const tabVisible = builtinMeta
            ? (driver.listTabs(sessionId).find((t) => t.tabId === builtinMeta.tabId)?.visible ?? builtinMeta.visible)
            : undefined;
          const recentConsole = await h.recentConsoleSummary?.(sessionId, psOf(scope.activePage), scope.activePage, 5).catch(() => undefined);
          return textResult(
            await buildEvalTimeoutResult({
              timeoutText,
              timeoutMs: evalTimeoutMs,
              script,
              page: scope.activePage,
              pageId: h.ledger.idOf(scope.activePage) ?? pageId,
              tabVisible,
              elapsedMs: Date.now() - evalStartedAt,
              recentConsole,
            }),
            true,
          );
        }
        const structured = classifyStructuredEvalError(err, {
          pageId: h.ledger.idOf(scope.activePage) ?? pageId,
          pageUrl: (() => {
            try { return scope.activePage.url(); } catch { return undefined; }
          })(),
        });
        if (structured) return textResult(structured, true);
        throw err;
      }
      let navTriggered =
        scope.outcome.navigated || scope.activePage.url() !== beforeUrl;
      if (
        destroyedErr !== undefined &&
        !navTriggered &&
        !scope.outcome.pageClosed &&
        !scope.activePage.isClosed()
      ) {
        navTriggered =
          args.allowNavigation === true ||
          afterNavigate !== undefined ||
          (await waitForLateEvalNavigation(scope.activePage, beforeUrl, 500));
      }
      if (destroyedErr !== undefined && !navTriggered) {
        throw destroyedErr;
      }
      // S-3 修复：仅当文档上下文确实因跨文档导航被销毁（destroyedErr !== undefined）或显式 allowNavigation/afterNavigate 且无返回值同步导航时才截断为 navigated；
      // SPA history.pushState / router.push 软导航不销毁上下文，绝不劫持脚本返回值。
      if (
        (navTriggered && destroyedErr !== undefined) ||
        ((args.allowNavigation === true || afterNavigate !== undefined) && navTriggered && value === undefined)
      ) {
        if (scope.outcome.pageClosed || scope.activePage.isClosed()) {
          return textResult(
            L(
              "动作结果未知：页面已关闭/崩溃，请重新核对页面状态后再试",
              "Action outcome unknown: page closed/crashed; re-check page state and retry",
            ),
            true,
          );
        }
        if (afterNavigate === "wait" && typeof scope.activePage.waitForLoadState === "function") {
          await scope.activePage.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
        }
        await h.refreshPageInfo(psOf(scope.activePage), scope.activePage);
        const title = await scope.activePage.title().catch(() => "");
        const navPageId = h.ledger.idOf(scope.activePage) ?? pageId;
        const cleanNavUrl = redactUrlForTool(scope.activePage.url());
        return textResult(
          await h.maybeAppendSnapshot(
            psOf(scope.activePage),
            scope.activePage,
            JSON.stringify({
              navigated: true,
              truncated: true,
              reason: "navigation",
              ...(navPageId ? { pageId: navPageId } : {}),
              url: cleanNavUrl,
              title,
              message: L(
                `脚本触发页面导航到 ${cleanNavUrl}`,
                `Script navigated page to ${cleanNavUrl}`,
              ),
            }),
            args,
          ),
        );
      }
      if (scope.outcome.dialogOpen && value === undefined && !navTriggered && !destroyedErr) {
        return textResult(L("已执行脚本", "Executed script") + outcomeSuffix(scope));
      }
      const activePageId = h.ledger.idOf(scope.activePage) ?? pageId;
      const unserializable = unwrapUnserializableEvalResult(value, activePageId);
      if (unserializable) return textResult(unserializable.json, true);
      const normalized = args.mode === "dom-probe" ? redactDomProbeResult(value) : value;
      const text = typeof normalized === "string" ? normalized : stringifyEvalResult(normalized, activePageId);
      const formatted = await deliverEvalResultText({
        sessionId,
        text,
        isDomProbe: args.mode === "dom-probe",
        outcomeSuffix: outcomeSuffix(scope),
        pageId: activePageId,
        uploadRealPath,
        saveTarget,
        admitDeps: execution.saveAdmitDeps,
        isolatedRoot: execution.saveIsolatedRoot,
        resultOffset: args.resultOffset,
        resultLimit: args.resultLimit,
      });
      return textResult(
        await h.maybeAppendSnapshot(
          psOf(scope.activePage),
          scope.activePage,
          formatted,
          args,
        ),
      );
    }
    case "get_console_errors":
      return h.runConsoleErrors(sessionId, ps, page, args);
    case "get_network_errors":
      return h.runNetworkErrors(sessionId, ps, page, args);
    case "clear_console":
      return h.runClearConsole(sessionId, ps, page, args);
    case "get_console":
      return h.runGetConsole(sessionId, ps, page, args, {
        assertContext: () => inspectGuardError(page),
        expectedOrigin: execution.expectedInspectOrigin,
        signal,
      });
    case "get_network":
      return h.runGetNetwork(sessionId, ps, page, args, {
        assertContext: () => inspectGuardError(page),
        expectedOrigin: execution.expectedInspectOrigin,
        originFilter: execution.networkOriginFilter,
        signal,
        approvedResponseFilePath: uploadRealPath,
        saveTarget,
        admitDeps: execution.saveAdmitDeps,
        isolatedRoot: execution.saveIsolatedRoot,
      });
    case "get_storage":
      return h.runGetStorage(sessionId, ps, page, args, {
        expectedOrigin: execution.expectedInspectOrigin,
        signal,
      });
    case "mock_route":
    case "list_mocks":
    case "clear_mocks":
    case "set_mock_enabled":
      return runMockToolOutcome(
        sessionId,
        ref,
        page,
        def.name,
        args,
        () => !stale() && h.pages.get(sessionId) === ref,
        createMockBodyPathReader(h.admitSavePath ? (p) => h.admitSavePath!(sessionId, p) : undefined),
        { ...buildMockToolTargetOpts(execution, h.ledger, page), signal },
      );
    case "screencast_start":
      return runScreencastStart(
        h,
        sessionId,
        ps,
        page,
        args,
        uploadRealPath,
        saveTarget,
        execution.saveAdmitDeps,
        execution.saveIsolatedRoot,
      );
    case "performance_start_trace": {
      const builtinTracing = driver.tracingOps();
      return runPerformanceStartTrace(
        {
          cdpSession: (r, p) => h.cdpSession(r, p),
          refreshPageInfo: (r, p) => h.refreshPageInfo(r, p),
          spill: sessionSpill(h, sessionId),
          ...(builtinTracing ? { builtinTracing } : {}),
        },
        sessionId,
        ps,
        page,
        args,
        TOOL_TIMEOUT_MS,
      );
    }
    case "audit_page":
      return h.runAuditPage(sessionId, ps, page, args);
    case "verify_page":
      return h.runVerifyPage(sessionId, ps, page, args);
    case "get_issues":
      return runGetIssuesTool(
        (r, p) => h.cdpSession(r, p),
        ps,
        page,
        args,
        sessionSpill(h, sessionId),
      );
    case "memory_snapshot":
      return runMemorySnapshotTool(
        (r, p) => h.cdpSession(r, p),
        sessionId,
        ps,
        page,
        args,
        uploadRealPath,
        payloadDirOf(sessionId),
        {
          assertContext: () => inspectGuardError(page),
          signal,
          saveTarget,
          admitDeps: execution.saveAdmitDeps,
          isolatedRoot: execution.saveIsolatedRoot,
        },
      );
    case "downloads": {
      const builtinMeta = ref.builtinPageMeta.get(page);
      const originTabKey =
        execution.explicitDownloadOriginTabKey ??
        execution.explicitTarget?.originTabKey ??
        (execution.expectedBuiltinTarget
          ? `${execution.expectedBuiltinTarget.epoch}:${execution.expectedBuiltinTarget.tabId}`
          : builtinMeta
            ? `${builtinMeta.epoch}:${builtinMeta.tabId}`
            : undefined);
      if (driver.isBuiltin && originTabKey === undefined) {
        return textResult(
          L(
            "内置浏览器页签缺少归属键，拒绝执行 downloads read",
            "Built-in browser tab is missing its tab identity key; refusing downloads read",
          ),
          true,
        );
      }
      return h.runDownloads(sessionId, args, signal, originTabKey);
    }
    case "code_coverage":
      return runCollectorStopGuarded(h, sessionId, ps, () =>
        runCodeCoverageTool(
          {
            cdpSession: (r, p) => h.cdpSession(r, p),
            refreshPageInfo: (r, p) => h.refreshPageInfo(r, p),
            spill: sessionSpill(h, sessionId),
          },
          ps,
          page,
          args,
          TOOL_TIMEOUT_MS,
          signal,
          {
            expectedOrigin: execution.expectedInspectOrigin,
            assertContext: () => inspectGuardError(page),
            pageId: h.ledger.idOf(page),
          },
        ),
      );
    default:
      return textResult(L(`未实现的工具：${def.name}`, `Unimplemented tool: ${def.name}`), true);
  }
}


/** 两段延续协议入口（供 BrowserService / ToolPipeline 消费，绝不提前展平 deferred）。 */
export async function runBrowserToolOutcome(
  h: BrowserToolRunHost,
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
): Promise<ToolRunOutcome> {
  const raw = await runBrowserToolBodyDispatch(
    h,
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
  return normalizeToolRunOutcome(raw);
}

/** 兼容直调单测的扁平包装。 */
export async function runBrowserToolBody(
  h: BrowserToolRunHost,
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
): Promise<PageToolResult> {
  const outcome = await runBrowserToolOutcome(
    h,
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
  return outcome.kind === "complete" ? outcome.result : outcome.resume();
}
