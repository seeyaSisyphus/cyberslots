/**
 * @vitest-environment node
 *
 * BrowserScreencast × ActionOverlay 生命周期接线（spec §8.2 I23–I31）。
 *
 * cast 是标注生命周期的唯一所有者：start 末尾 attach、stop 首部 detach、
 * annotate/hideOverlay 只对「本 cast 的活页」生效、时长按 cast/poll 档位取。
 * 页面一律用共享 `__fixtures__/fakePage.ts`（契约 204），不手抄第二份 Page 替身；
 * CDP 会话是窄面罐装（send/detach/on），计时断言全部 `vi.useFakeTimers()`，
 * 不写墙钟断言（BP-RACE-002）。每条用例注释写变异点与预期红。
 */

import { JSDOM } from "jsdom";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ACTION_OVERLAY_SRC, OVERLAY_HOST_ID, type OverlayPayload } from "./actionOverlay";
import {
  BrowserScreencast,
  type ScreencastFrameOut,
  type ScreencastProfile,
  type ScreencastStateOut,
} from "./browserScreencast";
import { FakePage, fakeCdpSession, type FakeCdp } from "./__fixtures__/fakePage";

type Any = any;

const HTML = '<!doctype html><html><head></head><body><button id="btn">go</button></body></html>';

const PROFILE: ScreencastProfile = { intervalMs: 400, quality: 80, maxWidth: 1280, maxHeight: 800 };

/** 从 `((p) => {...})({...})` 取出页面 payload（只用于测试断言）。 */
function asPage(page: FakePage): Page {
  return page as unknown as Page;
}

function payloadOf(pageFunction: unknown): OverlayPayload {
  const text = String(pageFunction);
  const at = text.lastIndexOf(")(");
  expect(at, `不是单参数 IIFE 表达式: ${text.slice(0, 80)}`).toBeGreaterThan(-1);
  return JSON.parse(text.slice(at + 2, -1)) as OverlayPayload;
}

/** 记录 send/detach 的 CDP 会话替身（复用共享罐装返回值，只加记录与可控 start 拒绝）。 */
function cdpHarness(page: FakePage, opts: { rejectStart?: boolean; captureGate?: Promise<void>; startGate?: Promise<void>; captureFailures?: number } = {}): {
  cdp: FakeCdp & {
    on: (event: string, cb: (...args: Any[]) => void) => void;
    emit: (event: string, ...args: Any[]) => void;
  };
  sent: string[];
} {
  const base = fakeCdpSession(page);
  const sent: string[] = [];
  const cdp = {
    send: async (method: string, params?: unknown): Promise<unknown> => {
      sent.push(method);
      if (opts.rejectStart && method === "Page.startScreencast")
        throw new Error("startScreencast rejected");
      if (opts.startGate && method === "Page.startScreencast") await opts.startGate;
      if (opts.captureGate && method === "Page.captureScreenshot") await opts.captureGate;
      if (method === "Page.captureScreenshot" && (opts.captureFailures ?? 0) > 0) {
        opts.captureFailures!--;
        throw new Error("capture failed");
      }
      return base.send(method, params);
    },
    detach: async (): Promise<void> => {
      sent.push("detach");
      await base.detach();
    },
    on: (event: string, cb: (...args: Any[]) => void) => base.on(event, cb),
    emit: (event: string, ...args: Any[]) => base.emit(event, ...args),
  };
  return { cdp, sent };
}

interface CastHarness {
  cast: BrowserScreencast;
  page: FakePage;
  cdp: ReturnType<typeof cdpHarness>["cdp"];
  sent: string[];
  frames: ScreencastFrameOut[];
  states: ScreencastStateOut[];
  overlayDeps: { uidBox: ReturnType<typeof vi.fn>; point: ReturnType<typeof vi.fn> };
}

