/**
 * promptDelivery — 渲染层发送/排队统一判据与单一投递入口。
 *
 * 将原本散落在 `chatStoreWebActions`、`WebDebugDrawer`、`DiffView`、`TowerRail`、
 * `Composer`、`SideChatPanel`、`steerLive` 中的忙碌判断与投递/排队逻辑收敛到
 * 同一份真源：
 *  - `isPromptInFlightFlags` / `isSessionPromptInFlight`：会话当前回合或事务是否在途
 *    （`running` / `awaiting` / `sending` / `dispatching` / `undoing`；`starting` 不拦，
 *    主进程 `prompt()` 会等待引擎就绪后自动投递）；
 *  - `shouldQueuePrompt`：在途 OR 队列非空（保持 FIFO，不插队到既有排队项之前）；
 *  - `deliverOrQueuePromptImpl`：已归档阻止并提示；忙碌或已有排队 → `enqueueTo` +
 *    轻量 Toast；空闲且队空 → `sendPromptTo`（失败走错误 Toast）。
 */

import { parseUntrustedWorkspaceError, resolveTrustTargetCwd } from '@shared/customAcp';
import { isCustomAcpEngine } from '@shared/engines';
import {
  AUTOMATED_PROMPT_BLOCKED,
  isAutomatedPromptOrigin,
  type ChatSelection,
  type EngineId,
  type PromptOrigin,
  type QueuedMessage,
  type SessionMeta,
  type SessionStatus,
  type WebDebugCard,
} from '@shared/types';
import { isXAgentDispatchUnavailableError, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { SessionLinkDraftItem } from '@shared/sessionLink';

import { translate } from '../i18n';
import { showToast } from './toastStore';
import { useTrustStore } from './trustStore';

export interface PromptInFlightFlags {
  status?: SessionStatus;
  sending?: boolean;
  dispatching?: boolean;
  dispatchAcked?: boolean;
  undoing?: boolean;
}

export interface PromptDeliveryState {
  sessions: ReadonlyArray<
    Pick<SessionMeta, 'id' | 'status' | 'archived'> &
      Partial<Pick<SessionMeta, 'engine' | 'cwd' | 'chatMode' | 'customAcpEngineId'>>
  >;
  sending?: Record<string, boolean>;
  dispatching?: Record<string, boolean>;
  dispatchAcked?: Record<string, boolean>;
  undoing?: Record<string, boolean>;
  queues?: Record<string, readonly QueuedMessage[]>;
}

export type EnqueueExtra = Partial<
  Pick<QueuedMessage, 'id' | 'source' | 'cronTaskName' | 'goal' | 'xagentDispatch' | 'sessionLinks' | 'webDebugCard'>
> & {
  /** 空闲且被停止/错误闩锁扣留时，允许主进程解除闩锁并按 FIFO 派发既有队首。 */
  resumeHeldQueue?: boolean;
  /** 仅显式用户输入路径置 true，允许 Tier 2 赛马被动结果卡顺风车注入。 */
  raceHandoffEligible?: boolean;
};

export interface PromptDeliveryStore extends PromptDeliveryState {
  sendPromptTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    enginePrefix?: string,
    selections?: ChatSelection[],
    webDebugCard?: WebDebugCard,
    origin?: PromptOrigin,
    ack?: 'dispatch',
    xagentDispatch?: XAgentDispatchSpec,
    sessionLinks?: SessionLinkDraftItem[],
    raceHandoffEligible?: boolean,
  ): Promise<void>;
  enqueueTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    extra?: EnqueueExtra,
  ): Promise<boolean> | boolean | void;
}

export type DeliverPromptOutcome = 'sent' | 'queued' | 'blocked' | 'failed';

export interface DeliverPromptOptions {
  text: string;
  attachments?: string[];
  enginePrefix?: string;
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  origin?: PromptOrigin;
  ack?: 'dispatch';
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  /** 仅显式用户输入路径置 true，允许 Tier 2 赛马被动结果卡顺风车注入。 */
  raceHandoffEligible?: boolean;
  /** 排队提示文案；省略则使用通用 `queueAddedToast`，传 `false` 显式静音。 */
  queuedMessage?: string | false;
  /** 已归档阻止提示文案；省略则使用通用 `inputArchived`，传 `false` 显式静音。 */
  archivedMessage?: string | false;
  /** 可选 Toast 重定向（弹出窗转发投递时捕获提示词状态反馈回弹出窗，不在主窗重复弹 Toast）。 */
  onToast?: (opts: { message: string; kind?: 'info' | 'warn' | 'error' }) => void;
}

