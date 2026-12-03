/**
 * cyberslots-browser MCP 可视化测试实测问题单（BVT #1–#15）端到端回归测试。
 *
 * 页面替身统一复用共享 `__fixtures__/fakePage.ts`（契约 204），每条断言均指向真实修复变异点（契约 203）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

vi.mock("electron", () => ({
  app: { getPath: () => makeTmp("cs-bvt-userdata-") },
  nativeImage: {
    createFromBuffer: () => ({
      getSize: () => ({ width: 600, height: 300 }),
      toPNG: () => Buffer.from("png"),
    }),
  },
}));

vi.mock("playwright-core", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const ensureAgentTab = vi.fn();
const agentViewReady = vi.fn(() => false);
const onAgentViewReady = vi.fn(() => () => undefined);
const agentListTabs = vi.fn();
const agentNewTab = vi.fn();
const agentCloseTab = vi.fn(async () => true);
const closeAgentTabs = vi.fn();
const agentMountZeroBounds = vi.fn();
const agentSetBackgroundViewport = vi.fn();
const agentActivateTab = vi.fn();
const agentTabQuota = vi.fn();

vi.mock("./hostFactory", () => ({
  createBrowserHost: vi.fn(() => ({
    mode: "builtin",
    running: true,
    setExitHook: vi.fn(),
    ensure: async () => 0,
    stop: vi.fn(),
    ensureAgentTab,
    agentViewReady,
    onAgentViewReady,
    agentListTabs,
    agentNewTab,
    agentCloseTab,
    closeAgentTabs,
    agentMountZeroBounds,
    agentSetBackgroundViewport,
    agentActivateTab,
    agentTabQuota,
  })),
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from "./BrowserService";
import { FakePage, fakeCdpSession } from "./__fixtures__/fakePage";
import { summarizeArgs, toolDef, validateArgs } from "./policy";

beforeEach(() => {
  vi.clearAllMocks();
  agentViewReady.mockReturnValue(false);
});

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function createBuiltinService(
  wsRoot = "",
  cdpOverride?: (method: string, params?: unknown) => Promise<unknown> | undefined,
) {
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: "builtin",
        warmStart: true,
        navWhitelist: ["localhost"],
        agentTabs: true,
        devtoolsReadPolicy: "ask",
      },
      claudeMcpConfig: "",
    }),
  };
  const svc = new BrowserService(store as never, undefined);
  (svc as unknown as { status: string }).status = "running";
  const pages: FakePage[] = [];
  const cdpSent: Array<{ tag: string; method: string; params: unknown }> = [];
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: vi.fn(async () => {
      throw new Error("builtin should not call ctx.newPage");
    }),
    newCDPSession: async (p: FakePage) => {
      const base = fakeCdpSession(p);
      return {
        send: async (method: string, params?: unknown) => {
          cdpSent.push({ tag: p.tag, method, params });
          const custom = cdpOverride?.(method, params);
          if (custom !== undefined) return custom;
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            return { identifier: "init-bvt-1" };
          }
          return base.send(method, params);
        },
        detach: () => base.detach(),
        on: (ev: string, cb: (...a: unknown[]) => void) => base.on(ev, cb),
        off: (ev: string, cb: (...a: unknown[]) => void) => base.off(ev, cb),
        once: (ev: string, cb: (...a: unknown[]) => void) => base.once(ev, cb),
      };
    },
  };
  const addPage = (p: FakePage): FakePage => {
    p.ctx = ctx as never;
    pages.push(p);
    return p;
  };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => undefined,
  };
  svc.attach({ send: vi.fn(), isDestroyed: () => false } as never);
  svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo", root: wsRoot })) as never);
  return { svc, addPage, cdpSent };
}

describe("BVT 实测问题单端到端回归（#3 / #4 / #5 / #6 / #7 / #9 / #10 / #11 / #14 / #15）", () => {
  it("BVT #3/#5：navigate_page / reload / new_page 支持 waitUntil='commit'（跳过 settleDomQuiet 抓骨架态）与静态 html / data:text/html / about:blank（摘要脱敏正文）", async () => {
    // 变异点：若 waitUntil='commit' 未跳过 settleDomQuiet → domQuietCalls > 0；
    // 若 html 未走 Page.setDocumentContent → setDocCalls 断言红；若摘要泄露 HTML 正文 → not.toContain 断言红。
    expect(validateArgs(toolDef("navigate_page")!, { html: "<h1>smoke</h1>" })).toBeUndefined();
    expect(validateArgs(toolDef("navigate_page")!, { url: "data:text/html,<h1>ok</h1>", waitUntil: "commit" })).toBeUndefined();
    expect(validateArgs(toolDef("reload")!, { waitUntil: "commit" })).toBeUndefined();
    expect(validateArgs(toolDef("reload")!, { waitUntil: "bogus" })).toContain("waitUntil");
    expect(summarizeArgs("navigate_page", { html: "<div>SECRET_DOM_TOKEN</div>" })).not.toContain("SECRET_DOM_TOKEN");
    expect(summarizeArgs("navigate_page", { url: "data:text/html,SECRET_INLINE" })).not.toContain("SECRET_INLINE");

    const { svc, addPage, cdpSent } = createBuiltinService();
    let domQuietCount = 0;
    let reloadWaitUntil: string | undefined;
    const p1 = addPage(
      new FakePage("target-1", {
        url: "http://localhost:5173/ui/",
        goto: "navigate",
        evaluate: (fn) => {
          if (typeof fn === "string" && fn.includes("__cyberslotsDomQuiet")) domQuietCount++;
          return true;
        },
      }),
    );
    (p1 as unknown as { reload: (o?: { waitUntil?: string }) => Promise<null> }).reload = async (o) => {
      reloadWaitUntil = o?.waitUntil;
      return null;
    };
    agentListTabs.mockReturnValue([
      {
        targetId: "target-1",
        tabId: "tab-1",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 11,
        url: p1.currentUrl,
        title: "SPA",
        owner: "agent",
        active: false,
        visible: false,
      },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-1", tabId: "tab-1" });

    domQuietCount = 0;
    const navCommit = await svc.execute("s1", "navigate_page", {
      url: "http://localhost:5173/ui/dashboard",
      waitUntil: "commit",
    });
    expect(navCommit.isError).toBeUndefined();
    expect(domQuietCount).toBe(0);

    const reloadCommit = await svc.execute("s1", "reload", { waitUntil: "commit" });
    expect(reloadCommit.isError).toBeUndefined();
    expect(reloadWaitUntil).toBe("commit");
    expect(domQuietCount).toBe(0);

    const navHtml = await svc.execute("s1", "navigate_page", {
      html: "<!doctype html><html><body><div id='bvt-smoke'>ready</div></body></html>",
    });
    expect(navHtml.isError).toBeUndefined();
    const setDoc = cdpSent.find((c) => c.method === "Page.setDocumentContent");
    expect(setDoc?.params).toMatchObject({ frameId: "F1" });
  });

  it("BVT #4/#10/#11：list_pages / show_page / set_viewport 的 visible 与离屏语义一致；换页告警失效 scope='page' Mock；turnEnded 回收后 close_page 幂等成功", async () => {
    const { svc, addPage } = createBuiltinService();
    const tab1 = addPage(
      new FakePage("target-a", {
        url: "http://localhost:5173/ui/a",
        evaluate: (fn) =>
          String(fn) === "true"
            ? true
            : { pageVisible: true, readyState: "complete", innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1 },
      }),
    );
    addPage(new FakePage("target-b", { url: "about:blank", evaluate: () => true }));

    // 宿主面板未展开：宿主 active=true 但真实 visible=false
    agentNewTab.mockResolvedValue({ targetId: "target-a", tabId: "tab-a" });
    agentListTabs.mockReturnValue([
      { targetId: "target-a", tabId: "tab-a", epoch: 1, sessionId: "s1", webContentsId: 21, url: tab1.currentUrl, title: "TabA", owner: "agent", active: true, visible: false },
    ]);
    agentActivateTab.mockReturnValue({ ok: true, visible: false, popped: false });
    await svc.execute("s1", "snapshot", {});

    const listed1 = JSON.parse(textOf(await svc.execute("s1", "list_pages", {}))) as Array<{
      pageId: string;
      visible: boolean;
      evidenceScope: string;
    }>;
    const pageIdA = listed1[0]!.pageId;
    expect(listed1[0]).toMatchObject({
      visible: false,
      evidenceScope: "agent-virtual-viewport",
    });

    const shown = JSON.parse(textOf(await svc.execute("s1", "show_page", { pageId: pageIdA }))) as {
      activated: boolean;
      visible: boolean;
      note?: string;
    };
    expect(shown).toMatchObject({ activated: true, visible: false });
    expect(shown.note).toContain("fromSurface=true");
    expect(shown.note).toContain("surface=page");

    const vpRes = JSON.parse(textOf(await svc.execute("s1", "set_viewport", { width: 1440, height: 900 }))) as {
      visible: boolean;
    };
    expect(vpRes.visible).toBe(false);

    // 在 tab-a 注册默认 scope='page' 的 Mock，再 new_page 打开 tab-b → 回执必须告警原页 scope='page' Mock 在新页不生效
    const mockRes = await svc.execute("s1", "mock_route", { urlPattern: "/api/list", body: "[]" });
    expect(mockRes.isError).toBeUndefined();

    agentNewTab.mockResolvedValue({ targetId: "target-b", tabId: "tab-b" });
    agentListTabs.mockReturnValue([
      { targetId: "target-a", tabId: "tab-a", epoch: 1, sessionId: "s1", webContentsId: 21, url: tab1.currentUrl, title: "TabA", owner: "agent", active: false, visible: false },
      { targetId: "target-b", tabId: "tab-b", epoch: 1, sessionId: "s1", webContentsId: 22, url: "http://localhost:5173/ui/b", title: "TabB", owner: "agent", active: true, visible: false },
    ]);
    const newPageRes = await svc.execute("s1", "new_page", { url: "http://localhost:5173/ui/b" });
    expect(newPageRes.isError).toBeUndefined();
    expect(textOf(newPageRes)).toContain('scope="page"');

    // 回合结束自动回收 agent 标签页后，下一回合清理调用 close_page(pageIdA) 应幂等成功而非报错阻断
    svc.turnEnded("s1");
    const closedAfterTurn = await svc.execute("s1", "close_page", { pageId: pageIdA });
    expect(closedAfterTurn.isError).toBeUndefined();
    expect(JSON.parse(textOf(closedAfterTurn))).toMatchObject({
      pageId: pageIdA,
      closed: true,
      alreadyClosed: true,
    });
  });

  it("BVT #6/#7/#14/#15：scroll_page 自动探测内层容器；evaluate_script 兼容延迟路由跳转与 >4000 字符结构化落盘；clip 截图后 click_at 默认坐标准确映射", async () => {
    const { svc, addPage } = createBuiltinService();
    const moveSpy = vi.fn(async () => undefined);
    const clickSpy = vi.fn(async () => undefined);
    let evalMode: "scroll" | "late-nav" | "allow-nav" | "huge" = "scroll";
    const page = addPage(
      new FakePage("target-main", {
        url: "http://localhost:5173/ui/orders",
        evaluate: async (fn) => {
          const src = String(fn);
          if (src === "true" || src.includes("readyState")) return true;
          if (src.includes("__cyberslotsDomQuiet")) return undefined;
          if (evalMode === "scroll") {
            if (src.includes('kind: "cs-scroll-pre"')) return { kind: "cs-scroll-pre", vw: 1440, vh: 900 };
            if (src.includes('target: "inner-container"')) {
              return {
                ok: true,
                target: "inner-container",
                selector: "main.app-main",
                autoDetected: true,
                before: { left: 0, top: 0 },
                after: { left: 0, top: 600 },
                moved: true,
                atEdge: false,
              };
            }
            return undefined;
          }
          if (evalMode === "late-nav") {
            setTimeout(() => page.emitNavigate("http://localhost:5173/ui/detail"), 130);
            throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation.");
          }
          if (evalMode === "allow-nav") {
            throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation.");
          }
          return { rows: Array.from({ length: 200 }, (_, i) => `row-${i}-${"x".repeat(25)}`) };
        },
      }),
    );
    page.mouse.move = moveSpy;
    page.mouse.click = clickSpy;
    agentListTabs.mockReturnValue([
      { targetId: "target-main", tabId: "tab-m", epoch: 1, sessionId: "s1", webContentsId: 31, url: page.currentUrl, title: "Orders", owner: "agent", active: false, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-main", tabId: "tab-m" });

    // #6: 默认 scroll_page 先移到视口中心，再自动探测 main.app-main 内层滚动并回报结构化偏移
    const scrollRes = await svc.execute("s1", "scroll_page", { direction: "down", amount: 600 });
    expect(scrollRes.isError).toBeUndefined();
    expect(moveSpy).toHaveBeenCalledWith(720, 450);
    expect(JSON.parse(textOf(scrollRes))).toMatchObject({
      ok: true,
      target: "inner-container",
      selector: "main.app-main",
      autoDetected: true,
      moved: true,
    });

    // #7a: 超过 100ms grace 的迟到路由跳转不再误抛异常，返回 { navigated: true, url }
    evalMode = "late-nav";
    const lateNavRes = await svc.execute("s1", "evaluate_script", { script: "document.querySelector('a').click()" });
    expect(lateNavRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(lateNavRes))).toMatchObject({
      navigated: true,
      url: "http://localhost:5173/ui/detail",
    });

    // #7b: 同 URL 重载 / 微前端卸载配合 allowNavigation: true 返回结构化成功
    evalMode = "allow-nav";
    const allowNavRes = await svc.execute("s1", "evaluate_script", {
      script: "location.reload()",
      allowNavigation: true,
    });
    expect(allowNavRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(allowNavRes))).toMatchObject({ navigated: true });

    // #15: >4000 字符返回值自动落盘并返回结构化 { truncated: true, artifactId, filePath, preview }
    evalMode = "huge";
    const hugeRes = await svc.execute("s1", "evaluate_script", { script: "window.__dumpRows()" });
    expect(hugeRes.isError).toBeUndefined();
    const hugeJson = JSON.parse(textOf(hugeRes)) as {
      truncated: boolean;
      totalChars: number;
      filePath: string;
      artifactId: string;
      preview: string;
    };
    expect(hugeJson.truncated).toBe(true);
    expect(hugeJson.totalChars).toBeGreaterThan(4000);
    expect(hugeJson.artifactId).toContain("evaluate_script-");
    expect(existsSync(hugeJson.filePath)).toBe(true);
    expect(readFileSync(hugeJson.filePath, "utf8").length).toBe(hugeJson.totalChars);

    // #14: clip 截图后不强制显式传 space:'css'，默认 click_at(x,y) 按裁剪区映射点击正确 CSS 坐标
    const shotRes = await svc.execute("s1", "take_screenshot", {
      clip: { x: 100, y: 200, width: 300, height: 150 },
    });
    expect(shotRes.isError).toBeUndefined();
    // 图像尺寸为 600×300（2x 缩放），截图内 (120, 60) → CSS (100 + 60, 200 + 30) = (160, 230)
    const clickAtRes = await svc.execute("s1", "click_at", { x: 120, y: 60 });
    expect(clickAtRes.isError).toBeUndefined();
    expect(clickSpy).toHaveBeenCalledWith(160, 230);
  });

  it("BVT #9：真实 McpLoopback HTTP 通道放行 >64KB 的大体积 mock_route 请求体（上限升至 4MiB）", async () => {
    const { svc, addPage } = createBuiltinService();
    const page = addPage(new FakePage("target-loop", { url: "http://localhost:5173/ui/", evaluate: () => true }));
    agentListTabs.mockReturnValue([
      { targetId: "target-loop", tabId: "tab-loop", epoch: 1, sessionId: "s1", webContentsId: 41, url: page.currentUrl, title: "Loop", owner: "agent", active: false, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-loop", tabId: "tab-loop" });

    await svc.warmEndpoint();
    const acp = svc.acpMcpServers("s1")[0]!;
    const envMap = Object.fromEntries(acp.env.map((e) => [e.name, e.value]));
    const { port } = JSON.parse(readFileSync(String(envMap.CYBERSLOTS_MCP_PORTFILE), "utf8")) as { port: number };
    const token = String(envMap.CYBERSLOTS_MCP_TOKEN);
    try {
      const largeBody = JSON.stringify({
        items: Array.from({ length: 1800 }, (_, i) => ({ id: i, name: `row-${i}-payload-value` })),
      });
      expect(Buffer.byteLength(largeBody, "utf8")).toBeGreaterThan(70 * 1024);

      const resp = await fetch(`http://127.0.0.1:${port}/call`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-cyberslots-client": "stdio-test",
        },
        body: JSON.stringify({
          sessionId: "s1",
          name: "mock_route",
          args: {
            ruleId: "large-inline",
            urlPattern: "/api/items",
            body: largeBody,
          },
        }),
      });
      expect(resp.status).toBe(200);
      const json = (await resp.json()) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(json.isError).toBeUndefined();
      expect(JSON.parse(json.content[0]?.text ?? "{}")).toMatchObject({
        ruleId: "large-inline",
      });
    } finally {
      await svc.stop();
    }
  });

  it("Windows 反馈闭环：new_page(foreground) 面板收起提示、set_viewport 实时 visible、reload({initScript})、get_network(includeBody) 拒绝可行动提示", async () => {
    const { svc, addPage, cdpSent } = createBuiltinService();
    const p1 = addPage(
      new FakePage("target-wfb", {
        url: "http://localhost:5173/ui/",
        goto: "navigate",
        evaluate: (fn) =>
          String(fn) === "true"
            ? true
            : { pageVisible: true, readyState: "complete", innerWidth: 375, innerHeight: 812, devicePixelRatio: 2 },
      }),
    );
    (p1 as unknown as { reload: (o?: { waitUntil?: string }) => Promise<null> }).reload = async () => null;
    agentNewTab.mockResolvedValue({ targetId: "target-wfb", tabId: "tab-wfb" });
    agentActivateTab.mockReturnValue({ ok: true, visible: false, popped: false });
    agentListTabs.mockReturnValue([
      {
        targetId: "target-wfb",
        tabId: "tab-wfb",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 51,
        url: p1.currentUrl,
        title: "WFB",
        owner: "agent",
        active: true,
        visible: false,
      },
    ]);

    // 1) new_page(foreground:true) 在内置面板收起态（visible=false）必须诚实说明 visible=false
    const fgNew = await svc.execute("s1", "new_page", { url: "http://localhost:5173/ui/", foreground: true });
    expect(fgNew.isError).toBeUndefined();
    expect(textOf(fgNew)).toContain("visible=false");

    // 2) set_viewport 的 visible 取实时 agentListTabs 状态而非过期的 builtinPageMeta.visible
    await svc.execute("s1", "snapshot", {});
    agentListTabs.mockReturnValue([
      {
        targetId: "target-wfb",
        tabId: "tab-wfb",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 51,
        url: p1.currentUrl,
        title: "WFB",
        owner: "agent",
        active: true,
        visible: true,
      },
    ]);
    const vpRes = JSON.parse(textOf(await svc.execute("s1", "set_viewport", { width: 375, height: 812, mobile: true }))) as {
      visible: boolean;
    };
    expect(vpRes.visible).toBe(true);

    // 3) reload({ initScript }) 通过 Page.addScriptToEvaluateOnNewDocument 注入并在 finally 移除
    cdpSent.length = 0;
    const reloadRes = await svc.execute("s1", "reload", { initScript: "window.__reloadedMock = true;" });
    expect(reloadRes.isError).toBeUndefined();
    expect(cdpSent.some((c) => c.method === "Page.addScriptToEvaluateOnNewDocument")).toBe(true);
    expect(cdpSent.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument")).toBe(true);

    // 4) get_network({ includeBody: true }) 审批被拒时给出 includeBody=false / devtoolsWhitelist 指引（断连不误用用户拒绝文案）
    svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "auto", root: "" })) as never);
    svc.attach({
      send: (_ch: string, payload: unknown) => {
        const reqId = (payload as { event?: { requestId?: string } } | null)?.event?.requestId;
        if (reqId) queueMicrotask(() => svc.answerPermission(reqId, "deny"));
      },
      isDestroyed: () => false,
    } as never);
    const netDenied = await svc.execute("s1", "get_network", { includeBody: true });
    expect(netDenied.isError).toBe(true);
    expect(textOf(netDenied)).toContain("includeBody=false");
    expect(textOf(netDenied)).toContain("devtoolsWhitelist");
  });

  it("Windows 反馈 #4 端到端：snapshot 超过 40KB 截断后，find 仍通过 lastSnapshotFullText 命中截断区域之后的节点", async () => {
    const checkboxes = Array.from({ length: 650 }, (_, i) => ({
      nodeId: String(i + 2),
      role: { value: "checkbox" },
      name: { value: `日程人员-${String(i).padStart(3, "0")}-${"z".repeat(45)}` },
      backendDOMNodeId: 200 + i,
    }));
    const { svc, addPage } = createBuiltinService("", (method) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({ frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } });
      }
      if (method === "Accessibility.getFullAXTree") {
        return Promise.resolve({
          nodes: [
            {
              nodeId: "1",
              role: { value: "RootWebArea" },
              name: { value: "新增日程弹窗" },
              childIds: checkboxes.map((c) => c.nodeId),
              backendDOMNodeId: 1,
            },
            ...checkboxes,
          ],
        });
      }
      return undefined;
    });
    const p1 = addPage(
      new FakePage("target-big-snap", {
        url: "http://localhost:5173/schedule",
        goto: "navigate",
        evaluate: () => true,
      }),
    );
    agentListTabs.mockReturnValue([
      {
        targetId: "target-big-snap",
        tabId: "tab-big-snap",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 52,
        url: p1.currentUrl,
        title: "Schedule",
        owner: "agent",
        active: true,
        visible: false,
      },
    ]);

    const snap = await svc.execute("s1", "snapshot", {});
    expect(snap.isError).toBeUndefined();
    const snapText = textOf(snap);
    expect(snapText).toContain("nextOffset=");
    expect(snapText).not.toContain("日程人员-649");

    const found = await svc.execute("s1", "find", { query: "日程人员-649" });
    expect(found.isError).toBeUndefined();
    expect(textOf(found)).toContain("日程人员-649");
    expect(textOf(found)).toContain('RootWebArea "新增日程弹窗"');
  });

  it("S-4/S-5/S-7/S-10 端到端：stale target 不覆盖前次快照、scroll_page({ selector, trusted:true }) 走真实滚轮、list_pages/select_page/new_page/navigate_page/set_viewport 增强", async () => {
    const { svc, addPage } = createBuiltinService("", (method) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({ frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } });
      }
      if (method === "Accessibility.getFullAXTree") {
        return Promise.resolve({
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Orders" }, childIds: ["2"], backendDOMNodeId: 1 },
            { nodeId: "2", role: { value: "button" }, name: { value: "SubmitOrder" }, backendDOMNodeId: 201 },
          ],
        });
      }
      return undefined;
    });
    const moveSpy = vi.fn(async () => undefined);
    const wheelSpy = vi.fn(async () => undefined);
    let reloadCount = 0;
    let initMarkerSet = false;
    const pAgent = addPage(
      new FakePage("target-s1", {
        url: "http://localhost:5173/orders",
        evaluate: async (fn) => {
          const src = String(fn);
          if (src.includes("__csInit_")) return initMarkerSet;
          if (src.includes("getBoundingClientRect") && src.includes(".drawer-body")) {
            return {
              ok: true,
              inViewport: true,
              cx: 400,
              cy: 300,
              before: { left: 0, top: 0 },
              clientWidth: 600,
              clientHeight: 400,
              scrollWidth: 600,
              scrollHeight: 1600,
            };
          }
          if (src.includes("requestAnimationFrame") && src.includes(".drawer-body")) {
            return {
              after: { left: 0, top: 300 },
              clientWidth: 600,
              clientHeight: 400,
              scrollWidth: 600,
              scrollHeight: 1600,
            };
          }
          if (src.includes("getElementsByTagName")) {
            return {
              pageVisible: false,
              documentVisible: false,
              innerWidth: 1280,
              innerHeight: 720,
              devicePixelRatio: 1,
              readyState: "complete",
              url: pAgent.currentUrl,
              domNodeCount: 10,
              bodyTextLength: 50,
              domSignature: "10:50:Orders",
            };
          }
          return true;
        },
      }),
    );
    pAgent.mouse.move = moveSpy;
    pAgent.mouse.wheel = wheelSpy;
    (pAgent as unknown as { reload: () => Promise<null> }).reload = async () => {
      reloadCount++;
      initMarkerSet = true;
      return null;
    };
    addPage(
      new FakePage("target-user", {
        url: "chrome-error://chromewebdata/",
        evaluate: () => true,
      }),
    );
    agentListTabs.mockReturnValue([
      {
        targetId: "target-s1",
        tabId: "tab-agent",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 61,
        url: pAgent.currentUrl,
        title: "Orders",
        owner: "agent",
        active: false,
        visible: false,
      },
      {
        targetId: "target-user",
        tabId: "tab-user",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 62,
        url: "chrome-error://chromewebdata/",
        lastValidUrl: "http://localhost:5173/prev-valid",
        title: "Err",
        owner: "user",
        active: true,
        visible: true,
      },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-s1", tabId: "tab-agent" });

    // 1) snapshot 成功后，以过期 target uid 再拍必须报 isError:true 且保留上次 SubmitOrder 快照供 find
    const snap1 = await svc.execute("s1", "snapshot", {});
    expect(snap1.isError).toBeUndefined();
    const staleRes = await svc.execute("s1", "snapshot", { target: 9999 });
    expect(staleRes.isError).toBe(true);
    expect(JSON.parse(textOf(staleRes))).toMatchObject({ stale: true, requestedUid: 9999 });
    const afterStaleFind = await svc.execute("s1", "find", { query: "SubmitOrder" });
    expect(afterStaleFind.isError).toBeUndefined();
    expect(textOf(afterStaleFind)).toContain("SubmitOrder");

    // 2) scroll_page({ selector, trusted: true }) 走 mouse.move + mouse.wheel，method="wheel"
    const wheelScroll = await svc.execute("s1", "scroll_page", {
      selector: ".drawer-body",
      direction: "down",
      amount: 300,
      trusted: true,
    });
    expect(wheelScroll.isError).toBeUndefined();
    expect(moveSpy).toHaveBeenCalledWith(400, 300);
    expect(wheelSpy).toHaveBeenCalledWith(0, 300);
    expect(JSON.parse(textOf(wheelScroll))).toMatchObject({
      target: "inner-container",
      method: "wheel",
      moved: true,
      after: { left: 0, top: 300 },
    });

    // 3) navigate_page 同 URL + initScript 触发 reload 并回报 initScriptExecuted=true；set_viewport 附 pageId + scope
    const navSame = await svc.execute("s1", "navigate_page", {
      url: "http://localhost:5173/orders",
      initScript: "window.__x = 1;",
    });
    expect(navSame.isError).toBeUndefined();
    expect(reloadCount).toBe(1);
    expect(textOf(navSame)).toContain("initScriptExecuted=true");

    const vpRes = JSON.parse(textOf(await svc.execute("s1", "set_viewport", { width: 1280, height: 720 }))) as {
      pageId?: string;
      scope?: string;
    };
    expect(vpRes.pageId).toBeTruthy();
    expect(vpRes.scope).toBe("current-page");

    // 4) list_pages({ owner: "user" }) 过滤并标 degraded + lastValidUrl；select_page 选中 user tab 给提示；new_page 达上限给配额错误
    const listUser = JSON.parse(textOf(await svc.execute("s1", "list_pages", { owner: "user" }))) as Array<{
      tabId: string;
      owner: string;
      degraded?: boolean;
      lastValidUrl?: string;
    }>;
    expect(listUser).toHaveLength(1);
    expect(listUser[0]).toMatchObject({
      tabId: "tab-user",
      owner: "user",
      degraded: true,
      lastValidUrl: "http://localhost:5173/prev-valid",
    });

    // 先把 agentNewTab 设为返回 null + TAB_LIMIT_REACHED 验证配额错误
    agentNewTab.mockResolvedValueOnce(null);
    agentTabQuota.mockReturnValueOnce({
      current: 8,
      limit: 8,
      remaining: 0,
      agentCount: 6,
      userCount: 2,
      lastFailure: { reason: "tab-limit", current: 8, limit: 8, agentCount: 6, userCount: 2 },
    });
    const limitErr = await svc.execute("s1", "new_page", { url: "http://localhost:5173/x" });
    expect(limitErr.isError).toBe(true);
    expect(textOf(limitErr)).toContain("TAB_LIMIT_REACHED");

    // 5) pageViewports 逐页隔离：Page A set_viewport 不串台到 Page B，切回 Page A 自动恢复
    const pSecond = addPage(
      new FakePage("target-agent-2", {
        url: "http://localhost:5173/second",
        evaluate: (fn) => {
          if (String(fn).includes("getElementsByTagName")) {
            return {
              pageVisible: false,
              documentVisible: false,
              innerWidth: 1920,
              innerHeight: 1080,
              devicePixelRatio: 1,
              readyState: "complete",
              domNodeCount: 5,
              bodyTextLength: 20,
            };
          }
          return true;
        },
      }),
    );
    agentListTabs.mockReturnValue([
      {
        targetId: "target-s1",
        tabId: "tab-agent",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 61,
        url: pAgent.currentUrl,
        title: "Orders",
        owner: "agent",
        active: false,
        visible: false,
      },
      {
        targetId: "target-agent-2",
        tabId: "tab-agent-2",
        epoch: 1,
        sessionId: "s1",
        webContentsId: 63,
        url: pSecond.currentUrl,
        title: "Second",
        owner: "agent",
        active: false,
        visible: false,
      },
    ]);
    agentNewTab.mockResolvedValueOnce({ targetId: "target-agent-2", tabId: "tab-agent-2" });
    const createdSecond = await svc.execute("s1", "new_page", { url: "http://localhost:5173/second" });
    expect(createdSecond.isError).toBeUndefined();
    const refS1 = (svc as unknown as { pages: Map<string, { emulation?: { viewport?: unknown } }> }).pages.get("s1")!;
    const tabsListed = JSON.parse(textOf(await svc.execute("s1", "list_pages", {}))) as Array<{ pageId?: string; tabId: string }>;
    const pAgentId = tabsListed.find((t) => t.tabId === "tab-agent")!.pageId!;
    const pSecondId = tabsListed.find((t) => t.tabId === "tab-agent-2")!.pageId!;
    const sel1 = await svc.execute("s1", "select_page", { pageId: pAgentId });
    expect(sel1.isError).toBeUndefined();
    await svc.execute("s1", "set_viewport", { width: 390, height: 844 });
    expect(refS1.emulation?.viewport).toEqual({ width: 390, height: 844 });
    const sel2 = await svc.execute("s1", "select_page", { pageId: pSecondId });
    expect(sel2.isError).toBeUndefined();
    expect(refS1.emulation?.viewport).toBeUndefined();
    const selBack = await svc.execute("s1", "select_page", { pageId: pAgentId });
    expect(selBack.isError).toBeUndefined();
    expect(refS1.emulation?.viewport).toEqual({ width: 390, height: 844 });

    // 6) navigate_page goto 因 did-fail-load 落入 chrome-error:// 时转报结构化 DEGRADED_PAGE；initScript 未置标报 initScriptExecuted=false
    initMarkerSet = false;
    const navFailInit = await svc.execute("s1", "navigate_page", {
      url: "http://localhost:5173/bad-init",
      initScript: "throw new Error('boom')",
    });
    expect(textOf(navFailInit)).toContain("initScriptExecuted=false");

    (pAgent as unknown as { goto: (u: string) => Promise<null> }).goto = async () => {
      pAgent.currentUrl = "chrome-error://chromewebdata/";
      throw new Error("net::ERR_NAME_NOT_RESOLVED");
    };
    const degradedNav = await svc.execute("s1", "navigate_page", { url: "https://nxdomain.invalid/" });
    expect(degradedNav.isError).toBe(true);
    expect(JSON.parse(textOf(degradedNav))).toMatchObject({
      errorCode: "DEGRADED_PAGE",
      url: "chrome-error://chromewebdata/",
    });
  });
});
