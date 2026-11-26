/**
 * browserScreencast — 会话活动页的 CDP 画面推流（手机远程观测的 browser 源）。
 *
 * 设计：
 * - cast 模式：`Page.startScreencast`（jpeg，maxWidth/maxHeight 等比缩放）；
 *   pacer 时间节流 latest-wins 合并，**ack 跟着发送/丢弃走**（CDP 不 ack 不发
 *   下一帧 = 天然产帧背压，节流窗口内的旧帧立即 ack 释放 Chromium）。
 * - 防误降级（静态页不踢进 poll）：冷启动保留 2.5s watchdog（兜底 0×0 隐藏内置 WCV）；
 *   一旦 cast 出过帧，不再因为页面静止 4s 就永久杀掉 cast —— 改为在活动通知
 *   （`notifyActivity()`）后 1.5s 无新帧时发起单次截图探针，仅当画面确有变化（证明
 *   窗口被遮挡/停帧）才切入 poll，静态页永不误降级。
 * - poll 兜底：切 `Page.captureScreenshot` 低频轮询 —— 策略由 `pollScreenshotParams`
 *   统一决定（契约 605：`origin === 'builtin'` 恒 `fromSurface:true`）；同帧字节去重，
 *   并在 `viewportSize()` 为空时缓存页面真实 CSS 视口防 HiDPI 点击坐标偏移。
 * - 热切页跟随：`retarget(nextPage, nextOrigin)` 在 AI 切换/新建标签页时无缝迁移
 *   CDP 会话与 `ActionOverlay`，恢复 cast 模式且不发 `reason:'error'` 闪屏。
 * - 帧几何：单次 base64 解码同时用于 JPEG SOF 尺寸解析与 `jpeg: Buffer` 透传，
 *   消除 `ScreencastHub` 二次 base64 解码。
 */

import type { CDPSession, Page } from "playwright-core";

import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import { pollScreenshotParams, type CaptureOrigin } from "../util/captureSurfacePolicy";
import { stripUrlSensitive } from "../util/urlRedact";
import {
  ActionOverlay,
  type ActionOverlayDeps,
  type OverlayPhase,
} from "./actionOverlay";

const SCOPE = "browser";

/** 观测帧 URL 元数据脱敏：剥 query/hash/凭据，仅 http(s) 外发。 */
export function redactUrlForMeta(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return stripUrlSensitive(raw);
}

/** 推流画质档位（hub 按网络反馈逐档降级/回升）。 */
export interface ScreencastProfile {
  /** 最小发帧间隔（ms）。 */
  intervalMs: number;
  quality: number;
  maxWidth: number;
  maxHeight: number;
}

export interface ScreencastFrameOut {
  /** base64 JPEG（无前缀）。 */
  data: string;
  /** 已解码的 JPEG 原始字节（供二进制推送直接复用，避免 hub 二次 base64 解码）。 */
  jpeg?: Buffer;
  /** 帧真实像素尺寸（SOF 解析；poll 模式同）。 */
  width: number;
  height: number;
  /** CSS 视口尺寸（坐标反算用）。 */
  deviceWidth?: number;
  deviceHeight?: number;
  title?: string;
  url?: string;
  /** 帧采集来源：cast 推送 vs poll 主动抓取。 */
  captureSource?: "cast" | "poll";
}

export interface ScreencastStateOut {
  paused: boolean;
  reason?: "occluded" | "error";
  /** degraded=true 表示处于 poll 兜底档（低帧率）。 */
  degraded?: boolean;
  message?: string;
}

export interface BrowserScreencastDeps {
  /** 解析目标页（start 时调用一次；页关闭由 close/crash 事件上报终止）。 */
  resolvePage: () => Promise<Page>;
  /** 每帧读取标题/URL（已脱敏）。 */
  getMeta: () => { title?: string; url?: string };
  /** 页面来源：供 poll 兜底选择合法的 fromSurface 策略（builtin 必须 true）。 */
  origin?: CaptureOrigin;
  /** 动作标注几何；缺省 = 该 cast 不注入（computer/测试路径）。 */
  overlay?: ActionOverlayDeps;
}

