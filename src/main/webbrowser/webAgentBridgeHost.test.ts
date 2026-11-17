import { describe, expect, it, vi } from "vitest";

import { WebAgentBridgeHost, type WebAgentBridgeEnv } from "./webAgentBridgeHost";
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
  const wc = {
    id: 7,
    isDestroyed: () => false,
    getURL: () => "https://a.example/",
    capturePage,
    enableDeviceEmulation,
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
    agentViewport: owner === "agent" ? { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false } : undefined,
    zeroMounted: true,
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
  } as unknown as WebAgentBridgeEnv;
  host = new WebAgentBridgeHost(env);
  return { host, capturePage, enableDeviceEmulation, sent, wc, g, tab, view };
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
});
