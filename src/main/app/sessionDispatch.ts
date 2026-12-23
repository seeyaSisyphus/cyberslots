/**
 * SessionDispatchAppService — 会话消息派发、排队、引导、中止、目标与 sidechat 分支的跨端应用服务。
 *
 * 桌面 IPC 与手机 RPC 共用本服务，收口：
 * - 只读 sidechat 约束收口（历史护栏已改为主进程 sessionConstraints 瞬态注入）；
 * - `xagent.onParentUserTurn` 通知对齐；
 * - 首条默认标题会话的自动命名（autoTitle）；
 * - sidechat 打开 / 分支创建（非 sidechat 分支统一挂 cronRail）。
 */

import { randomUUID } from 'node:crypto';
import { MAX_MARK_READ_BATCH, type CancelSessionResult, type MarkReadOptions, type OutboxEnqueueRequest, type OutboxMutationResult } from '@shared/ipc';
import { engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { extractFileChips } from '@shared/fileChips';
import {
  extractSelections,
  isAnnotationSelection,
  isCodeSelection,
  isRaceArtifactSelection,
  isTerminalSelection,
  selectionChipLabeler,
} from '@shared/selectionChips';
import type {
  AppSettings,
  ChatSelection,
  EngineId,
  EngineSwitchOptions,
  GoalControlAction,
  NotificationKind,
  PromptDeliveryResult,
  PromptOrigin,
  QueuedMessage,
  SessionMeta,
  SteerCancelResult,
  UnifiedMessage,
  WebDebugCard,
} from '@shared/types';
import type { DirectUsageRecorder } from '../usage/directUsage';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import { formatSessionLinkTitleSource, stripSessionLinkMarkers } from '@shared/sessionLinkChips';
import { hasDispatchSessionLinkItems, type SessionLinkDraftItem, type SessionLinkPromptMeta } from '@shared/sessionLink';
import type { OutboxMoveDirection } from '../outbox/types';
import { log } from '../log/logger';
import { generateTitle } from '../titleGen';
import { AppCodedError } from './appResult';
import type { DomainEventBus } from './domainEventBus';

const SCOPE = 'app.sessionDispatch';
const COMPLETION_NOTIFICATION_KINDS: readonly NotificationKind[] = ['taskComplete', 'goal', 'cron'];
export { MAX_MARK_READ_BATCH };

export interface SessionDispatchPort {
  metaOf?(sessionId: string): SessionMeta | undefined;
  list(): SessionMeta[];
  isDispatching?(sessionId: string): boolean;
  isUndoing?(sessionId: string): boolean;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      displayText?: string;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
    },
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
    onAccepted?: () => void,
  ): Promise<PromptDeliveryResult>;
  steer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): Promise<boolean>;
  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  enqueueRemote?(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
    extras?: { selections?: ChatSelection[]; displayText?: string; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[] },
  ): Promise<unknown>;
  steerRemoteQueued?(sessionId: string, id: string, text: string): Promise<boolean>;
  removeRemoteQueued?(sessionId: string, id: string): Promise<boolean>;
  moveRemoteQueued?(sessionId: string, id: string, to: number): Promise<boolean>;
  cancel(sessionId: string): Promise<CancelSessionResult>;
  cancelSubagents(sessionId: string, subagentIds: string[]): Promise<{ cancelled: number; noop: number; failed: number }>;
  cancelAutoRetry?(sessionId: string): boolean | void;
  retryAutoRetryNow?(sessionId: string): boolean;
  announceUser?(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    extras?: { sentAsGoal?: boolean; selections?: ChatSelection[] },
  ): void;
  setGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string },
  ): Promise<void>;
  controlGoal(sessionId: string, action: GoalControlAction): Promise<void>;
  fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta>;
  promoteSidechat?(sidechatId: string, opId?: string): Promise<SessionMeta>;
  forkToEngine?(sessionId: string, engine: EngineId, opts?: EngineSwitchOptions): Promise<SessionMeta>;
  warmUp(sessionId: string): Promise<void>;
  rename(sessionId: string, title: string): void;
  markRead?(sessionId: string, opts?: MarkReadOptions): void;
  markReadBatch?(sessionIds: readonly string[], opts?: MarkReadOptions): string[] | void;
  answerPermission?(
    sessionId: string,
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): void | Promise<void>;
  outboxSnapshot?(): Record<string, QueuedMessage[]>;
  outboxReplaceAll?(outbox: Record<string, QueuedMessage[]>): void;
  outboxEnqueue?(req: OutboxEnqueueRequest): OutboxMutationResult;
  outboxRemove?(sessionId: string, itemId: string): OutboxMutationResult;
  outboxMove?(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult;
  outboxSteer?(sessionId: string, itemId: string): Promise<OutboxMutationResult>;
  outboxCancelSteer?(sessionId: string, itemId: string): Promise<OutboxMutationResult>;
}

