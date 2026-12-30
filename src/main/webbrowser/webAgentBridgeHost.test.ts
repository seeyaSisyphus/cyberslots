import { afterEach, describe, expect, it, vi } from "vitest";

import { setMainLang } from "../i18n";

import { markPopupPending, markPopupReady } from "./popupWindowSecurity";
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
    expect(fg.sent).toContain("Emulation.setFocusEmulationEnabled");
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

  it("Windows 反馈 #2/#5：后台页首次 CAPTURE_TIMEOUT 后按 Page.getLayoutMetrics 滚动偏移构造 viewport clip 自动重试并记录结构化诊断", async () => {
    const h = harness("agent");
    const invalidateSpy = vi.fn();
    (h.wc as unknown as { invalidate?: () => void }).invalidate = invalidateSpy;
    const dbg = await (
      h.host as unknown as {
        env: { ensureDebugger: () => Promise<{ sendCommand: ReturnType<typeof vi.fn> }> };
      }
    ).env.ensureDebugger();
    const captureParams: Array<Record<string, unknown>> = [];
    let attempt = 0;
    dbg.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 12, pageY: 1200 } };
      }
      if (method === "Page.captureScreenshot") {
        attempt++;
        captureParams.push(params ?? {});
        if (attempt === 1) throw new Error("CAPTURE_TIMEOUT");
        return { data: Buffer.from("retry-scrolled-frame").toString("base64") };
      }
      return {};
    });

    const b64 = await h.host.agentCaptureJpeg(7, { format: "jpeg", quality: 60 });
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe("retry-scrolled-frame");
    expect(captureParams).toHaveLength(2);
    expect(captureParams[0]?.fromSurface).toBe(true);
    expect(captureParams[0]?.clip).toBeUndefined();
    expect(captureParams[1]?.fromSurface).toBe(true);
    expect(captureParams[1]?.clip).toEqual({ x: 12, y: 1200, width: 1920, height: 1080, scale: 1 });
    expect(invalidateSpy).toHaveBeenCalled();

    const diag = h.host.agentCaptureDiagnostics("s1", h.tab.id);
    expect(diag).toMatchObject({
      tabId: h.tab.id,
      tabOwner: "agent",
      tabVisible: false,
      attempts: 2,
      fallbackClipTried: true,
      fallbackClipUsed: true,
      ok: true,
    });
  });

  it("Windows 反馈 #1：agent tab 遭遇瞬态 debugger detach 时通知目标变化并自动补挂（canceled_by_user/target closed 不自旋）", async () => {
    vi.useFakeTimers();
    try {
      const h = harness("agent");
      const targetsNotify = vi.fn();
      h.host.setAgentTargetsListener(targetsNotify);
      const ensureSpy = vi.fn(async () => ({ sendCommand: vi.fn(async () => ({})) }));
      (h.host as unknown as { env: { ensureDebugger: typeof ensureSpy; captureFlags: () => unknown } }).env.ensureDebugger = ensureSpy;
      (h.host as unknown as { env: { captureFlags: () => unknown } }).env.captureFlags = () => ({
        captureReady: false,
        frameReady: false,
        layerReady: false,
        hasDebugger: false,
        mainFrameId: null,
      });

      // 1) 瞬态 detach → 通知目标变动，100ms 后自动重挂
      h.host.onDebuggerDetach(h.g, h.tab, "replaced_with_devtools");
      expect(targetsNotify).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120);
      expect(ensureSpy).toHaveBeenCalledTimes(1);

      // 2) target closed / canceled_by_user → 仅通知，不自动重挂
      ensureSpy.mockClear();
      h.host.onDebuggerDetach(h.g, h.tab, "target closed");
      h.host.onDebuggerDetach(h.g, h.tab, "canceled_by_user");
      await vi.advanceTimersByTimeAsync(200);
      expect(ensureSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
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

  describe("S-5/S-6/S-8-C2 回归：主帧/OOPIF Console 补录去重、僵尸 tab 回收与后台剪贴板拒权", () => {
    it("主帧 Runtime.exceptionThrown 与 OOPIF 异常进入 consoleErrorEntries，且 wc 与 cdp 跨通道 1500ms 内不重复计数", async () => {
      const { handleConsoleMessage } = await import("./webSessionPartition");
      const h = harness("agent");

      // 先由 WebContents console-message 记录一条主帧错误
      handleConsoleMessage({
        g: h.g,
        tab: h.tab,
        level: "error",
        message: "Uncaught TypeError: Illegal invocation",
        sourceId: "https://a.example/tinymce.js",
        lineNumber: 42,
        channel: "wc",
        debugPush: vi.fn(),
        pushState: vi.fn(),
      });
      expect(h.tab.consoleErrorEntries).toHaveLength(1);

      // 紧接着同一错误经主帧 CDP Runtime.exceptionThrown 上报 → 应去重不增数
      h.host.onDebuggerMessage(h.g, h.tab, "Runtime.exceptionThrown", {
        exceptionDetails: {
          text: "Uncaught",
          url: "https://a.example/tinymce.js",
          lineNumber: 42,
          exception: { description: "TypeError: Illegal invocation\n at onWindowEvent" },
        },
      });
      expect(h.tab.consoleErrorEntries).toHaveLength(1);

      // 另一条全新主帧 Log.entryAdded error → 正常补录
      h.host.onDebuggerMessage(h.g, h.tab, "Log.entryAdded", {
        entry: {
          level: "error",
          text: "Failed to load resource: net::ERR_BLOCKED_BY_CLIENT",
          url: "https://a.example/api",
          lineNumber: 0,
        },
      });
      expect(h.tab.consoleErrorEntries).toHaveLength(2);
      expect(h.tab.consoleErrorEntries?.[1]?.text).toContain("ERR_BLOCKED_BY_CLIENT");

      // OOPIF 子会话异常进入 consoleErrorEntries 且带 [oopif] 前缀
      (h.host as unknown as { oopifs: { onAttached: (id: number, p: Record<string, unknown>) => unknown } }).oopifs.onAttached(7, {
        sessionId: "oopif-s1",
        targetInfo: { targetId: "frame-2", type: "iframe", url: "https://sub.example/" },
      });
      h.host.onDebuggerMessage(
        h.g,
        h.tab,
        "Runtime.exceptionThrown",
        { exceptionDetails: { text: "RangeError: iframe boom", url: "https://sub.example/a.js", lineNumber: 7 } },
        "oopif-s1",
      );
      expect(h.tab.consoleErrorEntries).toHaveLength(3);
      expect(h.tab.consoleErrorEntries?.[2]?.text).toContain("[oopif]");
    });

    it("agentNewTab 在 mainFrameId 未暴露时自动调用 tabClose 回收僵尸 tab，并更新 agentTabQuota", async () => {
      const tabClose = vi.fn((sid: string, tid: string) => {
        const grp = groups.get(sid);
        if (grp) grp.tabs = grp.tabs.filter((t) => t.id !== tid);
      });
      const existingTab = { id: "tab-user-1", owner: "user" } as unknown as WebTab;
      const g = {
        sessionId: "s1",
        epoch: 1,
        tabSeq: 1,
        tabs: [existingTab],
        activeTabId: "tab-user-1",
      } as unknown as WebGroup;
      const groups = new Map([["s1", g]]);
      const env = {
        groups,
        getWin: () => null,
        tabLimit: () => 8,
        activeTab: () => existingTab,
        createGroup: () => g,
        activateTab: vi.fn(),
        tabClose,
        recreateTab: vi.fn(),
        buildView: (_grp: WebGroup, _t: WebTab) => ({
          webContents: { id: 88, isDestroyed: () => false, loadURL: async () => undefined, setBackgroundThrottling: vi.fn(), enableDeviceEmulation: vi.fn() },
          getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
          setBounds: vi.fn(),
        }),
        ensureDebugger: vi.fn(async () => ({})),
        captureFlags: () => ({ dbgAttached: true, captureReady: true, frameReady: false, layerReady: false, mainFrameId: null }),
        markAgentInput: vi.fn(),
        onLayerMessage: vi.fn(),
        onNotifyMessage: vi.fn(),
        pushState: vi.fn(),
        send: vi.fn(),
      } as unknown as WebAgentBridgeEnv;
      const host = new WebAgentBridgeHost(env);

      const created = await host.agentNewTab("s1", "");
      expect(created).toBeNull();
      expect(tabClose).toHaveBeenCalledWith("s1", "tab-2");
      expect(g.tabs).toHaveLength(1);
      expect(host.agentTabQuota("s1")).toMatchObject({
        current: 1,
        limit: 8,
        remaining: 7,
        lastFailure: { reason: "init-failed", limit: 8, current: 2 },
      });
    });

    it("agentNewTab keepAlive 同步写入 WebTab，供冻结/LRU 与 turnEnded 共用（变异点：仍恒 keepAlive:false → 红）", async () => {
      const g = {
        sessionId: "s1",
        epoch: 1,
        tabSeq: 0,
        tabs: [],
        activeTabId: "",
      } as unknown as WebGroup;
      const env = {
        groups: new Map([["s1", g]]),
        getWin: () => null,
        tabLimit: () => 8,
        activeTab: () => undefined,
        createGroup: () => g,
        activateTab: vi.fn(),
        tabClose: vi.fn(),
        recreateTab: vi.fn(),
        buildView: (_grp: WebGroup, _t: WebTab) => ({
          webContents: {
            id: 89,
            isDestroyed: () => false,
            getURL: () => "about:blank",
            loadURL: async () => undefined,
            setBackgroundThrottling: vi.fn(),
            enableDeviceEmulation: vi.fn(),
          },
          getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
          setBounds: vi.fn(),
        }),
        ensureDebugger: vi.fn(async () => {
          g.tabs[0]!.mainFrameId = "F1";
          return {};
        }),
        captureFlags: () => ({ dbgAttached: true, captureReady: true, frameReady: true, layerReady: false, mainFrameId: "F1" }),
        markAgentInput: vi.fn(),
        onLayerMessage: vi.fn(),
        onNotifyMessage: vi.fn(),
        pushState: vi.fn(),
        send: vi.fn(),
      } as unknown as WebAgentBridgeEnv;
      const host = new WebAgentBridgeHost(env);

      const created = await host.agentNewTab("s1", "", { keepAlive: true });

      expect(created).toEqual({ targetId: "F1", tabId: "tab-1" });
      expect(g.tabs[0]?.keepAlive).toBe(true);
    });

    it("后台/不可见 agent 页请求的 clipboard-read 立即拒绝（绝不挂起 permPending）", async () => {
      const svc = new WebBrowserService({
        get: () => ({
          language: "zh",
          themeMode: "dark",
          browser: { viewportDefault: "adaptive", tabLimit: 8, viewLruLimit: 3, partitionScope: "project", passwordManager: false, devtoolsMode: "right", permissions: {} },
        }),
      } as never);
      const bgWc = { id: 301, isDestroyed: () => false, getURL: () => "https://bg.example/" } as unknown as Electron.WebContents;
      const bgTab = { id: "tab-bg", owner: "agent", view: { webContents: bgWc } } as unknown as WebTab;
      const g = {
        sessionId: "s1",
        tabs: [bgTab],
        activeTabId: "tab-user",
        visible: false,
        popped: false,
        popup: null,
        popupGuests: new Set(),
        permDecisions: new Map(),
      } as unknown as WebGroup;
      (svc as unknown as { groups: Map<string, WebGroup> }).groups.set("s1", g);

      const cb = vi.fn();
      await (svc as unknown as {
        gatePermission: (wc: Electron.WebContents, perm: string, c: (ok: boolean) => void, d: unknown) => Promise<void>;
      }).gatePermission(bgWc, "clipboard-read", cb, {});
      expect(cb).toHaveBeenCalledWith(false);
      expect((svc as unknown as { permPending: unknown }).permPending ?? null).toBeNull();

      // popped 可见 user tab 允许进入 permPending 交互窗；最小化时立即拒绝
      const userWc = {
        id: 302,
        isDestroyed: () => false,
        getURL: () => "https://user.example/",
        setBackgroundThrottling: vi.fn(),
        enableDeviceEmulation: vi.fn(),
        disableDeviceEmulation: vi.fn(),
      } as unknown as Electron.WebContents;
      const userTab = {
        id: "tab-user-pop",
        owner: "user",
        view: {
          webContents: userWc,
          getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
          setBounds: vi.fn(),
        },
      } as unknown as WebTab;
      let popMinimized = false;
      const popWin = {
        isDestroyed: () => false,
        isMinimized: () => popMinimized,
        isVisible: () => true,
        getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 840 }),
        webContents: { getZoomFactor: () => 1, send: vi.fn() },
      } as unknown as Electron.BrowserWindow;
      const gPop = {
        sessionId: "s-pop",
        tabs: [userTab],
        activeTabId: "tab-user-pop",
        visible: false,
        popped: true,
        popup: popWin,
        popupOverlayOpen: false,
        popupGuests: new Set(),
        permDecisions: new Map(),
      } as unknown as WebGroup;
      (svc as unknown as { groups: Map<string, WebGroup> }).groups.set("s-pop", gPop);

      const userCb = vi.fn();
      await (svc as unknown as {
        gatePermission: (wc: Electron.WebContents, perm: string, c: (ok: boolean) => void, d: unknown) => Promise<void>;
      }).gatePermission(userWc, "clipboard-read", userCb, {});
      expect(userCb).not.toHaveBeenCalled();
      expect((svc as unknown as { permPending: { requestId?: string } | null }).permPending).not.toBeNull();
      (svc as unknown as { settlePermPending: (id: string | null, d: "allow" | "deny") => void }).settlePermPending(null, "deny");

      popMinimized = true;
      const minCb = vi.fn();
      await (svc as unknown as {
        gatePermission: (wc: Electron.WebContents, perm: string, c: (ok: boolean) => void, d: unknown) => Promise<void>;
      }).gatePermission(userWc, "clipboard-read", minCb, {});
      expect(minCb).toHaveBeenCalledWith(false);
      expect((svc as unknown as { permPending: unknown }).permPending ?? null).toBeNull();
    });

    it("sole-tab 僵尸建页失败走 closeTransientGroup、控制台 1500ms 合法重复不误吞且 sourceId 脱敏", async () => {
      const closeTransientGroup = vi.fn((grp: WebGroup) => {
        groups.delete(grp.sessionId);
      });
      const groups = new Map<string, WebGroup>();
      const deadWc = { id: 91, isDestroyed: () => true } as unknown as Electron.WebContents;
      const env = {
        groups,
        getWin: () => null,
        tabLimit: () => 8,
        activeTab: (grp: WebGroup) => grp.tabs[0]!,
        createGroup: (sid: string) => {
          const createdGroup = {
            sessionId: sid,
            root: "",
            partition: "persist:test",
            epoch: 1,
            tabs: [],
            activeTabId: "",
            tabSeq: 0,
            dockRect: null,
            dockCssRect: null,
            visible: false,
            narrowViewport: false,
            viewportPreset: "adaptive",
            debugWatchWanted: false,
            popped: false,
            popup: null,
            popupOverlayOpen: false,
            popupGuests: new Set(),
            permDecisions: new Map(),
          } as unknown as WebGroup;
          groups.set(sid, createdGroup);
          return createdGroup;
        },
        activateTab: vi.fn(),
        tabClose: vi.fn(),
        closeTransientGroup,
        recreateTab: vi.fn(),
        buildView: (grp: WebGroup, tab: WebTab) => {
          grp.activeTabId = tab.id;
          return { webContents: deadWc, setBounds: vi.fn(), getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }) } as never;
        },
        ensureDebugger: vi.fn(async () => undefined),
        captureFlags: () => ({ captureReady: false, frameReady: false, layerReady: false }),
        markAgentInput: vi.fn(),
        onLayerMessage: vi.fn(async () => undefined),
        onNotifyMessage: vi.fn(),
        pushState: vi.fn(),
        send: vi.fn(),
      } as unknown as WebAgentBridgeEnv;
      const host = new WebAgentBridgeHost(env);

      const res = await host.agentNewTab("s-sole", "");
      expect(res).toBeNull();
      expect(closeTransientGroup).toHaveBeenCalledTimes(1);
      expect(groups.has("s-sole")).toBe(false);

      // 控制台去重与 sourceId 脱敏
      const { handleConsoleMessage } = await import("./webSessionPartition");
      const mockTab = {
        id: "t1",
        consoleSeq: 0,
        consoleLog: [] as Array<{ text: string; source?: string }>,
        consoleErrors: [] as string[],
        consoleErrorEntries: [] as Array<{ text: string; ts: number }>,
        debugDocumentSeq: 1,
      } as unknown as WebTab;
      const mockGroup = { sessionId: "s-c" } as unknown as WebGroup;
      handleConsoleMessage({
        g: mockGroup,
        tab: mockTab,
        level: "error",
        message: "Boom",
        sourceId: "https://a.example/app.js?token=SECRET#frag",
        lineNumber: 12,
        channel: "wc",
        debugPush: () => undefined,
        pushState: () => undefined,
      });
      handleConsoleMessage({
        g: mockGroup,
        tab: mockTab,
        level: "error",
        message: "Boom",
        sourceId: "https://a.example/app.js?token=SECRET#frag",
        lineNumber: 12,
        channel: "wc",
        debugPush: () => undefined,
        pushState: () => undefined,
      });
      handleConsoleMessage({
        g: mockGroup,
        tab: mockTab,
        level: "error",
        message: "Uncaught (in promise) Boom",
        sourceId: "https://a.example/app.js",
        lineNumber: 12,
        channel: "cdp",
        debugPush: () => undefined,
        pushState: () => undefined,
      });
      expect(mockTab.consoleLog).toHaveLength(2);
      expect(mockTab.consoleLog[0]?.source).not.toContain("SECRET");
      expect(mockTab.consoleLog[0]?.source).not.toContain("#frag");
      expect(mockTab.consoleLog[0]?.source).toContain(":12");
    });
  });

  it("agentActivateTab：focus:false 仅切换活动页签而不唤起/聚焦独立弹出窗，非最小化隐藏窗仅 showInactive，默认仍唤回前台", () => {
    let minimized = true;
    let visible = true;
    const restore = vi.fn(() => {
      minimized = false;
    });
    const show = vi.fn(() => {
      visible = true;
    });
    const showInactive = vi.fn(() => {
      visible = true;
    });
    const focus = vi.fn();
    const activateTab = vi.fn();
    const tab = {
      id: "tab-agent-1",
      owner: "agent",
      view: {
        webContents: { id: 401, isDestroyed: () => false },
        getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
      },
    } as unknown as WebTab;
    const popup = {
      isDestroyed: () => false,
      isMinimized: () => minimized,
      isVisible: () => visible,
      restore,
      show,
      showInactive,
      focus,
    } as unknown as Electron.BrowserWindow;
    const g = {
      sessionId: "s-pop-focus",
      tabs: [tab],
      activeTabId: "tab-agent-1",
      popped: true,
      popup,
      popupOverlayOpen: false,
    } as unknown as WebGroup;
    const host = new WebAgentBridgeHost({
      groups: new Map([["s-pop-focus", g]]),
      getWin: () => null,
      tabLimit: () => 20,
      activeTab: () => tab,
      createGroup: vi.fn(),
      activateTab,
      tabClose: vi.fn(),
      recreateTab: vi.fn(),
      buildView: vi.fn(),
      ensureDebugger: vi.fn(),
      captureFlags: vi.fn(),
      markAgentInput: vi.fn(),
      onLayerMessage: vi.fn(),
      onNotifyMessage: vi.fn(),
      pushState: vi.fn(),
      send: vi.fn(),
    } as unknown as WebAgentBridgeEnv);

    // 1. 弹出窗最小化 + focus:false：绝不 restore/show/showInactive/focus（实测 X11 restore 会夺焦）
    const silentRes = host.agentActivateTab("s-pop-focus", "tab-agent-1", { focus: false });
    expect(silentRes).toEqual({ ok: true, visible: false, popped: true });
    expect(activateTab).toHaveBeenCalledWith("s-pop-focus", "tab-agent-1");
    expect(restore).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(showInactive).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    // 2. 非最小化但不可见 + focus:false：仅调 showInactive() 显窗且不夺焦
    minimized = false;
    visible = false;
    const hiddenSilentRes = host.agentActivateTab("s-pop-focus", "tab-agent-1", { focus: false });
    expect(hiddenSilentRes).toEqual({ ok: true, visible: true, popped: true });
    expect(showInactive).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    // 3. 默认（用户点击活动条等）仍 restore + show + focus 唤回前台
    minimized = true;
    visible = false;
    const revealRes = host.agentActivateTab("s-pop-focus", "tab-agent-1");
    expect(revealRes).toEqual({ ok: true, visible: true, popped: true });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("setGroupResolver：子代理共享父组并继承父 root（防 worktree 触发 syncSessions 误删），且按创建者隔离 agent 页签", async () => {
    const groups = new Map<string, WebGroup>();
    let tabSeq = 0;
    const createGroupCalls: Array<{ sessionId: string; root: string }> = [];
    const tabCloseCalls: Array<{ sessionId: string; tabId: string }> = [];
    const activateCalls: Array<{ sessionId: string; tabId: string }> = [];

    const makeFakeTab = (
      id: string,
      owner: "user" | "agent",
      sessionId: string,
      opts?: { wcId?: number; frameId?: string; frozen?: boolean },
    ): WebTab =>
      ({
        id,
        owner,
        sessionId,
        frozen: Boolean(opts?.frozen),
        dead: false,
        url: `https://${id}.test/`,
        title: id,
        mainFrameId: opts?.frameId ?? `frame-${id}`,
        frameReady: !opts?.frozen,
        captureReady: !opts?.frozen,
        debuggerDeferred: false,
        layerContexts: new Map(),
        netSessions: new Map(),
        netDisabledSessions: new Set(),
        consoleSeq: 0,
        consoleLog: [],
        consoleErrors: [],
        consoleErrorEntries: [],
        debugPending: { console: [], network: [] },
        dbg: { isAttached: () => true, sendCommand: async () => ({}) },
        view: opts?.frozen
          ? null
          : {
              webContents: {
                id: opts?.wcId ?? ++tabSeq + 500,
                isDestroyed: () => false,
                loadURL: vi.fn(async () => undefined),
                getURL: () => `https://${id}.test/`,
                setBackgroundThrottling: vi.fn(),
                enableDeviceEmulation: vi.fn(),
              },
              getBounds: () => ({ x: 0, y: 0, width: owner === "user" ? 800 : 0, height: owner === "user" ? 600 : 0 }),
              setBounds: vi.fn(),
            },
      }) as unknown as WebTab;

    const env = {
      groups,
      getWin: () => ({
        isDestroyed: () => false,
        isMinimized: () => false,
        isVisible: () => true,
        contentView: { addChildView: vi.fn(), children: [] },
      }),
      tabLimit: () => 20,
      activeTab: (g: WebGroup) => g.tabs.find((t) => t.id === g.activeTabId) ?? g.tabs[0]!,
      createGroup: (sessionId: string, _url: string, root: string) => {
        createGroupCalls.push({ sessionId, root });
        const g = {
          sessionId,
          root,
          epoch: 1,
          tabSeq: 0,
          tabs: [],
          activeTabId: "",
          popped: false,
          popup: null,
          popupOverlayOpen: false,
        } as unknown as WebGroup;
        groups.set(sessionId, g);
        return g;
      },
      activateTab: (sessionId: string, tabId: string) => {
        activateCalls.push({ sessionId, tabId });
        const g = groups.get(sessionId);
        if (g) g.activeTabId = tabId;
      },
      tabClose: (sessionId: string, tabId: string) => {
        tabCloseCalls.push({ sessionId, tabId });
        const g = groups.get(sessionId);
        if (g) g.tabs = g.tabs.filter((t) => t.id !== tabId);
      },
      recreateTab: vi.fn(),
      buildView: (g: WebGroup, tab: WebTab) => {
        const fake = makeFakeTab(tab.id, tab.owner, tab.sessionId, {
          wcId: 600 + ++tabSeq,
          frameId: `frame-${tab.id}`,
        });
        tab.mainFrameId = fake.mainFrameId;
        (tab as unknown as { captureReady: boolean }).captureReady = true;
        (tab as unknown as { frameReady: boolean }).frameReady = true;
        (tab as unknown as { dbg: unknown }).dbg = fake.dbg;
        void g;
        return fake.view!;
      },
      ensureDebugger: vi.fn(async (_g: WebGroup, tab: WebTab) => {
        tab.clipboardGuardReady = true;
        return { isAttached: () => true, sendCommand: async () => ({}) };
      }),
      captureFlags: (tab: WebTab) => ({
        captureReady: tab.captureReady,
        frameReady: tab.frameReady,
        mainFrameId: tab.mainFrameId,
      }),
      markAgentInput: vi.fn(),
      onLayerMessage: vi.fn(),
      onNotifyMessage: vi.fn(),
      pushState: vi.fn(),
      send: vi.fn(),
    } as unknown as WebAgentBridgeEnv;

    const host = new WebAgentBridgeHost(env);
    host.setGroupResolver((sid) =>
      sid === "child-1" || sid === "child-2"
        ? { groupSessionId: "parent-1", root: "/repo/parent" }
        : undefined,
    );

    // 1. 子代理在 worktree 下懒建父组：必须使用父会话 root，tab.sessionId 归属 child-1
    const created1 = await host.agentNewTab("child-1", "/repo/worktree-child-1", { isolatedContext: "auth" });
    expect(created1).not.toBeNull();
    expect(createGroupCalls).toEqual([{ sessionId: "parent-1", root: "/repo/parent" }]);
    const parentGroup = groups.get("parent-1")!;
    expect(parentGroup.tabs[0]!.sessionId).toBe("child-1");
    expect(parentGroup.tabs[0]!.partitionOverride).toBe("iso-agent-n:child-1:auth");

    // 2. 向父组加入 user 页、父自身 agent 页、child-2 agent 页（含冻结页），校验各方 agentListTabs 互不串台
    const userTab = makeFakeTab("tab-user", "user", "parent-1", { wcId: 701, frameId: "f-u" });
    const parentAgentTab = makeFakeTab("tab-parent-a", "agent", "parent-1", { wcId: 702, frameId: "f-pa" });
    const child2FrozenTab = makeFakeTab("tab-c2-frozen", "agent", "child-2", { frozen: true, frameId: "f-c2f" });
    const child2LiveTab = makeFakeTab("tab-c2-live", "agent", "child-2", { wcId: 703, frameId: "f-c2l" });
    parentGroup.tabs.push(userTab, parentAgentTab, child2FrozenTab, child2LiveTab);
    parentGroup.activeTabId = userTab.id;

    expect(host.agentListTabs("child-1", { includeFrozen: true }).map((t) => t.tabId)).toEqual([
      created1!.tabId,
      "tab-user",
    ]);
    expect(host.agentListTabs("child-2", { includeFrozen: true }).map((t) => t.tabId)).toEqual([
      "tab-user",
      "tab-c2-live",
      "tab-c2-frozen",
    ]);
    expect(host.agentListTabs("parent-1", { includeFrozen: true }).map((t) => t.tabId)).toEqual([
      "tab-user",
      "tab-parent-a",
    ]);

    // 3. agentViewReady / agentActivateTab 路由父组，但严禁 child-1 激活 child-2 的私有 agent tab
    expect(host.agentViewReady("child-1")).toBe(true);
    expect(host.agentActivateTab("child-1", "tab-c2-live").ok).toBe(false);
    expect(host.agentActivateTab("child-1", created1!.tabId, { focus: false })).toEqual({
      ok: true,
      visible: false,
      popped: false,
    });
    expect(activateCalls).toContainEqual({ sessionId: "parent-1", tabId: created1!.tabId });
    parentGroup.activeTabId = userTab.id;

    // 4. 关闭权限与回合回收严格按创建者隔离
    await expect(host.agentCloseTab("child-1", "tab-c2-live")).resolves.toBe(false);
    await expect(host.agentCloseTab("child-1", "tab-user")).resolves.toBe(false);
    expect(tabCloseCalls).toHaveLength(0);

    host.closeAgentTabs("child-1");
    expect(tabCloseCalls).toEqual([{ sessionId: "parent-1", tabId: created1!.tabId }]);
    expect(parentGroup.tabs.map((t) => t.id)).toEqual([
      "tab-user",
      "tab-parent-a",
      "tab-c2-frozen",
      "tab-c2-live",
    ]);

    await expect(host.agentCloseTab("child-2", "tab-c2-live")).resolves.toBe(true);
    expect(tabCloseCalls.at(-1)).toEqual({ sessionId: "parent-1", tabId: "tab-c2-live" });
  });

  it("agentMountZeroBounds / ensureTabMountedForOffscreen：popup 未就绪 (!isPopupReady) 时绝不提前挂入或回漏主窗，就绪后单宿主挂载", () => {
    const mainChildren: unknown[] = [];
    const popupChildren: unknown[] = [];
    const mainAdd = vi.fn((v: unknown) => {
      if (!mainChildren.includes(v)) mainChildren.push(v);
    });
    const mainRemove = vi.fn((v: unknown) => {
      const idx = mainChildren.indexOf(v);
      if (idx >= 0) mainChildren.splice(idx, 1);
    });
    const popupAdd = vi.fn((v: unknown) => {
      if (!popupChildren.includes(v)) popupChildren.push(v);
    });
    const popupRemove = vi.fn((v: unknown) => {
      const idx = popupChildren.indexOf(v);
      if (idx >= 0) popupChildren.splice(idx, 1);
    });
    const mainWin = {
      isDestroyed: () => false,
      contentView: { children: mainChildren, addChildView: mainAdd, removeChildView: mainRemove },
    };
    const popupWin = {
      isDestroyed: () => false,
      contentView: { children: popupChildren, addChildView: popupAdd, removeChildView: popupRemove },
    };

    const activeView = {
      setBounds: vi.fn(),
      webContents: { id: 801, isDestroyed: () => false, setBackgroundThrottling: vi.fn() },
    };
    const bgView = {
      setBounds: vi.fn(),
      webContents: { id: 802, isDestroyed: () => false, setBackgroundThrottling: vi.fn() },
    };
    mainChildren.push(bgView);

    const g = {
      sessionId: "s-off",
      root: "/repo",
      epoch: 1,
      activeTabId: "tab-active",
      popped: true,
      popup: popupWin,
      popupOverlayOpen: false,
      tabs: [
        { id: "tab-active", owner: "user", sessionId: "s-off", view: activeView, zeroMounted: false },
        { id: "tab-bg", owner: "agent", sessionId: "s-off", view: bgView, zeroMounted: false },
      ],
    } as unknown as WebGroup;

    const groups = new Map<string, WebGroup>([["s-off", g]]);
    const host = new WebAgentBridgeHost({
      groups,
      getWin: () => mainWin as never,
      tabLimit: () => 20,
      activeTab: (grp: WebGroup) => grp.tabs[0]!,
      createGroup: vi.fn() as never,
      activateTab: vi.fn(),
      tabClose: vi.fn(),
      recreateTab: vi.fn(),
      buildView: vi.fn() as never,
      ensureDebugger: vi.fn() as never,
      captureFlags: () => ({ captureReady: true, frameReady: true, mainFrameId: "f1" }),
      markAgentInput: vi.fn(),
      onLayerMessage: vi.fn(),
      onNotifyMessage: vi.fn(),
      pushState: vi.fn(),
      send: vi.fn(),
    } as unknown as WebAgentBridgeEnv);

    // 1. popup 尚在加载中（pending）：绝不提前 addChildView 到 popup 或主窗，并把残留从主窗摘离
    markPopupPending(popupWin);
    host.agentMountZeroBounds("s-off", "tab-bg");
    expect(popupAdd).not.toHaveBeenCalled();
    expect(mainAdd).not.toHaveBeenCalled();
    expect(mainRemove).toHaveBeenCalledWith(bgView);
    expect(mainChildren).toEqual([]);
    expect(g.tabs[1]!.zeroMounted).toBe(false);

    // 2. popup 就绪后：仅挂入 popup 且 zeroMounted=true
    markPopupReady(popupWin);
    host.agentMountZeroBounds("s-off", "tab-bg");
    expect(popupAdd).toHaveBeenCalledWith(bgView);
    expect(mainAdd).not.toHaveBeenCalled();
    expect(bgView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 });
    expect(g.tabs[1]!.zeroMounted).toBe(true);
  });

  it("WebBrowserService.destroyGroup 接线：清理历史派生 XAgent 会话证书信任并推进 agentCertGroupToken", () => {
    const svc = new WebBrowserService({
      get: () => ({
        language: "zh",
        themeMode: "dark",
        browser: { viewportDefault: "adaptive", tabLimit: 8, viewLruLimit: 3, partitionScope: "project", passwordManager: false, devtoolsMode: "right", permissions: {} },
      }),
    } as never);
    const parentId = "parent-destroy-wire";
    const childId = "child-destroy-wire";
    const childTab = {
      id: "tab-child-wire",
      owner: "agent",
      sessionId: childId,
      certError: { host: "localhost", fingerprint: "sha256/WireFP" },
      pendingUrl: "https://localhost:8443/wire",
      url: "chrome-error://chromewebdata/",
      view: null,
      dead: true,
      netLog: [],
      netBodyBytes: 0,
      consoleLog: [],
      annotations: [],
      blankNavIndexes: [],
    } as unknown as WebTab;
    const g = {
      sessionId: parentId,
      root: "",
      partition: "persist:test",
      epoch: 7,
      tabs: [childTab],
      activeTabId: childTab.id,
      tabSeq: 1,
      dockRect: null,
      dockCssRect: null,
      visible: false,
      narrowViewport: false,
      viewportPreset: "adaptive",
      debugWatchWanted: false,
      popped: false,
      popup: null,
      popupOverlayOpen: false,
      popupGuests: new Set(),
      permDecisions: new Map(),
      annotations: [],
    } as unknown as WebGroup;
    (svc as unknown as { groups: Map<string, WebGroup> }).groups.set(parentId, g);
    svc.setAgentGroupResolver((sid) => (sid === childId ? { groupSessionId: parentId, root: "" } : undefined));
    const anySvc = svc as unknown as {
      agentCertTrust: { noteError: (t: WebTab, u: string, e: string, f: string) => void };
      destroyGroup: (grp: WebGroup) => void;
    };
    anySvc.agentCertTrust.noteError(childTab, "https://localhost:8443/wire", "ERR_CERT_AUTHORITY_INVALID", "sha256/WireFP");
    expect(
      svc.agentTrustCertificate(childId, "https://localhost:8443", "sha256/WireFP", { epoch: 7, tabId: childTab.id }, { sessionScope: true }),
    ).toMatchObject({ ok: true, scope: "session" });
    const tokenBefore = svc.agentCertGroupToken(parentId);
    expect(svc.agentIsCertificateTrusted(childId, "https://localhost:8443", "sha256/WireFP")).toBe(true);

    // 模拟子页签先被关闭，再由 WebBrowserService.destroyGroup 销毁父组
    g.tabs = [];
    anySvc.destroyGroup(g);
    expect(svc.agentCertGroupToken(parentId)).not.toBe(tokenBefore);
    expect(svc.agentIsCertificateTrusted(childId, "https://localhost:8443", "sha256/WireFP")).toBe(false);
  });

  it("P2-5 / P3-1：advanceSyntheticDocumentSeq 推进文档代次并隔离旧文档，debugSnapshotEvictionMeta 输出淘汰计数", async () => {
    const { advanceSyntheticDocumentSeq, debugSnapshotEvictionMeta } = await import("./webSessionPartition");
    const tab = {
      id: "tab-syn",
      owner: "agent",
      sessionId: "s-syn",
      debugDocumentSeq: 2,
      consoleLogEvictedSeq: 12,
      netEvictedSeq: 5,
      netLog: [],
      netBodyBytes: 0,
      netAgentStreamBytes: 0,
      netMime: new Map(),
      netExtra: new Map(),
      netSessions: new Map(),
      netDisabledSessions: new Set(),
      netFinished: new Set(),
      netHop: new Map(),
    } as unknown as WebTab;
    tab.debugDocumentSeq = 2;
    tab.consoleLogEvictedSeq = 12;
    tab.netEvictedSeq = 5;
    expect(advanceSyntheticDocumentSeq(tab)).toBe(3);
    expect(tab.debugDocumentSeq).toBe(3);
    expect(debugSnapshotEvictionMeta(tab)).toEqual({
      consoleLogEvictedSeq: 12,
      consoleBufferCap: 300,
      netEvictedSeq: 5,
      networkBufferCap: 1000,
    });
  });
});
