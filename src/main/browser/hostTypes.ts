/**
 * browser use 宿主契约 —— BrowserService 只依赖此接口，不感知受管/日常两种
 * 实现细节（低耦合）；各自的生命周期策略（杀进程 vs 只断开）归宿主自己。
 */

import type { BrowserUseMode } from '@shared/types';

import { withTimeout } from '../util/async';
import type { BuiltinCaptureDiagnostics } from '../util/captureSurfacePolicy';
import type {
  AgentDownloadReadResult,
  AgentDownloadSnapshotItem,
  AgentDownloadVerifyResult,
} from '../webbrowser/downloadAgent';
import type { WebEvidenceProjection } from '../util/evidenceProjection';

import type { ConnectOverCDPTransport } from './connection/devtoolsAuth';
import type { BuiltinTraceOutput, ContentTracingDriver } from './builtinTracing';

export interface BrowserHostLike {
  readonly mode: BrowserUseMode;
  /** 是否已就绪（ensure 成功后为 true；进程/连接退出后为 false）。 */
  readonly running: boolean;
  /** 进程/连接退出钩子（BrowserService 注入：状态回 off + 会话桶清场）。 */
  setExitHook(fn: () => void): void;
  /** 可选目标变动同步钩子（Builtin 宿主目标增删/标题/URL 变化时通知服务重算会话投影）。 */
  setTargetsChangedHook?(fn: (() => void) | null): void;
  /** 懒启动 + 并发去重；返回 CDP 调试端口。 */
  ensure(): Promise<number>;
  /** 关停：受管宿主杀 Chrome；日常宿主只断开（绝不 kill 用户浏览器）。 */
  stop(): void;
}

/**
 * 内置浏览器宿主的附加能力（mode='builtin'）：BrowserService 的会话页解析
 * 经 ensureAgentTab 让「调用方会话的活动 tab」就位并拿到桥 targetId（随后经
 * playwright 页面级 CDP 会话的 Target.getTargetInfo 比对出对应 Page）。
 */
export interface BuiltinAgentTabTarget {
  targetId: string;
  tabId: string;
  /** 组代次（`WebGroup.epoch`）：与 `tabId` 组成稳定身份键 `(epoch, tabId)`。
   *  同一 tab 的 Playwright Page 可因跨进程导航销毁重建（tabId 在组内自增、
   *  组重建即换代），故该键在 tab 生命周期内稳定、跨组重建不复用。 */
  epoch: number;
  sessionId: string;
  webContentsId: number;
  url: string;
  title: string;
  owner: 'user' | 'agent';
  active: boolean;
  /** 物理视图当前是否真正上屏可见（非零 bounds 且宿主窗未最小化/遮罩）。 */
  visible?: boolean;
  /** 标签页是否被冻结（view 已回收，仅保留元信息）。 */
  frozen?: boolean;
  ready?: boolean;
  lastValidUrl?: string;
  /** 失败导航的原始目标；reload 在 chrome-error 页优先重试它。 */
  pendingUrl?: string;
  /** 隔离秘密上下文 ID（来自 `WebTab.secretContextId`；Wave 4 Step 4.1）。 */
  secretContextId?: string;
  /** 隔离分区名（来自 `WebTab.partitionOverride`；Wave 4 Step 4.1）。 */
  partitionOverride?: string;
}

export interface BuiltinAgentTabQuota {
  readonly current: number;
  readonly limit: number;
  readonly remaining: number;
  readonly agentCount: number;
  readonly userCount: number;
  readonly lastFailure?: {
    readonly reason: 'tab-limit' | 'view-unavailable' | 'init-failed';
    readonly limit: number;
    readonly current: number;
    readonly agentCount: number;
    readonly userCount: number;
  };
}

export interface BuiltinAgentNewTabOptions {
  isolatedContext?: boolean | string;
  /** 同时参与 WebTab LRU/冻结豁免与 turnEnded 保留；releaseSession/重启仍不承诺保活。 */
  keepAlive?: boolean;
}