/** CDP 启停/分离的单命令预算：目标页挂起时不得把 start/stop/release 永久拖住。 */
const CDP_OP_TIMEOUT_MS = 3_000;
/** cast 启动后迟迟无帧的看门狗窗口（超时切 poll 兜底）。 */
const CAST_WATCHDOG_MS = 2500;
/** 活动发生后等待 cast 产帧的探针窗口（超时单帧比对，画面确有变化才切 poll）。 */
const CAST_ACTIVITY_PROBE_MS = 1500;
/** poll 连续失败转入 paused 的阈值。 */
const POLL_FAIL_THRESHOLD = 2;
/** poll 模式发帧间隔下限（截图是主动抓取，比 cast 被动收帧贵）。 */
const POLL_MIN_INTERVAL_MS = 800;
/** paused 后的慢速重试间隔。 */
const PAUSED_RETRY_MS = 3000;
/** 远程触控后的即时补帧防抖延时。 */
const NUDGE_DELAY_MS = 80;

/** JPEG SOF 零依赖尺寸解析（不解码；扫描 SOF0–SOF15 标记，跳过 C4/C8/CC）。 */
export function jpegSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) return undefined;
    const marker = buf[off + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2) return undefined;
    off += 2 + len;
  }
  return undefined;
}

export class BrowserScreencast {
  private cdp: CDPSession | undefined;
  private page: Page | undefined;
  private origin: CaptureOrigin;
  private stopped = false;
  private mode: "cast" | "poll" = "cast";
  /** pacer：最近一次发帧时刻与节流窗口内保留的最新帧。 */
  private lastSentAt = 0;
  private pendingFrame: { data: string; sessionId?: number; deviceWidth?: number; deviceHeight?: number } | undefined;
  private pendingTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private activityProbeTimer: NodeJS.Timeout | undefined;
  private activityProbeInFlight = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private nudgeTimer: NodeJS.Timeout | undefined;
  private pollInFlight = false;
  private pollFails = 0;
  private pausedEmitted = false;
  /** 最近一次发出帧的字节缓存（供活动探针与 poll 同帧去重用）。 */
  private lastFrameBuf: Buffer | undefined;
  /** 最近已知 CSS 视口（当 page.viewportSize() 为 null 时防 HiDPI 点击偏移）。 */
  private lastDeviceSize: { width: number; height: number } | undefined;
  /** 每次 attach/retarget 自增，防旧异步探针/poll 写串。 */
  private pageGen = 0;
  /** 动作标注句柄（per-cast；start 末尾 attach，stop 首部 detach）。 */
  private overlay: ActionOverlay | undefined;
  private readonly onPageGone = (): void => {
    this.onState({ paused: true, reason: "error", message: "page closed" });
    void this.stop();
  };

  constructor(
    private readonly deps: BrowserScreencastDeps,
    private readonly profile: ScreencastProfile,
    private readonly onFrame: (f: ScreencastFrameOut) => void,
    private readonly onState: (s: ScreencastStateOut) => void,
  ) {
    this.origin = deps.origin;
    // 只建对象、不绑页：attach 在 start() 末尾（stop-during-start 不会 attach-after-stop）。
    if (this.deps.overlay) this.overlay = new ActionOverlay(this.deps.overlay);
  }

  async start(): Promise<void> {
    const page = await this.deps.resolvePage();
    if (this.stopped) return;
    await this.attachPage(page, false);
  }

