/**
 * pageDriver —— 浏览器宿主多态端口与唯一分派工厂（Step 2.5b，L2）。
 *
 * 架构边界：
 * - 整个业务工具层与管线层对 `isBuiltinHost` 零调用，全部通过 `resolvePageDriver(host)`
 *   消费本端口接口；
 * - 复用 `captureSurfacePolicy.ts`（契约 605/768）与 `builtinTargetPlan.ts`（契约 633）
 *   唯一真源，绝不重写第二份；
 * - 严禁导入任何 L3 业务工具模块（确保 `toolPipeline.ts` 消费本端口时零 B3 违规）。
 */

import type { BrowserUseMode } from '@shared/types';

import type {
  BuiltinCaptureDiagnostics,
  BuiltinWcvCapturePlan,
} from '../util/captureSurfacePolicy';
import type { WebEvidenceProjection } from '../util/evidenceProjection';
import type { BuiltinTargetPlan, BuiltinTargetPlanInput } from './builtinTargetPlan';
import type { BuiltinTraceOutput } from './builtinTracing';
import {
  isBuiltinHost,
  type BrowserHostLike,
  type BuiltinAgentNewTabOptions,
  type BuiltinAgentTabQuota,
  type BuiltinAgentTabTarget,
  type BuiltinNewTab,
} from './hostTypes';
import { BuiltinPageDriver } from './builtinPageDriver';
import { PlaywrightPageDriver } from './playwrightPageDriver';

export interface BuiltinTracingDriverOps {
  start(sessionId: string, categories: readonly string[]): Promise<void>;
  stop(
    sessionId: string,
    opts?: { maxEvents?: number; keepRawJson?: boolean },
  ): Promise<BuiltinTraceOutput>;
  cancel(sessionId: string): Promise<void>;
}

/**
 * 宿主无关的页面驱动端口：
 * - `PlaywrightPageDriver`（managed / everyday / app）对内置专属操作提供安全空/不支持语义；
 * - `BuiltinPageDriver`（builtin）委托底层 `BuiltinBrowserHostLike` 与 `captureSurfacePolicy`/`builtinTargetPlan`。
 */
export interface PageDriver {
  readonly kind: 'builtin' | 'playwright';
  readonly isBuiltin: boolean;
  readonly mode: BrowserUseMode;
  /** 是否支持 Playwright `popup` 事件（内置桥无 openerId 恒为 false）。 */
  readonly supportsPopups: boolean;
  /** 关页事件是否默认将证据句柄标为 page-closed（内置需先核对仍存活 tab 才标）。 */
  readonly marksClosingOnGone: boolean;
  /** 是否支持会话级临时证书信任。 */
  readonly supportsSessionCertTrust: boolean;

  hasDownloadsCapability(): boolean;
  hasDownloadReadCapability(): boolean;
  tracingOps(): BuiltinTracingDriverOps | undefined;

  listTabs(sessionId: string, opts?: { includeFrozen?: boolean }): BuiltinAgentTabTarget[];
  viewReady(sessionId: string): boolean;
  tabQuota(sessionId: string): BuiltinAgentTabQuota | undefined;
  lastKnownViewport(sessionId: string): { width: number; height: number } | null;

  ensureAgentTab(sessionId: string, root: string): Promise<{ targetId: string } | null>;
  newTabWithCleanup(
    sessionId: string,
    root: string,
    timeoutMs: number,
    timeoutText: string,
    opts?: BuiltinAgentNewTabOptions,
  ): Promise<BuiltinNewTab | null>;
  closeTab(sessionId: string, tabId: string): Promise<boolean>;
  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void;

  activateTab(
    sessionId: string,
    tabId: string,
    opts?: { focus?: boolean },
  ): { ok: boolean; visible: boolean; popped: boolean } | undefined;
  /** 非粘性后台解冻：优先 `agentThawTab`，桩回退 `agentActivateTab(..., { focus: false })`。 */
  thawTab(sessionId: string, tabId: string): boolean;
  setTabKeepAlive(sessionId: string, tabId: string, keepAlive: boolean): boolean;

  mountZeroBounds(sessionId: string, tabId: string): void;
  setBackgroundViewport(
    sessionId: string,
    tabId: string,
    width: number,
    height: number,
    opts?: { deviceScaleFactor?: number; mobile?: boolean; pinned?: boolean },
  ): void;
  clearBackgroundViewport(sessionId: string, tabId: string): void;

  evidenceProjection(
    sessionId: string,
    epoch: number,
    tabId: string,
  ): WebEvidenceProjection | undefined;
  advanceDocumentSeq?(
    sessionId: string,
    epoch: number,
    tabId: string,
    phase?: "begin" | "commit" | "abort",
  ): number | undefined;
  captureDiagnostics(sessionId: string, tabId: string): BuiltinCaptureDiagnostics | undefined;

  /** 物理绕过 Playwright CRConnection 的原生 `tab.dbg.sendCommand` 直发通道（仅限 `executeSecretFill`）。 */
  directCdpSend?(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown>;
  /** 检查指定页签原生 Electron `tab.dbg` 是否已附着（解密前硬检）。 */
  isDebuggerAttached?(webContentsId: number): boolean;

  /** 复用 `captureSurfacePolicy.planBuiltinWcvCapture`（契约 605/768，零第二实现）。 */
  planCaptureSurface(opts: {
    tabVisible: boolean;
    requestedFromSurface?: boolean;
  }): BuiltinWcvCapturePlan;
  /** 复用 `builtinTargetPlan.planBuiltinTarget`（契约 633，零第二实现）。 */
  planTarget(input: BuiltinTargetPlanInput): BuiltinTargetPlan;
}

const driverCache = new WeakMap<BrowserHostLike, PageDriver>();

/**
 * 按宿主对象解析唯一 `PageDriver`（WeakMap 缓存且按 `host.mode` 复核，兼容测试替换 `host.mode`）。
 */
export function resolvePageDriver(host: BrowserHostLike): PageDriver {
  const expectedKind = isBuiltinHost(host) ? 'builtin' : 'playwright';
  const cached = driverCache.get(host);
  if (cached && cached.kind === expectedKind) return cached;
  const driver: PageDriver = isBuiltinHost(host)
    ? new BuiltinPageDriver(host)
    : new PlaywrightPageDriver(host);
  driverCache.set(host, driver);
  return driver;
}