function makeCast(
  opts: {
    page?: FakePage;
    intervalMs?: number;
    rejectStart?: boolean;
    captureGate?: Promise<void>;
    startGate?: Promise<void>;
    captureFailures?: number;
    evaluate?: (pageFunction?: unknown, arg?: unknown) => unknown;
  } = {},
): CastHarness {
  const page =
    opts.page ??
    new FakePage("cast", {
      url: "https://cast.example/",
      evaluate: opts.evaluate ?? (async () => true),
    });
  const { cdp, sent } = cdpHarness(page, {
    rejectStart: opts.rejectStart,
    captureGate: opts.captureGate,
    startGate: opts.startGate,
    captureFailures: opts.captureFailures,
  });
  page.ctx = { newCDPSession: () => cdp };
  const frames: ScreencastFrameOut[] = [];
  const states: ScreencastStateOut[] = [];
  const uidBox = vi.fn(async () => ({ x: 10, y: 20, width: 100, height: 40 }));
  const point = vi.fn(() => ({ x: 30, y: 40 }));
  const cast = new BrowserScreencast(
    {
      resolvePage: async () => page as unknown as Page,
      getMeta: () => ({ title: "cast-title", url: "https://cast.example/" }),
      overlay: { origin: "browser", uidBox, point },
    },
    { ...PROFILE, intervalMs: opts.intervalMs ?? PROFILE.intervalMs },
    (f) => frames.push(f),
    (s) => states.push(s),
  );
  return { cast, page, cdp, sent, frames, states, overlayDeps: { uidBox, point } };
}

