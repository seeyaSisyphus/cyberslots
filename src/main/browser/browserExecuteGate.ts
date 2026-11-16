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
import { log } from "../log/logger";
import { actionFailureReceipt, actionOutcomeSuffix, type ActionScope } from "./actionScope";
import { approvalPageChangedText } from "./browserToolRunner";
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
import { SensitiveWriteApprovalRequired } from "./probePage";
import type { ExecutionContext, SessionGate } from "./sessionGate";
import { textResult, type PageToolResult } from "./toolResult";
import { admitUploadPath, uploadDeniedText } from "./uploadPath";

export type SessionInfoResolver = (
  sessionId: string,
) =>
  | {
      engine: EngineId;
      permissionMode?: PermissionMode;
      planMode?: boolean;
      root?: string;
    }
  | undefined;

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
  onChromeGone: () => void;
  ensure: () => Promise<BrowserPanelState>;
  beginActing: (sessionId: string) => number;
  endActing: (sessionId: string, generation: number) => void;
  inspectContextHost: (sessionId: string) => Promise<string>;
  probeActionSensitive: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ) => Promise<boolean>;
  resolveProbePage: (sessionId: string) => Promise<Page | undefined>;
  requestApproval: (
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
    reason: string,
    memKey?: string,
  ) => Promise<boolean>;
  deniedByApproval: (summary: string) => { error: string; result: PageToolResult };
  recordAction: (
    def: BrowserToolDef,
    summary: string,
    ms: number,
    ok: boolean,
    error: string | undefined,
    sessionId: string,
  ) => void;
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

/** browser use 统一执行入口（校验 → 上传准入 → 审批 → 串行锁执行 → 失败收口审计）。 */
export async function executeBrowserToolImpl(
  h: BrowserExecuteHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const def = toolDef(name);
  if (!def) return textResult(`未知工具：${name}`, true);
  if (!h.settings.get().browserUse.enabled)
    return textResult("browser use 未开启", true);
  const browserUse = h.settings.get().browserUse;
  if (def.tier === "inspect" && browserUse.devtoolsReadPolicy === "off")
    return textResult(`未知工具：${name}`, true);

  const argError = validateArgs(def, args);
  if (argError) return textResult(argError, true);

  let uploadRealPath: string | undefined;
  if (def.name === "upload_file") {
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
      h.recordAction(def, `上传被拒绝（${verdict.reason}）`, 0, false, undefined, sessionId);
      return textResult(uploadDeniedText(verdict.reason), true);
    }
    uploadRealPath = verdict.realPath;
  }

  const startedAt = Date.now();
  const summary = summarizeArgs(name, args);
  const sessionEpoch = h.sessionGate.epochOf(sessionId);
  const abortCtl = new AbortController();
  h.sessionGate.trackAbort(sessionId, abortCtl);
  const execution = h.sessionGate.beginPhase(
    sessionId,
    def.tier === "write" ||
      def.tier === "navigate" ||
      def.name === "select_page",
  );
  let ok = false;
  let error: string | undefined;
  let actingGeneration: number | undefined;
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
      error = `受管浏览器未就绪：${h.getError() ?? h.getStatus()}`;
      return textResult(error, true);
    }
    actingGeneration = h.beginActing(sessionId);
    let sensitiveApproved = false;

    const sessInfo = h.getSessionInfo(sessionId);
    const autoMode = isAutoApproveMode(sessInfo?.permissionMode, sessInfo?.planMode);
    let retryTarget: { page: Page; url: string } | undefined;
    const gate = decideGate(
      def,
      args,
      browserUse.navWhitelist,
      sessInfo?.permissionMode,
      sessInfo?.planMode,
    );
    if (gate.decision === "approve") {
      const contextHost =
        def.tier === "inspect" ? await h.inspectContextHost(sessionId) : undefined;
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
      const networkBody = def.name === "get_network" && args.includeBody === true;
      const sensitive = await h.probeActionSensitive(sessionId, def, args);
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
        if (def.name === "mock_route" || (sensitive && (def.name === "fill" || def.name === "fill_form"))) {
          retryTarget = await h.resolveProbePage(sessionId).then((page) =>
            page ? { page, url: page.url() } : undefined,
          );
        }
        const approved = await h.requestApproval(
          sessionId,
          def,
          args,
          gate.reason,
          memKey,
        );
        if (!approved) {
          const denied = h.deniedByApproval(summary);
          error = denied.error;
          return denied.result;
        }
        sensitiveApproved = sensitive;
      }
    } else if (def.tier === "write" && autoMode) {
      if (await h.probeActionSensitive(sessionId, def, args)) {
        retryTarget = await h.resolveProbePage(sessionId).then((page) =>
          page ? { page, url: page.url() } : undefined,
        );
        const approved = await h.requestApproval(
          sessionId,
          def,
          args,
          "敏感字段（password/支付）必须逐次审批",
          grantKey(sessionId, def, args),
        );
        if (!approved) {
          const denied = h.deniedByApproval(summary);
          error = denied.error;
          return denied.result;
        }
        sensitiveApproved = true;
      }
    }

    let sensitiveRetried = false;
    const retryPageCurrent = (page: Page): boolean => {
      const expectedUrl = retryTarget?.url ?? Reflect.get(page, Symbol.for("cs_probe_url"));
      const bound = h.pages.get(sessionId)?.page;
      const samePage = bound === page || (bound === undefined && def.name === "mock_route");
      return (
        !abortCtl.signal.aborted &&
        h.sessionGate.epochOf(sessionId) === sessionEpoch &&
        !page.isClosed() &&
        samePage &&
        expectedUrl !== undefined &&
        page.url() === expectedUrl
      );
    };

    while (true) {
      h.sessionGate.assertWriteAllowed(sessionId);
      try {
        const result = await h.sessionGate.withLock(
          sessionId,
          async () => {
            if (
              abortCtl.signal.aborted ||
              h.sessionGate.epochOf(sessionId) !== sessionEpoch
            )
              return textResult("会话已回收或回合已结束，动作未执行", true);
            if (retryTarget && !retryPageCurrent(retryTarget.page))
              return textResult(approvalPageChangedText(def.name), true);
            h.sessionGate.assertWriteAllowed(sessionId);
            if (sessionId) h.setFocusSessionId(sessionId);
            return h.run(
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
          },
          abortCtl.signal,
          execution,
        );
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
          h.sessionGate.epochOf(sessionId) !== sessionEpoch
        ) {
          error = "会话已回收或回合已结束，动作未执行";
          return textResult(error, true);
        }
        if (!retryPageCurrent(err.page)) {
          error = "敏感审批前页面已变化，未执行写入；请重新核对后再试";
          return textResult(error, true);
        }
        const approved = await h.requestApproval(
          sessionId,
          def,
          args,
          "敏感字段（password/支付）必须逐次审批",
          grantKey(sessionId, def, args),
        );
        if (!approved) {
          const denied = h.deniedByApproval(summary);
          error = denied.error;
          return denied.result;
        }
        if (!retryPageCurrent(err.page)) {
          error =
            abortCtl.signal.aborted ||
            h.sessionGate.epochOf(sessionId) !== sessionEpoch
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
    return textResult(receipt.text, receipt.isError);
  } finally {
    h.sessionGate.finishPhase(execution);
    h.sessionGate.untrackAbort(sessionId, abortCtl);

    if (actingGeneration !== undefined)
      h.endActing(sessionId, actingGeneration);
    h.recordAction(
      def,
      summary,
      Date.now() - startedAt,
      ok,
      error,
      sessionId,
    );
  }
}