export interface SessionDispatchDeps {
  sessions: SessionDispatchPort;
  settings: { get(): AppSettings };
  directUsage?: DirectUsageRecorder;
  xagent?: { onParentUserTurn(sessionId: string): void };
  notifications?: {
    markReadForSession(sessionId: string): void;
    markReadForRequest?(sessionId: string, requestId: string): void;
    markReadForKind?(sessionId: string, kind: NotificationKind): void;
    markReadForSessionKinds?(sessionIds: readonly string[], kinds: readonly NotificationKind[]): void;
  };
  /** 为新建的永久分支挂载「定时任务去向」rail（经 composition/index 注入，守 D6）。 */
  cronAttachRail?: (meta: SessionMeta, parentId: string) => SessionMeta;
  domainEvents?: Pick<DomainEventBus, 'emit'>;
}

export interface DispatchPromptInput {
  sessionId: string;
  text: string;
  attachments?: string[];
  effort?: string;
  userMessageId?: string;
  origin?: PromptOrigin;
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
  displayText?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  enginePrefix?: string;
  ack?: 'dispatch';
  skipAccountRecoveryWait?: boolean;
  commandId?: string;
  onAccepted?: () => void;
  /** true = 远端发信前强制校验会话空闲且非 dispatching/undoing（忙则抛 4009）。 */
  enforceIdleGate?: boolean;
  /** true = 首条默认标题消息在主进程触发 AI 自动命名。 */
  autoTitle?: boolean;
  /** true = 本轮属于跨对话委派或自动回传，跳过首条自动命名。 */
  skipAutoTitle?: boolean;
  /** autoTitle 剥离魔法贴路径用（不含正文）。 */
  fileRefPaths?: readonly string[];
}

export interface DispatchSteerInput {
  sessionId: string;
  text: string;
  attachments?: string[];
  messageId?: string;
  displayText?: string;
  selections?: ChatSelection[];
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
}

export interface DispatchEnqueueInput {
  sessionId: string;
  text: string;
  attachments?: string[];
  clientId?: string;
  goal?: boolean;
  selections?: ChatSelection[];
  displayText?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  /** 空闲且主进程 Outbox 已有排队项时，按 FIFO 追加并解除停止/错误闩锁推进旧队首。 */
  resumeHeldQueue?: boolean;
}

export interface DispatchGoalInput {
  sessionId: string;
  objective: string;
  attachments?: string[];
  userMessageId?: string;
  commandId?: string;
  onAccepted?: () => void;
  extras?: { selections?: ChatSelection[]; displayText?: string };
  /** true = 远端设目标：执行 liveEdit/busy 门禁、先 announceUser 回显、再 setGoal。 */
  enforceRemoteGate?: boolean;
  autoTitle?: boolean;
  fileRefPaths?: readonly string[];
}

function isSendBusyStatus(status: SessionMeta['status'] | undefined): boolean {
  // starting 放行（prompt/setGoal 内部会等引擎启动），running/awaiting 才拦（4009 → 排队）。
  return status === 'running' || status === 'awaiting';
}

