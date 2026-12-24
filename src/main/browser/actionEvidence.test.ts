import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { ActionEvidenceTracker, captureEvidenceBaseline, diffActionEvidence } from "./actionEvidence";
import { buildOutcomeUnknownResult, resolveActionReceiptDecision } from "./actionReceipt";
import { appendEnvironmentToErrorResult } from "./pageEnvironment";
import { PwDebugCollector } from "./pwDebugCollector";
import { isWriteLikeBrowserTool, SessionGate } from "./sessionGate";
import { textResult } from "./toolResult";
import type { WebEvidenceProjection } from "../util/evidenceProjection";
import type { PageRef } from "./pageRef";
import type { BrowserHostLike } from "./hostTypes";

function proj(overrides: Partial<WebEvidenceProjection> = {}): WebEvidenceProjection {
  return {
    source: "builtin",
    capturedAt: 1000,
    captureReady: true,
    captureEpoch: 1,
    documentSeq: 1,
    consoleClearVersion: 0,
    consoleLastPartialClearCutoff: undefined,
    consoleEvictedSeq: 0,
    networkClearVersion: 0,
    networkLastPartialClearCutoff: undefined,
    netSeq: 1,
    netEvictedSeq: 0,
    consoleErrors: [],
    network: [],
    ...overrides,
  };
}

