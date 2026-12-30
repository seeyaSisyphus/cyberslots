/**
 * pageTools & Step 3.2 综合单测：
 * - `new_page(certificateFingerprint)`：信任并重试、指纹失配关闭新建页防泄漏、managed fail-closed、未传指纹返回证书证据；
 * - `evaluate_script({ saveToFile })`：纯内存预留零 0 字节占位、审批拒绝/abort 零磁盘残留、auto/yolo/default/覆写矩阵、
 *   grantKey 绝不复用 `s1|tool:evaluate_script`、不因 `resultLimit` 跳过落盘；
 * - `initScript` 增删查 CRUD + `session-exclusive` 并发规划；
 * - `navigate_page` 主文档响应头白名单（剔除 Set-Cookie/Authorization，etag 仅输出短哈希）；
 * - `click` `repeat`/`intervalMs` 与隐藏 `<input>` `<label>` 提示；
 * - `frameSelector` 未命中列出可用脱敏 frames。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Frame, Page } from "playwright-core";

import { reserveIsolatedOutputPath } from "./artifactBroker";
import { clickBrowserUid } from "./browserDomTools";
import { resolveTargetFrameForEval } from "./frameTools";
import { runInitScriptCrudAction } from "./initScriptManager";
import { runRepeatedClick, validateClickButtonArg } from "./inputClickOptions";
import { validateNewPageArgs } from "./navArgs";
import { extractSafeMainDocHeaders } from "./navProbe";
import { newPageLedger } from "./pageIdentity";
import { runNewPage, type PageToolHost } from "./pageTools";
import { decideGate, grantKey, requiresPerCallApproval, toolDef, validateArgs } from "./policy";
import { buildSaveTarget } from "./saveTarget";
import { saveEvalResultToFile } from "./scrollPageTool";
import { createSessionBucket } from "./sessionBucket";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { toolSpec } from "./toolSpec";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cs-step32-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeBuiltinNewPageHarness(opts: {
  certError?: { origin: string; host: string; fingerprint: string; error: string; retryUrl: string };
  acceptFingerprint?: string;
  trustScope?: "tab" | "session";
  gotoThrows?: Error;
  gotoDegraded?: boolean;
}) {
  let curUrl = "about:blank";
  let navAttempt = 0;
  let trusted = false;
  const page = {
    url: () => curUrl,
    isClosed: () => false,
    evaluate: vi.fn(async () => ({})),
  } as unknown as Page;

  const closedTabs: string[] = [];
  const ledger = newPageLedger();
  const bucket = createSessionBucket();
  const builtinHost = {
    mode: "builtin" as const,
    agentNewTab: vi.fn(async () => ({ targetId: "tgt-cert", tabId: "tab-cert" })),
    agentCloseTab: vi.fn(async (_sid: string, tabId: string) => {
      closedTabs.push(tabId);
      return true;
    }),
    agentTabQuota: () => undefined,
    agentActivateTab: () => ({ ok: true, visible: true, popped: false }),
    agentMountZeroBounds: () => undefined,
    agentSetBackgroundViewport: () => undefined,
    agentViewReady: () => true,
    ensureAgentTab: async () => ({ targetId: "tgt-cert" }),
    closeAgentTabs: () => undefined,
  };

  const host: PageToolHost = {
    ledger,
    host: builtinHost as never,
    pages: new Map([["s1", bucket]]),
    settings: { get: () => ({ browserUse: { agentTabs: true } }) },
    refFor: () => bucket,
    context: () => ({ pages: () => [page], newPage: async () => page }),
    bindRefPage: (sid, ref, p, owns) => {
      const rec = ledger.bind(p, { origin: "builtin", ownsPage: owns, owner: sid, builtin: { epoch: 1, tabId: "tab-cert" } });
      ref.setActivePage(p, rec.id);
      return rec;
    },
    resetRef: () => undefined,
    repointAppPage: () => undefined,
    clearBuiltinActionBinding: (ref) => {
      ref.setActivePage(undefined);
    },
    setBuiltinActionPage: (sid, ref, p) => {
      const rec = ledger.bind(p, { origin: "builtin", ownsPage: true, owner: sid, builtin: { epoch: 1, tabId: "tab-cert" } });
      ref.setActivePage(p, rec.id);
      ref.builtinPageMeta.set(p, {
        tabId: "tab-cert",
        targetId: "tgt-cert",
        epoch: 1,
        owner: "agent",
        active: true,
        visible: false,
        url: curUrl,
        title: "",
      });
    },
    syncBuiltinPage: async () => page,
    settleDomQuiet: async () => undefined,
    pageActionPending: () => false,
    refreshPageInfo: async () => undefined,
    dropPageCdp: () => undefined,
    applyBuiltinBackgroundViewport: () => undefined,
    certificateError: async () => opts.certError,
    trustCertificate: async (_sid, origin, fp, id, trustOpts) => {
      if (
        opts.acceptFingerprint &&
        fp === opts.acceptFingerprint &&
        origin === "https://selfsigned.local:8443" &&
        id.tabId === "tab-cert"
      ) {
        trusted = true;
        return {
          ok: true,
          certificate: opts.certError!,
          scope: opts.trustScope ?? (trustOpts?.sessionScope ? "session" : "tab"),
        };
      }
      if (!opts.certError) return { ok: false, reason: "not-found" };
      return { ok: false, reason: "fingerprint-mismatch" };
    },
    gotoResolvingLostLifecycle: async (_p, url) => {
      navAttempt++;
      if (opts.gotoThrows) {
        throw opts.gotoThrows;
      }
      if (opts.gotoDegraded) {
        curUrl = "chrome-error://chromewebdata/";
        return;
      }
      if (!trusted) {
        curUrl = "chrome-error://chromewebdata/";
        throw new Error("net::ERR_CERT_AUTHORITY_INVALID");
      }
      curUrl = url;
    },
  };

  return { host, bucket, closedTabs, getNavAttempts: () => navAttempt };
}

describe("Step 3.2 — new_page(certificateFingerprint)", () => {
  const certErr = {
    origin: "https://selfsigned.local:8443",
    host: "selfsigned.local",
    fingerprint: "SHA256:GOODFP",
    error: "ERR_CERT_AUTHORITY_INVALID",
    retryUrl: "https://selfsigned.local:8443/app",
  };

  it("参数校验与审批策略：仅允许 https、yolo 仍需首次审批、支持按 exact origin+指纹归键且披露 origin/fingerprint", () => {
    expect(validateNewPageArgs({ url: "http://insecure.local", certificateFingerprint: "fp" })).toContain("https");
    expect(validateNewPageArgs({ url: "https://selfsigned.local:8443/app", certificateFingerprint: "   " })).toContain("certificateFingerprint");
    expect(validateNewPageArgs({ url: "https://selfsigned.local:8443/app", certificateFingerprint: "SHA256:GOODFP" })).toBeUndefined();

    const def = toolDef("new_page")!;
    const args = { url: "https://selfsigned.local:8443/app", certificateFingerprint: "SHA256:GOODFP" };
    expect(requiresPerCallApproval(def, args, "yolo", false)).toBe(false);
    expect(grantKey("s1", def, args)).toBe("s1|cert:https://selfsigned.local:8443|SHA256:GOODFP");
    const gate = decideGate(def, args, ["selfsigned.local"], "yolo", false);
    expect(gate.decision).toBe("approve");
    if (gate.decision === "approve") {
      expect(gate.reason).toContain("https://selfsigned.local:8443");
      expect(gate.reason).toContain("SHA256:GOODFP");
    }
  });

  it("匹配指纹：先捕获证书错、按 (epoch,tabId,origin,fp) 临时信任并重试成功", async () => {
    const { host, closedTabs, getNavAttempts } = makeBuiltinNewPageHarness({
      certError: certErr,
      acceptFingerprint: "SHA256:GOODFP",
    });
    const res = await runNewPage(
      host,
      "s1",
      { url: certErr.retryUrl, certificateFingerprint: "SHA256:GOODFP" },
      10_000,
      { width: 1280, height: 800 },
      5_000,
    );
    expect(res.isError).toBeUndefined();
    expect(getNavAttempts()).toBe(2);
    expect(closedTabs).toEqual([]);
    const okText = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(okText).toContain("[certTrust=tab]");
  });

  it("指纹失配：必须关闭新建标签页（防空/错误 tab 泄漏）并返回 CERTIFICATE_FINGERPRINT_MISMATCH", async () => {
    const { host, closedTabs } = makeBuiltinNewPageHarness({
      certError: certErr,
      acceptFingerprint: "SHA256:GOODFP",
    });
    const res = await runNewPage(
      host,
      "s1",
      { url: certErr.retryUrl, certificateFingerprint: "SHA256:WRONG" },
      10_000,
      { width: 1280, height: 800 },
      5_000,
    );
    expect(res.isError).toBe(true);
    expect(closedTabs).toEqual(["tab-cert"]);
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}");
    expect(payload.errorCode).toBe("CERTIFICATE_FINGERPRINT_MISMATCH");
  });

  it("未传指纹落入证书错误页时在 DEGRADED_PAGE 附带 certificate 证据", async () => {
    const { host } = makeBuiltinNewPageHarness({ certError: certErr });
    const res = await runNewPage(
      host,
      "s1",
      { url: certErr.retryUrl },
      10_000,
      { width: 1280, height: 800 },
      5_000,
    );
    expect(res.isError).toBe(true);
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}");
    expect(payload.errorCode).toBe("DEGRADED_PAGE");
    expect(payload.certificate).toMatchObject({ fingerprint: "SHA256:GOODFP", origin: certErr.origin });
  });

  it("certSessionScope=true 附着 [certTrust=session]；非证书抛错与非抛错 chrome-error:// 均保留真实错误（AG P1-B/P1-C）", async () => {
    const sessH = makeBuiltinNewPageHarness({
      certError: certErr,
      acceptFingerprint: "SHA256:GOODFP",
      trustScope: "session",
    });
    const resSess = await runNewPage(
      sessH.host,
      "s1",
      { url: certErr.retryUrl, certificateFingerprint: "SHA256:GOODFP" },
      10_000,
      { width: 1280, height: 800 },
      5_000,
      undefined,
      true,
    );
    expect(resSess.isError).toBeUndefined();
    const sessText = resSess.content[0]?.type === "text" ? resSess.content[0].text : "";
    expect(sessText).toContain("[certTrust=session]");

    // 非证书网络抛错：原样重抛真实网络错误并关闭新建标签页
    const throwH = makeBuiltinNewPageHarness({
      gotoThrows: new Error("net::ERR_CONNECTION_REFUSED"),
    });
    await expect(
      runNewPage(
        throwH.host,
        "s1",
        { url: certErr.retryUrl, certificateFingerprint: "SHA256:GOODFP" },
        10_000,
        { width: 1280, height: 800 },
        5_000,
      ),
    ).rejects.toThrow("ERR_CONNECTION_REFUSED");
    expect(throwH.closedTabs).toEqual(["tab-cert"]);

    // 非抛错 chrome-error:// 降级页：trustCertificate 返 not-found 时必须保留真实 DEGRADED_PAGE，绝不误报 CERTIFICATE_ERROR_NOT_FOUND
    const degradedH = makeBuiltinNewPageHarness({
      gotoDegraded: true,
    });
    const resDeg = await runNewPage(
      degradedH.host,
      "s1",
      { url: certErr.retryUrl, certificateFingerprint: "SHA256:GOODFP" },
      10_000,
      { width: 1280, height: 800 },
      5_000,
    );
    expect(resDeg.isError).toBe(true);
    expect(degradedH.closedTabs).toEqual(["tab-cert"]);
    const degPayload = JSON.parse(resDeg.content[0]?.type === "text" ? resDeg.content[0].text : "{}");
    expect(degPayload.errorCode).toBe("DEGRADED_PAGE");
  });
});

describe("Step 3.2 — evaluate_script saveToFile 3-state & pure-memory reservation", () => {
  it("拒绝空/纯空白 saveToFile；grantKey 绝不复用 s1|tool:evaluate_script；工作区/覆写恒 per_call", async () => {
    const def = toolDef("evaluate_script")!;
    expect(validateArgs(def, { script: "1+1", saveToFile: "" })).toContain("saveToFile");
    expect(validateArgs(def, { script: "1+1", saveToFile: "   " })).toContain("saveToFile");
    expect(validateArgs(def, { script: "1+1", saveToFile: true })).toBeUndefined();
    expect(validateArgs(def, { script: "1+1", saveToFile: "out.txt" })).toBeUndefined();

    const isoDir = makeTmpDir();
    const wsDir = makeTmpDir();
    const existingIsoFile = join(isoDir, "exists.txt");
    writeFileSync(existingIsoFile, "old");

    // 1. saveToFile: true 纯内存预留：磁盘绝不创建 0 字节文件，buildSaveTarget 见 exists===false
    const resv = reserveIsolatedOutputPath("s1", "eval-result", "txt", isoDir);
    expect(existsSync(resv.path)).toBe(false);
    const isoTarget = await buildSaveTarget(resv.path, isoDir);
    expect(isoTarget.isolated).toBe(true);
    expect(isoTarget.exists).toBe(false);

    // 隔离非覆写：default 审批且 grantKey 与 s1|tool:evaluate_script 隔离；auto/yolo 放行
    const isoKey = grantKey("s1", def, { script: "1", saveToFile: true }, undefined, isoTarget);
    expect(isoKey).toBe("s1|save:evaluate_script:isolated");
    expect(isoKey).not.toBe("s1|tool:evaluate_script");
    expect(decideGate(def, { script: "1", saveToFile: true }, [], "default", false, isoTarget).decision).toBe("approve");
    expect(decideGate(def, { script: "1", saveToFile: true }, [], "auto", false, isoTarget).decision).toBe("allow");
    expect(decideGate(def, { script: "1", saveToFile: true }, [], "yolo", false, isoTarget).decision).toBe("allow");

    // 2. 工作区新建文件按父目录独立归键（绝不复用 s1|tool:evaluate_script），auto/yolo 直通；覆写既有文件仍恒 per_call
    const wsTarget = await buildSaveTarget(join(wsDir, "out.txt"), isoDir);
    expect(wsTarget.isolated).toBe(false);
    expect(wsTarget.exists).toBe(false);
    expect(requiresPerCallApproval(def, { script: "1", saveToFile: join(wsDir, "out.txt") }, "yolo", false, wsTarget)).toBe(false);
    const wsKey = grantKey("s1", def, { script: "1", saveToFile: join(wsDir, "out.txt") }, undefined, wsTarget);
    expect(wsKey).toMatch(/^s1\|save:evaluate_script:dir:/);
    expect(wsKey).not.toBe("s1|tool:evaluate_script");
    expect(decideGate(def, { script: "1", saveToFile: join(wsDir, "out.txt") }, [], "default", false, wsTarget).decision).toBe("approve");
    expect(decideGate(def, { script: "1", saveToFile: join(wsDir, "out.txt") }, [], "yolo", false, wsTarget).decision).toBe("allow");

    const existingWsFile = join(wsDir, "existing.txt");
    writeFileSync(existingWsFile, "old-ws");
    const wsExistingTarget = await buildSaveTarget(existingWsFile, isoDir);
    expect(wsExistingTarget.exists).toBe(true);
    expect(requiresPerCallApproval(def, { script: "1", saveToFile: existingWsFile }, "yolo", false, wsExistingTarget)).toBe(true);
    expect(grantKey("s1", def, { script: "1", saveToFile: existingWsFile }, undefined, wsExistingTarget)).toBeUndefined();
    expect(decideGate(def, { script: "1", saveToFile: existingWsFile }, [], "yolo", false, wsExistingTarget).decision).toBe("approve");

    const overwriteTarget = await buildSaveTarget(existingIsoFile, isoDir);
    expect(overwriteTarget.exists).toBe(true);
    expect(requiresPerCallApproval(def, { script: "1", saveToFile: existingIsoFile }, "yolo", false, overwriteTarget)).toBe(true);
    expect(grantKey("s1", def, { script: "1", saveToFile: existingIsoFile }, undefined, overwriteTarget)).toBeUndefined();

    // 审批拒绝/abort 时仅 release 内存预留，磁盘零残留
    resv.release();
    expect(existsSync(resv.path)).toBe(false);
  });

  it("saveEvalResultToFile 完整落盘（不因 resultLimit 跳过）并返回 slice + filePath", async () => {
    const isoDir = makeTmpDir();
    const resv = reserveIsolatedOutputPath("s1", "eval-result", "txt", isoDir);
    try {
      const target = await buildSaveTarget(resv.path, isoDir);
      const raw = await saveEvalResultToFile({
        targetPath: resv.path,
        text: "ABCDEFGHIJ1234567890",
        pageId: "p1",
        saveTarget: target,
        isolatedRoot: isoDir,
        sliceOpts: { resultOffset: 2, resultLimit: 5 },
      });
      const parsed = JSON.parse(raw);
      expect(parsed.savedToFile).toBe(true);
      expect(parsed.filePath).toBe(resv.path);
      expect(parsed.slice).toBe("CDEFG");
      expect(readFileSync(resv.path, "utf8")).toBe("ABCDEFGHIJ1234567890");
    } finally {
      resv.release();
    }
  });
});

describe("Step 3.2 — initScript CRUD, main-doc headers, click repeat/label hint, frameSelector list", () => {
  it("initScript CRUD：session 写命中 session-exclusive，支持 add / list / remove 跨页同步", async () => {
    expect(
      toolSpec("evaluate_script")?.concurrencyPlan({ initScriptAction: "add", initScriptScope: "session" }),
    ).toBe("session-exclusive");

    const p1 = { isClosed: () => false } as unknown as Page;
    const p2 = { isClosed: () => false } as unknown as Page;
    const { bucket, session: ps1 } = createTestPageSession(p1);
    bucket.ensurePageSession(p2, "p2");
    const addedCalls: string[] = [];
    const removedCalls: string[] = [];
    let seq = 0;
    const fakeCdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          const id = `cdp-${++seq}`;
          addedCalls.push(String(params?.source ?? ""));
          return { identifier: id };
        }
        if (method === "Page.removeScriptToEvaluateOnNewDocument") {
          removedCalls.push(String(params?.identifier ?? ""));
        }
        return {};
      }),
    } as unknown as CDPSession;

    const addRes = await runInitScriptCrudAction({
      ref: bucket,
      ps: ps1,
      page: p1,
      pageId: "p1",
      args: {
        initScriptAction: "add",
        initScriptScope: "session",
        initScriptId: "boot",
        initScriptSource: "window.__boot = true;",
      },
      getCdp: async () => fakeCdp,
      pageIdOf: (p) => (p === p1 ? "p1" : "p2"),
    });
    expect(JSON.parse(addRes.content[0]!.type === "text" ? addRes.content[0]!.text : "{}")).toMatchObject({
      ok: true,
      id: "boot",
      scope: "session",
      appliedPages: 2,
    });
    expect(addedCalls).toHaveLength(2);

    const listRes = await runInitScriptCrudAction({
      ref: bucket,
      ps: ps1,
      page: p1,
      args: { initScriptAction: "list" },
      getCdp: async () => fakeCdp,
      pageIdOf: () => "p1",
    });
    expect(JSON.parse(listRes.content[0]!.type === "text" ? listRes.content[0]!.text : "{}")).toMatchObject({
      ok: true,
      count: 1,
    });

    const rmRes = await runInitScriptCrudAction({
      ref: bucket,
      ps: ps1,
      page: p1,
      args: { initScriptAction: "remove", initScriptId: "boot" },
      getCdp: async () => fakeCdp,
      pageIdOf: () => "p1",
    });
    expect(JSON.parse(rmRes.content[0]!.type === "text" ? rmRes.content[0]!.text : "{}")).toMatchObject({
      ok: true,
      removed: true,
      removedPages: 2,
    });
    expect(removedCalls).toHaveLength(2);
  });

  it("extractSafeMainDocHeaders 严格白名单过滤，剔除 Set-Cookie/Authorization 并短哈希 etag", () => {
    const out = extractSafeMainDocHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "Last-Modified": "Mon, 01 Jan 2026 00:00:00 GMT",
      ETag: '"secret-etag-value"',
      "Set-Cookie": "sid=SUPERSECRET; HttpOnly",
      Authorization: "Bearer TOKEN",
      "X-Internal-Secret": "leak",
    });
    expect(out).toBeDefined();
    expect(out!["content-type"]).toBe("text/html; charset=utf-8");
    expect(out!["cache-control"]).toBe("no-cache");
    expect(out!["last-modified"]).toBe("Mon, 01 Jan 2026 00:00:00 GMT");
    expect(out!.etagHash).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(out)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(out)).not.toContain("TOKEN");
    expect(JSON.stringify(out)).not.toContain("secret-etag-value");
  });

  it("click repeat/intervalMs 总时长硬上限校验与执行循环，以及隐藏 input 的 <label> 提示", async () => {
    expect(validateClickButtonArg("click", { repeat: 21 })).toContain("repeat");
    expect(validateClickButtonArg("click", { repeat: 10, intervalMs: 2000 })).toContain("10000ms");
    expect(validateClickButtonArg("click", { repeat: 3, intervalMs: 10 })).toBeUndefined();

    const hits: number[] = [];
    const run = await runRepeatedClick(3, 0, async (i) => {
      hits.push(i);
      return undefined;
    });
    expect(run).toEqual({ completed: 3 });
    expect(hits).toEqual([0, 1, 2]);

    // 隐藏 <input> 返回关联可见 <label> 提示
    const { session: ref } = createTestPageSession();
    const uid = ref.uidRegistry.getOrAssign("L1_77");
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { ok: false, reason: "hidden", labelHint: '<label> "Agree Terms"' } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const msg = await clickBrowserUid({ getPageCdp: async () => cdp }, ref, {} as Page, uid);
    expect(msg).toContain('Agree Terms');
    expect(msg).toContain("<label>");
  });

  it("frameSelector 未命中时在错误中列出脱敏后的可用 frames", async () => {
    const mainFrame = {
      name: () => "",
      url: () => "https://app.example.com/main?token=SECRET1",
      $: async () => null,
      childFrames: () => [childFrame],
    } as unknown as Frame;
    const childFrame = {
      name: () => "checkout",
      url: () => "https://pay.example.com/frame?api_key=SECRET2",
    } as unknown as Frame;
    const page = {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
    } as unknown as Page;

    await expect(resolveTargetFrameForEval(page, "iframe#missing")).rejects.toThrow(/checkout/);
    try {
      await resolveTargetFrameForEval(page, "iframe#missing");
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      expect(m).toContain("pay.example.com");
      expect(m).not.toContain("SECRET1");
      expect(m).not.toContain("SECRET2");
    }
  });
});
