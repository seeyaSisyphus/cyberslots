/**
 * webAgentCapture —— 内置浏览器（WebContentsView）Agent 截图执行、超时视口裁剪重试与诊断记录叶子。
 *
 * 从 webAgentBridgeHost.ts 下沉（遵循 arch-budget-guard 分支棘轮）：
 * - 契约 605：隐藏/0×0 WCV 严格维持 fromSurface:true，禁止自动降级 fromSurface:false；
 * - 仅在 CAPTURE_TIMEOUT 时按 Page.getLayoutMetrics 滚动偏移构造 viewport clip 二次重试；
 * - 记录纯结构化 BuiltinCaptureDiagnostics（绝不含 URL / DOM / 页面正文 / token）。
 */

import { nativeImage } from 'electron';
import type { BrowserWindow } from 'electron';

import { WEB_AGENT_DEFAULT_VIEWPORT } from '../../shared/webBrowser';
import { L } from '../i18n';
import { withTimeout } from '../util/async';
import {
  BUILTIN_WCV_NUDGE_INITIAL_MS,
  BUILTIN_WCV_NUDGE_INTERVAL_MS,
  BUILTIN_WCV_RETRY_SETTLE_MS,
  isCaptureTimeoutError,
  isStructuredCaptureError,
  planBuiltinWcvCapture,
  planBuiltinWcvTimeoutRetry,
  STRUCTURED_CAPTURE_ERROR_RE,
  type BuiltinCaptureDiagnostics,
} from '../util/captureSurfacePolicy';
import type { WebGroup, WebTab } from './webBrowserTypes';

export interface AgentCaptureOptions {
  format?: 'png' | 'jpeg' | 'webp';
  quality?: number;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  captureBeyondViewport?: boolean;
  fromSurface?: boolean;
  fullPage?: boolean;
}

export interface AgentCaptureHost {
  findTabByWc: (wcId: number) => { g: WebGroup; tab: WebTab } | null;
  getWin: () => BrowserWindow | null;
  isTabVisible: (g: WebGroup, tab: WebTab) => boolean;
  ensureTabMountedForOffscreen: (g: WebGroup, tab: WebTab) => void;
  applyTabAgentViewport: (g: WebGroup, tab: WebTab, opts?: { skipCdp?: boolean }) => void;
  reapplyTabAgentViewport: (g: WebGroup, tab: WebTab, opts?: { skipCdp?: boolean }) => void;
  ensureDebugger: (g: WebGroup, tab: WebTab) => Promise<Electron.Debugger>;
  recordDiagnostics: (sessionId: string, diag: BuiltinCaptureDiagnostics) => void;
  isHostLocked?: () => boolean;
  reencodeJpegToPng?: (jpegBase64: string) => string | undefined;
  isScreencastActive?: (tab: WebTab) => boolean;
}

const DEFAULT_AGENT_VIEWPORT = WEB_AGENT_DEFAULT_VIEWPORT;
const MAX_CAPTURE_PIXELS = 16_777_216;
const SCREENCAST_FALLBACK_TIMEOUT_MS = 2_500;
const fallbackSeqByTab = new WeakMap<WebTab, number>();

export function noteAgentScreencastCommand(tab: WebTab, method: string): void {
  if (method === 'Page.startScreencast') tab.screencastActive = true;
  else if (method === 'Page.stopScreencast') tab.screencastActive = false;
}

function defaultReencodeJpegToPng(jpegBase64: string): string | undefined {
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(jpegBase64, 'base64'));
    if (img.isEmpty()) return undefined;
    return img.toPNG().toString('base64');
  } catch {
    return undefined;
  }
}

