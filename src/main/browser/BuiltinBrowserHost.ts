/**
 * 内置浏览器宿主（browserUseMode='builtin'，V2「agent 操作内置浏览器」）——
 * BrowserHostLike 的第三种实现：不起进程、不连外部 Chrome，而是把
 * WebBrowserService 各会话活动 tab 的 webContents.debugger 经 BuiltinCdpBridge
 * 桥成 127.0.0.1 CDP 端点；BrowserService/playwright 工具面整层复用。
 *
 * 与另两种宿主的语义差异：
 * - ensure() 秒回（只起本地 ws/http 服务，无 Chrome 启动成本）；
 * - 无独立进程 → 永不自发退出（setExitHook 保留接口但不触发；app quit 由
 *   WebBrowserService.dispose 一并收）；
 * - 「页面」不是新建标签，而是**调用方会话内置浏览器的活动 tab**（用户在右侧
 *   面板实时看着 agent 操作是核心体验）：ensureAgentTab 负责无 view 时建组、
 *   tab 冻结/崩溃时就地恢复；多 tab 只动活动 tab（切 tab 是用户动作，bridge
 *   经目标消失/出现事件让 BrowserService 下次调用重解析）。
 *
 * 安全边界：桥只监听 127.0.0.1；agent 工具调用仍全走 BrowserService 的 policy
 * 三档闸口（read 放行 / navigate 白名单 / write 审批）——宿主替换不改变审批语义。
 */

import type { BrowserUseMode } from '@shared/types';

import { L } from '../i18n';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import type { AgentCaptureOptions, AgentViewportOptions } from '../webbrowser/webAgentBridgeHost';
import type { WebBrowserService } from '../webbrowser/WebBrowserService';
import {
  allocateNativeTempFile,
  cleanupNativeTempFile,
  readVerifiedNativeTempFile,
  type AllocatedNativeTempFile,
} from './artifactBroker';
import { BuiltinCdpBridge, type BuiltinBridgeBackend, type BuiltinOopifBridgeEvent } from './builtinCdpBridge';
import {
  BuiltinTracingCoordinator,
  type BuiltinTraceOutput,
  type ContentTracingDriver,
  type NativeTraceTempAllocator,
} from './builtinTracing';
import type { ConnectOverCDPTransport } from './connection/devtoolsAuth';
import type { BuiltinAgentNewTabOptions, BuiltinAgentTabTarget, BuiltinBrowserHostLike } from './hostTypes';

async function resolveElectronContentTracing(): Promise<ContentTracingDriver | undefined> {
  try {
    const mod = (await import('electron')) as { contentTracing?: ContentTracingDriver };
    if (mod?.contentTracing && typeof mod.contentTracing.startRecording === 'function') {
      return mod.contentTracing;
    }
  } catch {
    /* 非 Electron 单测环境可能只提供部分 mock */
  }
  return undefined;
}

export class BuiltinBrowserHost implements BuiltinBrowserHostLike {
  readonly mode: BrowserUseMode = 'builtin';
  private bridge: BuiltinCdpBridge | undefined;
  private ensuring: Promise<number> | undefined;
  private tracing: BuiltinTracingCoordinator | undefined;
  private targetsChangedHook: (() => void) | null = null;
  /** 宿主代次：`stop()` 自增。在途 `ensure()` 在 await 后复读它 —— 不符则关掉刚建好的
   *  桥并抛错，绝不写 `this.bridge`。否则「stop 期间在途 start」会把桥又挂回来：
   *  agent 侧看到 `running=true`，但目标监听已被摘除、工具调用永久超时（I10 宿主侧）。 */
  private lifecycle = 0;

  /** webBrowser 缺省 = 装配层未接线（理论不可达；ensure 时报清晰错误而非静默回落）。 */
  constructor(
    private readonly webBrowser: WebBrowserService | undefined,
    private readonly tracingDriver?: ContentTracingDriver,
    private readonly secretRegistry?: SecretContextRegistry,
  ) {}

  get running(): boolean {
    return this.bridge !== undefined;
  }

  /** 生产零 TCP 进程内 CDP 传输（供 `connectOverCdpForHost` 直连 Playwright，不暴露任何回环端口）。 */
  createInProcessTransport(): ConnectOverCDPTransport & { isClosed(): boolean } {
    if (!this.bridge) {
      throw new Error(L('内置浏览器桥尚未就绪', 'Built-in browser bridge is not ready'));
    }
    return this.bridge.createInProcessTransport();
  }

