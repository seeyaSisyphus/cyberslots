/**
 * browser use 宿主契约 —— BrowserService 只依赖此接口，不感知受管/日常两种
 * 实现细节（低耦合）；各自的生命周期策略（杀进程 vs 只断开）归宿主自己。
 */

import type { BrowserUseMode } from '@shared/types';

export interface BrowserHostLike {
  readonly mode: BrowserUseMode;
  /** 是否已就绪（ensure 成功后为 true；进程/连接退出后为 false）。 */
  readonly running: boolean;
  /** 进程/连接退出钩子（BrowserService 注入：状态回 off + 会话桶清场）。 */
  setExitHook(fn: () => void): void;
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
  sessionId: string;
  webContentsId: number;
  url: string;
  title: string;
  owner: 'user' | 'agent';
  active: boolean;
}

export interface BuiltinBrowserHostLike extends BrowserHostLike {
  /** 无 view/tab 时建组；返回 null = 建不了（tab 上限等）。 */
  ensureAgentTab(sessionId: string, root: string): Promise<{ targetId: string } | null>;
  /** 当前桥暴露给该会话的目标：agent tabs + 当前用户活动 tab。 */
  agentListTabs(sessionId: string): BuiltinAgentTabTarget[];
  /** 新建后台 agent tab（不激活、不抢用户焦点）；返回 null = 建不了。 */
  agentNewTab(sessionId: string, root: string): Promise<{ targetId: string; tabId: string } | null>;
  /** 关闭指定 agent tab（只允许 owner='agent'）。 */
  agentCloseTab(sessionId: string, tabId: string): Promise<boolean>;
  /** 关闭该会话全部 agent tab（releaseSession / 回合结束调用）。 */
  closeAgentTabs(sessionId: string): void;
  /** 后台 tab 保活降级：把未挂载 WCV 挂到零 bounds 视口区。 */
  agentMountZeroBounds(sessionId: string, tabId: string): void;
  /** 给后台 agent tab 设虚拟布局视口（WCV 仍 0×0 不可见；页面需已有已提交文档）。 */
  agentSetBackgroundViewport(sessionId: string, tabId: string, width: number, height: number): void;
  /** 该会话活动 tab 的 view bounds 是否非零（面板展开/popup 弹出）。view 0×0 时
   *  截图不可用、页面级 CDP 不可靠：builtin 会话页解析据此选可见页或后台 agent 页。 */
  agentViewReady(sessionId: string): boolean;
  /** 订阅该会话「活动 tab view bounds 由零变非零」一次性通知（视图变可见即唤醒，
   *  替代轮询）；返回退订函数。 */
  onAgentViewReady(sessionId: string, cb: () => void): () => void;
}

export function isBuiltinHost(host: BrowserHostLike): host is BuiltinBrowserHostLike {
  return host.mode === 'builtin';
}
