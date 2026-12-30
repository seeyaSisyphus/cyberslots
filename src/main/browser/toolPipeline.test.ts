import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Dialog, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildOutcomeUnknownResult } from "./actionReceipt";
import { executeBrowserToolImpl } from "./browserExecuteGate";
import { errorEnvelopeResult } from "./errorEnvelope";
import { PageLedger } from "./pageIdentity";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { GrantMemory } from "./policy";
import type { SessionBucket } from "./sessionBucket";
import { SessionGate } from "./sessionGate";
import {
  ToolPipeline,
  type BrowserExecuteHost,
  type ToolHandlerRegistry,
} from "./toolPipeline";
import {
  BrowserToolResponse,
  canAttachDiagnosticsToErrorResult,
  evaluatePendingDialogGuard,
  resolvePreexistingPendingDialog,
} from "./toolResponse";
import { hasSkipErrorEnvProbe, markSkipErrorEnvProbe, textResult } from "./toolResult";
import { pathKeyOf } from "../util/pathFlavor";

function firstText(res: { content: Array<{ type: string; text?: string }> }): string {
  const hit = res.content.find((c) => c.type === "text");
  return hit?.type === "text" ? (hit.text ?? "") : "";
}

function fakePage(url = "https://app.example/"): Page {
  return {
    url: () => url,
    isClosed: () => false,
    evaluate: vi.fn(async () => ({
      pageVisible: true,
      innerWidth: 1280,
      innerHeight: 720,
      url,
      title: "App",
    })),
  } as unknown as Page;
}

function makeHost(overrides: Partial<BrowserExecuteHost> = {}): {
  host: BrowserExecuteHost;
  pages: Map<string, SessionBucket>;
  page: Page;
  recordAction: ReturnType<typeof vi.fn>;
} {
  const page = fakePage();
  const { bucket } = createTestPageSession(page, { origin: "browser" });
  const pages = new Map<string, SessionBucket>([["s1", bucket]]);
  const ledger = new PageLedger();
  ledger.bind(page, { owner: "s1", origin: "browser", ownsPage: true });
  const recordAction = vi.fn();

  const host: BrowserExecuteHost = {
    settings: {
      get: () => ({
        browserUse: {
          enabled: true,
          mode: "managed",
          warmStart: true,
          navWhitelist: ["app.example"],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: "ask",
        },
        fsGuard: {},
      }),
    } as unknown as BrowserExecuteHost["settings"],
    sessionGate: new SessionGate(),
    pages,
    uploadExecErrors: new WeakSet(),
    failedScopes: new WeakMap(),
    host: { kind: "managed" } as unknown as BrowserExecuteHost["host"],
    ledger,
    grants: new GrantMemory(),
    getStatus: () => "running",
    getError: () => undefined,
    isConnected: () => true,
    getSessionInfo: () => ({ engine: "claude", permissionMode: "yolo" }),
    setFocusSessionId: vi.fn(),
    uploadRoots: () => [],
    payloadDir: () => "/tmp/cs-test-payloads/s1",
    onChromeGone: vi.fn(),
    ensure: vi.fn(async () => ({ status: "running" }) as never),
    beginActing: () => 1,
    endActing: vi.fn(),
    inspectContextHost: async () => "app.example",
    probeActionSensitive: async () => false,
    resolveProbePage: async () => page,
    requestApproval: vi.fn(async () => ({ approved: true })),
    deniedByApproval: (summary) => ({
      error: `denied:${summary}`,
      result: textResult(`denied:${summary}`, true),
    }),
    recordAction,
    run: vi.fn(async () => textResult("fallback-run")),
    ...overrides,
  };
  return { host, pages, page, recordAction };
}