  /** 热切目标页（AI 新建/切换 tab 时无感跟随，不报 error、优先恢复 cast）。 */
  async retarget(nextPage: Page, nextOrigin?: CaptureOrigin): Promise<void> {
    if (this.stopped || !nextPage || nextPage === this.page) return;
    try {
      if (nextPage.isClosed()) return;
    } catch {
      return;
    }
    const wasDegradedOrPaused = this.mode === "poll" || this.pausedEmitted;
    await this.detachCurrentPage();
    if (this.stopped) return;
    if (nextOrigin !== undefined) this.origin = nextOrigin;
    if (this.deps.overlay) {
      this.overlay = new ActionOverlay({ ...this.deps.overlay, origin: this.origin });
    }
    await this.attachPage(nextPage, wasDegradedOrPaused);
  }

  /** 工具/输入活动通知：cast 已活时排一次单帧探针，确认是否被系统遮挡停帧。 */
  notifyActivity(): void {
    if (this.stopped || this.mode !== "cast" || this.lastSentAt === 0 || !this.cdp) return;
    if (this.activityProbeTimer || this.activityProbeInFlight) return;
    const gen = this.pageGen;
    this.activityProbeTimer = setTimeout(() => {
      this.activityProbeTimer = undefined;
      void this.runActivityProbe(gen);
    }, CAST_ACTIVITY_PROBE_MS);
  }