/** 广义在途判据（供 Composer / SideChatPanel / steerLive / shouldQueuePrompt 共用）。 */
export function isPromptInFlightFlags(flags: PromptInFlightFlags): boolean {
  return (
    flags.status === 'running' ||
    flags.status === 'awaiting' ||
    flags.sending === true ||
    flags.dispatching === true ||
    flags.dispatchAcked === true ||
    flags.undoing === true
  );
}

/** 指定会话是否处于不可直接并发发新回合的在途态。 */
export function isSessionPromptInFlight(state: PromptDeliveryState, sessionId: string): boolean {
  const status = state.sessions.find((m) => m.id === sessionId)?.status;
  return isPromptInFlightFlags({
    status,
    sending: state.sending?.[sessionId] === true,
    dispatching: state.dispatching?.[sessionId] === true,
    dispatchAcked: state.dispatchAcked?.[sessionId] === true,
    undoing: state.undoing?.[sessionId] === true,
  });
}

/** 指定会话发新消息时是否应进入等待队列（在途 OR 队列非空，保 FIFO）。 */
export function shouldQueuePrompt(state: PromptDeliveryState, sessionId: string): boolean {
  return isSessionPromptInFlight(state, sessionId) || (state.queues?.[sessionId]?.length ?? 0) > 0;
}

function cleanErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

/** 统一异步投递/排队守卫：等待权威受理后才返回终态结果。
 *  - 已归档阻止 → `'blocked'`；
 *  - 在途或队列非空 → 等待 `enqueueTo` 权威入队确认（空闲非在途时带 `resumeHeldQueue`
 *    解除停止/错误闩锁按 FIFO 推进既有队首，防死锁），确认后弹 Toast 返回 `'queued'`，
 *    入队失败返回 `'failed'`；
 *  - 空闲且队空 → 等待 `sendPromptTo(..., ack ?? 'dispatch')` 引擎受理确认，确认后返回
 *    `'sent'`；未信任工作区弹信任框并返回 `'blocked'`；其余失败弹错误 Toast 返回 `'failed'`。 */
