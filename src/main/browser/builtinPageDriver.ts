/**
 * builtinPageDriver —— 内置浏览器（WebContentsView）宿主的 `PageDriver` 实现（Step 2.5b）。
 *
 * 严格复用 `captureSurfacePolicy.ts`（契约 605/768）与 `builtinTargetPlan.ts`（契约 633）
 * 唯一真源，绝不重写第二份。
 */

import type { BrowserUseMode } from '@shared/types';

import {
  planBuiltinWcvCapture,
  type BuiltinCaptureDiagnostics,
  type BuiltinWcvCapturePlan,
} from '../util/captureSurfacePolicy';
import type { WebEvidenceProjection } from '../util/evidenceProjection';
import {
  planBuiltinTarget,
  type BuiltinTargetPlan,
  type BuiltinTargetPlanInput,
} from './builtinTargetPlan';
import {
  agentNewTabWithCleanup,
  type BuiltinAgentNewTabOptions,
  type BuiltinAgentTabQuota,
  type BuiltinAgentTabTarget,
  type BuiltinBrowserHostLike,
  type BuiltinNewTab,
} from './hostTypes';
import type { BuiltinTracingDriverOps, PageDriver } from './pageDriver';

export class BuiltinPageDriver implements PageDriver {
  readonly kind = 'builtin' as const;
  readonly isBuiltin = true;
  readonly supportsPopups = false;
  readonly marksClosingOnGone = false;
  readonly supportsSessionCertTrust = true;

  constructor(private readonly host: BuiltinBrowserHostLike) {}

  get mode(): BrowserUseMode {
    return this.host.mode;
  }

  hasDownloadsCapability(): boolean {
    return (
      typeof this.host.agentDownloadSnapshot === 'function' &&
      typeof this.host.agentDownloadVerify === 'function'
    );
  }

  hasDownloadReadCapability(): boolean {
    return typeof this.host.agentDownloadRead === 'function';
  }

  tracingOps(): BuiltinTracingDriverOps | undefined {
    const { startBuiltinTrace, stopBuiltinTrace, cancelBuiltinTrace } = this.host;
    if (!startBuiltinTrace || !stopBuiltinTrace || !cancelBuiltinTrace) return undefined;
    return {
      start: (sid, cats) => startBuiltinTrace.call(this.host, sid, cats),
      stop: (sid, opts) => stopBuiltinTrace.call(this.host, sid, opts),
      cancel: (sid) => cancelBuiltinTrace.call(this.host, sid),
    };
  }

  listTabs(sessionId: string, opts?: { includeFrozen?: boolean }): BuiltinAgentTabTarget[] {
    if (opts !== undefined) return this.host.agentListTabs?.(sessionId, opts) ?? [];
    return this.host.agentListTabs?.(sessionId) ?? [];
  }

  viewReady(sessionId: string): boolean {
    return this.host.agentViewReady(sessionId);
  }

  tabQuota(sessionId: string): BuiltinAgentTabQuota | undefined {
    return this.host.agentTabQuota?.(sessionId);
  }

  lastKnownViewport(sessionId: string): { width: number; height: number } | null {
    return this.host.agentLastKnownViewport?.(sessionId) ?? null;
  }

  ensureAgentTab(sessionId: string, root: string): Promise<{ targetId: string } | null> {
    return this.host.ensureAgentTab(sessionId, root);
  }

  newTabWithCleanup(
    sessionId: string,
    root: string,
    timeoutMs: number,
    timeoutText: string,
    opts?: BuiltinAgentNewTabOptions,
  ): Promise<BuiltinNewTab | null> {
    return agentNewTabWithCleanup(this.host, sessionId, root, timeoutMs, timeoutText, opts);
  }

  closeTab(sessionId: string, tabId: string): Promise<boolean> {
    return this.host.agentCloseTab(sessionId, tabId);
  }

  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void {
    if (opts !== undefined) this.host.closeAgentTabs(sessionId, opts);
    else this.host.closeAgentTabs(sessionId);
  }

  activateTab(
    sessionId: string,
    tabId: string,
    opts?: { focus?: boolean },
  ): { ok: boolean; visible: boolean; popped: boolean } | undefined {
    if (opts !== undefined) return this.host.agentActivateTab?.(sessionId, tabId, opts);
    return this.host.agentActivateTab?.(sessionId, tabId);
  }

  thawTab(sessionId: string, tabId: string): boolean {
    if (this.host.agentThawTab) {
      return this.host.agentThawTab(sessionId, tabId);
    }
    return Boolean(this.host.agentActivateTab?.(sessionId, tabId, { focus: false })?.ok);
  }

  setTabKeepAlive(sessionId: string, tabId: string, keepAlive: boolean): boolean {
    return Boolean(this.host.agentSetTabKeepAlive?.(sessionId, tabId, keepAlive));
  }

  mountZeroBounds(sessionId: string, tabId: string): void {
    this.host.agentMountZeroBounds(sessionId, tabId);
  }

  setBackgroundViewport(
    sessionId: string,
    tabId: string,
    width: number,
    height: number,
    opts?: { deviceScaleFactor?: number; mobile?: boolean; pinned?: boolean },
  ): void {
    if (opts !== undefined) {
      this.host.agentSetBackgroundViewport(sessionId, tabId, width, height, opts);
    } else {
      this.host.agentSetBackgroundViewport(sessionId, tabId, width, height);
    }
  }

  clearBackgroundViewport(sessionId: string, tabId: string): void {
    this.host.agentClearBackgroundViewport?.(sessionId, tabId);
  }

  evidenceProjection(
    sessionId: string,
    epoch: number,
    tabId: string,
  ): WebEvidenceProjection | undefined {
    return this.host.agentEvidenceProjection?.(sessionId, epoch, tabId);
  }

  advanceDocumentSeq(
    sessionId: string,
    epoch: number,
    tabId: string,
    phase?: 'begin' | 'commit' | 'abort',
  ): number | undefined {
    return this.host.agentAdvanceDocumentSeq?.(sessionId, epoch, tabId, phase);
  }

  captureDiagnostics(sessionId: string, tabId: string): BuiltinCaptureDiagnostics | undefined {
    return this.host.agentCaptureDiagnostics?.(sessionId, tabId);
  }

  directCdpSend(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    if (!this.host.agentDirectCdpSend) {
      return Promise.reject(new Error('Native direct CDP send unavailable'));
    }
    return this.host.agentDirectCdpSend(webContentsId, method, params, targetSessionId);
  }

  isDebuggerAttached(webContentsId: number): boolean {
    return this.host.agentIsDebuggerAttached?.(webContentsId) ?? false;
  }

  planCaptureSurface(opts: {
    tabVisible: boolean;
    requestedFromSurface?: boolean;
  }): BuiltinWcvCapturePlan {
    return planBuiltinWcvCapture(opts);
  }

  planTarget(input: BuiltinTargetPlanInput): BuiltinTargetPlan {
    return planBuiltinTarget(input);
  }
}