export interface BuiltinBrowserHostLike extends BrowserHostLike {
  /** 无 view/tab 时建组；返回 null = 建不了（tab 上限等）。 */
  ensureAgentTab(sessionId: string, root: string): Promise<{ targetId: string } | null>;
  /** 当前桥暴露给该会话的目标：agent tabs + 当前用户活动 tab。 */
  agentListTabs(sessionId: string, opts?: { includeFrozen?: boolean }): BuiltinAgentTabTarget[];
  /** 新建后台 agent tab（不激活、不抢用户焦点）；返回 null = 建不了。 */
  agentNewTab(
    sessionId: string,
    root: string,
    opts?: BuiltinAgentNewTabOptions,
  ): Promise<{ targetId: string; tabId: string; partitionOverride?: string; secretContextId?: string } | null>;
  /** 零 TCP 进程内 CDP 传输工厂（生产 builtin 宿主唯一连接通道，Wave 4 Step 4.1 Channel F）。 */
  createInProcessTransport?(): ConnectOverCDPTransport & { isClosed(): boolean };
  /** 物理绕过 Playwright CRConnection 的原生 `tab.dbg.sendCommand` 直发通道（仅限 `executeSecretFill` 原子写入）。 */
  agentDirectCdpSend?(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown>;
  /** 检查指定页签的原生 Electron `tab.dbg` 是否已附着（`executeSecretFill` 解密前硬检）。 */
  agentIsDebuggerAttached?(webContentsId: number): boolean;
  /** 关闭指定 agent tab（只允许 owner='agent'）。 */
  agentCloseTab(sessionId: string, tabId: string): Promise<boolean>;
  /** 关闭该会话全部 agent tab（releaseSession / 回合结束调用；keepAliveTabs 可在 turnEnded 时豁免）。 */
  closeAgentTabs(sessionId: string, opts?: { preserveTabIds?: ReadonlySet<string> }): void;
  /** 后台 tab 保活降级：把未挂载 WCV 挂到零 bounds 视口区。 */
  agentMountZeroBounds(sessionId: string, tabId: string): void;
  /** 给后台 agent tab 设虚拟布局视口（WCV 仍 0×0 不可见；页面需已有已提交文档）。 */
  agentSetBackgroundViewport(
    sessionId: string,
    tabId: string,
    width: number,
    height: number,
    opts?: { deviceScaleFactor?: number; mobile?: boolean; pinned?: boolean },
  ): void;
  /** 清除内置后台/覆盖视口（emulate viewport=null 解除 pinned）。 */
  agentClearBackgroundViewport?(sessionId: string, tabId: string): void;
  /** 面板收起前最近一次已知的非零视口尺寸。 */
  agentLastKnownViewport?(sessionId: string): { width: number; height: number } | null;
  /** 激活并切至指定 tab（builtin 前台切页；agent 调用传 focus:false 避免抢占窗口焦点）。 */
  agentActivateTab?(sessionId: string, tabId: string, opts?: { focus?: boolean }): { ok: boolean; visible: boolean; popped: boolean };
  /** 后台静默解冻冻结 tab（供非粘性显式 pageId 路由使用，绝不改变 UI 活动页签）。 */
  agentThawTab?(sessionId: string, tabId: string): boolean;
  /** 同步设置内置标签页 keepAlive（供 select_page({ keepAlive }) 同步 LRU 防冻结态）。 */
  agentSetTabKeepAlive?(sessionId: string, tabId: string, keepAlive: boolean): boolean;
  /** 读取该标签页最近一次内置浏览器截图的结构化诊断摘要（无 URL/DOM/密文）。 */
  agentCaptureDiagnostics?(sessionId: string, tabId: string): BuiltinCaptureDiagnostics | undefined;
  /** 读取当前会话标签页配额及最近一次新建失败原因（tab-limit / view-unavailable / init-failed）。 */
  agentTabQuota?(sessionId: string): BuiltinAgentTabQuota | undefined;
  /** 同步读取指定 `(epoch, tabId)` 的归一化证据投影（供 actionEvidence 基线/后置比对，D8）。 */
  agentEvidenceProjection?(sessionId: string, epoch: number, tabId: string): WebEvidenceProjection | undefined;
  /** 静态 HTML 注入（Page.setDocumentContent）显式推进文档代次（支持 begin/commit/abort 两阶段）。 */
  agentAdvanceDocumentSeq?(sessionId: string, epoch: number, tabId: string, phase?: "begin" | "commit" | "abort"): number | undefined;
  /** 当前调用方 agent 页签的下载只读投影与完整性校验；非 builtin 或无可查记录时不提供。 */
  agentDownloadSnapshot?(sessionId: string, originTabKey?: string): Promise<AgentDownloadSnapshotItem[]>;
  agentDownloadVerify?(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadVerifyResult>;
  agentDownloadRead?(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadReadResult>;
  /** 该会话活动 tab 的物理 view bounds 是否非零（面板展开/popup 弹出）。view 0×0 时
   *  宿主 surface 可能不可用：会话页解析据此选可见页或带虚拟视口的后台 agent 页。 */
  agentViewReady(sessionId: string): boolean;
  /** 订阅该会话「活动 tab view bounds 由零变非零」一次性通知（视图变可见即唤醒，
   *  替代轮询）；返回退订函数。 */
  onAgentViewReady(sessionId: string, cb: () => void): () => void;
  startBuiltinTrace?(sessionId: string, categories: readonly string[], driverOverride?: ContentTracingDriver): Promise<void>;
  stopBuiltinTrace?(sessionId: string, opts?: { maxEvents?: number; keepRawJson?: boolean }): Promise<BuiltinTraceOutput>;
  cancelBuiltinTrace?(sessionId: string): Promise<void>;
}

export function isBuiltinHost(host: BrowserHostLike): host is BuiltinBrowserHostLike {
  return host.mode === 'builtin';
}

export interface BuiltinNewTab {
  targetId: string;
  tabId: string;
  partitionOverride?: string;
  secretContextId?: string;
}

/** agentNewTab 超时只放弃等待时，迟到结果也必须由 closer 回收，不能留孤儿 tab。 */
export async function agentNewTabWithCleanup(
  host: BuiltinBrowserHostLike,
  sessionId: string,
  root: string,
  timeoutMs: number,
  timeoutText: string,
  opts?: BuiltinAgentNewTabOptions,
): Promise<BuiltinNewTab | null> {
  let abandoned = false;
  const pending = opts && (opts.isolatedContext !== undefined || opts.keepAlive !== undefined)
    ? host.agentNewTab(sessionId, root, opts)
    : host.agentNewTab(sessionId, root);
  const raced = withTimeout(pending, timeoutMs, timeoutText).catch((err) => {
    abandoned = true;
    throw err;
  });
  void pending.then(
    (created) => {
      if (abandoned && created)
        void Promise.resolve(host.agentCloseTab(sessionId, created.tabId)).catch(
          () => false,
        );
    },
    () => undefined,
  );
  return raced;
}

/** builtin 动作目标基础选择辅助（按视图可见性挑活动或后台 agent tab）。
 *  完整动作意图分流与绑定决策统一集中在 builtinTargetPlan.ts。 */
export function selectBuiltinActionTarget(
  host: BuiltinBrowserHostLike,
  sessionId: string,
): BuiltinAgentTabTarget | undefined {
  const targets = host.agentListTabs(sessionId);
  if (host.agentViewReady(sessionId))
    return targets.find((target) => target.active) ?? targets[0];
  const agents = targets.filter((target) => target.owner === 'agent');
  return agents.find((target) => target.active) ?? agents[agents.length - 1];
}