  /** 物理绕过 Playwright `CRConnection` 的原生 `tab.dbg.sendCommand` 直发通道（仅供 `executeSecretFill`）。 */
  agentDirectCdpSend(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    if (!this.webBrowser) {
      return Promise.reject(new Error('WebBrowserService missing'));
    }
    return this.webBrowser.agentCdpSend(webContentsId, method, params, targetSessionId);
  }

  /** 检查指定页签原生 `tab.dbg` 是否已附着（`executeSecretFill` 解密前硬检）。 */
  agentIsDebuggerAttached(webContentsId: number): boolean {
    const wb = this.webBrowser as unknown as { agentIsDebuggerAttached?: (wcId: number) => boolean } | undefined;
    return wb?.agentIsDebuggerAttached?.(webContentsId) ?? false;
  }

  setTargetsChangedHook(fn: (() => void) | null): void {
    this.targetsChangedHook = fn;
  }

  setExitHook(_fn: () => void): void {
    // 无进程可退出：钩子不注册（接口契约要求提供，语义上空实现）。
  }

  /** 懒启动 + 并发去重：生产模式采用零 TCP 进程内 `ConnectOverCDPTransport`（返回端口 0，零回环端口暴露）。 */
  ensure(): Promise<number> {
    if (this.bridge) return Promise.resolve(0);
    if (!this.ensuring) {
      const gen = this.lifecycle;
      const ensuring = (async () => {
        const webBrowser = this.webBrowser;
        if (!webBrowser)
          throw new Error(
            L(
              '内置浏览器宿主未接线（WebBrowserService 缺失），无法使用 builtin 模式',
              'Built-in browser host is not wired (WebBrowserService missing); builtin mode is unavailable',
            ),
          );
        const bridge = new BuiltinCdpBridge(new WebBridgeBackend(webBrowser), {
          secretRegistry: this.secretRegistry,
        });
        // 让出一个微任务槽位，使 `const p = host.ensure(); host.stop();` 在途叫停语义保持可取消（零 TCP，不调用 bridge.start()）。
        await Promise.resolve();
        if (gen !== this.lifecycle) {
          await bridge.stop().catch(() => undefined);
          throw new Error(L('内置浏览器宿主已停止（启动期间收到 stop）', 'Built-in browser host stopped (stop called during startup)'));
        }
        webBrowser.setAgentTargetsListener(() => {
          bridge.notifyTargetsChanged();
          try {
            this.targetsChangedHook?.();
          } catch (err) {
            log.warn('browser', 'builtin targetsChangedHook failed', undefined, err);
          }
        });
        this.bridge = bridge;
        log.info('browser', 'builtin cdp bridge ready', { transport: 'in-process' });
        return 0;
      })().finally(() => {
        if (this.ensuring === ensuring) this.ensuring = undefined;
      });
      this.ensuring = ensuring;
    }
    return this.ensuring;
  }

  /** 关停（幂等）：断 ws（playwright disconnected → BrowserService 清场）+ 摘目标监听。 */
  stop(): void {
    this.lifecycle++;
    // 作废在途 ensure：stop 后立即 ensure 必须建立新代，而不是复用即将抛错的旧 promise。
    this.ensuring = undefined;
    const bridge = this.bridge;
    this.bridge = undefined;
    this.targetsChangedHook = null;
    this.webBrowser?.setAgentTargetsListener(null);
    if (bridge) void bridge.stop();
  }

  /** 调用方会话的活动 tab 就位（无 view → 建组并导航 about:blank 激活 renderer；
   *  冻结/崩溃 → 恢复），返回桥 targetId。 */
  async ensureAgentTab(sessionId: string, root: string): Promise<{ targetId: string } | null> {
    if (!this.webBrowser) return null;
    const tab = await this.webBrowser.agentEnsureActiveTab(sessionId, root);
    if (!tab) return null;
    // 目标出现/变化经 setAgentTargetsListener → notifyTargetsChanged 广播给 playwright；
    // 这里主动捅一次，消除「建组早于 listener 注册」的时序盲区（notify 本身幂等）。
    this.bridge?.notifyTargetsChanged();
    return { targetId: tab.targetId };
  }

  /** 当前桥暴露给该会话的目标：agent tabs + 当前用户活动 tab（传 includeFrozen 包含已冻结标签页）。 */
  agentListTabs(sessionId: string, opts?: { includeFrozen?: boolean }): BuiltinAgentTabTarget[] {
    return this.webBrowser?.agentListTabs(sessionId, opts) ?? [];
  }