/** 裁去尾部 undefined 可选参数，使桩函数严格的参数元组断言不受影响。 */
function invokeTrimmed<TThis, TArgs extends unknown[], TReturn>(
  target: TThis,
  fn: (this: TThis, ...args: TArgs) => TReturn,
  args: TArgs,
): TReturn {
  let end = args.length;
  while (end > 2 && args[end - 1] === undefined) end--;
  return fn.apply(target, args.slice(0, end) as TArgs);
}

export class SessionDispatchAppService {
  constructor(private readonly deps: SessionDispatchDeps) {}

  private findMeta(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.metaOf?.(sessionId) ?? this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  /** 对仍使用默认哨兵标题的顶级会话，按首条用户消息异步生成标题（不阻断投递）。 */
  autoTitleIfDefault(
    sessionId: string,
    text: string,
    stripFileRefPaths?: readonly string[],
    stripSelections?: readonly ChatSelection[],
    sessionLinks?: readonly SessionLinkDraftItem[],
  ): void {
    const meta = this.findMeta(sessionId);
    if (!meta || meta.parentId || !(meta.title === '新会话' || meta.title === 'New chat')) return;
    const startTitle = meta.title;
    const lang = this.deps.settings.get().language === 'en' ? 'en' : 'zh';
    let titleText = stripFileRefPaths?.length ? extractFileChips(text, stripFileRefPaths).text : text;
    titleText = formatSessionLinkTitleSource(titleText, sessionLinks);
    if (stripSelections?.length) {
      titleText = extractSelections(titleText, stripSelections, selectionChipLabeler(lang)).text;
    }
    if (!titleText.trim()) {
      for (const s of stripSelections ?? []) {
        if (isRaceArtifactSelection(s) && s.title.trim()) {
          titleText = s.title;
          break;
        }
        if (isAnnotationSelection(s) && s.instruction.trim()) {
          titleText = s.instruction;
          break;
        }
        if ((isCodeSelection(s) || isTerminalSelection(s)) && s.fileName.trim()) {
          titleText = s.fileName;
          break;
        }
      }
      if (!titleText.trim()) titleText = stripSessionLinkMarkers(text);
    }
    const fallback = titleText.trim().slice(0, 24) || startTitle;
    const applyFallback = (): void => {
      const cur = this.findMeta(sessionId);
      if (cur && cur.title === startTitle && fallback !== startTitle) {
        this.deps.sessions.rename(sessionId, fallback);
      }
    };
    const tg = this.deps.settings.get().titleGen;
    if (!tg || tg.mode !== 'ai' || !titleText.trim() || !this.deps.directUsage) {
      applyFallback();
      return;
    }
    void generateTitle(tg, titleText, this.deps.directUsage)
      .then((t) => {
        if (!t) return applyFallback();
        const cur = this.findMeta(sessionId);
        if (cur && cur.title === startTitle) this.deps.sessions.rename(sessionId, t);
      })
      .catch(applyFallback);
  }

  private preparePrompt(input: DispatchPromptInput): {
    sessionId: string;
    text: string;
    attachments: string[] | undefined;
    effort: string | undefined;
    userMessageId: string | undefined;
    origin: PromptOrigin;
    extras:
      | {
          selections?: ChatSelection[];
          webDebugCard?: WebDebugCard;
          raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
          displayText?: string;
          xagentDispatch?: XAgentDispatchSpec;
          sessionLinks?: SessionLinkDraftItem[];
          sessionLink?: SessionLinkPromptMeta;
        }
      | undefined;
    ack: 'dispatch' | undefined;
    skipAccountRecoveryWait: boolean | undefined;
    commandId: string | undefined;
    onAccepted: (() => void) | undefined;
  } {
    const meta = this.findMeta(input.sessionId);
    if (hasDispatchSessionLinkItems(input.sessionLinks)) {
      throw new AppCodedError('invalid-params', 'Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    if (input.enforceIdleGate) {
      if (!meta) throw new AppCodedError('not-found', 'session_not_found');
      if (isSendBusyStatus(meta.status)) throw new AppCodedError('busy', 'busy');
      if (this.deps.sessions.isDispatching?.(meta.id) || this.deps.sessions.isUndoing?.(meta.id)) {
        throw new AppCodedError('busy', 'busy');
      }
    }

    let effectiveText = input.text;
    let effectiveDisplayText = input.displayText;

    if (input.enginePrefix && !effectiveText.startsWith(input.enginePrefix)) {
      if (effectiveDisplayText === undefined) effectiveDisplayText = effectiveText;
      effectiveText = effectiveText ? `${input.enginePrefix}\n\n${effectiveText}` : input.enginePrefix;
    }

    if (input.autoTitle && !input.skipAutoTitle) {
      this.autoTitleIfDefault(
        input.sessionId,
        input.displayText ?? input.text,
        input.fileRefPaths,
        input.selections,
        input.sessionLinks,
      );
    }

    const hasExtras =
      input.selections?.length ||
      input.webDebugCard !== undefined ||
      input.raceResult !== undefined ||
      input.xagentDispatch !== undefined ||
      input.sessionLinks?.length ||
      input.sessionLink !== undefined ||
      input.dispatchContext !== undefined ||
      effectiveDisplayText !== undefined;

    const extras = hasExtras
      ? {
          ...(input.selections?.length ? { selections: input.selections } : {}),
          ...(input.webDebugCard !== undefined ? { webDebugCard: input.webDebugCard } : {}),
          ...(input.raceResult !== undefined ? { raceResult: input.raceResult } : {}),
          ...(input.xagentDispatch !== undefined ? { xagentDispatch: input.xagentDispatch } : {}),
          ...(input.sessionLinks?.length ? { sessionLinks: input.sessionLinks } : {}),
          ...(input.sessionLink !== undefined ? { sessionLink: input.sessionLink } : {}),
          ...(input.dispatchContext !== undefined ? { dispatchContext: input.dispatchContext } : {}),
          ...(effectiveDisplayText !== undefined ? { displayText: effectiveDisplayText } : {}),
        }
      : undefined;

    return {
      sessionId: input.sessionId,
      text: effectiveText,
      attachments: input.attachments,
      effort: input.effort,
      userMessageId: input.userMessageId,
      origin: input.origin ?? 'user',
      extras,
      ack: input.ack,
      skipAccountRecoveryWait: input.skipAccountRecoveryWait,
      commandId: input.commandId,
      onAccepted: input.onAccepted,
    };
  }

  /**
   * 统一投递用户消息（阻塞至 ack 或回合结束，供桌面 `session:prompt` 使用）。
   */
  async prompt(input: DispatchPromptInput): Promise<PromptDeliveryResult> {
    const p = this.preparePrompt(input);
    return invokeTrimmed(this.deps.sessions, this.deps.sessions.prompt, [
      p.sessionId,
      p.text,
      p.attachments,
      p.effort,
      p.userMessageId,
      p.origin,
      p.extras,
      p.ack,
      p.skipAccountRecoveryWait,
      p.commandId,
      p.onAccepted,
    ]);
  }

  /**
   * 同步执行前置门禁（忙闸/护栏拼文/autoTitle），随后后台投递并立即返回受理回执：
   * 避免远程 RPC 或桌面合流按钮在长回合（800s+）上阻塞。
   */
  dispatchAsync(input: DispatchPromptInput): { accepted: true; messageId: string } {
    const messageId = input.userMessageId ?? randomUUID();
    const p = this.preparePrompt({ ...input, userMessageId: messageId });
    void invokeTrimmed(this.deps.sessions, this.deps.sessions.prompt, [
      p.sessionId,
      p.text,
      p.attachments,
      p.effort,
      messageId,
      p.origin,
      p.extras,
      p.ack,
      p.skipAccountRecoveryWait,
      p.commandId,
      p.onAccepted,
    ])
      .then((delivery) => {
        if (delivery && !delivery.delivered) {
          log.warn(SCOPE, 'async dispatch aborted before reaching engine', {
            sessionId: p.sessionId,
            messageId,
            reason: delivery.reason,
            persisted: delivery.persisted,
            phase: delivery.phase,
          });
        }
      })
      .catch((err) => {
        log.error(SCOPE, 'async dispatch failed', { sessionId: p.sessionId, messageId }, err instanceof Error ? err : undefined);
      });
    return { accepted: true, messageId };
  }

  async steer(input: DispatchSteerInput): Promise<boolean> {
    if (hasDispatchSessionLinkItems(input.sessionLinks)) {
      throw new AppCodedError('invalid-params', 'Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    const ok = await invokeTrimmed(this.deps.sessions, this.deps.sessions.steer, [
      input.sessionId,
      input.text,
      input.attachments,
      input.messageId,
      input.displayText,
      input.selections,
      input.xagentDispatch,
      undefined,
      undefined,
      input.sessionLinks,
    ]);
    if (ok) {
      this.deps.xagent?.onParentUserTurn(input.sessionId);
    }
    return ok;
  }

  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    return this.deps.sessions.cancelSteer(sessionId, messageId);
  }

  async enqueueRemote(input: DispatchEnqueueInput): Promise<unknown> {
    if (hasDispatchSessionLinkItems(input.sessionLinks)) {
      throw new AppCodedError('invalid-params', 'Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    if (input.resumeHeldQueue === true && this.deps.sessions.outboxEnqueue) {
      this.deps.sessions.outboxEnqueue({
        sessionId: input.sessionId,
        id: input.clientId,
        clientId: input.clientId,
        text: input.text,
        attachments: input.attachments,
        selections: input.selections?.length ? input.selections : undefined,
        xagentDispatch: input.xagentDispatch,
        sessionLinks: input.sessionLinks?.length ? input.sessionLinks : undefined,
        sessionLink: input.sessionLink,
        goal: input.goal || undefined,
        resumeHeldQueue: true,
      });
      return true;
    }
    if (!this.deps.sessions.enqueueRemote) {
      throw new AppCodedError('internal', 'enqueueRemote unavailable');
    }
    const extras =
      input.selections?.length ||
      input.displayText !== undefined ||
      input.xagentDispatch !== undefined ||
      input.sessionLinks?.length
        ? {
            ...(input.selections?.length ? { selections: input.selections } : {}),
            ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
            ...(input.xagentDispatch !== undefined ? { xagentDispatch: input.xagentDispatch } : {}),
            ...(input.sessionLinks?.length ? { sessionLinks: input.sessionLinks } : {}),
          }
        : undefined;
    return this.deps.sessions.enqueueRemote(
      input.sessionId,
      input.text,
      input.attachments,
      input.clientId,
      input.goal,
      extras,
    );
  }

  async steerRemoteQueued(sessionId: string, id: string, text: string): Promise<boolean> {
    if (!this.deps.sessions.steerRemoteQueued) {
      throw new AppCodedError('internal', 'steerRemoteQueued unavailable');
    }
    return this.deps.sessions.steerRemoteQueued(sessionId, id, text);
  }

  async removeRemoteQueued(sessionId: string, id: string): Promise<boolean> {
    if (!this.deps.sessions.removeRemoteQueued) {
      throw new AppCodedError('internal', 'removeRemoteQueued unavailable');
    }
    return this.deps.sessions.removeRemoteQueued(sessionId, id);
  }

  async moveRemoteQueued(sessionId: string, id: string, to: number): Promise<boolean> {
    if (!this.deps.sessions.moveRemoteQueued) {
      throw new AppCodedError('internal', 'moveRemoteQueued unavailable');
    }
    return this.deps.sessions.moveRemoteQueued(sessionId, id, to);
  }

  cancel(sessionId: string): Promise<CancelSessionResult> {
    return this.deps.sessions.cancel(sessionId);
  }

  cancelSubagents(sessionId: string, subagentIds: string[]): Promise<{ cancelled: number; noop: number; failed: number }> {
    return this.deps.sessions.cancelSubagents(sessionId, subagentIds);
  }

  cancelAutoRetry(sessionId: string): boolean | void {
    return this.deps.sessions.cancelAutoRetry?.(sessionId);
  }

  retryAutoRetryNow(sessionId: string): boolean {
    return this.deps.sessions.retryAutoRetryNow?.(sessionId) ?? false;
  }

  async setGoal(input: DispatchGoalInput): Promise<void> {
    if (input.enforceRemoteGate) {
      const meta = this.findMeta(input.sessionId);
      if (!meta) throw new AppCodedError('not-found', 'session_not_found');
      const liveEdit = meta.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta.engine);
      if (!liveEdit && isSendBusyStatus(meta.status)) {
        throw new AppCodedError('busy', 'busy');
      }
      if (this.deps.sessions.isDispatching?.(meta.id) || this.deps.sessions.isUndoing?.(meta.id)) {
        throw new AppCodedError('busy', 'busy');
      }
      const selections = input.extras?.selections;
      const rawText = input.extras?.displayText ?? input.objective;
      if (input.autoTitle) {
        this.autoTitleIfDefault(input.sessionId, rawText, input.fileRefPaths, selections);
      }
      this.deps.sessions.announceUser?.(
        meta.id,
        rawText,
        input.attachments,
        input.userMessageId,
        { sentAsGoal: true, ...(selections?.length ? { selections } : {}) },
      );
    }

    await this.deps.sessions.setGoal(
      input.sessionId,
      input.objective,
      input.attachments,
      input.userMessageId,
      input.commandId,
      input.onAccepted,
      input.extras,
    );
  }

  controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    return this.deps.sessions.controlGoal(sessionId, action);
  }