/** 真实页面脚本执行器：让 cast 的 evaluate 落到 JSDOM，验证 token/宿主行为。 */
function jsdomPageRunner(): {
  run: (payload: OverlayPayload) => Any;
  host: () => Any;
  evaluate: (pageFunction?: unknown) => Any;
} {
  const dom = new JSDOM(HTML, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, Any>;
  const factory = w.eval(`(function() { return ${ACTION_OVERLAY_SRC}; })`);
  const fn = factory();
  const run = (payload: OverlayPayload): Any => fn(payload);
  return {
    run,
    host: () => w.document.getElementById(OVERLAY_HOST_ID),
    evaluate: (pageFunction?: unknown) => run(payloadOf(pageFunction)),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("BrowserScreencast × ActionOverlay 生命周期", () => {
  it("I23 start 后 attach；annotate 发 show；hideOverlay 发 hide；stop 发 detach", async () => {
    // 变异点：删 start 的 attach → annotate 0 evaluate；删 stop 的 detach → 第 3 次调用缺失。
    vi.useFakeTimers();
    const { cast, page } = makeCast();
    await cast.start();
    expect(page.evaluateCalls.length).toBe(0);
    await cast.annotate(asPage(page), "click", { uid: 1 });
    expect(page.evaluateCalls.length).toBe(1);
    expect(payloadOf(page.evaluateCalls[0]!.pageFunction).op).toBe("show");
    await cast.hideOverlay();
    expect(page.evaluateCalls.length).toBe(2);
    expect(payloadOf(page.evaluateCalls[1]!.pageFunction).op).toBe("hide");
    await cast.stop();
    expect(page.evaluateCalls.length).toBe(3);
    expect(payloadOf(page.evaluateCalls[2]!.pageFunction).op).toBe("detach");
  });

  it("I23b annotate 透传 fill 阶段：未提交 0 evaluate，committed 恰好 1 次", async () => {
    // 变异点：cast.annotate 不把 phase 传给 overlay.announce → committed 也 0 注入，
    // W3 的敏感复核后标注永远不出现。
    vi.useFakeTimers();
    const { cast, page } = makeCast();
    await cast.start();
    await cast.annotate(asPage(page), "fill", { uid: 1 });
    expect(page.evaluateCalls.length).toBe(0);
    await cast.annotate(asPage(page), "fill", { uid: 1 }, "committed");
    expect(page.evaluateCalls.length).toBe(1);
    expect(payloadOf(page.evaluateCalls[0]!.pageFunction).op).toBe("show");
    await cast.stop();
  });

  it("I23c 几何在途时 hideOverlay：instant hide 收口，在途 annotate 不再 show", async () => {
    // 变异点：叶子 hide 只看 visible（忽略在途 announce）→ hideOverlay 0 evaluate，
    // 随后在途 show 点亮标注（审批预览可能拍到）。本用例三处断言红。
    vi.useFakeTimers();
    const { cast, page, overlayDeps } = makeCast();
    let releaseGeometry!: (box: { x: number; y: number; width: number; height: number }) => void;
    const geometryGate = new Promise<{ x: number; y: number; width: number; height: number }>(
      (resolve) => {
        releaseGeometry = resolve;
      },
    );
    overlayDeps.uidBox.mockImplementation(() => geometryGate);
    await cast.start();
    const pending = cast.annotate(asPage(page), "click", { uid: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.evaluateCalls.length).toBe(0);

    await cast.hideOverlay();
    expect(page.evaluateCalls.length).toBe(1);
    const hide = payloadOf(page.evaluateCalls[0]!.pageFunction);
    expect(hide.op).toBe("hide");
    expect(hide.instant).toBe(true);
    expect(hide.barrier).not.toBe(false);

    releaseGeometry({ x: 10, y: 20, width: 30, height: 40 });
    await pending;
    expect(
      page.evaluateCalls
        .map((c) => payloadOf(c.pageFunction))
        .filter((p) => p.op === "show"),
    ).toEqual([]);
    await cast.stop();
  });

  it("I24 stop 在 start 的 resolvePage 等待期间发生 → start 返回后不 attach、0 evaluate", async () => {
    // 变异点：把 attach 放到 `if (this.stopped) return` 之前 → 注入的假 overlay
    // attach 被调用（真 overlay 会绑到已停流的页上）；本用例 attach spy 断言红。
    const { cast, page } = makeCast();
    let resolvePage!: (value: FakePage) => void;
    const gate = new Promise<FakePage>((resolve) => {
      resolvePage = resolve;
    });
    (cast as unknown as { deps: { resolvePage: () => Promise<FakePage> } }).deps.resolvePage =
      () => gate;
    const attach = vi.fn();
    const start = cast.start();
    await Promise.resolve();
    await cast.stop();
    // stop 已把真 overlay 置空；注入一个假 overlay 观察「迟到 attach」是否发生。
    (cast as unknown as { overlay: unknown }).overlay = {
      attach,
      detach: vi.fn(),
      announce: vi.fn(),
      hide: vi.fn(),
    };
    resolvePage(page);
    await start;
    expect(attach).not.toHaveBeenCalled();
    expect(page.evaluateCalls.length).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
  });

  it("I24b stop 在 Page.startScreencast await 期间发生 → 不 armWatchdog、不 attach", async () => {
    // 变异点：删 send 后的 stopped 守卫 → stop 后仍 armWatchdog（timer 断言红）。
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeCast({ startGate: gate });
    const starting = h.cast.start();
    await vi.waitFor(() => expect(h.sent).toContain("Page.startScreencast"));
    await h.cast.stop();
    release();
    await starting;
    expect((h.cast as unknown as { overlay?: unknown }).overlay).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I25 annotate 的 page ≠ cast page → 0 evaluate；本页仍可标注", async () => {
    // 变异点：删 page 身份比对 → 另一个页收到 show（手机看到的旧页被画错标注）。
    vi.useFakeTimers();
    const { cast, page } = makeCast();
    const other = new FakePage("other", { evaluate: async () => true });
    await cast.start();
    await cast.annotate(asPage(other), "click", { uid: 1 });
    expect(other.evaluateCalls.length).toBe(0);
    expect(page.evaluateCalls.length).toBe(0);
    await cast.annotate(asPage(page), "click", { uid: 1 });
    expect(page.evaluateCalls.length).toBe(1);
    await cast.stop();
  });

  it("I26 page closed → 0 evaluate", async () => {
    // 变异点：删 cast 层 page.isClosed() → 叶子会先跑 uidBox 几何，本用例 uidBox 断言红。
    vi.useFakeTimers();
    const { cast, page, overlayDeps } = makeCast();
    await cast.start();
    page.closed = true;
    await cast.annotate(asPage(page), "click", { uid: 1 });
    expect(page.evaluateCalls.length).toBe(0);
    expect(overlayDeps.uidBox).not.toHaveBeenCalled();
    await cast.stop();
  });

  it("I27 crash/close 事件 → stop + detach；之后 annotate 0 evaluate", async () => {
    // 变异点：删 page.once('crash'/'close') 或 stop 里的 detach → 残留 host / 监听泄漏。
    vi.useFakeTimers();
    const crash = makeCast();
    await crash.cast.start();
    crash.page.emitCrash();
    await vi.advanceTimersByTimeAsync(0);
    const ops = crash.page.evaluateCalls.map((c) => payloadOf(c.pageFunction).op);
    expect(ops).toContain("detach");
    expect(crash.states.some((s) => s.paused && s.reason === "error")).toBe(true);
    const before = crash.page.evaluateCalls.length;
    await crash.cast.annotate(asPage(crash.page), "click", { uid: 1 });
    expect(crash.page.evaluateCalls.length).toBe(before);

    const close = makeCast();
    await close.cast.start();
    close.page.emitClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(close.states.some((s) => s.paused && s.reason === "error")).toBe(true);
    await close.cast.annotate(asPage(close.page), "click", { uid: 1 });
    // 关页后 detach 的 evaluate 因 isClosed 跳过；关键是不再注入 show。
    expect(close.page.evaluateCalls.length).toBe(0);
  });

  it("I28 stop 幂等：第二次 stop 不再 detach / 不再 stopScreencast", async () => {
    // 变异点：删 stop 的 `this.overlay = undefined` → 第二次 stop 再次 detach（本用例红）；
    // 只删 stopped 早退不可观测（overlay/cdp 已置空），故用「detach 恰一次」钉住收口。
    vi.useFakeTimers();
    const { cast, page, sent } = makeCast();
    await cast.start();
    await cast.stop();
    await cast.stop();
    // 审计 blocking #3 回归锚点：删 stop 的 `this.overlay = undefined` → 本断言红。
    expect((cast as unknown as { overlay?: unknown }).overlay).toBeUndefined();
    expect(page.evaluateCalls.filter((c) => payloadOf(c.pageFunction).op === "detach").length).toBe(1);
    expect(sent.filter((m) => m === "Page.stopScreencast").length).toBe(1);
  });

  it.each([
    ["cast", 400, 1200],
    ["cast", 500, 1200],
    ["cast", 800, 1600],
    ["poll", 400, 1600],
  ] as const)(
    "I29 时长：%s 档 interval=%i → 保持 %i ms",
    async (mode, interval, hold) => {
      // 变异点：删 effectiveIntervalMs 或把 poll 当 cast → poll 400 的保持时长变 1200，本用例红。
      vi.useFakeTimers();
      const { cast, page } = makeCast({ intervalMs: interval, rejectStart: mode === "poll" });
      await cast.start();
      await cast.annotate(asPage(page), "click", { uid: 1 });
      expect(page.evaluateCalls.length).toBe(1);
      await vi.advanceTimersByTimeAsync(hold - 1);
      expect(page.evaluateCalls.length).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(page.evaluateCalls.length).toBe(2);
      expect(payloadOf(page.evaluateCalls[1]!.pageFunction).op).toBe("hide");
      expect(payloadOf(page.evaluateCalls[1]!.pageFunction).instant).toBe(false);
      await cast.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("I30 annotate/hideOverlay 内部 overlay 抛错也不冒泡", async () => {
    // 变异点：删 cast.annotate / hideOverlay 的 try/catch → 本用例 reject 红。
    vi.useFakeTimers();
    const { cast, page } = makeCast();
    await cast.start();
    (cast as unknown as { overlay: unknown }).overlay = {
      attach: vi.fn(),
      detach: vi.fn(),
      announce: vi.fn(async () => {
        throw new Error("overlay announce boom");
      }),
      hide: vi.fn(async () => {
        throw new Error("overlay hide boom");
      }),
    };
    await expect(cast.annotate(asPage(page), "click", { uid: 1 })).resolves.toBeUndefined();
    await expect(cast.hideOverlay()).resolves.toBeUndefined();
    await cast.stop();
  });

  it("I31 两 cast 同页：旧 detach 不删新 host；stop 后立即 annotate 0 evaluate", async () => {
    // 变异点：token 不递增（两 cast 同 token）→ cast1 的 detach 删掉 cast2 的 host；
    // stop 不先置 stopped → stop 返回前 annotate 仍注入。
    vi.useFakeTimers();
    const jsdom = jsdomPageRunner();
    const page = new FakePage("two-casts", { evaluate: jsdom.evaluate });
    const first = makeCast({ page });
    const second = makeCast({ page });
    await first.cast.start();
    await second.cast.start();
    await first.cast.annotate(asPage(page), "click", { uid: 1 });
    await second.cast.annotate(asPage(page), "click", { uid: 1 });
    const shows = page.evaluateCalls
      .map((c) => payloadOf(c.pageFunction))
      .filter((p) => p.op === "show");
    expect(shows.length).toBe(2);
    expect(shows[1]!.token).toBeGreaterThan(shows[0]!.token);
    expect(jsdom.host()).toBeTruthy();
    expect(jsdom.host().__cs.token).toBe(shows[1]!.token);

    const stopping = first.cast.stop();
    expect((first.cast as unknown as { stopped: boolean }).stopped).toBe(true);
    await stopping;
    // 旧 cast 的 detach token 更小：页面拒绝删除新 cast 的 host。
    expect(jsdom.host()).toBeTruthy();
    expect(jsdom.host().__cs.token).toBe(shows[1]!.token);

    const before = page.evaluateCalls.length;
    await first.cast.annotate(asPage(page), "click", { uid: 1 });
    expect(page.evaluateCalls.length).toBe(before);

    await second.cast.stop();
    expect(jsdom.host()).toBeNull();
  });

  it("I31b poll 在途 stop：迟到截图不得 onFrame", async () => {
    // 变异点：删 pollTick await 后的 stopped 守卫 → stop 后迟到帧写入 stream（frames 1）。
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeCast({ rejectStart: true, captureGate: gate });
    await h.cast.start();
    expect(h.sent).toContain("Page.captureScreenshot");
    await h.cast.stop();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.frames.length).toBe(0);
  });

  it("cast 帧事件：onFrame 发图带 captureSource='cast' 并 ack 同一 sessionId；builtin poll 模式走 fromSurface=true", async () => {
    const h = makeCast();
    await h.cast.start();
    h.cdp.emit("Page.screencastFrame", {
      data: "aGVsbG8=",
      sessionId: 7,
      metadata: { deviceWidth: 320, deviceHeight: 200 },
    });

    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({
      data: "aGVsbG8=",
      deviceWidth: 320,
      deviceHeight: 200,
      captureSource: "cast",
    });
    expect(h.sent).toContain("Page.screencastFrameAck");
    await h.cast.stop();

    // origin="builtin" 的 poll 模式必须走 fromSurface:true（Windows 防误抓宿主窗口）；非 builtin 维持 false
    vi.useFakeTimers();
    for (const [origin, expectedFromSurface] of [["builtin", true], ["browser", false]] as const) {
      const page = new FakePage(`poll-${origin}`, { url: "https://cast.example/", evaluate: async () => true });
      const shotParams: unknown[] = [];
      const base = fakeCdpSession(page);
      const cdp = {
        send: async (method: string, params?: unknown) => {
          if (method === "Page.startScreencast") throw new Error("start rejected");
          if (method === "Page.captureScreenshot") shotParams.push(params);
          return base.send(method, params);
        },
        detach: () => base.detach(),
        on: (ev: string, cb: (...a: Any[]) => void) => base.on(ev, cb),
        off: (ev: string, cb: (...a: Any[]) => void) => base.off(ev, cb),
      };
      page.ctx = { newCDPSession: () => cdp };
      const frames: ScreencastFrameOut[] = [];
      const cast = new BrowserScreencast(
        {
          resolvePage: async () => asPage(page),
          getMeta: () => ({ title: "t", url: "https://cast.example/" }),
          origin,
        },
        { ...PROFILE },
        (f) => frames.push(f),
        () => undefined,
      );
      await cast.start();
      await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
      expect(shotParams[0]).toMatchObject({ fromSurface: expectedFromSurface });
      expect(frames[0]?.captureSource).toBe("poll");
      await cast.stop();
    }
  });

  it("poll 连续失败降频后，恢复成功立即回到正常 interval", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const h = makeCast({ rejectStart: true, captureFailures: 2, intervalMs: 400 });
    await h.cast.start();
    await vi.waitFor(() =>
      expect((h.cast as unknown as { pollFails: number }).pollFails).toBe(1),
    );
    const tick = (h.cast as unknown as { pollTick: () => Promise<void> }).pollTick;
    await tick.call(h.cast);
    expect(intervals.mock.calls.at(-1)?.[1]).toBe(3000);

    await tick.call(h.cast);
    expect(intervals.mock.calls.at(-1)?.[1]).toBe(800);
    await h.cast.stop();
  });

  it("newCDPSession 悬挂：3s 硬预算失败，不拖住 start", async () => {
    vi.useFakeTimers();
    const h = makeCast();
    (h.page as unknown as { ctx: unknown }).ctx = {
      newCDPSession: () => new Promise(() => undefined),
    };
    const pending = h.cast.start();
    const rejected = expect(pending).rejects.toThrow("newCDPSession timed out");
    await vi.advanceTimersByTimeAsync(3000);
    await rejected;
    await h.cast.stop();
  });

  it("静态页防误降级：首帧 cast 之后静止超过 10s 仍保持 cast；仅活动后画面变化才切 poll", async () => {
    vi.useFakeTimers();
    const h = makeCast();
    await h.cast.start();
    // 首帧由 cast 到达，同时透传已解码 jpeg Buffer
    h.cdp.emit("Page.screencastFrame", {
      data: "aGVsbG8=",
      sessionId: 1,
      metadata: { deviceWidth: 1280, deviceHeight: 800 },
    });
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]!.jpeg?.equals(Buffer.from("aGVsbG8=", "base64"))).toBe(true);

    // 静止 10 秒：不应切入 poll 也不应发 degraded 状态
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).not.toContain("Page.captureScreenshot");
    expect(h.states.some((s) => s.degraded)).toBe(false);

    // 发生工具活动后 1.5s 无 cast 帧 → 触发探针截图，因画面内容变化切入 poll
    h.cast.notifyActivity();
    await vi.advanceTimersByTimeAsync(1600);
    expect(h.sent).toContain("Page.captureScreenshot");
    expect(h.states.some((s) => s.degraded === true)).toBe(true);
    await h.cast.stop();
  });

  it("poll 同帧字节去重：静态页连续返回相同 JPEG 只发首帧，减少冗余带宽", async () => {
    vi.useFakeTimers();
    const h = makeCast({ rejectStart: true, intervalMs: 400 });
    await h.cast.start();
    await vi.waitFor(() => expect(h.frames).toHaveLength(1));
    // 推进多个 poll 周期（fakeCdpSession 每次返回相同截图），不应重复推送相同字节帧
    await vi.advanceTimersByTimeAsync(2500);
    expect(h.frames).toHaveLength(1);
    await h.cast.stop();
  });

  it("retarget 热切页：无缝迁移 CDP 与 ActionOverlay 到新页，不发 error 暂停", async () => {
    vi.useFakeTimers();
    const h = makeCast();
    await h.cast.start();
    const nextPage = new FakePage("next-tab", { url: "https://next.example/", evaluate: async () => true });
    const nextHarness = cdpHarness(nextPage);
    nextPage.ctx = { newCDPSession: () => nextHarness.cdp };

    await h.cast.retarget(asPage(nextPage), "browser");
    expect(h.states.some((s) => s.reason === "error")).toBe(false);
    expect(nextHarness.sent).toContain("Page.startScreencast");
    // 标注应落在切后的新页上
    await h.cast.annotate(asPage(nextPage), "click", { uid: 1 });
    expect(nextPage.evaluateCalls.length).toBe(1);
    expect(payloadOf(nextPage.evaluateCalls[0]!.pageFunction).op).toBe("show");
    await h.cast.stop();
  });
});
