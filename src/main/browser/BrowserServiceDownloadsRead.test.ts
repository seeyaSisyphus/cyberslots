/**
 * Step 3.3 端到端测试：`downloads({ action: "read", id })` 与 `mock_route(continueHeaders)`
 * 在完整 BrowserService + ToolPipeline + browserToolRunner 链路中的安全不变量：
 * 1. `devtoolsReadPolicy === "off"`：downloads 保留在 visibleTools（list/wait/verify 可用），
 *    但 `downloads({ action: "read" })` 在执行入口按 `effectiveTier === "inspect"` 直接拒绝；
 * 2. `auto` / `yolo` + `devtoolsWhitelist` 下 `downloads(read)` 首次仍须审批（allow 不记忆；allow_session 按真实下载来源 origin 归键），
 *    审批卡预览披露 8 KB/脱敏/不回传路径；
 * 3. 退出 early dispatch，进入 inspect 后置复核链：审批等待期间跨源导航直接拒绝且绝不调用 agentDownloadRead；
 * 4. 透传 `originTabKey`（显式 `pageId` 非粘性直达不改 `selectedPageId`，隐式从 `expectedBuiltinTarget`/`builtinPageMeta` 提取）；
 * 5. `mock_route(continueHeaders)` 在 yolo 下单条与 batch 均强制逐次审批，审批摘要/原因绝不回显头值。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Page } from "playwright-core";
import { afterAll, describe, expect, it, vi } from "vitest";

const dlTmp = vi.hoisted(() => ({ root: "" }));

vi.mock("electron", () => ({
  app: {
    getPath: () => {
      if (!dlTmp.root) dlTmp.root = mkdtempSync(join(tmpdir(), "cyberslots-dl-read-e2e-"));
      return dlTmp.root;
    },
  },
}));

afterAll(() => {
  if (dlTmp.root) {
    rmSync(dlTmp.root, { recursive: true, force: true });
    dlTmp.root = "";
  }
});

vi.mock("playwright-core", () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock("./BrowserHost", () => ({
  BrowserHost: class {
    mode = "managed";
    running = true;
    setExitHook(): void {}
    async ensure(): Promise<number> {
      return 0;
    }
    stop(): void {}
  },
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from "./BrowserService";
import { FakePage } from "./__fixtures__/fakePage";
import type { BuiltinBrowserHostLike } from "./hostTypes";
import type { PageLedger } from "./pageIdentity";
import type { SessionBucket } from "./sessionBucket";

interface PermEvent {
  requestId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  title?: string;
  browserAction?: {
    tool?: string;
    tier?: string;
    summary?: string;
    outbound?: { captures?: string; endpoint?: string };
  };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function requests(send: ReturnType<typeof vi.fn>): PermEvent[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string } }).event)
    .filter((e) => e?.type === "permission.request") as unknown as PermEvent[];
}

function createBuiltinHarness(opts?: {
  devtoolsReadPolicy?: "off" | "ask" | "session";
  devtoolsWhitelist?: string[];
  permissionMode?: "default" | "auto" | "yolo";
}) {
  const tabA = new FakePage("t-a", { url: "https://app.example/dl-a", title: "Tab A" });
  const tabB = new FakePage("t-b", { url: "https://other.example/dl-b", title: "Tab B" });
  const pageA = tabA as unknown as Page;
  const pageB = tabB as unknown as Page;

  const snapshotSpy = vi.fn(async (_sid: string, _originTabKey?: string) => [
    {
      id: "dl-1",
      name: "data.csv",
      state: "completed" as const,
      receivedBytes: 10,
      totalBytes: 10,
      startedAt: 1,
      endedAt: 2,
      landed: true,
      sizeBytes: 10,
      sizeMatch: true,
      redactedUrl: "https://app.example/data.csv",
      host: "app.example",
    },
  ]);
  const readSpy = vi.fn(async (_sid: string, id: string, originTabKey?: string) => ({
    ok: true as const,
    id,
    name: "data.csv",
    sizeBytes: 10,
    readBytes: 10,
    truncated: false,
    content: `origin=${originTabKey ?? "none"}`,
    redactedUrl: "https://app.example/data.csv",
    host: "app.example",
  }));

  const builtinHost: BuiltinBrowserHostLike = {
    mode: "builtin",
    running: true,
    setExitHook: () => undefined,
    ensure: async () => 0,
    stop: () => undefined,
    ensureAgentTab: async () => ({ targetId: "t-a" }),
    agentListTabs: () => [
      {
        targetId: "t-a",
        tabId: "tab-a",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 101,
        url: tabA.url(),
        title: "Tab A",
        owner: "agent",
        active: true,
        visible: true,
      },
      {
        targetId: "t-b",
        tabId: "tab-b",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 102,
        url: tabB.url(),
        title: "Tab B",
        owner: "agent",
        active: false,
        visible: false,
      },
    ],
    agentNewTab: async () => null,
    agentCloseTab: async () => true,
    closeAgentTabs: () => undefined,
    agentMountZeroBounds: () => undefined,
    agentSetBackgroundViewport: () => undefined,
    agentViewReady: () => true,
    onAgentViewReady: () => () => undefined,
    agentDownloadSnapshot: snapshotSpy,
    agentDownloadVerify: async (_sid, id) => ({
      ok: true,
      id,
      sizeBytes: 10,
      sha256: "abc",
      sizeMatch: true,
    }),
    agentDownloadRead: readSpy,
  };

  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: "builtin",
        warmStart: false,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: opts?.devtoolsReadPolicy ?? "ask",
        devtoolsWhitelist: opts?.devtoolsWhitelist ?? [],
      },
      claudeMcpConfig: "",
    }),
  };

  const svc = new BrowserService(store as never);
  (svc as unknown as { host: BuiltinBrowserHostLike }).host = builtinHost;
  (svc as unknown as { status: string }).status = "running";
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [{ pages: () => [pageA, pageB] }],
  };
  svc.bindSessionResolver(() => ({
    permissionMode: opts?.permissionMode ?? "default",
    planMode: false,
    engine: "codex",
  }));

  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);

  const ledger = (svc as unknown as { ledger: PageLedger }).ledger;
  const ref = (svc as unknown as { refFor: (id: string) => SessionBucket }).refFor("s1");
  ref.origin = "builtin";
  const pageIdA = ledger.bind(pageA, {
    origin: "builtin",
    ownsPage: true,
    owner: "s1",
    builtin: { epoch: 1, tabId: "tab-a" },
  }).id;
  const pageIdB = ledger.bind(pageB, {
    origin: "builtin",
    ownsPage: true,
    owner: "s1",
    builtin: { epoch: 1, tabId: "tab-b" },
  }).id;
  ref.setActivePage(pageA, pageIdA);
  ref.ensurePageSession(pageA, pageIdA);
  ref.ensurePageSession(pageB, pageIdB);
  ref.builtinPageMeta.set(pageA, {
    targetId: "t-a",
    tabId: "tab-a",
    epoch: 1,
    owner: "agent",
    active: true,
    visible: true,
    url: tabA.url(),
    title: "Tab A",
  });
  ref.builtinPageMeta.set(pageB, {
    targetId: "t-b",
    tabId: "tab-b",
    epoch: 1,
    owner: "agent",
    active: false,
    visible: false,
    url: tabB.url(),
    title: "Tab B",
  });

  return { svc, send, tabA, tabB, pageA, pageB, pageIdA, pageIdB, ref, snapshotSpy, readSpy };
}

describe("Step 3.3 E2E：downloads(read) 权限闸、早分发退出、跨源复核与 originTabKey", () => {
  it("devtoolsReadPolicy='off' 时 downloads 仍可见于 visibleTools 且 list 可用，但 action='read' 直接拒绝", async () => {
    const { svc, send, readSpy } = createBuiltinHarness({ devtoolsReadPolicy: "off" });
    const manifest = JSON.parse((svc as unknown as { manifestJson(): string }).manifestJson()) as Array<{ name: string }>;
    expect(manifest.some((t) => t.name === "downloads")).toBe(true);

    const listed = await svc.execute("s1", "downloads", { action: "list" });
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(textOf(listed))).toMatchObject({ ok: true, count: 1 });

    const denied = await svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    expect(denied.isError).toBe(true);
    expect(requests(send)).toHaveLength(0);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("yolo + devtoolsWhitelist 下 downloads(read) 首次仍须审批（点击 allow 不记忆，allow_session 按下载源站生效且异源仍审批）", async () => {
    const { svc, send, readSpy } = createBuiltinHarness({
      devtoolsReadPolicy: "session",
      devtoolsWhitelist: ["app.example"],
      permissionMode: "yolo",
    });

    const pending = svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    const req = requests(send)[0]!;
    expect(req.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject", "allow_session_all"]);
    expect(req.options[1]!.name).toContain("https://app.example");
    expect(req.browserAction?.tier).toBe("inspect");
    expect(req.browserAction?.outbound?.captures).toContain("8 KB");
    expect(req.browserAction?.outbound?.captures).toContain("不回传绝对路径");
    expect(req.browserAction?.outbound?.endpoint).toContain("codex");

    // 点击「本次允许」（allow）不得因 devtoolsReadPolicy='session' 自动写入会话记忆
    svc.answerPermission(req.requestId, "allow");
    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(readSpy).toHaveBeenCalledWith("s1", "dl-1", "1:tab-a");
    expect(JSON.parse(textOf(res))).toMatchObject({
      ok: true,
      id: "dl-1",
      content: "origin=1:tab-a",
    });

    // 第二次调用仍弹卡；此次选 allow_session 后同源第三次直通
    const pending2 = svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(2));
    svc.answerPermission(requests(send)[1]!.requestId, "allow_session");
    expect((await pending2).isError).toBeUndefined();

    const third = await svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    expect(third.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(2);
  });

  it("审批等待期间页面跨源导航：退出早分发进入 inspect 后置复核链直接拒绝，绝不调用 agentDownloadRead", async () => {
    const { svc, send, tabA, readSpy } = createBuiltinHarness({ permissionMode: "default" });

    const pending = svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));

    // 用户审批前页面跳转到异源站点
    tabA.currentUrl = "https://evil.example/hijacked";
    svc.answerPermission(requests(send)[0]!.requestId, "allow");

    const res = await pending;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/变化|changed|导航/i);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("Wave 3 Remediation：auto + devtoolsWhitelist 下 allow 不记忆，allow_session 仅限同下载来源域；off 下 verify 可用；冻结页签绝不自动解冻", async () => {
    // 1) auto + devtoolsWhitelist：allow 不记忆，第二次仍弹卡
    const hAuto = createBuiltinHarness({
      devtoolsReadPolicy: "session",
      devtoolsWhitelist: ["app.example"],
      permissionMode: "auto",
    });
    const p1 = hAuto.svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    await vi.waitFor(() => expect(requests(hAuto.send)).toHaveLength(1));
    expect(requests(hAuto.send)[0]!.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject", "allow_session_all"]);
    hAuto.svc.answerPermission(requests(hAuto.send)[0]!.requestId, "allow");
    expect((await p1).isError).toBeUndefined();

    const p2 = hAuto.svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    await vi.waitFor(() => expect(requests(hAuto.send)).toHaveLength(2));
    hAuto.svc.answerPermission(requests(hAuto.send)[1]!.requestId, "reject");
    expect((await p2).isError).toBe(true);

    // 2) devtoolsReadPolicy='off' 下 verify 仍可用，read 报未知工具拒绝
    const hOff = createBuiltinHarness({ devtoolsReadPolicy: "off" });
    const ver = await hOff.svc.execute("s1", "downloads", { action: "verify", id: "dl-1" });
    expect(ver.isError).toBeUndefined();
    const offRead = await hOff.svc.execute("s1", "downloads", { action: "read", id: "dl-1" });
    expect(offRead.isError).toBe(true);
    expect(textOf(offRead)).toMatch(/未知工具|Unknown tool/);

    // 3) 冻结页签调用 downloads(read, pageId) 绝不调用 agentThawTab，直接 fail-closed
    const hFrozen = createBuiltinHarness({ permissionMode: "default" });
    const thawSpy = vi.fn(() => true);
    const host = (hFrozen.svc as unknown as { host: BuiltinBrowserHostLike }).host;
    host.agentThawTab = thawSpy;
    host.agentListTabs = () => [
      {
        targetId: "t-a",
        tabId: "tab-a",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 101,
        url: hFrozen.tabA.url(),
        title: "Tab A",
        owner: "agent",
        active: true,
        visible: true,
      },
      {
        targetId: "t-b",
        tabId: "tab-b",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 102,
        url: hFrozen.tabB.url(),
        title: "Tab B",
        owner: "agent",
        active: false,
        visible: false,
        frozen: true,
      },
    ];
    const frozenRes = await hFrozen.svc.execute("s1", "downloads", {
      action: "read",
      id: "dl-1",
      pageId: hFrozen.pageIdB,
    });
    expect(frozenRes.isError).toBe(true);
    expect(thawSpy).not.toHaveBeenCalled();
    expect(hFrozen.readSpy).not.toHaveBeenCalled();
  });

  it("显式 pageId 直达目标页透传其 originTabKey，绝不改 selectedPageId", async () => {
    const { svc, send, pageIdA, pageIdB, ref, readSpy } = createBuiltinHarness({
      permissionMode: "default",
    });
    expect(ref.selectedPageId).toBe(pageIdA);

    const pending = svc.execute("s1", "downloads", { action: "read", id: "dl-1", pageId: pageIdB });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    svc.answerPermission(requests(send)[0]!.requestId, "allow");

    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(readSpy).toHaveBeenCalledWith("s1", "dl-1", "1:tab-b");
    expect(ref.selectedPageId).toBe(pageIdA);
  });

  it("mock_route(continueHeaders) 在 yolo 下单条与 batch 均强制逐次审批且审批卡绝不回显头值", async () => {
    const { svc, send } = createBuiltinHarness({ permissionMode: "yolo" });
    const secretVal = "NEVER_ECHO_CONTINUE_HEADER_VAL_42";

    const p1 = svc.execute("s1", "mock_route", {
      urlPattern: "/api/header-test",
      continueHeaders: { "X-Env-Flag": secretVal },
    });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    const req1 = requests(send)[0]!;
    expect(req1.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);
    expect(JSON.stringify(req1)).toContain("X-Env-Flag");
    expect(JSON.stringify(req1)).not.toContain(secretVal);
    svc.answerPermission(req1.requestId, "reject");
    expect((await p1).isError).toBe(true);

    const p2 = svc.execute("s1", "mock_route", {
      batch: [
        { urlPattern: "/api/a", body: "ok" },
        { urlPattern: "/api/b", continueHeaders: { "X-Batch-Flag": secretVal } },
      ],
    });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(2));
    const req2 = requests(send)[1]!;
    expect(req2.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);
    expect(JSON.stringify(req2)).toContain("X-Batch-Flag");
    expect(JSON.stringify(req2)).not.toContain(secretVal);
    svc.answerPermission(req2.requestId, "reject");
    expect((await p2).isError).toBe(true);
  });

  it("敏感 fill 与 click(repeat>1) 支持按精确源站 allow_session：同源免再弹，异源仍弹，且不污染 tool:fill / tool:click", async () => {
    const { svc, send, pageIdA, pageIdB } = createBuiltinHarness({ permissionMode: "yolo" });
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);

    // 1) sensitive fill on https://app.example -> grant allow_session
    const f1 = svc.execute("s1", "fill", { pageId: pageIdA, selector: "#p", value: "secret1" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject", "allow_session_all"]);
    expect(requests(send)[0]!.options[1]!.name).toContain("https://app.example");
    svc.answerPermission(requests(send)[0]!.requestId, "allow_session");
    expect((await f1).isError).toBeUndefined();

    // Same origin #pw -> NO second prompt
    const f2 = await svc.execute("s1", "fill", { pageId: pageIdA, selector: "#pw", value: "secret2" });
    expect(f2.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(1);
    const grants = (svc as unknown as { grants: { has: (k: string) => boolean } }).grants;
    expect(grants.has("s1|tool:fill")).toBe(false);

    // Different origin https://other.example -> MUST prompt again
    const f3 = svc.execute("s1", "fill", { pageId: pageIdB, selector: "#p", value: "secret3" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(2));
    expect(requests(send)[1]!.options[1]!.name).toContain("https://other.example");
    svc.answerPermission(requests(send)[1]!.requestId, "reject");
    expect((await f3).isError).toBe(true);

    // 2) click(repeat>1) on https://app.example -> grant allow_session
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => false);
    const c1 = svc.execute("s1", "click", { pageId: pageIdA, selector: "#btn", repeat: 3 });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(3));
    expect(requests(send)[2]!.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject", "allow_session_all"]);
    expect(requests(send)[2]!.options[1]!.name).toContain("https://app.example");
    svc.answerPermission(requests(send)[2]!.requestId, "allow_session");
    await c1;
    expect(grants.has("s1|tool:click")).toBe(false);

    // Same origin click(repeat>1) -> NO second prompt
    await svc.execute("s1", "click", { pageId: pageIdA, selector: "#btn", repeat: 2 });
    expect(requests(send)).toHaveLength(3);

    // Different origin click(repeat>1) -> MUST prompt again
    const c3 = svc.execute("s1", "click", { pageId: pageIdB, selector: "#btn", repeat: 2 });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(4));
    expect(requests(send)[3]!.options[1]!.name).toContain("https://other.example");
    svc.answerPermission(requests(send)[3]!.requestId, "reject");
    expect((await c3).isError).toBe(true);
  });

  it("allow_session_all 在会话内放行敏感填写与重复点击，但硬底线 get_storage(values=true) 仍强拒无 allow_session_all 选项", async () => {
    const { svc, send, pageIdA, pageIdB } = createBuiltinHarness({ permissionMode: "yolo" });
    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => true);

    const f1 = svc.execute("s1", "fill", { pageId: pageIdA, selector: "#p", value: "secret1" });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(1));
    expect(requests(send)[0]!.options.map((o) => o.optionId)).toEqual([
      "allow",
      "allow_session",
      "reject",
      "allow_session_all",
    ]);
    svc.answerPermission(requests(send)[0]!.requestId, "allow_session_all");
    expect((await f1).isError).toBeUndefined();

    // Cross-origin sensitive fill & repeated click now pass without prompting
    const f2 = await svc.execute("s1", "fill", { pageId: pageIdB, selector: "#p", value: "secret2" });
    expect(f2.isError).toBeUndefined();
    expect(requests(send)).toHaveLength(1);

    (svc as unknown as { probeActionSensitive: unknown }).probeActionSensitive = vi.fn(async () => false);
    await svc.execute("s1", "click", { pageId: pageIdB, selector: "#btn", repeat: 3 });
    expect(requests(send)).toHaveLength(1);

    // Hard floor: get_storage(values=true) STILL prompts with ONLY ['allow', 'reject']
    const s1 = svc.execute("s1", "get_storage", { pageId: pageIdA, values: true, keys: ["token"] });
    await vi.waitFor(() => expect(requests(send)).toHaveLength(2));
    expect(requests(send)[1]!.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);
    svc.answerPermission(requests(send)[1]!.requestId, "reject");
    expect((await s1).isError).toBe(true);
  });
});
