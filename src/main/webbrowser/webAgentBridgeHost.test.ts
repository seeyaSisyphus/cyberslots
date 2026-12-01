import { afterEach, describe, expect, it, vi } from "vitest";

import { setMainLang } from "../i18n";

import { WebAgentBridgeHost, type WebAgentBridgeEnv } from "./webAgentBridgeHost";
import { WebBrowserService } from "./WebBrowserService";
import type { WebGroup, WebTab } from "./webBrowserTypes";

vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: () => ({
      getSize: () => ({ width: 1280, height: 800 }),
      crop: () => ({
        toPNG: () => Buffer.from("cropped"),
        toJPEG: () => Buffer.from("cropped"),
      }),
    }),
  },
}));

function harness(owner: "agent" | "user", opts?: { failCapture?: boolean }) {
  const capturePage = vi.fn();
  const enableDeviceEmulation = vi.fn();
  const disableDeviceEmulation = vi.fn();
  const wc = {
    id: 7,
    isDestroyed: () => false,
    getURL: () => "https://a.example/",
    capturePage,
    enableDeviceEmulation,
    disableDeviceEmulation,
    setBackgroundThrottling: vi.fn(),
  };
  const view = {
    webContents: wc,
    getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    setBounds: vi.fn(),
  };
  const tab = {
    id: "tab-1",
    owner,
    view,
    agentViewport: owner === "agent" ? { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false } : undefined,
    zeroMounted: true,
    consoleSeq: 0,
    consoleLog: [],
    consoleErrors: [],
    consoleErrorEntries: [],
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    debugPending: { console: [], network: [] },
    layerContexts: new Map(),
    debugDocumentSeq: 1,
  } as unknown as WebTab;
  const g = { sessionId: "s1", tabs: [tab], activeTabId: "other" } as WebGroup;
  const sent: string[] = [];
  let host!: WebAgentBridgeHost;
  const dbg = {
    isAttached: () => true,
    sendCommand: vi.fn(async (method: string) => {
      sent.push(method);
      if (method === "Page.startScreencast") {
        if (opts?.failCapture) throw new Error("CAPTURE_TIMEOUT: no target frame");
        queueMicrotask(() => host.onDebuggerMessage(g, tab, "Page.screencastFrame", { data: "dGFnZXQtZnJhbWU=", sessionId: 9 }));
      }
      if (method === "Page.captureScreenshot") {
        if (opts?.failCapture) throw new Error("NO_SURFACE");
        return { data: "Y2RwLXNob3Q=" };
      }
      return {};
    }),
  };
  const env = {
    groups: new Map([["s1", g]]),
    ensureDebugger: vi.fn(async () => dbg),
    markAgentInput: vi.fn(),
    getWin: () => null,
    captureFlags: vi.fn(),
    pushState: vi.fn(),
    send: vi.fn(),
  } as unknown as WebAgentBridgeEnv;
  host = new WebAgentBridgeHost(env);
  return { host, capturePage, enableDeviceEmulation, disableDeviceEmulation, sent, wc, g, tab, view };
}