  /** 触控输入后即时补帧：poll 模式 ~80ms 内强制抓一帧，cast 模式立即放行 pending 或排探针。 */
  nudge(): void {
    if (this.stopped || !this.cdp) return;
    if (this.mode === "poll") {
      this.lastFrameBuf = undefined;
      if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
      this.nudgeTimer = setTimeout(() => {
        this.nudgeTimer = undefined;
        void this.pollTick();
      }, NUDGE_DELAY_MS);
      return;
    }
    if (this.pendingFrame) {
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer);
        this.pendingTimer = undefined;
      }
      const f = this.pendingFrame;
      this.pendingFrame = undefined;
      this.flushCastFrame(f);
      return;
    }
    this.notifyActivity();
  }

  /** 动作前标注：page 必须是本 cast 的页；stopped/closed 直接返回；绝不 reject。 */
  async annotate(
    page: Page,
    name: string,
    args: Record<string, unknown>,
    phase?: OverlayPhase,
  ): Promise<void> {
    try {
      if (!this.overlay || this.stopped || !this.page || page !== this.page || page.isClosed())
        return;
      await this.overlay.announce(name, args, this.effectiveIntervalMs(), phase);
    } catch {
      /* 绝不冒泡：标注失败不得改变动作回执 */
    }
  }

  /** 截图前隐藏；无 overlay 时 O(1)；绝不阻塞截图。 */
  async hideOverlay(): Promise<void> {
    try {
      await this.overlay?.hide();
    } catch {
      /* 绝不阻塞截图 */
    }
  }

  /** cast=intervalMs；poll=max(intervalMs, 800)（截图是主动抓取，比 cast 贵）。 */
  private effectiveIntervalMs(): number {
    return this.mode === "poll"
      ? Math.max(this.profile.intervalMs, POLL_MIN_INTERVAL_MS)
      : this.profile.intervalMs;
  }

  private async attachPage(page: Page, clearDegraded: boolean): Promise<void> {
    this.page = page;
    this.pageGen += 1;
    this.mode = "cast";
    this.lastSentAt = 0;
    this.pollFails = 0;
    this.pausedEmitted = false;
    this.lastFrameBuf = undefined;
    this.lastDeviceSize = undefined;
    const cdp = await withTimeout(
      Promise.resolve(page.context().newCDPSession(page)),
      CDP_OP_TIMEOUT_MS,
      "newCDPSession timed out",
    );
    if (this.stopped) {
      await cdp.detach().catch(() => undefined);
      return;
    }
    this.cdp = cdp;
    const gen = this.pageGen;
    cdp.on("Page.screencastFrame", (ev: { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => {
      if (gen !== this.pageGen) return;
      this.onCastFrame(ev);
    });
    page.once("close", this.onPageGone);
    page.once("crash", this.onPageGone);
    if (clearDegraded) {
      this.onState({ paused: false, degraded: false });
    }
    try {
      await withTimeout(
        cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: this.profile.quality,
          maxWidth: this.profile.maxWidth,
          maxHeight: this.profile.maxHeight,
          everyNthFrame: 1,
        }),
        CDP_OP_TIMEOUT_MS,
        "Page.startScreencast timed out",
      );
      // send 等待期间可能已 stop：不得再 armWatchdog/attach（审计 minor）。
      if (this.stopped || gen !== this.pageGen) return;
      this.armWatchdog();
      log.info(SCOPE, "screencast started", { quality: this.profile.quality, maxWidth: this.profile.maxWidth });
    } catch (err) {
      // 命令本身被拒（极端：桥/内核版本差异）→ 直接 poll 兜底，不判死刑。
      log.warn(SCOPE, "startScreencast rejected; entering poll mode", { error: err instanceof Error ? err.message : String(err) });
      if (this.stopped || gen !== this.pageGen) return;
      this.enterPoll();
    }
    // 所有 await 之后、且 stop-during-start 已早退时才绑页：避免 attach-after-stop。
    if (this.stopped || gen !== this.pageGen) return;
    this.overlay?.attach(page);
  }

  private async detachCurrentPage(): Promise<void> {
    this.pageGen += 1;
    this.overlay?.detach();
    this.overlay = undefined;
    this.clearTimers();
    if (this.pendingFrame?.sessionId !== undefined) {
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: this.pendingFrame.sessionId }).catch(() => undefined);
    }
    this.pendingFrame = undefined;
    const page = this.page;
    this.page = undefined;
    if (page) {
      page.off("close", this.onPageGone);
      page.off("crash", this.onPageGone);
    }
    const cdp = this.cdp;
    this.cdp = undefined;
    if (cdp) {
      if (this.mode === "cast") {
        await withTimeout(
          cdp.send("Page.stopScreencast"),
          CDP_OP_TIMEOUT_MS,
          "Page.stopScreencast timed out",
        ).catch(() => undefined);
      }
      await withTimeout(cdp.detach(), CDP_OP_TIMEOUT_MS, "CDP detach timed out").catch(() => undefined);
    }
  }

  private clearTimers(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.activityProbeTimer) clearTimeout(this.activityProbeTimer);
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.watchdog = undefined;
    this.activityProbeTimer = undefined;
    this.pendingTimer = undefined;
    this.pollTimer = undefined;
    this.nudgeTimer = undefined;
  }

  private armWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (this.stopped || this.mode !== "cast" || this.lastSentAt !== 0) return;
      // cast 不产帧（内置 WCV 未验证支持等）→ 切 poll 兜底。
      log.info(SCOPE, "screencast produced no frame; falling back to polling", {});
      this.enterPoll();
    }, CAST_WATCHDOG_MS);
  }

  private async runActivityProbe(gen: number): Promise<void> {
    if (this.stopped || this.mode !== "cast" || !this.cdp || gen !== this.pageGen || this.activityProbeInFlight) return;
    this.activityProbeInFlight = true;
    try {
      const res = (await withTimeout(
        this.cdp.send("Page.captureScreenshot", pollScreenshotParams(this.origin, this.profile.quality)),
        4_000,
        "activity probe screenshot timed out",
      )) as { data?: string };
      if (this.stopped || this.mode !== "cast" || !this.cdp || gen !== this.pageGen || !res?.data) return;
      const buf = Buffer.from(res.data, "base64");
      // 画面字节未变 = 页面本来就没视觉变化，继续留在 cast 绝不误降级！
      if (this.lastFrameBuf && buf.equals(this.lastFrameBuf)) return;
      // 画面确已变化但 cast 未出帧 = 窗口被遮挡/最小化，切入 poll 并立刻发出探针帧。
      log.info(SCOPE, "cast stalled after activity; entering poll mode", {});
      this.emitPollFrame(res.data, buf);
      this.enterPoll(false);
    } catch {
      /* 探针失败不贸然切档，等下次活动或正常 cast */
    } finally {
      this.activityProbeInFlight = false;
    }
  }

  private onCastFrame(ev: { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }): void {
    if (this.stopped || this.mode !== "cast") {
      if (ev.sessionId !== undefined) void this.cdp?.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => undefined);
      return;
    }
    if (!ev.data) {
      if (ev.sessionId !== undefined) void this.cdp?.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => undefined);
      return;
    }
    const frame = {
      data: ev.data,
      sessionId: ev.sessionId,
      deviceWidth: ev.metadata?.deviceWidth,
      deviceHeight: ev.metadata?.deviceHeight,
    };
    const now = Date.now();
    const elapsed = now - this.lastSentAt;
    if (this.lastSentAt === 0 || elapsed >= this.profile.intervalMs) {
      this.flushCastFrame(frame);
      return;
    }
    // 节流窗口：latest-wins —— 旧 pending 立即 ack 释放，只留最新帧。
    if (this.pendingFrame?.sessionId !== undefined) {
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: this.pendingFrame.sessionId }).catch(() => undefined);
    }
    this.pendingFrame = frame;
    if (!this.pendingTimer) {
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = undefined;
        const f = this.pendingFrame;
        this.pendingFrame = undefined;
        if (f) this.flushCastFrame(f);
      }, Math.max(1, this.profile.intervalMs - elapsed));
    }
  }

  private flushCastFrame(f: { data: string; sessionId?: number; deviceWidth?: number; deviceHeight?: number }): void {
    if (this.stopped) return;
    this.lastSentAt = Date.now();
    // cast 正常产帧：清掉冷启动 watchdog 与活动探针，静态页绝不再 4s 误退化。
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
    if (this.activityProbeTimer) {
      clearTimeout(this.activityProbeTimer);
      this.activityProbeTimer = undefined;
    }
    if (f.sessionId !== undefined) {
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
    }
    const buf = Buffer.from(f.data, "base64");
    this.lastFrameBuf = buf;
    const size = jpegSize(buf);
    if (f.deviceWidth && f.deviceHeight) {
      this.lastDeviceSize = { width: f.deviceWidth, height: f.deviceHeight };
    }
    const meta = this.deps.getMeta();
    this.emitResumed();
    this.onFrame({
      data: f.data,
      jpeg: buf,
      width: size?.width ?? f.deviceWidth ?? 0,
      height: size?.height ?? f.deviceHeight ?? 0,
      ...(f.deviceWidth ? { deviceWidth: f.deviceWidth } : {}),
      ...(f.deviceHeight ? { deviceHeight: f.deviceHeight } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.url ? { url: meta.url } : {}),
      captureSource: "cast",
    });
  }

  private enterPoll(immediate = true): void {
    if (this.mode === "poll" || this.stopped) return;
    this.mode = "poll";
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
    if (this.activityProbeTimer) {
      clearTimeout(this.activityProbeTimer);
      this.activityProbeTimer = undefined;
    }
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
    }
    // pending 帧 ack 释放后丢弃（内容已旧）。
    if (this.pendingFrame?.sessionId !== undefined) {
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: this.pendingFrame.sessionId }).catch(() => undefined);
    }
    this.pendingFrame = undefined;
    void this.cdp?.send("Page.stopScreencast").catch(() => undefined);
    this.onState({ paused: false, degraded: true });
    this.pollTimer = setInterval(() => void this.pollTick(), Math.max(this.profile.intervalMs, POLL_MIN_INTERVAL_MS));
    if (immediate) void this.pollTick();
  }

  private resolvePollViewport(): { width: number; height: number } | null {
    const vp =
      this.page && !this.page.isClosed() && typeof this.page.viewportSize === "function"
        ? this.page.viewportSize()
        : null;
    if (vp && vp.width > 0 && vp.height > 0) {
      this.lastDeviceSize = vp;
      return vp;
    }
    return this.lastDeviceSize ?? null;
  }

  private emitPollFrame(data: string, buf: Buffer): void {
    this.lastFrameBuf = buf;
    const size = jpegSize(buf);
    const vp = this.resolvePollViewport();
    const meta = this.deps.getMeta();
    this.lastSentAt = Date.now();
    this.emitResumed();
    this.onFrame({
      data,
      jpeg: buf,
      width: size?.width ?? vp?.width ?? 0,
      height: size?.height ?? vp?.height ?? 0,
      ...(vp?.width ? { deviceWidth: vp.width } : {}),
      ...(vp?.height ? { deviceHeight: vp.height } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.url ? { url: meta.url } : {}),
      captureSource: "poll",
    });
  }

  private async pollTick(): Promise<void> {
    if (this.stopped || this.pollInFlight || !this.cdp) return;
    this.pollInFlight = true;
    const gen = this.pageGen;
    let timer: NodeJS.Timeout | undefined;
    try {
      const res = await Promise.race([
        this.cdp.send("Page.captureScreenshot", pollScreenshotParams(this.origin, this.profile.quality)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("poll screenshot timed out")), 6000);
        }),
      ]);
      // 截图 await 期间可能已 stop 或 retarget：迟到的 poll 帧不得再写入（审计 major）。
      if (this.stopped || !this.cdp || gen !== this.pageGen) return;
      const recovering = this.pollFails > 0;
      this.pollFails = 0;
      if (recovering && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = setInterval(
          () => void this.pollTick(),
          Math.max(this.profile.intervalMs, POLL_MIN_INTERVAL_MS),
        );
      }
      // 日常浏览器 / 可见内置页 viewportSize() 为 null 时，首次补读一次 CSS 视口防 HiDPI 点偏。
      if (!this.lastDeviceSize && this.page && !this.page.isClosed()) {
        const directVp = typeof this.page.viewportSize === "function" ? this.page.viewportSize() : null;
        if (directVp && directVp.width > 0 && directVp.height > 0) {
          this.lastDeviceSize = directVp;
        } else if (typeof this.page.evaluate === "function") {
          const cssVp = (await withTimeout(
            Promise.resolve(
              this.page.evaluate("({width:window.innerWidth,height:window.innerHeight})"),
            ),
            400,
            "viewport read timed out",
          ).catch(() => null)) as { width?: number; height?: number } | null;
          if (cssVp && typeof cssVp.width === "number" && typeof cssVp.height === "number" && cssVp.width > 0 && cssVp.height > 0) {
            this.lastDeviceSize = { width: cssVp.width, height: cssVp.height };
          }
        }
      }
      if (this.stopped || !this.cdp || gen !== this.pageGen) return;
      const buf = Buffer.from(res.data, "base64");
      // 静止页字节去重：画面完全未变时仍清除 paused 恢复态，但不重复推送冗余大图。
      if (this.lastFrameBuf && buf.equals(this.lastFrameBuf)) {
        this.lastSentAt = Date.now();
        this.emitResumed();
        return;
      }
      this.emitPollFrame(res.data, buf);
    } catch (err) {
      if (this.stopped || gen !== this.pageGen) return;
      this.pollFails++;
      if (this.pollFails >= POLL_FAIL_THRESHOLD && !this.pausedEmitted) {
        this.pausedEmitted = true;
        this.onState({ paused: true, reason: "occluded", degraded: true });
      }
      // 持续失败降频重试（面板收起/视图 0×0 期间不空转）。
      if (this.pollFails >= POLL_FAIL_THRESHOLD && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = setInterval(() => void this.pollTick(), PAUSED_RETRY_MS);
      }
      log.warn(SCOPE, "screencast poll failed", { fails: this.pollFails, error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.pollInFlight = false;
    }
  }

  private emitResumed(): void {
    if (!this.pausedEmitted) return;
    this.pausedEmitted = false;
    this.onState({ paused: false, degraded: this.mode === "poll" });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.detachCurrentPage();
  }
}