  /**
   * 创建或复用 sidechat 临时分支，或创建普通永久分支（带 cronRail 去向）。
   */
  async openSidechat(
    parentId: string,
    opts?: { reuseExisting?: boolean; warmUp?: boolean },
  ): Promise<{ meta: SessionMeta; created: boolean }> {
    const existing = opts?.reuseExisting
      ? this.deps.sessions.list().find((s) => s.sidechat && s.parentId === parentId)
      : undefined;
    let meta = existing;
    let created = false;
    if (!meta) {
      meta = await this.deps.sessions.fork(parentId, { sidechat: true });
      created = true;
      log.info(SCOPE, 'sidechat opened', { sessionId: meta.id, parentId });
    }
    if (opts?.warmUp) {
      await this.deps.sessions.warmUp(meta.id);
    }
    return { meta, created };
  }

  async forkSession(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    if (opts?.sidechat) {
      const { meta } = await this.openSidechat(sessionId, { reuseExisting: false, warmUp: false });
      return meta;
    }
    const created = await this.deps.sessions.fork(sessionId, opts);
    return this.deps.cronAttachRail ? this.deps.cronAttachRail(created, sessionId) : created;
  }

  /** 将只读 sidechat 分支转正为挂在原父会话下的正式 fork（保留原 sidechat、不挂 cronRail）。 */
  async promoteSidechat(sidechatId: string, opId?: string): Promise<SessionMeta> {
    if (!this.deps.sessions.promoteSidechat) {
      throw new AppCodedError('internal', 'promoteSidechat unavailable');
    }
    return this.deps.sessions.promoteSidechat(sidechatId, opId);
  }