describe("BrowserToolResponse", () => {
  it("组装文本/图片并在写操作成功时附着 [delta]，错误/JSON/只读回执不污染", () => {
    const diff = { consoleErrorsDelta: 1, netErrorsDelta: 2, complete: true, gaps: [] as const };
    const writeOk = BrowserToolResponse.text("已点击 #go")
      .appendText("pageId=p1")
      .setImage("base64data", "image/png")
      .withEvidenceDelta(diff, true)
      .finalize();
    expect(writeOk.isError).toBeUndefined();
    expect(firstText(writeOk)).toContain("已点击 #go\npageId=p1");
    expect(firstText(writeOk)).toContain("[delta]");
    expect(writeOk.content.find((c) => c.type === "image")).toEqual({
      type: "image",
      data: "base64data",
      mimeType: "image/png",
    });

    const readOk = BrowserToolResponse.text("只读结果").withEvidenceDelta(diff, false).finalize();
    expect(firstText(readOk)).not.toContain("[delta]");

    const jsonOk = BrowserToolResponse.text(JSON.stringify({ ok: true }))
      .withEvidenceDelta(diff, true)
      .finalize();
    expect(JSON.parse(firstText(jsonOk))).toEqual({ ok: true });
  });

  it("仅向结构化运行期 ErrorEnvelope 附着 diagnostics，保护 OUTCOME_UNKNOWN / arg-policy / 纯文本", () => {
    const diag = {
      recentConsoleErrors: [{ level: "error", text: "TypeError: boom", ts: 100 }],
    };

    const runtimeErr = BrowserToolResponse.error({
      errorCode: "WAIT_TIMEOUT",
      category: "timeout",
      recoverable: true,
      error: "wait timed out",
    })
      .withDiagnostics(diag)
      .finalize();
    expect(runtimeErr.isError).toBe(true);
    expect(JSON.parse(firstText(runtimeErr))).toMatchObject({
      ok: false,
      errorCode: "WAIT_TIMEOUT",
      diagnostics: diag,
    });

    const unknown = buildOutcomeUnknownResult({ reason: "closed", action: "click", pageId: "p1" });
    expect(canAttachDiagnosticsToErrorResult(unknown)).toBe(false);
    const unknownOut = BrowserToolResponse.fromResult(unknown).withDiagnostics(diag).finalize();
    expect(JSON.parse(firstText(unknownOut)).diagnostics).toBeUndefined();

    const policyErr = errorEnvelopeResult({
      errorCode: "POLICY_DENIED",
      category: "policy",
      error: "blocked",
    });
    expect(canAttachDiagnosticsToErrorResult(policyErr)).toBe(false);

    const plainErr = textResult("eval threw ReferenceError: foo", true);
    expect(canAttachDiagnosticsToErrorResult(plainErr)).toBe(false);
    expect(firstText(BrowserToolResponse.fromResult(plainErr).withDiagnostics(diag).finalize())).toBe(
      "eval threw ReferenceError: foo",
    );
  });

  it("fromResult 保真透传 markSkipErrorEnvProbe 标记（变异点：丢 WeakSet 标记 → 红）", () => {
    const marked = markSkipErrorEnvProbe(textResult("drift error", true));
    expect(hasSkipErrorEnvProbe(marked)).toBe(true);
    const finalized = BrowserToolResponse.fromResult(marked).finalize();
    expect(hasSkipErrorEnvProbe(finalized)).toBe(true);
  });
});

describe("evaluatePendingDialogGuard", () => {
  it("阻断非 dialogSafe 工具返回 PENDING_DIALOG，放行 dialogSafe/非 DOM 停采及内联 dialogAction", () => {
    const page1 = fakePage("https://a.example/");
    const page2 = fakePage("https://b.example/");
    const ref = {
      pendingDialog: {
        page: page1,
        dialog: {} as Dialog,
        type: "confirm",
        openedAt: Date.now(),
      },
    };

    const blocked = evaluatePendingDialogGuard(ref, page1, "click", { selector: "#ok" });
    expect(blocked?.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(blocked!)).toBe(true);
    expect(JSON.parse(firstText(blocked!))).toMatchObject({
      ok: false,
      errorCode: "PENDING_DIALOG",
      category: "runtime",
      recoverable: true,
      dialogType: "confirm",
    });

    // dialogSafe & 非 DOM 停采/新建放行
    expect(evaluatePendingDialogGuard(ref, page1, "handle_dialog", { action: "accept" })).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "list_pages", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "performance_analyze_insight", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "new_page", { url: "https://c.example/" })).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "screencast_stop", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "performance_stop_trace", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "code_coverage", { action: "stop" })).toBeUndefined();

    // 变异点：删去内联 dialogAction 豁免 → 以下两处必红；不支持 dialogAction 的 click 必须仍被阻断
    expect(
      evaluatePendingDialogGuard(ref, page1, "navigate_page", {
        url: "https://next.example/",
        dialogAction: "accept",
      }),
    ).toBeUndefined();
    expect(
      evaluatePendingDialogGuard(ref, page1, "reload", { dialogAction: "dismiss" }),
    ).toBeUndefined();
    const clickWithDialogAction = evaluatePendingDialogGuard(ref, page1, "click", {
      selector: "#ok",
      dialogAction: "accept",
    });
    expect(clickWithDialogAction?.isError).toBe(true);
    expect(JSON.parse(firstText(clickWithDialogAction!)).errorCode).toBe("PENDING_DIALOG");

    // 其他页面的动作不受 page1 的 pendingDialog 阻断
    expect(evaluatePendingDialogGuard(ref, page2, "click", { selector: "#ok" })).toBeUndefined();
  });

  it("resolvePreexistingPendingDialog 在支持 dialogAction 的动作前真实解决并清空已挂起对话框", async () => {
    const page1 = fakePage("https://a.example/");
    const accept = vi.fn(async () => undefined);
    const dismiss = vi.fn(async () => undefined);
    const ref: { pendingDialog?: PageRuntimeSession["pendingDialog"] } = {
      pendingDialog: {
        page: page1,
        dialog: { accept, dismiss } as unknown as Dialog,
        type: "prompt",
        openedAt: Date.now(),
      },
    };
    await resolvePreexistingPendingDialog(ref, page1, { action: "accept", promptText: "yes" });
    expect(ref.pendingDialog).toBeUndefined();
    expect(accept).toHaveBeenCalledWith("yes");
    expect(dismiss).not.toHaveBeenCalled();
  });
});