function convertFallbackDataToRequestedFormat(
  data: string,
  requestedFormat: 'png' | 'jpeg' | 'webp',
  producedFormat: 'png' | 'jpeg' | 'webp',
  hostReencoder?: (jpegBase64: string) => string | undefined,
): { data: string; format: 'png' | 'jpeg' | 'webp' } {
  if (requestedFormat === 'png' && producedFormat === 'jpeg') {
    const png = (hostReencoder ?? defaultReencodeJpegToPng)(data);
    if (png) return { data: png, format: 'png' };
  }
  return { data, format: producedFormat };
}

async function deriveViewportClip(
  dbg: Electron.Debugger,
  vp: { width: number; height: number },
): Promise<{ x: number; y: number; width: number; height: number; scale: number }> {
  const metrics = (await withTimeout(
    dbg.sendCommand('Page.getLayoutMetrics', {}) as Promise<{
      cssVisualViewport?: { pageX?: number; pageY?: number };
      visualViewport?: { pageX?: number; pageY?: number };
    }>,
    1_000,
    '',
  ).catch(() => null)) as
    | {
        cssVisualViewport?: { pageX?: number; pageY?: number };
        visualViewport?: { pageX?: number; pageY?: number };
      }
    | null;
  const pageX = metrics?.cssVisualViewport?.pageX ?? metrics?.visualViewport?.pageX ?? 0;
  const pageY = metrics?.cssVisualViewport?.pageY ?? metrics?.visualViewport?.pageY ?? 0;
  return {
    x: Math.max(0, Math.round(Number.isFinite(pageX) ? pageX : 0)),
    y: Math.max(0, Math.round(Number.isFinite(pageY) ? pageY : 0)),
    width: vp.width,
    height: vp.height,
    scale: 1,
  };
}

async function captureSingleScreencastFrame(
  dbg: Electron.Debugger,
  wc: Electron.WebContents,
  tab: WebTab,
  host: AgentCaptureHost,
  maxWidth: number,
  maxHeight: number,
  timeoutMs = SCREENCAST_FALLBACK_TIMEOUT_MS,
): Promise<string | undefined> {
  if (
    tab.screencastActive ||
    tab.screencastFallbackInFlight ||
    host.isScreencastActive?.(tab) ||
    wc.isDestroyed()
  ) {
    return undefined;
  }
  const mySeq = (fallbackSeqByTab.get(tab) ?? 0) + 1;
  fallbackSeqByTab.set(tab, mySeq);
  tab.screencastFallbackInFlight = true;
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    let startSucceeded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isOtherCastActive = (): boolean =>
      Boolean(tab.screencastActive || host.isScreencastActive?.(tab) || tab.screencastFallbackInFlight);
    const onMsg = (
      _event: Electron.Event,
      method: string,
      params: unknown,
      cdpSessionId?: string,
    ): void => {
      if (cdpSessionId || method !== 'Page.screencastFrame' || settled) return;
      const frame = (params ?? {}) as { data?: string; sessionId?: number };
      if (frame.sessionId !== undefined) {
        void dbg.sendCommand('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
      }
      if (typeof frame.data === 'string' && frame.data.length > 0) {
        finish(frame.data);
      }
    };
    const onDetach = (): void => finish(undefined);
    const detachMsg = (): void => {
      const dbgAny = dbg as unknown as {
        off?: (ev: string, fn: (...args: never[]) => void) => void;
        removeListener?: (ev: string, fn: (...args: never[]) => void) => void;
      };
      (dbgAny.off ?? dbgAny.removeListener)?.call(dbg, 'message', onMsg as (...args: never[]) => void);
      (dbgAny.off ?? dbgAny.removeListener)?.call(dbg, 'detach', onDetach as (...args: never[]) => void);
    };
    const finish = (data: string | undefined): void => {
      if (settled) return;
      settled = true;
      if (fallbackSeqByTab.get(tab) === mySeq) {
        tab.screencastFallbackInFlight = false;
      }
      if (timer !== undefined) clearTimeout(timer);
      detachMsg();
      if (startSucceeded && !isOtherCastActive()) {
        void dbg.sendCommand('Page.stopScreencast').catch(() => undefined);
      }
      resolve(data);
    };
    try {
      dbg.on('message', onMsg);
      dbg.once?.('detach', onDetach);
      timer = setTimeout(() => finish(undefined), Math.max(100, timeoutMs));
      timer.unref?.();
      void dbg
        .sendCommand('Page.startScreencast', {
          format: 'jpeg',
          quality: 85,
          maxWidth: Math.min(4096, Math.max(1, maxWidth)),
          maxHeight: Math.min(4096, Math.max(1, maxHeight)),
        })
        .then(() => {
          startSucceeded = true;
          if (settled) {
            if (!isOtherCastActive()) {
              void dbg.sendCommand('Page.stopScreencast').catch(() => undefined);
            }
            return;
          }
          try {
            if (!wc.isDestroyed()) wc.invalidate?.();
          } catch {
            /* ignore */
          }
        })
        .catch(() => finish(undefined));
    } catch {
      finish(undefined);
    }
  });
}