describe("WebAgentBridgeHost 目标页截图证据", () => {
  it("agent 截图前重放虚拟视口，带 clip 的真实路径也走目标 CDP 且绝不调用宿主 capturePage", async () => {
    const h = harness("agent");
    await expect(h.host.agentCaptureJpeg(7, { format: "png", clip: { x: 0, y: 0, width: 100, height: 100 } })).resolves.toBe("Y3JvcHBlZA==");
    expect(h.enableDeviceEmulation).toHaveBeenCalled();
    expect(h.sent).toContain("Page.captureScreenshot");
    expect(h.sent).not.toContain("Page.startScreencast");
    expect(h.sent).not.toContain("Page.stopScreencast");
    expect(h.capturePage).not.toHaveBeenCalled();
  });

  it("目标帧与 CDP 均失败时明确报错，不回退宿主桌面图像；普通 user tab 不被静默仿真", async () => {
    const h = harness("user", { failCapture: true });
    await expect(h.host.agentCaptureJpeg(7, 60)).rejects.toThrow(/CAPTURE_TIMEOUT|NO_SURFACE|ZERO_VIEWPORT|CAPTURE_EMPTY/);
    expect(h.capturePage).not.toHaveBeenCalled();
    expect(h.enableDeviceEmulation).not.toHaveBeenCalled();
  });

  it("静态截图与既有录制流共用 CDP 通道时只取自身图像，绝不停止 screencast", async () => {
    const h = harness("agent");
    await h.host.agentCdpSend(7, "Page.startScreencast", { format: "jpeg" });
    h.sent.length = 0;
    await expect(h.host.agentCaptureJpeg(7, { format: "png" })).resolves.toBe("Y2RwLXNob3Q=");
    expect(h.sent).toContain("Page.captureScreenshot");
    expect(h.sent).not.toContain("Page.startScreencast");
    expect(h.sent).not.toContain("Page.stopScreencast");
    expect(h.capturePage).not.toHaveBeenCalled();
  });

  it("可见 agent tab 不被每次工具分发的默认视口重放覆盖；显式 pinned 才强制应用", () => {
    const h = harness("agent");
    h.g.activeTabId = h.tab.id;
    h.view.getBounds = () => ({ x: 0, y: 0, width: 375, height: 812 });
    h.enableDeviceEmulation.mockClear();

    h.host.agentSetBackgroundViewport("s1", "tab-1", 1280, 800);
    expect(h.enableDeviceEmulation).not.toHaveBeenCalled();

    h.host.agentSetBackgroundViewport("s1", "tab-1", 1280, 800, { pinned: true });
    expect(h.enableDeviceEmulation).toHaveBeenCalledWith(expect.objectContaining({
      viewSize: { width: 1280, height: 800 },
    }));
  });

  it("BVT #1/#10：后台/0×0 tab 截图走 fromSurface:true（绝不走会导致 Windows 误抓宿主窗口的 fromSurface:false），显式 false 拒 NO_SURFACE，结构化错误不被吞，未挂载 tab 自动补 zero-mount", async () => {
    // 变异点：若后台 tab 默认走 fromSurface:false → 返回 host-chat-window 即红；
    // 若显式 fromSurface:false 未硬拒 → 不抛 NO_SURFACE；若 INVALID_CLIP 被覆盖 → rejects.toThrow('INVALID_CLIP') 红；
    // 若 active detached 未补挂载 → remounted 断言红。
    const h = harness("agent");
    h.tab.mainFrameId = "F1";
    (h.tab as unknown as { frameReady?: boolean }).frameReady = true;
    (h.wc as unknown as { debugger?: { isAttached: () => boolean }; invalidate?: () => void }).debugger = {
      isAttached: () => true,
    };
    const invalidateSpy = vi.fn();
    (h.wc as unknown as { invalidate?: () => void }).invalidate = invalidateSpy;
    h.tab.zeroMounted = false;
    const addChildView = vi.fn();
    (h.host as unknown as { env: { getWin: () => unknown } }).env.getWin = () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      contentView: { addChildView, children: [] },
    });
    const dbg = await (h.host as unknown as { env: { ensureDebugger: () => Promise<{ sendCommand: ReturnType<typeof vi.fn> }> } }).env.ensureDebugger();
    let captureCalls = 0;
    dbg.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      h.sent.push(method);
      if (method === "Page.captureScreenshot") {
        captureCalls++;
        if (params?.fromSurface === false) {
          return { data: Buffer.from("host-chat-window").toString("base64") };
        }
        return { data: Buffer.from("pure-target-page").toString("base64") };
      }
      return {};
    });

    h.enableDeviceEmulation.mockClear();
    h.sent.length = 0;
    const b64 = await h.host.agentCaptureJpeg(7, { format: "jpeg", quality: 60 });
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe("pure-target-page");
    expect(addChildView).toHaveBeenCalledWith(h.view);
    expect(h.tab.zeroMounted).toBe(true);
    expect(captureCalls).toBe(1);
    // 无三重重复仿真：单次截图只调用 1 次 enableDeviceEmulation + 1 次 Emulation.setDeviceMetricsOverride
    expect(h.enableDeviceEmulation).toHaveBeenCalledTimes(1);
    expect(h.sent.filter((m) => m === "Emulation.setDeviceMetricsOverride")).toHaveLength(1);

    // 后台 0×0 tab 显式传 fromSurface:false 必须直接拒绝 NO_SURFACE，绝不误抓宿主聊天窗口
    await expect(h.host.agentCaptureJpeg(7, { fromSurface: false })).rejects.toThrow("NO_SURFACE");

    // 后台 0×0 tab 若返回 INVALID_CLIP / CAPTURE_TIMEOUT，不得被外层 NO_SURFACE 覆盖掩盖真实病因
    dbg.sendCommand.mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => ({}))
      .mockRejectedValueOnce(new Error("INVALID_CLIP: 返回帧 100x100 无法覆盖请求裁剪区域"));
    await expect(h.host.agentCaptureJpeg(7, { format: "png" })).rejects.toThrow("INVALID_CLIP");

    // activeTabId 命中但 bounds 仍为 0×0（面板收起）→ visible 必须为 false；且 view 脱离 children 时补挂载
    h.g.activeTabId = h.tab.id;
    expect(h.host.agentListTargets()[0]?.visible).toBe(false);
    addChildView.mockClear();
    await h.host.agentCaptureJpeg(7, { format: "jpeg" });
    expect(addChildView).toHaveBeenCalledWith(h.view);

    // 面板展开（bounds > 0）且宿主窗口可见 → visible 为 true
    h.view.getBounds = () => ({ x: 100, y: 80, width: 1200, height: 800 });
    expect(h.host.agentListTargets()[0]?.visible).toBe(true);

    // 可见前台页允许显式 fromSurface:false 调试覆写，但不自动回退
    const fgOff = await h.host.agentCaptureJpeg(7, { fromSurface: false });
    expect(Buffer.from(fgOff, "base64").toString("utf8")).toBe("host-chat-window");
  });

  it("agentCdpSend 在隐藏页启动 screencast 时触发 invalidate()，静态页无需干等 watchdog 才出首帧", async () => {
    const h = harness("agent");
    const invalidate = vi.fn();
    (h.wc as unknown as { invalidate?: () => void }).invalidate = invalidate;
    await h.host.agentCdpSend(7, "Page.startScreencast", { format: "jpeg" });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("agentClearBackgroundViewport：前台 agent tab 取消 pinned 并返回 true 让宿主重放组视口（含 CDP 覆写清除）", () => {
    const fg = harness("agent");
    fg.g.activeTabId = "tab-1";
    fg.view.getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
    (fg.tab as unknown as { dbg: unknown }).dbg = {
      isAttached: () => true,
      sendCommand: async (method: string) => {
        fg.sent.push(method);
        return {};
      },
    };
    fg.host.agentSetBackgroundViewport("s1", "tab-1", 390, 844, { pinned: true });
    expect(fg.host.hasPinnedViewport(fg.tab)).toBe(true);
    fg.disableDeviceEmulation.mockClear();

    expect(fg.host.agentClearBackgroundViewport("s1", "tab-1")).toBe(true);
    expect(fg.host.hasPinnedViewport(fg.tab)).toBe(false);
    expect(fg.tab.agentViewport).toEqual({ width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    expect(fg.disableDeviceEmulation).toHaveBeenCalledTimes(1);
    expect(fg.sent).toContain("Emulation.clearDeviceMetricsOverride");
  });

  it("agentClearBackgroundViewport: 清除 user tab 覆盖并重置后台 agent tab 为默认 1920x1080", () => {
    const hu = harness("user");
    hu.host.agentSetBackgroundViewport("s1", "tab-1", 390, 844, { pinned: true, mobile: true, deviceScaleFactor: 2 });
    expect(hu.tab.agentViewport?.pinned).toBe(true);
    expect(hu.enableDeviceEmulation).toHaveBeenCalledTimes(1);

    const shouldResizeToHost = hu.host.agentClearBackgroundViewport("s1", "tab-1");
    expect(shouldResizeToHost).toBe(false);
    expect(hu.tab.agentViewport).toBeUndefined();
    expect(hu.disableDeviceEmulation).toHaveBeenCalledTimes(1);

    const ha = harness("agent");
    ha.host.agentSetBackgroundViewport("s1", "tab-1", 400, 700, { pinned: true, mobile: true });
    expect(ha.tab.agentViewport?.width).toBe(400);
    const resizeAgent = ha.host.agentClearBackgroundViewport("s1", "tab-1");
    expect(resizeAgent).toBe(false);
    expect(ha.tab.agentViewport).toEqual({ width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    expect(ha.enableDeviceEmulation).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewSize: { width: 1920, height: 1080 }, screenPosition: "desktop" }),
    );
  });

  it("reapplyTabAgentViewport：前台可见且未 pinned 的 agent tab 不覆写 1:1，切入后台或主窗最小化立即恢复 1920x1080", () => {
    const fg = harness("agent");
    fg.g.activeTabId = "tab-1";
    fg.view.getBounds = () => ({ x: 0, y: 0, width: 700, height: 800 });

    fg.host.reapplyTabAgentViewport(fg.g, fg.tab);
    expect(fg.enableDeviceEmulation).not.toHaveBeenCalled();

    // 主窗最小化：isTabVisible 立即变 false，reapplyTabAgentViewport 即刻切回后台 1920x1080
    let minimized = true;
    (fg.host as unknown as { env: { getWin: () => unknown } }).env.getWin = () => ({
      isDestroyed: () => false,
      isMinimized: () => minimized,
      isVisible: () => true,
    });
    expect(fg.host.isTabVisible(fg.g, fg.tab)).toBe(false);
    fg.host.reapplyTabAgentViewport(fg.g, fg.tab);
    expect(fg.enableDeviceEmulation).toHaveBeenCalledWith(
      expect.objectContaining({ viewSize: { width: 1920, height: 1080 }, screenPosition: "desktop" }),
    );

    // 主窗恢复（restore）：isTabVisible 恢复 true，clearForegroundAgentOverride 解除 1080p 仿真回到 1:1
    minimized = false;
    expect(fg.host.isTabVisible(fg.g, fg.tab)).toBe(true);
    fg.host.clearForegroundAgentOverride(fg.tab);
    expect(fg.disableDeviceEmulation).toHaveBeenCalledTimes(1);

    // 切走活动 tab（或隐藏 bounds 归零）后再次套用 1920x1080
    fg.enableDeviceEmulation.mockClear();
    fg.g.activeTabId = "other";
    fg.host.reapplyTabAgentViewport(fg.g, fg.tab);
    expect(fg.enableDeviceEmulation).toHaveBeenCalledWith(
      expect.objectContaining({ viewSize: { width: 1920, height: 1080 }, screenPosition: "desktop" }),
    );
  });

  it("WebBrowserService.attach(win) 接线主窗 minimize / restore 事件：活动 agent tab 即时在 1920x1080 与前台 1:1 间切换", () => {
    const svc = new WebBrowserService({
      get: () => ({
        language: "zh",
        themeMode: "dark",
        browser: { viewportDefault: "adaptive", tabLimit: 8, viewLruLimit: 3, partitionScope: "project", passwordManager: false, devtoolsMode: "right", permissions: {} },
      }),
    } as never);
    const listeners = new Map<string, () => void>();
    let minimized = false;
    const win = {
      isDestroyed: () => false,
      isMinimized: () => minimized,
      isVisible: () => true,
      on: (ev: string, cb: () => void) => {
        listeners.set(ev, cb);
      },
      webContents: { send: vi.fn() },
    };
    svc.attach(win as never);

    const enableDeviceEmulation = vi.fn();
    const disableDeviceEmulation = vi.fn();
    const tab = {
      id: "tab-agent",
      owner: "agent",
      agentViewport: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
      view: {
        getBounds: () => ({ x: 0, y: 0, width: 720, height: 800 }),
        webContents: {
          id: 99,
          isDestroyed: () => false,
          getURL: () => "https://agent.example/",
          enableDeviceEmulation,
          disableDeviceEmulation,
        },
      },
    } as unknown as WebTab;
    const g = {
      sessionId: "s1",
      tabs: [tab],
      activeTabId: "tab-agent",
      popped: false,
      popup: null,
      popupOverlayOpen: false,
      viewportPreset: "adaptive",
    } as unknown as WebGroup;
    (svc as unknown as { groups: Map<string, WebGroup> }).groups.set("s1", g);

    // 最小化主窗 → 立即切回 1920x1080 后台仿真
    minimized = true;
    listeners.get("minimize")?.();
    expect(enableDeviceEmulation).toHaveBeenCalledWith(
      expect.objectContaining({ viewSize: { width: 1920, height: 1080 }, screenPosition: "desktop" }),
    );

    // 恢复主窗 → 立即解除 1920x1080 仿真回到前台 1:1 自适应
    minimized = false;
    listeners.get("restore")?.();
    expect(disableDeviceEmulation).toHaveBeenCalledTimes(1);
  });

  it("worker / service_worker 未捕获异常汇入 consoleErrors，且子会话事件绝不泄漏给 agentCdpOn（契约 209③）", () => {
    const h = harness("agent");
    const mainSubs: Array<{ m: string; p: unknown }> = [];
    const oopifEvs: unknown[] = [];
    h.host.agentCdpOn(7, (m, p) => mainSubs.push({ m, p }));
    h.host.agentOopifOn(7, (ev) => oopifEvs.push(ev));

    // service_worker attached -> 不应暴露给 oopifSubs
    h.host.onDebuggerMessage(h.g, h.tab, "Target.attachedToTarget", {
      sessionId: "sw-1",
      targetInfo: { targetId: "sw-t", type: "service_worker", url: "https://a.example/sw.js" },
    });
    expect(oopifEvs).toHaveLength(0);

    // worker 异常进入 tab.consoleErrorEntries 且不进入 agentCdpOn
    h.host.onDebuggerMessage(
      h.g,
      h.tab,
      "Runtime.exceptionThrown",
      { exceptionDetails: { text: "Uncaught Boom", url: "https://a.example/sw.js", lineNumber: 12 } },
      "sw-1",
    );
    expect(mainSubs).toEqual([]);
    expect(h.tab.consoleErrorEntries?.some((e) => e.text.includes("[SW]") && e.text.includes("Uncaught Boom"))).toBe(true);
  });

  describe("WebAgentBridgeHost (English localization)", () => {
    afterEach(() => {
      setMainLang("zh");
    });

    it("mainLang=en 时截图空帧、超限与 WebP 裁剪回退抛出英文错误", async () => {
      setMainLang("en");
      const h = harness("agent");
      // 1) WebP + 尺寸不匹配时触发本地裁剪不支持错误
      await expect(
        h.host.agentCaptureJpeg(7, { format: "webp", clip: { x: 0, y: 0, width: 100, height: 100 } }),
      ).rejects.toThrow(
        "INVALID_CLIP: Host did not return a clipped image, and WebP local crop fallback is unsupported",
      );

      // 2) 前台可见页无 debugger → 抛出 CAPTURE_EMPTY
      const failHost = harness("agent");
      failHost.g.activeTabId = failHost.tab.id;
      (failHost.tab.view as unknown as { getBounds: () => unknown }).getBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
      (failHost.host as unknown as { env: { ensureDebugger: () => Promise<null> } }).env.ensureDebugger = async () => null;
      await expect(failHost.host.agentCaptureJpeg(7, { quality: 60 })).rejects.toThrow(
        "CAPTURE_EMPTY: Screenshot capture failed or returned an empty frame",
      );
    });
  });
});