  async forkToEngine(sessionId: string, engine: EngineId, opts?: EngineSwitchOptions): Promise<SessionMeta> {
    if (!this.deps.sessions.forkToEngine) {
      throw new AppCodedError('internal', 'forkToEngine unavailable');
    }
    const meta = await this.deps.sessions.forkToEngine(sessionId, engine, opts);
    return this.deps.cronAttachRail ? this.deps.cronAttachRail(meta, sessionId) : meta;
  }

  private clearCompletionNotifications(ids: readonly string[], allowSessionFallback: boolean): void {
    const notifications = this.deps.notifications;
    if (!notifications || ids.length === 0) return;
    if (notifications.markReadForSessionKinds) {
      notifications.markReadForSessionKinds(ids, COMPLETION_NOTIFICATION_KINDS);
      return;
    }
    if (notifications.markReadForKind) {
      for (const id of ids) {
        for (const kind of COMPLETION_NOTIFICATION_KINDS) {
          notifications.markReadForKind(id, kind);
        }
      }
      return;
    }
    if (allowSessionFallback) {
      for (const id of ids) {
        notifications.markReadForSession(id);
      }
    }
  }

  markRead(sessionId: string, opts?: MarkReadOptions): void {
    if (opts !== undefined) this.deps.sessions.markRead?.(sessionId, opts);
    else this.deps.sessions.markRead?.(sessionId);
    if (opts?.keepInterrupted) {
      this.clearCompletionNotifications([sessionId], false);
      return;
    }
    this.deps.notifications?.markReadForSession(sessionId);
  }