function encodeCaptureWithClip(
  data: string,
  format: 'png' | 'jpeg' | 'webp',
  quality: number,
  clip: AgentCaptureOptions['clip'],
): string {
  if (!clip) return data;
  const scale = clip.scale ?? 1;
  const expectedWidth = Math.max(1, Math.round(clip.width * scale));
  const expectedHeight = Math.max(1, Math.round(clip.height * scale));
  const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
  const size = image.getSize();
  if (Math.abs(size.width - expectedWidth) <= 1 && Math.abs(size.height - expectedHeight) <= 1) return data;
  if (format === 'webp') {
    throw new Error(
      L(
        'INVALID_CLIP: 当前宿主未按 clip 返回图像，WebP 不支持本地裁剪回退',
        'INVALID_CLIP: Host did not return a clipped image, and WebP local crop fallback is unsupported',
      ),
    );
  }
  const rect = {
    x: Math.round(clip.x * scale),
    y: Math.round(clip.y * scale),
    width: expectedWidth,
    height: expectedHeight,
  };
  if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > size.width || rect.y + rect.height > size.height) {
    throw new Error(
      L(
        `INVALID_CLIP: 返回帧 ${size.width}×${size.height} 无法覆盖请求裁剪区域`,
        `INVALID_CLIP: Captured frame (${size.width}x${size.height}) does not cover requested clip rect`,
      ),
    );
  }
  const cropped = image.crop(rect);
  return (format === 'png' ? cropped.toPNG() : cropped.toJPEG(quality)).toString('base64');
}

function validateCaptureClip(clip: AgentCaptureOptions['clip']): void {
  if (!clip) return;
  if (
    !Number.isFinite(clip.x) ||
    !Number.isFinite(clip.y) ||
    !Number.isFinite(clip.width) ||
    !Number.isFinite(clip.height) ||
    clip.width <= 0 ||
    clip.height <= 0 ||
    (clip.scale !== undefined && (!Number.isFinite(clip.scale) || clip.scale <= 0))
  ) {
    throw new Error(
      L(
        'INVALID_CLIP: clip 坐标与缩放必须合法且宽高大于 0',
        'INVALID_CLIP: clip coordinates and scale must be valid with width and height > 0',
      ),
    );
  }
  if (clip.width * clip.height * (clip.scale ?? 1) ** 2 > MAX_CAPTURE_PIXELS) {
    throw new Error(
      L(
        `INVALID_CLIP: clip 像素超过 ${MAX_CAPTURE_PIXELS} 上限`,
        `INVALID_CLIP: clip pixels exceed ${MAX_CAPTURE_PIXELS} limit`,
      ),
    );
  }
}