  /** 面板收起前最近一次已知的 CSS 视口尺寸。 */
  agentLastKnownViewport(sessionId: string): { width: number; height: number } | null {
    return this.webBrowser?.agentLastKnownViewport(sessionId) ?? null;
  }

  /** 新建后台 agent tab（WebBrowserService 创建 WCV + about:blank + debugger，不激活）。 */
  async agentNewTab(
    sessionId: string,
    root: string,
    opts?: BuiltinAgentNewTabOptions,
  ): Promise<{ targetId: string; tabId: string } | null> {
    if (!this.webBrowser) return null;
    const tab = opts && (opts.isolatedContext !== undefined || opts.keepAlive !== undefined)
      ? await this.webBrowser.agentNewTab(sessionId, root, opts)
      : await this.webBrowser.agentNewTab(sessionId, root);
    if (!tab) return null;
    this.bridge?.notifyTargetsChanged();
    return tab;
  }

  /** 关闭 agent tab；用户 tab 恒拒。 */
  async agentCloseTab(sessionId: string, tabId: string): Promise<boolean> {
    return this.webBrowser?.agentCloseTab(sessionId, tabId) ?? false;
  }

  /** 推进指定页签的合成文档代次（静态 {html} 注入前调用，确保 navigationId 单调递增）。 */
  agentAdvanceDocumentSeq(sessionId: string, epoch: number, tabId: string): number | undefined {
    return this.webBrowser?.agentAdvanceDocumentSeq(sessionId, epoch, tabId);
  }

  /** 关闭该会话全部 agent tab（幂等；用户 tab 永不触碰；turnEnded 可传入 preserveTabIds 豁免保活页）。 */
  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void {
    this.webBrowser?.closeAgentTabs(sessionId, opts);
  }

  /** 当前调用方 agent 页签的下载只读投影（绝对路径不出主进程）。 */
  agentDownloadSnapshot(sessionId: string, originTabKey?: string) {
    return this.webBrowser?.agentDownloadSnapshot(sessionId, originTabKey) ?? Promise.resolve([]);
  }

  agentDownloadVerify(sessionId: string, id: string, originTabKey?: string) {
    return this.webBrowser?.agentDownloadVerify(sessionId, id, originTabKey) ?? Promise.resolve({ ok: false as const, id, reason: 'not-found' as const });
  }

  agentDownloadRead(sessionId: string, id: string, originTabKey?: string) {
    return this.webBrowser?.agentDownloadRead(sessionId, id, originTabKey) ?? Promise.resolve({ ok: false as const, id, reason: 'not-found' as const });
  }

  /** 后台 agent tab 保活降级：未挂载 WCV 挂到零 bounds 视口区。 */
  agentMountZeroBounds(sessionId: string, tabId: string): void {
    this.webBrowser?.agentMountZeroBounds(sessionId, tabId);
  }

  /** 后台 agent tab 虚拟布局视口（保持 0×0 不可见，页面按正常桌面视口布局）。 */
  agentSetBackgroundViewport(
    sessionId: string,
    tabId: string,
    width: number,
    height: number,
    opts?: AgentViewportOptions,
  ): void {
    this.webBrowser?.agentSetBackgroundViewport(sessionId, tabId, width, height, opts);
  }

  /** 清除视口覆盖（解除 pinned；后台页恢复默认虚拟视口）。 */
  agentClearBackgroundViewport(sessionId: string, tabId: string): void {
    this.webBrowser?.agentClearBackgroundViewport(sessionId, tabId);
  }

  /** 激活内置浏览器中的指定标签页。 */
  agentActivateTab(sessionId: string, tabId: string, opts?: { focus?: boolean }): { ok: boolean; visible: boolean; popped: boolean } {
    return this.webBrowser?.agentActivateTab(sessionId, tabId, opts) ?? { ok: false, visible: false, popped: false };
  }

  /** 后台静默解冻冻结标签页（不改用户 UI 活动页签）。 */
  agentThawTab(sessionId: string, tabId: string): boolean {
    const ok = this.webBrowser?.agentThawTab(sessionId, tabId) ?? false;
    if (ok) this.bridge?.notifyTargetsChanged();
    return ok;
  }

  /** 同步设置内置标签页 keepAlive。 */
  agentSetTabKeepAlive(sessionId: string, tabId: string, keepAlive: boolean): boolean {
    return this.webBrowser?.agentSetTabKeepAlive(sessionId, tabId, keepAlive) ?? false;
  }