export async function deliverOrQueuePromptImpl(
  get: () => PromptDeliveryStore,
  sessionId: string,
  opts: DeliverPromptOptions,
): Promise<DeliverPromptOutcome> {
  const state = get();
  const origin = opts.origin ?? 'user';
  const emitToast = opts.onToast ?? showToast;
  const meta = state.sessions.find((m) => m.id === sessionId);
  if (meta?.archived && origin === 'user') {
    if (opts.archivedMessage !== false) {
      emitToast({ message: opts.archivedMessage ?? translate('inputArchived'), kind: 'error' });
    }
    return 'blocked';
  }
  const attachments = opts.attachments?.length ? opts.attachments : undefined;
  const selections = opts.selections?.length ? opts.selections : undefined;
  const automated = isAutomatedPromptOrigin(origin);
  const sessionLinks = opts.sessionLinks?.length ? opts.sessionLinks : undefined;
  const enqueuePrompt = async (resumeHeldQueue: boolean): Promise<DeliverPromptOutcome> => {
    const extra: EnqueueExtra | undefined =
      opts.webDebugCard || opts.xagentDispatch || sessionLinks || automated || resumeHeldQueue || opts.raceHandoffEligible
        ? {
            ...(automated ? { source: (origin === 'cron' ? 'cron' : 'auto') as QueuedMessage['source'] } : {}),
            ...(opts.webDebugCard ? { webDebugCard: opts.webDebugCard } : {}),
            ...(opts.xagentDispatch ? { xagentDispatch: opts.xagentDispatch } : {}),
            ...(sessionLinks ? { sessionLinks } : {}),
            ...(resumeHeldQueue ? { resumeHeldQueue: true } : {}),
            ...(opts.raceHandoffEligible ? { raceHandoffEligible: true } : {}),
          }
        : undefined;
    try {
      const latest = get();
      const accepted = extra
        ? await latest.enqueueTo(sessionId, opts.text, attachments, selections, extra)
        : await latest.enqueueTo(sessionId, opts.text, attachments, selections);
      if (accepted === false) return 'failed';
    } catch (err) {
      if (!isXAgentDispatchUnavailableError(err)) {
        const msg = cleanErrorMessage(err);
        if (msg) emitToast({ message: msg, kind: 'error' });
      }
      return 'failed';
    }
    if (opts.queuedMessage !== false) {
      emitToast({ message: opts.queuedMessage ?? translate('queueAddedToast'), kind: 'info' });
    }
    return 'queued';
  };
  const inFlight = isSessionPromptInFlight(state, sessionId);
  const hasQueue = (state.queues?.[sessionId]?.length ?? 0) > 0;
  if (inFlight || hasQueue) {
    return enqueuePrompt(!inFlight && hasQueue && origin === 'user');
  }
  try {
    const baseArgs = [
      sessionId,
      opts.text,
      attachments,
      opts.enginePrefix,
      selections,
      opts.webDebugCard,
      opts.origin,
      opts.ack ?? 'dispatch',
      opts.xagentDispatch,
    ] as const;
    await (opts.raceHandoffEligible
      ? state.sendPromptTo(...baseArgs, sessionLinks, true)
      : sessionLinks
        ? state.sendPromptTo(...baseArgs, sessionLinks)
        : state.sendPromptTo(...baseArgs));
    return 'sent';
  } catch (err) {
    const msg = cleanErrorMessage(err);
    if (msg.includes(AUTOMATED_PROMPT_BLOCKED) && automated) {
      // 主进程安全门复验转忙：统一走权威排队并等待回执，如实返回 'queued' 或 'failed'，绝不伪报 'sent'。
      return enqueuePrompt(false);
    }
    if (msg.includes('UNTRUSTED_WORKSPACE')) {
      const m = get().sessions.find((x) => x.id === sessionId);
      const parsed = parseUntrustedWorkspaceError(msg);
      if (m?.engine) {
        const targetCwd = parsed?.cwd ?? resolveTrustTargetCwd(m.engine as EngineId, m.chatMode, m.cwd);
        const profileId =
          parsed?.profileId ?? (isCustomAcpEngine(m.engine) && m.customAcpEngineId ? m.customAcpEngineId : undefined);
        if (targetCwd) {
          useTrustStore.getState().requestTrust({
            engine: m.engine as EngineId,
            cwd: targetCwd,
            ...(profileId ? { profileId } : {}),
            resume: () => deliverOrQueuePromptImpl(get, sessionId, opts).then(() => undefined),
          });
        }
      }
      return 'blocked';
    }
    if (!isXAgentDispatchUnavailableError(err) && msg) {
      emitToast({ message: msg, kind: 'error' });
    }
    return 'failed';
  }
}

/**
 * 桌面计划实施跨入口单飞控制器（PlanDocCard 与 PlanDocPanel 同时挂载时共用）。
 * 按 sessionId 共享在途锁并驱动双组件同步禁用，杜绝在异步退 Plan / 300ms 延迟 / 投递确认窗口内
 * 先后点击卡片与右侧面板两颗「按此计划实施」按钮导致重复投递。
 */
const planImplementInFlight = new Set<string>();
const planImplementListeners = new Set<() => void>();

function notifyPlanImplementChange(): void {
  for (const listener of planImplementListeners) listener();
}

export function subscribePlanImplement(listener: () => void): () => void {
  planImplementListeners.add(listener);
  return () => {
    planImplementListeners.delete(listener);
  };
}

export function isPlanImplementing(sessionId: string): boolean {
  return planImplementInFlight.has(sessionId);
}

export async function runPlanImplementSingleFlight(
  sessionId: string,
  task: () => Promise<void>,
): Promise<boolean> {
  if (planImplementInFlight.has(sessionId)) return false;
  planImplementInFlight.add(sessionId);
  notifyPlanImplementChange();
  try {
    await task();
    return true;
  } finally {
    planImplementInFlight.delete(sessionId);
    notifyPlanImplementChange();
  }
}

export function resetPlanImplementForTest(): void {
  if (planImplementInFlight.size === 0) return;
  planImplementInFlight.clear();
  notifyPlanImplementChange();
}