export async function captureAgentTabImpl(
  host: AgentCaptureHost,
  webContentsId: number,
  qualityOrOpts: number | AgentCaptureOptions,
): Promise<string> {
  const hit = host.findTabByWc(webContentsId);
  const view = hit?.tab.view;
  if (!hit || !view || view.webContents.isDestroyed()) {
    throw new Error(
      L(
        'NO_SURFACE: 目标标签页不存在或已销毁',
        'NO_SURFACE: Target tab does not exist or has been destroyed',
      ),
    );
  }
  const opts: AgentCaptureOptions = typeof qualityOrOpts === 'number' ? { quality: qualityOrOpts } : qualityOrOpts;
  const format = opts.format === 'png' || opts.format === 'webp' ? opts.format : 'jpeg';
  const q = Math.max(0, Math.min(100, Math.round(opts.quality ?? (format === 'webp' ? 80 : 50))));
  const clip = opts.clip;
  validateCaptureClip(clip);

  let lastCdpError: unknown;
  const startedAt = Date.now();
  let b = view.getBounds();
  let tabVisible = host.isTabVisible(hit.g, hit.tab);
  const hostWin = hit.g.popped ? hit.g.popup : host.getWin();
  const hostWindow = {
    exists: Boolean(hostWin && !hostWin.isDestroyed()),
    visible: Boolean(
      hostWin &&
        !hostWin.isDestroyed() &&
        (typeof hostWin.isVisible !== 'function' || hostWin.isVisible()),
    ),
    minimized: Boolean(
      hostWin &&
        !hostWin.isDestroyed() &&
        typeof hostWin.isMinimized === 'function' &&
        hostWin.isMinimized(),
    ),
    popped: Boolean(hit.g.popped),
  };
  let attempts = 0;
  let nudges = 0;
  let fallbackClipTried = false;
  let fallbackClipUsed = false;
  let hostLocked = host.isHostLocked?.() === true;
  let fallbackFormatFrom: BuiltinCaptureDiagnostics['fallbackFormatFrom'];
  let fallbackFormatUsed: BuiltinCaptureDiagnostics['fallbackFormatUsed'];
  let fallbackToViewportClip = false;
  let fullPageCompositeFailed = false;
  let fallbackMethod: BuiltinCaptureDiagnostics['fallbackMethod'];
  const recordDiag = (ok: boolean, errorCode?: string): void => {
    const vp = hit.tab.agentViewport;
    host.recordDiagnostics(hit.g.sessionId, {
      tabId: hit.tab.id,
      tabOwner: hit.tab.owner,
      tabVisible,
      zeroMounted: Boolean(hit.tab.zeroMounted),
      bounds: { width: b.width, height: b.height },
      ...(vp
        ? {
            virtualViewport: {
              width: vp.width,
              height: vp.height,
              deviceScaleFactor: vp.deviceScaleFactor,
              mobile: vp.mobile,
            },
          }
        : {}),
      hostWindow,
      ...(typeof opts.fromSurface === 'boolean' ? { requestedFromSurface: opts.fromSurface } : {}),
      usedClip: Boolean(clip),
      captureBeyondViewport: Boolean(opts.captureBeyondViewport),
      attempts,
      nudges,
      fallbackClipTried,
      fallbackClipUsed,
      ...(hostLocked ? { hostLocked: true } : {}),
      ...(fallbackFormatFrom ? { fallbackFormatFrom } : {}),
      ...(fallbackFormatUsed ? { fallbackFormatUsed } : {}),
      ...(fallbackToViewportClip ? { fallbackToViewportClip: true } : {}),
      ...(fullPageCompositeFailed ? { fullPageCompositeFailed: true } : {}),
      ...(fallbackMethod ? { fallbackMethod } : {}),
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ok,
      ...(errorCode ? { errorCode } : {}),
      recordedAt: Date.now(),
    });
  };

  const plan = planBuiltinWcvCapture({ tabVisible, requestedFromSurface: opts.fromSurface });
  if (!plan.ok) {
    recordDiag(false, plan.code);
    throw new Error(plan.message);
  }
  if (!tabVisible) {
    host.ensureTabMountedForOffscreen(hit.g, hit.tab);
  }
  // 后台 0×0 / clip+scale / captureBeyondViewport / webp：仅对 agent tab 或显式 pinned tab 补设虚拟视口，绝不静默改写普通 user tab。
  const canVirtualize = hit.tab.owner === 'agent' || !!hit.tab.agentViewport;
  const hadAgentViewport = Boolean(hit.tab.agentViewport);
  let appliedPreDbgWcEmulation = false;
  if (!tabVisible && canVirtualize) {
    if (!hit.tab.agentViewport) {
      hit.tab.agentViewport = { ...DEFAULT_AGENT_VIEWPORT };
    }
    host.applyTabAgentViewport(hit.g, hit.tab, { skipCdp: true });
    appliedPreDbgWcEmulation = true;
  } else if (tabVisible && hit.tab.agentViewport?.pinned) {
    host.reapplyTabAgentViewport(hit.g, hit.tab, { skipCdp: true });
  }

  let dbg: Electron.Debugger | null = null;
  let dbgErr: unknown;
  try {
    dbg = await host.ensureDebugger(hit.g, hit.tab);
  } catch (err) {
    dbgErr = err;
  }
  const liveHit = host.findTabByWc(webContentsId);
  if (!liveHit || liveHit.tab !== hit.tab || view.webContents.isDestroyed()) {
    if (appliedPreDbgWcEmulation && !hadAgentViewport && hit.tab.owner !== 'agent') {
      hit.tab.agentViewport = undefined;
    }
    if (appliedPreDbgWcEmulation && !view.webContents.isDestroyed() && view.webContents.getURL()) {
      try { view.webContents.disableDeviceEmulation(); } catch { /* ignore */ }
    }
    recordDiag(false, 'NO_SURFACE');
    throw new Error(
      L(
        'NO_SURFACE: 目标标签页在截图初始化期间已关闭或失效',
        'NO_SURFACE: Target tab was closed or invalidated during capture setup',
      ),
    );
  }
  tabVisible = host.isTabVisible(liveHit.g, liveHit.tab);
  b = view.getBounds();
  const applyEmulationNow = (!tabVisible && canVirtualize) || (tabVisible && !!hit.tab.agentViewport?.pinned);
  if (appliedPreDbgWcEmulation && !applyEmulationNow) {
    if (!hadAgentViewport && hit.tab.owner !== 'agent') {
      hit.tab.agentViewport = undefined;
    }
    if (!view.webContents.isDestroyed() && view.webContents.getURL()) {
      try { view.webContents.disableDeviceEmulation(); } catch { /* ignore */ }
    }
  }
  const livePlan = planBuiltinWcvCapture({ tabVisible, requestedFromSurface: opts.fromSurface });
  if (!livePlan.ok) {
    recordDiag(false, livePlan.code);
    throw new Error(livePlan.message);
  }
  const sendSingleCapture = async (
    debuggerRef: Electron.Debugger,
    params: Record<string, unknown>,
    fromSurface: boolean,
    timeoutMs: number,
  ): Promise<string | undefined> => {
    attempts++;
    let settled = false;
    const fireNudge = (): void => {
      if (settled || view.webContents.isDestroyed()) return;
      try {
        view.webContents.invalidate?.();
        nudges++;
      } catch {
        /* ignore */
      }
    };
    let initialTimer: ReturnType<typeof setTimeout> | undefined;
    let repeatTimer: ReturnType<typeof setInterval> | undefined;
    if (!tabVisible && fromSurface) {
      initialTimer = setTimeout(() => {
        fireNudge();
        if (!settled) {
          repeatTimer = setInterval(fireNudge, BUILTIN_WCV_NUDGE_INTERVAL_MS);
          repeatTimer.unref?.();
        }
      }, BUILTIN_WCV_NUDGE_INITIAL_MS);
      initialTimer.unref?.();
    }
    try {
      const res = await withTimeout(
        debuggerRef.sendCommand('Page.captureScreenshot', { ...params, fromSurface }) as Promise<{ data?: string }>,
        timeoutMs,
        'CAPTURE_TIMEOUT',
      );
      return res?.data;
    } finally {
      settled = true;
      if (initialTimer !== undefined) clearTimeout(initialTimer);
      if (repeatTimer !== undefined) clearInterval(repeatTimer);
    }
  };

  if (!dbg && dbgErr !== undefined) {
    hostLocked = host.isHostLocked?.() === true;
    if (hostLocked) {
      recordDiag(false, 'HOST_LOCKED');
      throw new Error(
        L(
          'HOST_LOCKED: 当前系统桌面已锁屏，内置浏览器合成器已暂停渲染；请解锁桌面后重试',
          'HOST_LOCKED: Host OS screen is locked and built-in browser compositor paused rendering; unlock screen and retry',
        ),
      );
    }
    const msg = dbgErr instanceof Error ? dbgErr.message : String(dbgErr);
    const codeMatch = STRUCTURED_CAPTURE_ERROR_RE.exec(msg);
    recordDiag(false, codeMatch?.[0] ?? (isCaptureTimeoutError(dbgErr) ? 'CAPTURE_TIMEOUT' : 'CAPTURE_EMPTY'));
    throw dbgErr;
  }

  const deadlineMs = Date.now() + 16_500;
  const effectiveVp =
    hit.tab.agentViewport ??
    (b.width > 0 && b.height > 0
      ? { width: b.width, height: b.height, deviceScaleFactor: 1, mobile: false }
      : undefined);
  const finalizeEncoded = (
    raw: string,
    fmt: 'png' | 'jpeg' | 'webp',
    crop: AgentCaptureOptions['clip'],
  ): string => {
    try {
      const encoded = encodeCaptureWithClip(raw, fmt, q, crop);
      recordDiag(true);
      return encoded;
    } catch (clipErr) {
      recordDiag(false, 'INVALID_CLIP');
      throw clipErr;
    }
  };

  if (dbg) {
    let enabledTempFocus = false;
    let appliedTempMetrics = false;
    try {
      if (applyEmulationNow) {
        const vp = hit.tab.agentViewport ?? DEFAULT_AGENT_VIEWPORT;
        await withTimeout(
          dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
            width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor,
            mobile: vp.mobile, screenWidth: vp.width, screenHeight: vp.height,
          }),
          1_000,
          '',
        ).catch(() => undefined);
        appliedTempMetrics = true;
        if (hit.tab.owner === 'agent' && !tabVisible) {
          await withTimeout(
            dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }),
            1_000,
            '',
          ).catch(() => undefined);
          enabledTempFocus = true;
        }
      }
      const cdpParams: Record<string, unknown> = {
        format,
        ...(format !== 'png' ? { quality: q } : {}),
        ...(clip ? { clip: { ...clip, scale: clip.scale ?? 1 } } : {}),
        ...(opts.captureBeyondViewport ? { captureBeyondViewport: true } : {}),
      };
      const isFullPageExpandedClip =
        Boolean(opts.fullPage) ||
        (Boolean(clip) &&
          Boolean(opts.captureBeyondViewport) &&
          Boolean(effectiveVp) &&
          clip!.x === 0 &&
          clip!.y === 0 &&
          clip!.width >= effectiveVp!.width &&
          clip!.height >= effectiveVp!.height);
      const explicitNarrowClip = Boolean(clip) && !isFullPageExpandedClip;
      for (const { fromSurface, timeoutMs } of livePlan.attempts) {
        const remainingBudget = deadlineMs - Date.now();
        if (remainingBudget <= 0) break;
        let data: string | undefined;
        let cdpErr: unknown;
        try {
          data = await sendSingleCapture(dbg, cdpParams, fromSurface, Math.min(timeoutMs, remainingBudget));
        } catch (err) {
          cdpErr = err;
        }
        if (data) {
          return finalizeEncoded(data, format, clip);
        }
        if (cdpErr === undefined) {
          cdpErr = new Error(
            L('CAPTURE_EMPTY: 截图失败或返回空帧', 'CAPTURE_EMPTY: Screenshot capture failed or returned an empty frame'),
          );
        }
        lastCdpError = cdpErr;
        hostLocked = host.isHostLocked?.() === true;
        if (hostLocked) break;
        if (!isCaptureTimeoutError(cdpErr)) continue;
        const retryPlan = planBuiltinWcvTimeoutRetry({
          tabVisible,
          fromSurface,
          hasExplicitClip: explicitNarrowClip,
          captureBeyondViewport: Boolean(opts.captureBeyondViewport),
          hasVirtualViewport: Boolean(effectiveVp),
          format,
        });
        if (!retryPlan.retry || Date.now() >= deadlineMs) continue;
        try {
          if (!view.webContents.isDestroyed()) {
            view.webContents.invalidate?.();
            nudges++;
          }
        } catch {
          /* ignore */
        }
        await new Promise((resolve) => setTimeout(resolve, BUILTIN_WCV_RETRY_SETTLE_MS));
        const reserveForScreencast =
          retryPlan.tryScreencastFallback && !explicitNarrowClip ? SCREENCAST_FALLBACK_TIMEOUT_MS : 0;
        const preRetryBudget = deadlineMs - Date.now() - reserveForScreencast;
        let retryData: string | undefined;
        const retryFormat = retryPlan.fallbackFormat ?? format;
        if (preRetryBudget > 100) {
          let retryParams = cdpParams;
          if (retryPlan.fallbackFormat === 'jpeg') {
            retryParams = { ...retryParams, format: 'jpeg', quality: 85 };
          }
          if (retryPlan.useViewportClip && effectiveVp) {
            const nextClip = await deriveViewportClip(dbg, effectiveVp);
            if (retryPlan.fallbackToViewportClip) {
              const { captureBeyondViewport: _dropped, ...withoutBeyond } = retryParams;
              retryParams = { ...withoutBeyond, clip: nextClip };
              fullPageCompositeFailed = true;
            } else {
              retryParams = { ...retryParams, clip: nextClip };
            }
            fallbackClipTried = true;
          }
          const retryBudget = deadlineMs - Date.now() - reserveForScreencast;
          if (retryBudget > 100) {
            try {
              retryData = await sendSingleCapture(
                dbg,
                retryParams,
                fromSurface,
                Math.min(retryPlan.timeoutMs, retryBudget),
              );
            } catch (retryErr) {
              lastCdpError = retryErr;
            }
          }
        }
        if (retryData) {
          fallbackClipUsed = retryPlan.useViewportClip;
          if (retryPlan.fallbackFormat === 'jpeg') {
            fallbackFormatFrom = format;
            fallbackFormatUsed = 'jpeg';
          }
          if (retryPlan.fallbackToViewportClip) {
            fallbackToViewportClip = true;
            fullPageCompositeFailed = true;
            fallbackMethod = 'viewport-clip';
          } else if (retryPlan.fallbackFormat === 'jpeg') {
            fallbackMethod = 'format-jpeg';
          } else if (retryPlan.useViewportClip) {
            fallbackMethod = 'viewport-clip';
          }
          const cropClip = retryPlan.fallbackToViewportClip ? undefined : clip;
          const conv = convertFallbackDataToRequestedFormat(retryData, format, retryFormat, host.reencodeJpegToPng);
          return finalizeEncoded(conv.data, conv.format, cropClip);
        }
        hostLocked = host.isHostLocked?.() === true;
        if (hostLocked) break;
        if (!isCaptureTimeoutError(lastCdpError)) continue;
        const castRemaining = deadlineMs - Date.now();
        if (retryPlan.tryScreencastFallback && !explicitNarrowClip && castRemaining > 100) {
          const vp = effectiveVp ?? DEFAULT_AGENT_VIEWPORT;
          const frameData = await captureSingleScreencastFrame(
            dbg,
            view.webContents,
            hit.tab,
            host,
            vp.width,
            vp.height,
            Math.min(SCREENCAST_FALLBACK_TIMEOUT_MS, castRemaining),
          );
          if (frameData) {
            fallbackMethod = 'screencast';
            if (opts.captureBeyondViewport) {
              fallbackToViewportClip = true;
              fullPageCompositeFailed = true;
            }
            const cropClip = opts.captureBeyondViewport ? undefined : clip;
            const conv = convertFallbackDataToRequestedFormat(frameData, format, 'jpeg', host.reencodeJpegToPng);
            return finalizeEncoded(conv.data, conv.format, cropClip);
          }
        }
      }
    } finally {
      const nowLive =
        enabledTempFocus || (appliedTempMetrics && !hit.tab.agentViewport?.pinned)
          ? host.findTabByWc(webContentsId)
          : undefined;
      const nowVisible = nowLive ? host.isTabVisible(nowLive.g, nowLive.tab) : false;
      if (enabledTempFocus && (hit.tab.owner !== 'agent' || nowVisible)) {
        void dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
      }
      if (appliedTempMetrics && !hit.tab.agentViewport?.pinned) {
        if (nowVisible) {
          if (!view.webContents.isDestroyed() && view.webContents.getURL()) {
            try { view.webContents.disableDeviceEmulation(); } catch { /* ignore */ }
          }
          void dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        }
      }
    }
  }
  if (isStructuredCaptureError(lastCdpError) && !isCaptureTimeoutError(lastCdpError)) {
    const msg = lastCdpError instanceof Error ? lastCdpError.message : String(lastCdpError);
    const codeMatch = STRUCTURED_CAPTURE_ERROR_RE.exec(msg);
    recordDiag(false, codeMatch?.[0] ?? 'CAPTURE_EMPTY');
    throw lastCdpError;
  }
  hostLocked = hostLocked || host.isHostLocked?.() === true;
  if (hostLocked) {
    recordDiag(false, 'HOST_LOCKED');
    throw new Error(
      L(
        'HOST_LOCKED: 当前系统桌面已锁屏，内置浏览器合成器已暂停渲染；请解锁桌面后重试',
        'HOST_LOCKED: Host OS screen is locked and built-in browser compositor paused rendering; unlock screen and retry',
      ),
    );
  }
  if (isStructuredCaptureError(lastCdpError)) {
    const msg = lastCdpError instanceof Error ? lastCdpError.message : String(lastCdpError);
    const codeMatch = STRUCTURED_CAPTURE_ERROR_RE.exec(msg);
    recordDiag(false, codeMatch?.[0] ?? 'CAPTURE_TIMEOUT');
    throw lastCdpError;
  }
  if (lastCdpError !== undefined) {
    recordDiag(false, 'CAPTURE_EMPTY');
    throw lastCdpError;
  }
  if (!tabVisible || b.width <= 0 || b.height <= 0) {
    const code = !effectiveVp ? 'ZERO_VIEWPORT' : 'NO_SURFACE';
    recordDiag(false, code);
    throw new Error(
      L(
        `${code}: 内置浏览器后台页暂不可捕获（面板未展开/窗口最小化/锁屏）；可展开面板、解锁桌面或调用 show_page / set_viewport 后重试`,
        `${code}: Built-in browser background tab cannot be captured right now (panel collapsed/window minimized/screen locked); open the panel, unlock the screen, or call show_page / set_viewport and retry`,
      ),
    );
  }
  recordDiag(false, 'CAPTURE_EMPTY');
  throw new Error(L('CAPTURE_EMPTY: 截图失败或返回空帧', 'CAPTURE_EMPTY: Screenshot capture failed or returned an empty frame'));
}