  markReadBatch(sessionIds: readonly string[], opts?: MarkReadOptions): string[] {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) return [];
    const unique = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (unique.length === 0) return [];
    const ids = unique.length > MAX_MARK_READ_BATCH ? unique.slice(0, MAX_MARK_READ_BATCH) : unique;
    if (unique.length > MAX_MARK_READ_BATCH) {
      log.warn(SCOPE, 'markReadBatch truncated to cap', { requested: unique.length, max: MAX_MARK_READ_BATCH });
    }
    if (this.deps.sessions.markReadBatch) {
      if (opts !== undefined) this.deps.sessions.markReadBatch(ids, opts);
      else this.deps.sessions.markReadBatch(ids);
    } else {
      for (const id of ids) {
        if (opts !== undefined) this.deps.sessions.markRead?.(id, opts);
        else this.deps.sessions.markRead?.(id);
      }
    }
    if (opts?.keepInterrupted) {
      this.clearCompletionNotifications(ids, false);
      return ids;
    }
    for (const id of ids) {
      this.deps.notifications?.markReadForSession(id);
    }
    return ids;
  }

  /**
   * 跨端审批/提问应答收口：下发引擎应答并同步将该请求通知置为已读，
   * 确保桌面 IPC 与手机 RPC 在源头上消警，不依赖各自手工双调。
   */
  answerPermission(req: {
    sessionId: string;
    requestId: string;
    optionId?: string | string[];
    note?: string;
  }): void | Promise<void> {
    const res = this.deps.sessions.answerPermission?.(req.sessionId, req.requestId, req.optionId, req.note);
    const markRead = (): void => {
      this.deps.notifications?.markReadForRequest?.(req.sessionId, req.requestId);
    };
    if (res && typeof (res as Promise<void>).then === 'function') {
      return Promise.resolve(res).then(() => {
        markRead();
      });
    }
    markRead();
  }

  outboxSnapshot(): Record<string, QueuedMessage[]> {
    return this.deps.sessions.outboxSnapshot?.() ?? {};
  }

  outboxReplaceAll(outbox: Record<string, QueuedMessage[]>): void {
    if (outbox && typeof outbox === 'object') {
      for (const list of Object.values(outbox)) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (
            item &&
            typeof item === 'object' &&
            item.sessionLinks !== undefined &&
            (!Array.isArray(item.sessionLinks) || hasDispatchSessionLinkItems(item.sessionLinks))
          ) {
            throw new AppCodedError('invalid-params', 'Dispatch SessionLink items must be executed via sessionLink.submit');
          }
        }
      }
    }
    this.deps.sessions.outboxReplaceAll?.(outbox);
  }

  outboxEnqueue(req: OutboxEnqueueRequest): OutboxMutationResult | undefined {
    if (req.sessionLinks !== undefined && (!Array.isArray(req.sessionLinks) || hasDispatchSessionLinkItems(req.sessionLinks))) {
      throw new AppCodedError('invalid-params', 'Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    return this.deps.sessions.outboxEnqueue?.(req);
  }

  outboxRemove(sessionId: string, itemId: string): OutboxMutationResult | undefined {
    return this.deps.sessions.outboxRemove?.(sessionId, itemId);
  }

  outboxMove(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult | undefined {
    return this.deps.sessions.outboxMove?.(sessionId, itemId, direction);
  }

  outboxSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult | undefined> {
    return this.deps.sessions.outboxSteer?.(sessionId, itemId) ?? Promise.resolve(undefined);
  }

  outboxCancelSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult | undefined> {
    return this.deps.sessions.outboxCancelSteer?.(sessionId, itemId) ?? Promise.resolve(undefined);
  }
}