  /** 读取该标签页最近一次截图的结构化诊断摘要。 */
  agentCaptureDiagnostics(sessionId: string, tabId: string) {
    return this.webBrowser?.agentCaptureDiagnostics(sessionId, tabId);
  }
  /** 读取当前会话标签页配额及最近一次新建失败诊断。 */
  agentTabQuota(sessionId: string) {
    return this.webBrowser?.agentTabQuota(sessionId);
  }
  /** 同步读取内置标签页的归一化证据投影（供 `actionEvidence` 基线与动作后差分）。 */
  agentEvidenceProjection(sessionId: string, epoch: number, tabId: string) {
    return this.webBrowser?.agentEvidenceProjection?.(sessionId, epoch, tabId);
  }
  /** 活动 tab view bounds 非零判定（面板未展开 = renderer 惰性 = CDP 挂死，见
   *  WebBrowserService.agentViewReady）。 */
  agentViewReady(sessionId: string): boolean {
    return this.webBrowser?.agentViewReady(sessionId) ?? false;
  }

  /** 订阅「视图变可见」一次性通知（WebBrowserService bounds 零→非零时兑现）。 */
  onAgentViewReady(sessionId: string, cb: () => void): () => void {
    return this.webBrowser?.onAgentViewReady(sessionId, cb) ?? (() => undefined);
  }

  async startBuiltinTrace(
    sessionId: string,
    categories: readonly string[],
    driverOverride?: ContentTracingDriver,
  ): Promise<void> {
    if (!this.tracing) {
      const driver = driverOverride ?? this.tracingDriver ?? (await resolveElectronContentTracing());
      if (!driver)
        throw new Error(
          L(
            'TRACE_UNAVAILABLE: Electron contentTracing 不可用',
            'TRACE_UNAVAILABLE: Electron contentTracing is unavailable',
          ),
        );
      const allocator: NativeTraceTempAllocator = {
        allocate: (sid) => allocateNativeTempFile(sid, 'trace', 'json'),
        readVerified: (allocated, reportedPath) =>
          readVerifiedNativeTempFile(allocated as AllocatedNativeTempFile, reportedPath),
        cleanup: (allocated) => cleanupNativeTempFile(allocated as AllocatedNativeTempFile),
      };
      this.tracing = new BuiltinTracingCoordinator(driver, allocator);
    }
    await this.tracing.start(sessionId, categories);
  }

  async stopBuiltinTrace(
    sessionId: string,
    opts?: { maxEvents?: number; keepRawJson?: boolean },
  ): Promise<BuiltinTraceOutput> {
    if (!this.tracing)
      throw new Error(
        L(
          'TRACE_NOT_OWNER: 当前会话未持有宿主性能 Trace',
          'TRACE_NOT_OWNER: Current session does not own an active host performance trace',
        ),
      );
    return this.tracing.stop(sessionId, opts);
  }

  async cancelBuiltinTrace(sessionId: string): Promise<void> {
    await this.tracing?.cancelIfOwned(sessionId);
  }
}

/** BuiltinCdpBridge 的生产后端：薄转发到 WebBrowserService 的 agent* 方法组。 */
class WebBridgeBackend implements BuiltinBridgeBackend {
  constructor(private readonly webBrowser: WebBrowserService) {}

  listTargets() {
    return this.webBrowser.agentListTargets();
  }

  sendCdp(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    return this.webBrowser.agentCdpSend(webContentsId, method, params, targetSessionId);
  }

  onCdpEvent(webContentsId: number, cb: (method: string, params: unknown) => void): () => void {
    return this.webBrowser.agentCdpOn(webContentsId, cb);
  }

  getExecutionContexts(webContentsId: number, targetSessionId?: string) {
    return this.webBrowser.agentGetExecutionContexts(webContentsId, targetSessionId);
  }

  listOopifTargets(webContentsId: number) {
    return this.webBrowser.agentListOopifTargets(webContentsId);
  }

  onOopifEvent(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void {
    return this.webBrowser.agentOopifOn(webContentsId, cb);
  }

  captureJpeg(webContentsId: number, qualityOrOpts: number | AgentCaptureOptions): Promise<string> {
    return this.webBrowser.agentCaptureJpeg(webContentsId, qualityOrOpts);
  }

  userAgent(): string {
    return this.webBrowser.browserUserAgent();
  }
}