describe("actionEvidence, actionReceipt & SessionGate", () => {
  it("keeps zero raw URLs in baseline and detects partial clear of in-flight request + eviction + ERR_ABORTED parity", () => {
    const baseProj = proj({
      capturedAt: 1000,
      network: [
        {
          id: "r1",
          hop: 0,
          ts: 100,
          navigationId: 1,
          method: "GET",
          urlHash: "aaa111bbb222",
          terminal: false,
          aborted: false,
          isError: false,
          redactedUrl: "https://secret.example/token",
        },
      ],
    });
    const baseline = captureEvidenceBaseline(baseProj);
    expect(JSON.stringify(baseline)).not.toContain("secret.example");

    const clearedPost = proj({
      capturedAt: 1100,
      networkClearVersion: 1,
      networkLastPartialClearCutoff: 120,
      network: [],
    });
    const clearedDiff = diffActionEvidence(baseline, clearedPost);
    expect(clearedDiff.complete).toBe(false);
    expect(clearedDiff.gaps).toContain("cleared");

    const evictedPost = proj({
      capturedAt: 1100,
      netEvictedSeq: 2,
      network: [
        {
          id: "r2",
          hop: 0,
          ts: 1050,
          navigationId: 1,
          method: "GET",
          urlHash: "ccc333ddd444",
          terminal: true,
          aborted: true,
          isError: false,
        },
      ],
    });
    const evictedDiff = diffActionEvidence(baseline, evictedPost);
    expect(evictedDiff.complete).toBe(false);
    expect(evictedDiff.gaps).toContain("evicted");
    expect(evictedDiff.netErrorsDelta).toBe(0);
  });

  it("captures terminal managed evidence in onPageClosing before pwDebug.detach clears bucket", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      on: (ev: string, fn: (...args: unknown[]) => void) => handlers.set(ev, fn),
      off: (ev: string) => handlers.delete(ev),
    } as unknown as Page;
    const pwDebug = new PwDebugCollector();
    pwDebug.ensureAttached(page);
    const tracker = new ActionEvidenceTracker();
    const ref = { builtinPageMeta: new Map() } as unknown as PageRef;
    const host = { mode: "managed" } as BrowserHostLike;

    const handle = tracker.begin("s1", page, ref, host, pwDebug);
    handlers.get("pageerror")?.(new Error("boom before close"));

    tracker.onPageClosing(page, pwDebug);
    pwDebug.detach(page);

    const diff = tracker.finish(handle, host, pwDebug);
    expect(diff?.consoleErrorsDelta).toBe(1);
    expect(diff?.gaps).toContain("page-closed");
  });

  it("enforces actionReceipt priority table and skips probePageEnvironment on OUTCOME_UNKNOWN", async () => {
    const okRes = textResult("ok");
    const closedVerdict = resolveActionReceiptDecision({
      result: okRes,
      pageClosed: true,
      dialogOpen: true,
      writeDispatched: true,
      settled: true,
      succeeded: true,
      timedOut: true,
      builtinHost: true,
    });
    expect(closedVerdict.kind).toBe("outcome-unknown");

    const dialogVerdict = resolveActionReceiptDecision({
      result: okRes,
      pageClosed: false,
      dialogOpen: true,
      writeDispatched: true,
      settled: false,
      succeeded: false,
      timedOut: false,
      builtinHost: false,
    });
    expect(dialogVerdict.kind).toBe("pending-dialog");

    const afterTimeoutVerdict = resolveActionReceiptDecision({
      result: okRes,
      pageClosed: false,
      dialogOpen: false,
      writeDispatched: true,
      settled: true,
      succeeded: true,
      timedOut: true,
      builtinHost: false,
    });
    expect(afterTimeoutVerdict.kind).toBe("succeeded-degraded");

    const evalFn = vi.fn(async () => ({}));
    const page = { isClosed: () => false, evaluate: evalFn } as unknown as Page;
    const out = await appendEnvironmentToErrorResult(
      buildOutcomeUnknownResult({ reason: "unknown" }),
      page,
    );
    expect(evalFn).not.toHaveBeenCalled();
    const firstItem = out.content[0];
    expect(JSON.parse(firstItem?.type === "text" ? firstItem.text : "{}").errorCode).toBe("OUTCOME_UNKNOWN");
  });

  it("treats pseudo-read mutators as write-like, exempts pure metadata reads on aborted barriers, and isolates call abort", () => {
    expect(isWriteLikeBrowserTool({ name: "hover", tier: "read" }, {})).toBe(true);
    expect(isWriteLikeBrowserTool({ name: "set_viewport", tier: "read" }, {})).toBe(true);
    expect(isWriteLikeBrowserTool({ name: "clear_console", tier: "read" }, {})).toBe(true);
    expect(isWriteLikeBrowserTool({ name: "list_pages", tier: "read" }, {})).toBe(false);

    const gate = new SessionGate();
    const page = {} as Page;
    const phase = gate.beginPhase("s1", true);
    const barrier = gate.beginBarrier("s1", page);
    phase.barrier = barrier;
    const epochBefore = gate.epochOf("s1");
    gate.markCallAborted(phase);
    expect(gate.epochOf("s1")).toBe(epochBefore);
    expect(() => gate.assertWriteAllowed("s1", "click")).toThrow();
    expect(() => gate.assertWriteAllowed("s1", "list_pages")).not.toThrow();
    barrier.settle();
    expect(() => gate.assertWriteAllowed("s1", "click")).not.toThrow();
  });

  it("assigns monotonic consoleErrorSeq across eviction and resets partial clear cutoff on navigation", async () => {
    const { buildBuiltinEvidenceProjection } = await import("../webbrowser/webEvidenceProjection");
    const { purgeNetEntryMeta } = await import("../webbrowser/netCapture");
    const { handleConsoleMessage, handleDidNavigate } = await import("../webbrowser/webSessionPartition");
    const { formatEvidenceDeltaSuffix, appendEvidenceDeltaToResult } = await import("./actionEvidence");

    const tab = {
      captureReady: true,
      captureEpoch: 1,
      debugDocumentSeq: 1,
      debugPreserve: false,
      owner: "user" as const,
      consoleLog: [],
      consoleSeq: 0,
      consoleErrorSeq: 0,
      consoleEvictedSeq: 0,
      consoleErrors: [],
      consoleErrorEntries: [],
      netLog: [],
      netErrors: [],
      netErrorEntries: [],
      netMime: new Map(),
      netExtra: new Map(),
      netFinished: new Set(),
      netHop: new Map(),
      netAbortedIds: new Set(["r1\u00000"]),
      debugPending: { console: [], network: [] },
      debugWatch: false,
    };
    const pushArgs = {
      g: {} as never,
      tab: tab as never,
      level: "error" as const,
      message: "err-item",
      sourceId: "https://a.example/app.js",
      lineNumber: 1,
      debugPush: () => undefined,
      pushState: () => undefined,
    };
    for (let i = 0; i < 101; i++) {
      handleConsoleMessage({ ...pushArgs, message: `err-${i}` });
    }
    expect(tab.consoleErrorEntries).toHaveLength(100);
    expect(tab.consoleEvictedSeq).toBe(1);
    const projAfter101 = buildBuiltinEvidenceProjection(tab as never);
    expect(projAfter101.consoleErrors[0]?.seq).toBe(2);
    expect(projAfter101.consoleErrors[99]?.seq).toBe(101);

    // Diffing against baseline captured at 100 entries only sees 1 new error (seq 101), not 100!
    const base99 = captureEvidenceBaseline(proj({
      consoleEvictedSeq: 0,
      consoleErrors: projAfter101.consoleErrors.slice(0, 99),
    }));
    const evDiff = diffActionEvidence(base99, projAfter101);
    expect(evDiff.consoleErrorsDelta).toBe(1);
    expect(evDiff.gaps).toContain("evicted");

    // purgeNetEntryMeta cleans netAbortedIds for the evicted requestId
    purgeNetEntryMeta(tab as never, "r1");
    expect(tab.netAbortedIds.size).toBe(0);

    // Same-hop 500 -> FAILED is counted once, not twice
    const base500 = captureEvidenceBaseline(proj({
      network: [
        {
          id: "r5",
          hop: 0,
          ts: 10,
          navigationId: 1,
          method: "GET",
          urlHash: "deadbeef1234",
          status: 500,
          terminal: false,
          aborted: false,
          isError: true,
        },
      ],
    }));
    const post500Failed = proj({
      network: [
        {
          id: "r5",
          hop: 0,
          ts: 10,
          navigationId: 1,
          method: "GET",
          urlHash: "deadbeef1234",
          status: 500,
          terminal: true,
          aborted: false,
          isError: true,
          errorTag: "net::ERR_FAILED",
        },
      ],
    });
    expect(diffActionEvidence(base500, post500Failed).netErrorsDelta).toBe(0);

    // handleDidNavigate resets consoleLastPartialClearCutoff
    (tab as { consoleLastPartialClearCutoff?: number; debugPendingDocumentSeq?: number }).consoleLastPartialClearCutoff = 100;
    (tab as { debugPendingDocumentSeq?: number }).debugPendingDocumentSeq = 2;
    handleDidNavigate("s1", tab as never, true, () => undefined);
    expect((tab as { consoleLastPartialClearCutoff?: number }).consoleLastPartialClearCutoff).toBeUndefined();

    // Evidence delta suffix never mutates JSON output
    expect(formatEvidenceDeltaSuffix(evDiff)).toContain("consoleErrors=+1");
    expect(formatEvidenceDeltaSuffix(evDiff)).toContain("evidenceGaps=evicted");
    const jsonOut = appendEvidenceDeltaToResult(textResult('{"ok":true}'), evDiff, true);
    expect(jsonOut.content[0]?.type === "text" ? jsonOut.content[0].text : "").toBe('{"ok":true}');
    const plainOut = appendEvidenceDeltaToResult(textResult("Clicked"), evDiff, true);
    expect(plainOut.content[0]?.type === "text" ? plainOut.content[0].text : "").toContain("[delta]");
  });

  it("BuiltinBrowserHost forwards agentEvidenceProjection and cross-process stillLiveTab omits page-closed", async () => {
    const { BuiltinBrowserHost } = await import("./BuiltinBrowserHost");
    const sampleProj = proj();
    const wb = {
      agentEvidenceProjection: vi.fn(() => sampleProj),
    };
    const bHost = new BuiltinBrowserHost(wb as never);
    expect(bHost.agentEvidenceProjection("s1", 2, "tab-1")).toBe(sampleProj);
    expect(wb.agentEvidenceProjection).toHaveBeenCalledWith("s1", 2, "tab-1");

    const tracker = new ActionEvidenceTracker();
    const page = { url: () => "https://a.example/" } as unknown as Page;
    const ref = { builtinPageMeta: new Map([[page, { epoch: 2, tabId: "tab-1" }]]) } as unknown as PageRef;
    const hostLike = {
      mode: "builtin",
      agentEvidenceProjection: () => sampleProj,
    } as unknown as BrowserHostLike;
    const handle = tracker.begin("s1", page, ref, hostLike, new PwDebugCollector());
    tracker.onPageClosing(page, new PwDebugCollector(), { markClosed: false });
    tracker.markPageClosedIfGone(page, true);
    const diff = tracker.finish(handle, hostLike, new PwDebugCollector());
    expect(diff?.complete).toBe(true);
    expect(diff?.gaps).toEqual([]);
  });

  it("marks approvalPageChanged and assertWriteAllowed errors to skip env probe", async () => {
    const { WriteBarrierBlockedError, isWriteBarrierBlockedError } = await import("./sessionGate");
    const { markSkipErrorEnvProbe } = await import("./pageEnvironment");
    const err = new WriteBarrierBlockedError("busy");
    expect(isWriteBarrierBlockedError(err)).toBe(true);

    const evalFn = vi.fn(async () => ({}));
    const page = { isClosed: () => false, evaluate: evalFn } as unknown as Page;
    await appendEnvironmentToErrorResult(markSkipErrorEnvProbe(textResult("changed", true)), page);
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("tracks PwDebugCollector monotonic consoleErrorSeq/evictedSeq and skips ERR_ABORTED in netErrors", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const page = {
      url: () => "https://a.example/",
      title: async () => "T",
      isClosed: () => false,
      mainFrame: () => ({}),
      on: (ev: string, fn: (...args: unknown[]) => void) => handlers.set(ev, fn),
      off: (ev: string) => handlers.delete(ev),
    } as unknown as Page;
    const pw = new PwDebugCollector();
    pw.ensureAttached(page);
    for (let i = 0; i < 101; i++) {
      handlers.get("pageerror")?.(new Error(`pw-err-${i}`));
    }
    const proj101 = pw.evidenceProjection(page)!;
    expect(proj101.consoleErrors).toHaveLength(100);
    expect(proj101.consoleEvictedSeq).toBe(1);
    expect(proj101.consoleErrors[0]?.seq).toBe(2);
    expect(proj101.consoleErrors[99]?.seq).toBe(101);

    const fakeReq = {
      method: () => "GET",
      url: () => "https://a.example/aborted",
      resourceType: () => "fetch",
      frame: () => ({}),
      headers: () => ({}),
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
    };
    handlers.get("request")?.(fakeReq);
    handlers.get("requestfailed")?.(fakeReq);
    const snap = await pw.networkSnapshot(page);
    expect(snap?.netErrors).toEqual([]);
    expect(snap?.netErrorEntries).toEqual([]);
  });

  it("propagates ActionScope dispatched into barrier so externalSignal abort returns OUTCOME_UNKNOWN", async () => {
    const { createActionScope } = await import("./actionScope");
    const { executeBrowserToolImpl } = await import("./browserExecuteGate");
    const { PageLedger } = await import("./pageIdentity");
    const { GrantMemory } = await import("./policy");

    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      mainFrame: () => ({}),
      on: () => undefined,
      off: () => undefined,
      evaluate: vi.fn(async () => ({})),
    } as unknown as Page;
    const gate = new SessionGate();
    const ledger = new PageLedger();
    const pages = new Map<string, PageRef>([["s-u", { page, origin: "browser", builtinPageMeta: new Map() } as unknown as PageRef]]);
    const ac = new AbortController();
    let releaseAction!: () => void;

    const host = {
      host: { mode: "managed" } as BrowserHostLike,
      settings: { get: () => ({ browserUse: { enabled: true, devtoolsReadPolicy: "on", devtoolsWhitelist: [] }, fsGuard: undefined }) },
      pages,
      ledger,
      sessionGate: gate,
      grants: new GrantMemory(),
      failedScopes: new WeakMap(),
      uploadExecErrors: new WeakSet(),
      uploadRoots: () => [],
      payloadDir: () => "/tmp",
      getStatus: () => "running",
      isConnected: () => true,
      ensure: async () => undefined,
      onChromeGone: () => undefined,
      getError: () => undefined,
      getSessionInfo: () => ({ permissionMode: "yolo" }),
      beginActing: () => 1,
      endActing: () => undefined,
      recordAction: () => undefined,
      requestApproval: async () => ({ approved: true }),
      deniedByApproval: () => ({ error: "denied", result: textResult("denied", true) }),
      resolveProbePage: async () => page,
      probeActionSensitive: async () => false,
      setFocusSessionId: () => undefined,
      run: async (_sid: string, _def: unknown, _args: unknown, _u: unknown, _sa: unknown, _ep: unknown, _sig: AbortSignal, execution: { barrier?: unknown; actionScope?: unknown }) => {
        const scope = createActionScope(
          page,
          { navGraceMs: 0, navLoadCapMs: 50, settleCapMs: 50, totalCapMs: 500, dialogCapMs: 50 },
          { waitNavigated: async () => undefined, settle: async () => undefined, claimPopup: () => undefined },
        );
        execution.actionScope = scope;
        gate.trackWrite("s-u", scope, execution as never);
        return await scope.run(async () => {
          queueMicrotask(() => ac.abort());
          await new Promise<void>((r) => { releaseAction = r; });
          return textResult("done");
        });
      },
    };

    const res = await executeBrowserToolImpl(host as never, "s-u", "click", { uid: 1 }, ac.signal);
    const first = res.content[0];
    expect(JSON.parse(first?.type === "text" ? first.text : "{}").errorCode).toBe("OUTCOME_UNKNOWN");
    releaseAction();
  });

  it("pending-dialog preserves error ok:false on result.isError", () => {
    const errRes = textResult("focus failed", true);
    const verdict = resolveActionReceiptDecision({
      result: errRes,
      pageClosed: false,
      dialogOpen: true,
      writeDispatched: true,
      settled: false,
      succeeded: false,
      timedOut: false,
      builtinHost: false,
    });
    expect(verdict.kind).toBe("pending-dialog");
    expect(verdict.ok).toBe(false);
  });
});