describe("ToolPipeline", () => {
  it("参数/开关错误直接短路并标记跳过 [env]，绝不触发 HandlerRegistry.dispatch", async () => {
    const { host } = makeHost();
    const dispatch = vi.fn(async () => textResult("should-not-run"));
    const pipeline = new ToolPipeline(host, { dispatch });

    const unknown = await pipeline.execute("s1", "not_a_real_tool", {});
    expect(unknown.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(unknown)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();

    const badArg = await pipeline.execute("s1", "wait_for", { selector: "#x", timeoutMs: 0 });
    expect(badArg.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(badArg)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("串行锁内统一拦截 pendingDialog，豁免内联 dialogAction 透传给 HandlerRegistry", async () => {
    const { host, pages, page } = makeHost();
    pages.get("s1")!.registerPendingDialog(page, { type: () => "beforeunload" } as unknown as Dialog);
    const dispatch = vi.fn(async () => textResult("navigated ok"));
    const pipeline = new ToolPipeline(host, { dispatch });

    const blocked = await pipeline.execute("s1", "click", { selector: "#submit" });
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(firstText(blocked))).toMatchObject({
      ok: false,
      errorCode: "PENDING_DIALOG",
      dialogType: "beforeunload",
    });
    expect(dispatch).not.toHaveBeenCalled();

    const exempted = await pipeline.execute("s1", "navigate_page", {
      url: "https://app.example/next",
      dialogAction: "accept",
    });
    expect(exempted.isError).toBeUndefined();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(firstText(exempted)).toBe("navigated ok");
  });

  it("运行期结构化 ErrorEnvelope 经 DiagnosticSampler 附着只读诊断，普通文本与 OUTCOME_UNKNOWN 不触发采样", async () => {
    const { host } = makeHost();
    const sampleDiagnostics = vi.fn(async () => ({
      recentConsoleErrors: [{ level: "error", text: "Uncaught Error: dead", ts: 42 }],
    }));
    const handlers: ToolHandlerRegistry = {
      dispatch: vi.fn(async (call) => {
        if (call.args.selector === "#timeout") {
          return errorEnvelopeResult({
            errorCode: "WAIT_TIMEOUT",
            category: "timeout",
            recoverable: true,
            error: "wait timed out",
          });
        }
        return textResult("plain runtime failure", true);
      }),
    };
    const pipeline = new ToolPipeline(host, handlers, { sampleDiagnostics });

    const timeoutRes = await pipeline.execute("s1", "wait_for", { selector: "#timeout" });
    expect(timeoutRes.isError).toBe(true);
    expect(sampleDiagnostics).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(firstText(timeoutRes));
    expect(parsed.errorCode).toBe("WAIT_TIMEOUT");
    expect(parsed.diagnostics).toEqual({
      recentConsoleErrors: [{ level: "error", text: "Uncaught Error: dead", ts: 42 }],
    });

    const plainRes = await pipeline.execute("s1", "wait_for", { selector: "#plain" });
    expect(plainRes.isError).toBe(true);
    expect(sampleDiagnostics).toHaveBeenCalledTimes(1);
    expect(firstText(plainRes)).toContain("plain runtime failure");
  });

  it("写操作成功经 BrowserToolResponse 附着 [delta]，且 browserExecuteGate 兼容门面委托同一管线", async () => {
    const { host } = makeHost({
      run: vi.fn(async (_sid, _def, _args, _up, _sens, _epoch, _sig, execution) => {
        if (execution) {
          execution.evidenceDiff = {
            consoleErrorsDelta: 2,
            netErrorsDelta: 0,
            complete: true,
            gaps: [],
          };
        }
        return textResult("已点击 #save");
      }),
    });

    const res = await executeBrowserToolImpl(host, "s1", "click", { selector: "#save" });
    expect(res.isError).toBeUndefined();
    expect(firstText(res)).toContain("已点击 #save");
    expect(firstText(res)).toContain("[delta]");
    expect(firstText(res)).toContain("consoleErrors=+2");
  });

  describe("P0/P1 安全与回归闭环（落盘漂移、锁内重验、press_key 预检与诊断策略门禁）", () => {
    const tmpDirs: string[] = [];
    afterEach(() => {
      for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    it("锁内拦住工作区新建→已存在漂移、父目录替换漂移与祖先 symlink 逃逸，并透传审批期不可变 saveTarget", async () => {
      // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），产品侧落盘前必然实解析。
      const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-ws-")));
      const iso = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-iso-")));
      const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-out-")));
      tmpDirs.push(ws, iso, outside);

      // 1) 工作区文件审批后被抢先创建：锁内必须拒绝且绝不调用 dispatch（变异点：加回 && saveTarget.isolated → 红）
      const outFile = join(ws, "shot.png");
      const dispatch1 = vi.fn(async () => textResult("wrote"));
      const { host: h1 } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: vi.fn(async () => {
          writeFileSync(outFile, "existing-user-file", "utf8");
          return { approved: true };
        }),
      });
      const r1 = await new ToolPipeline(h1, { dispatch: dispatch1 }).execute("s1", "take_screenshot", {
        filePath: outFile,
      });
      expect(r1.isError).toBe(true);
      expect(dispatch1).not.toHaveBeenCalled();

      // 2) 审批通过期间父目录被替换（dev:ino 漂移）：锁内必须拒绝且不调用 dispatch
      const subDir = join(ws, "sub");
      mkdirSync(subDir);
      const subFile = join(subDir, "out.png");
      const dispatch2 = vi.fn(async () => textResult("wrote"));
      const { host: h2 } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: vi.fn(async () => {
          renameSync(subDir, join(ws, "sub-old"));
          mkdirSync(subDir);
          return { approved: true };
        }),
      });
      const r2 = await new ToolPipeline(h2, { dispatch: dispatch2 }).execute("s1", "take_screenshot", {
        filePath: subFile,
      });
      expect(r2.isError).toBe(true);
      expect(dispatch2).not.toHaveBeenCalled();

      // 3) 审批间隙祖先目录被替换为指向工作区外的 symlink：锁内重跑 admitSavePathAsync 必须拦截
      if (process.platform !== "win32") {
        const deepDir = join(ws, "a");
        mkdirSync(deepDir);
        const deepTarget = join(deepDir, "b", "escape.png");
        mkdirSync(join(outside, "b"), { recursive: true });
        const dispatch3 = vi.fn(async () => textResult("wrote"));
        const { host: h3 } = makeHost({
          getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
          uploadRoots: () => [ws],
          payloadDir: () => iso,
          requestApproval: vi.fn(async () => {
            rmSync(deepDir, { recursive: true, force: true });
            symlinkSync(outside, deepDir);
            return { approved: true };
          }),
        });
        const r3 = await new ToolPipeline(h3, { dispatch: dispatch3 }).execute("s1", "take_screenshot", {
          filePath: deepTarget,
        });
        expect(r3.isError).toBe(true);
        expect(dispatch3).not.toHaveBeenCalled();
      }

      // 4) 正常工作区写盘：dispatch 收到审批期不可变 saveTarget 与 execution.saveAdmitDeps
      const cleanFile = join(ws, "clean.png");
      let seenSaveTarget: unknown;
      let seenAdmitDeps: unknown;
      const { host: h4 } = makeHost({
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: vi.fn(async () => ({ approved: true })),
      });
      const r4 = await new ToolPipeline(h4, {
        dispatch: vi.fn(async (call) => {
          seenSaveTarget = call.saveTarget;
          seenAdmitDeps = call.execution.saveAdmitDeps;
          return textResult("ok");
        }),
      }).execute("s1", "take_screenshot", { filePath: cleanFile });
      expect(r4.isError).toBeUndefined();
      expect(seenSaveTarget).toMatchObject({ canonicalRealPath: cleanFile, isolated: false, exists: false });
      expect(seenAdmitDeps).toBeDefined();
    });

    it("press_key 非法键名在 ensure 与审批卡之前即快速返回 UNSUPPORTED_KEY_NAME", async () => {
      const ensure = vi.fn(async () => ({ status: "running" }) as never);
      const requestApproval = vi.fn(async () => ({ approved: true }));
      const dispatch = vi.fn(async () => textResult("should-not-run"));
      const { host } = makeHost({
        ensure,
        requestApproval,
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default" }),
      });
      const res = await new ToolPipeline(host, { dispatch }).execute("s1", "press_key", {
        keys: "Enter Undo",
      });
      expect(res.isError).toBe(true);
      expect(hasSkipErrorEnvProbe(res)).toBe(true);
      expect(JSON.parse(firstText(res))).toMatchObject({
        ok: false,
        errorCode: "UNSUPPORTED_KEY_NAME",
        category: "arg",
      });
      expect(ensure).not.toHaveBeenCalled();
      expect(requestApproval).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("devtoolsReadPolicy=off 时抑制 sampleDiagnostics，OUTCOME_UNKNOWN/POLICY_DENIED 跳过且采样抛错不崩", async () => {
      const sampleDiagnostics = vi.fn(async () => ({
        recentConsoleErrors: [{ level: "error", text: "boom", ts: 1 }],
      }));
      const { host: offHost } = makeHost({
        settings: {
          get: () => ({
            browserUse: {
              enabled: true,
              mode: "managed",
              warmStart: true,
              navWhitelist: ["app.example"],
              devtoolsWhitelist: [],
              agentTabs: true,
              devtoolsReadPolicy: "off",
            },
            fsGuard: {},
          }),
        } as unknown as BrowserExecuteHost["settings"],
      });
      const offRes = await new ToolPipeline(
        offHost,
        {
          dispatch: vi.fn(async () =>
            errorEnvelopeResult({ errorCode: "WAIT_TIMEOUT", category: "timeout", error: "timed out" }),
          ),
        },
        { sampleDiagnostics },
      ).execute("s1", "wait_for", { selector: "#x" });
      expect(offRes.isError).toBe(true);
      expect(sampleDiagnostics).not.toHaveBeenCalled();

      // sampleDiagnostics 抛错时仍正常返回原错误信封；OUTCOME_UNKNOWN 与 POLICY_DENIED 不触发采样
      const throwingSampler = vi.fn(async () => {
        throw new Error("diag crashed");
      });
      const { host: onHost } = makeHost();
      const errPipe = new ToolPipeline(
        onHost,
        {
          dispatch: vi.fn(async (call) => {
            if (call.args.selector === "#unknown") {
              return buildOutcomeUnknownResult({ reason: "closed", action: "click" });
            }
            if (call.args.selector === "#policy") {
              return errorEnvelopeResult({ errorCode: "POLICY_DENIED", category: "policy", error: "nope" });
            }
            return errorEnvelopeResult({ errorCode: "WAIT_TIMEOUT", category: "timeout", error: "timed out" });
          }),
        },
        { sampleDiagnostics: throwingSampler },
      );

      const uRes = await errPipe.execute("s1", "wait_for", { selector: "#unknown" });
      expect(uRes.isError).toBe(true);
      expect(throwingSampler).not.toHaveBeenCalled();

      const pRes = await errPipe.execute("s1", "wait_for", { selector: "#policy" });
      expect(pRes.isError).toBe(true);
      expect(throwingSampler).not.toHaveBeenCalled();

      const tRes = await errPipe.execute("s1", "wait_for", { selector: "#timeout" });
      expect(tRes.isError).toBe(true);
      expect(throwingSampler).toHaveBeenCalledTimes(1);
      expect(JSON.parse(firstText(tRes)).errorCode).toBe("WAIT_TIMEOUT");
    });

    it("Round-2 P0 安全闭环：不支持 dialogAction 的只读工具在参数校验即拒，既有文件 A→B 替换与祖先替换在锁内即拒", async () => {
      const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-r2-ws-")));
      const iso = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-r2-iso-")));
      tmpDirs.push(ws, iso);

      // 1) find 传 dialogAction='accept' 必须在参数校验阶段即被拦截，绝不触碰审批或 dispatch
      const acceptSpy = vi.fn(async () => undefined);
      const dispatchSpy = vi.fn(async () => textResult("should-not-run"));
      const { host: hFind, pages, page } = makeHost();
      pages.get("s1")!.registerPendingDialog(page, {
        accept: acceptSpy,
        dismiss: vi.fn(async () => undefined),
        type: () => "confirm",
      } as unknown as Dialog);
      const findRes = await new ToolPipeline(hFind, { dispatch: dispatchSpy }).execute("s1", "find", {
        query: "x",
        dialogAction: "accept",
      });
      expect(findRes.isError).toBe(true);
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(acceptSpy).not.toHaveBeenCalled();

      // 2) 既有文件 A 审批期间被替换为新文件 B（targetDevIno 变化）：锁内必须拦截且不调用 dispatch
      const existingA = join(ws, "a.png");
      writeFileSync(existingA, "FILE_A", "utf8");
      const dispatchSwap = vi.fn(async () => textResult("wrote"));
      const { host: hSwap } = makeHost({
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: vi.fn(async () => {
          const replacement = join(ws, "b.png");
          writeFileSync(replacement, "FILE_B", "utf8");
          renameSync(replacement, existingA);
          return { approved: true };
        }),
      });
      const swapRes = await new ToolPipeline(hSwap, { dispatch: dispatchSwap }).execute("s1", "take_screenshot", {
        filePath: existingA,
      });
      expect(swapRes.isError).toBe(true);
      expect(dispatchSwap).not.toHaveBeenCalled();

      // 3) 不存在子目录的最近现存祖先在审批期间被替换：锁内必须拦截
      const anc = join(ws, "anc");
      mkdirSync(anc);
      const deepTarget = join(anc, "x", "y", "shot.png");
      const dispatchAnc = vi.fn(async () => textResult("wrote"));
      const { host: hAnc } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: vi.fn(async () => {
          renameSync(anc, join(ws, "anc-old"));
          mkdirSync(anc);
          return { approved: true };
        }),
      });
      const ancRes = await new ToolPipeline(hAnc, { dispatch: dispatchAnc }).execute("s1", "take_screenshot", {
        filePath: deepTarget,
      });
      expect(ancRes.isError).toBe(true);
      expect(dispatchAnc).not.toHaveBeenCalled();
    });

    it("certificateFingerprint 以 AgentCertificateTrust 为单一真源，透传真实 optionId 且拒绝 managed/隔离页签", async () => {
      const args = { url: "https://localhost:8443/app", certificateFingerprint: "sha256/AbCdEf" };
      let sessionTrusted = false;
      const seenSessionScopes: Array<boolean | undefined> = [];
      let nextOptionId = "allow_session";
      const reqSpy = vi.fn(async (_sid, _def, _args, _reason, _memKey?: string) => ({
        approved: true,
        optionId: nextOptionId,
      }));
      const dispatch = vi.fn(async (call) => {
        seenSessionScopes.push(call.execution.approvedCertSessionScope);
        if (call.execution.approvedCertSessionScope) sessionTrusted = true;
        return textResult("navigated");
      });
      const { host: h } = makeHost({
        host: {
          mode: "builtin",
          running: true,
          setExitHook: vi.fn(),
          ensure: async () => 0,
          stop: vi.fn(),
          agentListTabs: () => [],
          agentListTargets: () => [],
        } as unknown as BrowserExecuteHost["host"],
        getSessionInfo: () => ({ engine: "claude", permissionMode: "yolo", planMode: false }),
        requestApproval: reqSpy,
        isCertificateTrusted: (_sid, _def, callArgs) =>
          sessionTrusted &&
          typeof callArgs.url === "string" &&
          new URL(callArgs.url).origin === "https://localhost:8443" &&
          callArgs.certificateFingerprint === "sha256/AbCdEf",
      });
      const pipe = new ToolPipeline(h, { dispatch });

      // 预置陈旧 grants 键绝不能跳过证书审批（防止 destroyGroup 后从 GrantMemory 复活）
      h.grants.add("s1|cert:https://localhost:8443|sha256/AbCdEf");
      nextOptionId = "allow";
      const rOnce = await pipe.execute("s1", "navigate_page", args);
      expect(rOnce.isError).toBeUndefined();
      expect(reqSpy).toHaveBeenCalledTimes(1);
      expect(reqSpy.mock.calls[0]?.[4]).toBe("s1|cert:https://localhost:8443|sha256/AbCdEf");
      expect(seenSessionScopes).toEqual([false]);

      // 点 allow_session 后执行段收到 true 并写入权威信任，后续同源同指纹免审批
      nextOptionId = "allow_session";
      const r1 = await pipe.execute("s1", "navigate_page", args);
      expect(r1.isError).toBeUndefined();
      expect(reqSpy).toHaveBeenCalledTimes(2);
      expect(seenSessionScopes).toEqual([false, true]);

      const r2 = await pipe.execute("s1", "navigate_page", { ...args, url: "https://localhost:8443/other" });
      expect(r2.isError).toBeUndefined();
      const r3 = await pipe.execute("s1", "new_page", { ...args, url: "https://localhost:8443/tab2" });
      expect(r3.isError).toBeUndefined();
      expect(reqSpy).toHaveBeenCalledTimes(2);

      // 换端口或换指纹仍必须重新审批
      const r4 = await pipe.execute("s1", "navigate_page", {
        url: "https://localhost:9443/app",
        certificateFingerprint: "sha256/AbCdEf",
      });
      expect(r4.isError).toBeUndefined();
      expect(reqSpy).toHaveBeenCalledTimes(3);

      // managed 模式携带 certificateFingerprint 在审批前直接返 CAPABILITY_UNSUPPORTED
      const managedReq = vi.fn(async () => ({ approved: true, optionId: "allow_session" }));
      const { host: hManaged } = makeHost({
        host: {
          mode: "managed",
          running: true,
          setExitHook: vi.fn(),
          ensure: async () => 9222,
          stop: vi.fn(),
        } as unknown as BrowserExecuteHost["host"],
        requestApproval: managedReq,
      });
      const rManaged = await new ToolPipeline(hManaged, { dispatch: vi.fn(async () => textResult("nope")) }).execute(
        "s1",
        "navigate_page",
        args,
      );
      expect(rManaged.isError).toBe(true);
      expect(JSON.parse(firstText(rManaged)).errorCode).toBe("CAPABILITY_UNSUPPORTED");
      expect(managedReq).not.toHaveBeenCalled();
      expect(hManaged.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({ name: "navigate_page" }),
        expect.any(String),
        expect.any(Number),
        false,
        expect.stringContaining("CAPABILITY_UNSUPPORTED"),
        "s1",
        expect.any(Boolean),
        args,
        undefined,
      );

      // new_page({ isolatedContext: true, certificateFingerprint }) 在审批前直接返 CAPABILITY_UNSUPPORTED
      const isoReq = vi.fn(async () => ({ approved: true, optionId: "allow_session" }));
      const { host: hIso } = makeHost({
        host: {
          mode: "builtin",
          running: true,
          setExitHook: vi.fn(),
          ensure: async () => 0,
          stop: vi.fn(),
          agentListTabs: () => [],
          agentListTargets: () => [],
        } as unknown as BrowserExecuteHost["host"],
        requestApproval: isoReq,
      });
      const rIso = await new ToolPipeline(hIso, { dispatch: vi.fn(async () => textResult("nope")) }).execute(
        "s1",
        "new_page",
        { ...args, isolatedContext: true },
      );
      expect(rIso.isError).toBe(true);
      expect(JSON.parse(firstText(rIso)).errorCode).toBe("CAPABILITY_UNSUPPORTED");
      expect(isoReq).not.toHaveBeenCalled();

      // 在途 new_page 证书审批跨组销毁/重建后失效，绝不进入 dispatch 写入新组信任（KM P1-2）
      let groupToken = "0:0:1";
      const npDispatch = vi.fn(async () => textResult("created"));
      const { host: hNpDestroy } = makeHost({
        host: {
          mode: "builtin",
          running: true,
          setExitHook: vi.fn(),
          ensure: async () => 0,
          stop: vi.fn(),
          agentListTabs: () => [],
          agentListTargets: () => [],
        } as unknown as BrowserExecuteHost["host"],
        getSessionInfo: () => ({ engine: "claude", permissionMode: "yolo", planMode: false }),
        captureCertGroupToken: () => groupToken,
        requestApproval: async () => {
          groupToken = "0:1:2";
          return { approved: true, optionId: "allow_session" };
        },
      });
      const rNpStale = await new ToolPipeline(hNpDestroy, { dispatch: npDispatch }).execute(
        "s1",
        "new_page",
        args,
      );
      expect(rNpStale.isError).toBe(true);
      expect(npDispatch).not.toHaveBeenCalled();

      // navigate_page 目标页为隔离页签时返 CAPABILITY_UNSUPPORTED；但活动页是隔离页签且显式传普通 pageId 时不得误拦
      const normalTarget = fakePage();
      const isoTarget = fakePage();
      const navIsoReq = vi.fn(async () => ({ approved: true, optionId: "allow" }));
      const { host: hNavIso, pages: navIsoPages } = makeHost({
        host: {
          mode: "builtin",
          running: true,
          setExitHook: vi.fn(),
          ensure: async () => 0,
          stop: vi.fn(),
          agentListTabs: () => [],
          agentListTargets: () => [],
        } as unknown as BrowserExecuteHost["host"],
        requestApproval: navIsoReq,
        resolveProbePage: async (_sid, _tool, callArgs) =>
          callArgs?.pageId ? normalTarget : isoTarget,
      });
      const bIso = navIsoPages.get("s1")!;
      bIso.builtinPageMeta.set(isoTarget, {
        targetId: "t-iso",
        tabId: "tab-iso",
        epoch: 1,
        owner: "agent",
        active: true,
        url: "https://localhost:8443/iso",
        title: "Iso",
        partitionOverride: "iso-agent:s1:1",
      });
      bIso.setActivePage(isoTarget, "p-iso");
      const rActiveIso = await new ToolPipeline(hNavIso, { dispatch: vi.fn(async () => textResult("nope")) }).execute(
        "s1",
        "navigate_page",
        args,
      );
      expect(rActiveIso.isError).toBe(true);
      expect(JSON.parse(firstText(rActiveIso)).errorCode).toBe("CAPABILITY_UNSUPPORTED");
      expect(navIsoReq).not.toHaveBeenCalled();
      expect(hNavIso.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({ name: "navigate_page" }),
        expect.any(String),
        expect.any(Number),
        false,
        expect.stringContaining("CAPABILITY_UNSUPPORTED"),
        "s1",
        expect.any(Boolean),
        args,
        undefined,
      );

      const normalRec = hNavIso.ledger.bind(normalTarget, { owner: "s1", origin: "browser", ownsPage: true });
      hNavIso.preparePageTarget = async (_sid, _def, _args, execution) => {
        execution.explicitTarget = {
          page: normalTarget,
          pageId: normalRec.id,
          ps: bIso.ensurePageSession(normalTarget, normalRec.id),
          wasThawed: false,
        };
        return undefined;
      };
      const rExplicitNormal = await new ToolPipeline(hNavIso, { dispatch: vi.fn(async () => textResult("ok")) }).execute(
        "s1",
        "navigate_page",
        { ...args, pageId: normalRec.id },
      );
      expect(rExplicitNormal.isError).toBeUndefined();
      expect(navIsoReq).toHaveBeenCalledTimes(1);
    });

    it("预置目录记忆跳过审批后锁内仍拦住 new->exists 漂移；兄弟目录互不串键；YOLO responseFilePath 仍挂域过滤", async () => {
      const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-dir-ws-")));
      const dirA = join(ws, "a");
      const dirB = join(ws, "b");
      mkdirSync(dirA);
      mkdirSync(dirB);
      const iso = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-pipe-dir-iso-")));
      tmpDirs.push(ws, iso);

      // 1) 预置 dirA 记忆，跳过审批后在锁前（dispatch 前）文件突然出现 → 锁内必拒且绝不 dispatch
      const targetA = join(dirA, "shot.png");
      const req1 = vi.fn(async () => ({ approved: true, optionId: "allow" }));
      const disp1 = vi.fn(async () => textResult("wrote"));
      const { host: h1 } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: req1,
        resolveProbePage: async () => {
          writeFileSync(targetA, "PREEXISTING", "utf8");
          return undefined;
        },
      });
      // 用 inspect/preparePageTarget 在拿到 saveTarget 后、入锁前制造文件
      h1.preparePageTarget = async () => {
        writeFileSync(targetA, "APPEARED_BEFORE_LOCK", "utf8");
        return undefined;
      };
      h1.grants.add(`s1|save:take_screenshot:dir:${pathKeyOf(dirA)}`);
      const rDrift = await new ToolPipeline(h1, { dispatch: disp1 }).execute("s1", "take_screenshot", {
        filePath: targetA,
      });
      expect(rDrift.isError).toBe(true);
      expect(req1).not.toHaveBeenCalled();
      expect(disp1).not.toHaveBeenCalled();

      // 2) 兄弟目录 dirB 不命中 dirA 的会话记忆，必须重新弹窗
      const targetB = join(dirB, "shot.png");
      const req2 = vi.fn(async () => ({ approved: true, optionId: "allow" }));
      const { host: h2 } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "default", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: req2,
      });
      h2.grants.add(`s1|save:take_screenshot:dir:${pathKeyOf(dirA)}`);
      const rB = await new ToolPipeline(h2, { dispatch: vi.fn(async () => textResult("ok")) }).execute(
        "s1",
        "take_screenshot",
        { filePath: targetB },
      );
      expect(rB.isError).toBeUndefined();
      expect(req2).toHaveBeenCalledTimes(1);

      // 3) YOLO 下 get_network({ responseFilePath }) 命中按域+目录授权后仍必须挂 networkOriginFilter
      const netOut = join(dirA, "net.json");
      let seenOriginFilter: unknown;
      const req3 = vi.fn(async () => ({ approved: true, optionId: "allow" }));
      const { host: h3 } = makeHost({
        getSessionInfo: () => ({ engine: "claude", permissionMode: "yolo", planMode: false }),
        uploadRoots: () => [ws],
        payloadDir: () => iso,
        requestApproval: req3,
        inspectContextHost: async () => "a.example",
        inspectContextSnapshot: async () => ({
          host: "a.example",
          origin: "https://a.example",
          hadPage: true,
        }),
      });
      h3.grants.add(`s1|inspect:get_network_body:a.example:dir:${pathKeyOf(dirA)}`);
      const rNet = await new ToolPipeline(h3, {
        dispatch: vi.fn(async (call) => {
          seenOriginFilter = call.execution.networkOriginFilter;
          return textResult("ok");
        }),
      }).execute("s1", "get_network", { requestId: "r1", responseFilePath: netOut });
      expect(rNet.isError).toBeUndefined();
      expect(req3).not.toHaveBeenCalled();
      expect(seenOriginFilter).toEqual({ expectedOrigin: "https://a.example" });
    });
  });
});
