/**
 * kapTranscriptIngressBase —— KAP Conversation v1 & feed frames（kimi-code 2.7.2 / KAP 1.0）
 * → 既有内部事件词汇的唯一翻译基类。
 *
 * 边界：
 *  · 只 `emit` 既有 onEvent 词汇，绝不发 EngineEvent、绝不 import electron / 渲染层；
 *  · 每个 agent 的权威实体状态在 `KapTranscriptStore`（`turns` / `tasks` / `agentFeed`），
 *    本层只维护「状态 → 事件」的单调投影水位与去重集；
 *  · `system` 回合（compaction / fork_boundary）不触发 `turn.started`/`turn.ended`；
 *  · `user_message(placement='steer')` 与主线 `turn.step.completed` 驱动 steer 边界。
 */
import type { GoalInfo } from '@shared/types';
import { RetryKernelController, type CanonicalFrame } from '../ir';

import {
  formatKapNoticeMessage,
  mapKapNotice,
  type KapAuditSummary,
} from './kapCommon';
import {
  BUFFER_MAX_BYTES,
  BUFFER_MAX_ENTRIES,
  collectTurnPromptIds,
  DEFAULT_KIMI_RETRY_PROFILE,
  DEFAULT_TERMINAL_EVENT,
  engineTurnOrdinal,
  goalToLegacySnapshot,
  IDLE_SETTLE_GRACE_MS,
  idOf,
  isoMs,
  lastLine,
  MAIN_AGENT_ID,
  mapTurnOutcomeToReason,
  mergeGoal,
  newProjection,
  normalizeStepUsage,
  numOf,
  RESYNC_MAX_ATTEMPTS,
  RESYNC_THROTTLE_MS,
  retryStepIdOf,
  safeJsonKey,
  strOf,
  SUBAGENT_SPAWN_GRACE_MS,
  TERMINAL_TASK_STATES,
  type AgentProjection,
  type Json,
  type KapAgentState,
  type KapConvAgentState,
  type KapLeafLogger,
  type KapRetryPhase,
  type KapStoredTurn,
  type KapSubagentPolicyPort,
  type KapSubagentTerminalExtra,
  type KapTranscriptIngressDeps,
  type KapTranscriptStoreLike,
  type MergeGoalInput,
  type ParentRef,
  type RetryScheduleInput,
  type StepUsage,
  type SubagentViewState,
  type TranscriptRetry,
  type TranscriptTask,
} from './kapTranscriptHelpers';
import {
  emitGoalIfChanged as runEmitGoalIfChanged,
  emitStepUsage as runEmitStepUsage,
  extractKapToolArgs,
  noteSubagentModel as runNoteSubagentModel,
  projectAgentFeed as runProjectAgentFeed,
  projectGoalFeed as runProjectGoalFeed,
  projectItem as runProjectItem,
  projectSystemItem as runProjectSystemItem,
  scanToolMetadata as runScanToolMetadata,
  seedTurnItemsSilent as runSeedTurnItemsSilent,
  seedTurnStepsSilent as runSeedTurnStepsSilent,
  type KapProjectorContext,
} from './kapTranscriptItemProjector';
import type {
  ConversationItem,
  ConversationNoticeFrame,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationToolCallItem,
  ConversationTurn,
  ConversationTurnHeader,
  ConversationWsFrame,
  KapAgentFeedFrame,
  KapFeedFrame,
} from './kapTranscriptTypes';

export type {
  AgentProjection,
  Json,
  KapAgentState,
  KapAuditSummary,
  KapConvAgentState,
  KapLeafLogger,
  KapRetryPhase,
  KapStoredTurn,
  KapSubagentPolicyPort,
  KapSubagentTerminalExtra,
  KapTranscriptIngressDeps,
  KapTranscriptStoreLike,
  MergeGoalInput,
  ParentRef,
  RetryScheduleInput,
  StepUsage,
  SubagentViewState,
  TranscriptRetry,
  TranscriptTask,
};

export {
  BUFFER_MAX_BYTES,
  BUFFER_MAX_ENTRIES,
  DEFAULT_TERMINAL_EVENT,
  IDLE_SETTLE_GRACE_MS,
  MAIN_AGENT_ID,
  RESYNC_MAX_ATTEMPTS,
  RESYNC_THROTTLE_MS,
  SUBAGENT_SPAWN_GRACE_MS,
  TERMINAL_TASK_STATES,
  engineTurnOrdinal,
  goalToLegacySnapshot,
  idOf,
  isoMs,
  lastLine,
  mapTurnOutcomeToReason,
  mergeGoal,
  normalizeStepUsage,
  numOf,
  safeJsonKey,
  strOf,
};

// ---------------------------------------------------------------- 主体

export abstract class KapTranscriptIngressBase {
  protected readonly agents = new Map<string, AgentProjection>();
  protected readonly subagents = new Map<string, SubagentViewState>();
  protected readonly seenAgents = new Set<string>();
  protected readonly resyncAt = new Map<string, number>();
  protected readonly resyncAttempts = new Map<string, number>();
  protected readonly resyncStopped = new Set<string>();
  protected readonly nonstandardTurnIds = new Set<string>();
  protected disposed = false;
  protected subscribedAt = 0;

  private readonly projectorCtx: KapProjectorContext;

  constructor(protected readonly deps: KapTranscriptIngressDeps) {
    this.projectorCtx = {
      deps: this.deps,
      emit: (type, payload) => this.emit(type, payload),
      route: (agentId, type, payload) => this.route(agentId, type, payload),
      audit: (kind, summary) => this.audit(kind, summary),
      now: () => this.now(),
      ordinal: (agentId, wireTurnId) => this.ordinal(agentId, wireTurnId),
      projection: (agentId) => this.projection(agentId),
      subagentView: (agentId) => this.subagentView(agentId),
      hasLiveTurn: (agentId) => this.hasLiveTurn(agentId),
      hasNonUserLiveTurn: (agentId) => this.hasNonUserLiveTurn(agentId),
      hasSpawnedWithoutRef: (agentId) => this.hasSpawnedWithoutRef(agentId),
      isReplayTurn: (agentId, state, wireTurnId) => this.isReplayTurn(agentId, state, wireTurnId),
      ensureStarted: (agentId, wireTurnId, promptId, originKind) =>
        this.ensureStarted(agentId, wireTurnId, promptId, originKind),
      startRetry: (agentId, proj, stepId) => this.startRetry(agentId, proj, stepId),
      noteDetachedQuestion: (toolCallId, interactionId) => this.deps.noteDetachedQuestion?.(toolCallId, interactionId),
      requestInteractionReconcile: (interactionId) => this.deps.requestInteractionReconcile?.(interactionId),
      flushPendingSpawns: (now, forceDue) => this.flushPendingSpawns(now, forceDue),
    };
  }

  // ---- task/subagent hooks（由 kapTranscriptIngressTasks 实现）
  protected abstract processTodo(
    agentId: string,
    state: Readonly<KapConvAgentState> | undefined,
    items: ReadonlyArray<{ title?: string; content?: string; status?: string }>,
  ): void;
  protected abstract handleRemovedTurns(agentId: string, removedTurns: KapStoredTurn[]): void;
  protected abstract handleNotice(
    agentId: string,
    level: 'error' | 'warning' | 'info',
    message: string,
    event: Json | undefined,
  ): void;
  protected abstract route(agentId: string, type: string, payload: Record<string, unknown>): void;
  protected abstract scheduleRetry(agentId: string, proj: AgentProjection, input: RetryScheduleInput): void;
  protected abstract startRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetries(agentId: string, wireTurnId: string): void;
  protected abstract cancelRetries(agentId: string, wireTurnId?: string): void;
  protected abstract exhaustRetries(agentId: string, wireTurnId: string): void;
  protected abstract emitPromptTerminal(
    agentId: string,
    promptId: string,
    status: string,
    source: 'prompt' | 'turn',
  ): void;
  protected abstract emitTurnError(
    agentId: string,
    wireTurnId: string,
    turn: ConversationTurnHeader,
    localTurn?: number,
  ): void;
  protected abstract emitSubagentTerminal(
    agentId: string,
    taskId: string,
    taskAgentId: string,
    state: TranscriptTask['state'],
    extra: KapSubagentTerminalExtra,
  ): void;
  protected abstract settleIdleTurns(agentId: string): void;
  protected abstract hasNonUserLiveTurn(agentId: string): boolean;
  protected abstract flushPendingSpawns(now: number, forceDue: boolean): void;

  // ---------------------------------------------------------------- Conversation v1 入口

  onConversationFrame(frame: ConversationWsFrame): void {
    if (this.disposed) return;
    if (!this.sessionMatches(frame.session_id)) {
      this.audit('transcript-session-mismatch', { kind: frame.type });
      return;
    }
    const agentId = idOf(frame.agent_id);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: frame.type });
      return;
    }
    this.seenAgents.add(agentId);
    switch (frame.type) {
      case 'turns':
        this.applyTurnsPage(agentId, Array.isArray(frame.turns) ? frame.turns : [], frame.has_more === true);
        return;
      case 'turns.removed':
        this.onTurnsRemoved(agentId, Array.isArray(frame.turn_ids) ? frame.turn_ids : []);
        return;
      case 'turns.failed':
        this.audit('turns-failed', { agentId, code: String(frame.code), id: frame.msg });
        this.requestResync(agentId, 'turns-failed');
        return;
      case 'turn.started':
        this.onTurnStarted(agentId, frame.turn);
        return;
      case 'turn.ended':
        this.onTurnEnded(agentId, frame.turn);
        return;
      case 'turn.updated':
        this.onTurnUpdated(agentId, frame.turn_id, frame.step, frame.retry, 'retry' in frame, frame.event_created_at);
        return;
      case 'item.started':
      case 'item.ended':
        this.onItem(agentId, frame.turn_id, frame.item);
        return;
      case 'item.updated':
        this.onItemUpdated(agentId, frame.turn_id, frame.item_id, frame.set);
        return;
      case 'item.delta':
        this.onItemDelta(agentId, frame.turn_id, frame.item_id, frame.field, frame.delta);
        return;
      case 'item.removed':
        this.deps.store.applyItemRemoved(agentId, frame.turn_id, frame.item_id);
        return;
      case 'notice':
        this.onNoticeFrame(agentId, frame);
        return;
    }
  }

  onAgentFeedFrame(frame: KapFeedFrame): void {
    if (this.disposed) return;
    if (!this.sessionMatches(frame.session_id)) {
      this.audit('transcript-session-mismatch', { kind: frame.type });
      return;
    }
    const agentId = idOf(frame.agent_id);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: frame.type });
      return;
    }
    this.seenAgents.add(agentId);
    switch (frame.type) {
      case 'agent':
        runProjectAgentFeed(this.projectorCtx, agentId, frame);
        return;
      case 'goal':
        runProjectGoalFeed(this.projectorCtx, agentId, frame);
        return;
      case 'todo': {
        const items = Array.isArray(frame.items) ? frame.items : [];
        this.processTodo(agentId, this.deps.store.stateOf(agentId), items);
        return;
      }
      case 'context':
        // 上下文水位由 adapter 的 onContextFrame 专责归一（保留 branchSeedTokens 防清零逻辑）。
        return;
    }
  }

  /** WS `turns` 帧与 REST `/turns` 回补共用同一归一化与幂等投影入口。 */
  applyTurnsPage(agentId: string, turns: ConversationTurn[], _hasMore: boolean): void {
    if (this.disposed) return;
    this.seenAgents.add(agentId);
    const res = this.deps.store.applyTurnsPage(agentId, turns, _hasMore);
    this.resyncAttempts.delete(agentId);
    if (res.removedTurns.length > 0) this.handleRemovedTurns(agentId, res.removedTurns);
    const proj = this.projection(agentId);
    const state = this.deps.store.stateOf(agentId);
    for (const stored of res.turns) {
      this.projectTurnFromPage(agentId, proj, state, stored, res.wasSeeded);
    }
    this.deps.log.debug('kap turns page applied', {
      agentId,
      count: res.turns.length,
      phase: res.wasSeeded ? 'live' : 'seed',
    });
  }

  turnFloorFor(agentId: string): number | undefined {
    const s = this.deps.store.stateOf(agentId);
    return s && s.seedMaxOrdinal >= 0 ? s.seedMaxOrdinal : undefined;
  }

  agentFeedOf(agentId: string): KapAgentFeedFrame | undefined {
    return this.deps.store.stateOf(agentId)?.agentFeed;
  }

  knownAgents(): string[] {
    return [...new Set([...this.deps.store.allAgents(), ...this.agents.keys()])];
  }

  onSubscribed(): void {
    if (this.disposed) return;
    this.subscribedAt = this.deps.attachedAt();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.deps.log.debug('kap transcript subscribed', { count: this.knownAgents().length });
  }

  onTick(now: number): void {
    if (this.disposed) return;
    this.flushPendingSpawns(now, false);
    for (const [agentId, proj] of this.agents) {
      for (const [taskId, lost] of [...proj.lostTasks]) {
        if (lost.dueAt > now) continue;
        proj.lostTasks.delete(taskId);
        const registered = proj.tasks.get(taskId)?.registered === true;
        if (lost.kind === 'subagent' && this.subagentView(lost.agentId).spawned) {
          this.emitSubagentTerminal(agentId, taskId, lost.agentId, 'lost', {
            title: lost.title,
            detached: lost.detached,
            kind: lost.kind,
          });
        }
        if (registered) {
          proj.registered.delete(taskId);
          this.emit('background.task.terminated', {
            info: {
              taskId,
              kind: lost.kind === 'subagent' ? 'agent' : lost.kind,
              agentId: lost.agentId,
              description: lost.title,
              detached: lost.detached,
              status: 'lost',
            },
          });
        }
        const prevTask = proj.tasks.get(taskId);
        if (prevTask) proj.tasks.set(taskId, { ...prevTask, state: 'lost', registered: false });
      }
      if (proj.idleGraceAt !== undefined && proj.idleGraceAt <= now) {
        proj.idleGraceAt = undefined;
        this.settleIdleTurns(agentId);
      }
    }
  }

  resetAll(): void {
    for (const agentId of [...this.agents.keys()]) this.cancelRetries(agentId);
    this.agents.clear();
    this.subagents.clear();
    this.seenAgents.clear();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.nonstandardTurnIds.clear();
    this.subscribedAt = 0;
    this.deps.store.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.resetAll();
    this.disposed = true;
  }

  hasSeen(agentId: string): boolean {
    return this.seenAgents.has(agentId) || this.deps.store.stateOf(agentId) !== undefined;
  }

  // ---------------------------------------------------------------- 单帧处理

  protected onTurnStarted(agentId: string, header: ConversationTurnHeader): void {
    const stored = this.deps.store.applyTurnHeader(agentId, header);
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(header.turn_id);
      return;
    }
    if (header.status !== 'running') return;
    this.beginTurnStored(agentId, stored);
  }

  protected onTurnEnded(agentId: string, header: ConversationTurnHeader): void {
    const stored = this.deps.store.applyTurnHeader(agentId, header);
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(header.turn_id);
      return;
    }
    this.endTurnStored(agentId, stored);
  }

  protected onTurnUpdated(
    agentId: string,
    turnId: string,
    step: ConversationStepSummary | undefined,
    retry: ConversationRetryState | undefined,
    hasRetryKey: boolean,
    eventCreatedAt?: string,
  ): void {
    const stored = this.deps.store.applyTurnUpdated(agentId, turnId, step, retry, hasRetryKey);
    if (!stored || stored.header.kind === 'system') return;
    const state = this.deps.store.stateOf(agentId);
    if (this.isReplayTurn(agentId, state, turnId)) return;
    this.ensureStarted(agentId, turnId);
    const proj = this.projection(agentId);
    const rStepId = retryStepIdOf(turnId);
    if (retry) {
      this.scheduleRetry(agentId, proj, {
        stepId: rStepId,
        wireTurnId: turnId,
        retry: {
          failedAttempt: retry.attempt,
          nextAttempt: retry.next_attempt,
          maxAttempts: retry.max_attempts,
          delayMs: retry.delay_ms,
          errorName: retry.error.name,
          errorMessage: retry.error.message,
          statusCode: retry.error.status_code,
        },
        since: isoMs(eventCreatedAt),
      });
    } else if (proj.retryKernel.getByStep(rStepId)) {
      this.startRetry(agentId, proj, rStepId);
    }
    if (step) {
      this.emitStepUsage(agentId, proj, turnId, step);
      if (step.outcome === 'completed' && proj.retryKernel.getByStep(rStepId)) {
        this.recoverRetry(agentId, proj, rStepId);
      }
    }
  }

  protected onItem(agentId: string, turnId: string, item: ConversationItem): void {
    const stored = this.deps.store.applyItem(agentId, turnId, item);
    if (!stored) return;
    const proj = this.projection(agentId);
    const state = this.deps.store.stateOf(agentId);
    this.projectItem(agentId, proj, state, stored, item);
  }

  protected onItemUpdated(
    agentId: string,
    turnId: string,
    itemId: string,
    set: Partial<Omit<ConversationToolCallItem, 'type' | 'item_id'>>,
  ): void {
    const updated = this.deps.store.applyItemUpdated(agentId, turnId, itemId, set);
    const state = this.deps.store.stateOf(agentId);
    const stored = state?.turns.get(turnId);
    if (!updated || !stored) return;
    this.projectItem(agentId, this.projection(agentId), state, stored, updated);
  }

  protected onItemDelta(
    agentId: string,
    turnId: string,
    itemId: string,
    field: 'text' | 'input_text' | 'output',
    delta: string,
  ): void {
    if (!delta) return;
    const applied = this.deps.store.applyItemDelta(agentId, turnId, itemId, field, delta);
    const state = this.deps.store.stateOf(agentId);
    const stored = state?.turns.get(turnId);
    if (!applied || !stored) return;
    this.projectItem(agentId, this.projection(agentId), state, stored, applied.item);
  }

  protected onTurnsRemoved(agentId: string, turnIds: readonly string[]): void {
    const removed = this.deps.store.applyTurnsRemoved(agentId, turnIds);
    if (removed.length > 0) this.handleRemovedTurns(agentId, removed);
  }

  protected onNoticeFrame(agentId: string, frame: ConversationNoticeFrame): void {
    const proj = this.projection(agentId);
    if (agentId === MAIN_AGENT_ID && frame.code === 'compaction.cancelled') {
      proj.compactionActive = false;
      this.emit('compaction.cancelled', {});
      return;
    }
    if (agentId === MAIN_AGENT_ID && frame.code === 'compaction.blocked') {
      proj.compactionActive = false;
      this.emit('compaction.blocked', {});
      return;
    }
    const message = formatKapNoticeMessage(frame.title, frame.detail);
    this.handleNotice(agentId, frame.level, message, {
      ...(frame.code === undefined ? {} : { code: frame.code }),
      ...(frame.title ? { title: frame.title } : {}),
      ...(frame.detail ? { detail: frame.detail } : {}),
    });
  }

  // ---------------------------------------------------------------- `turns` 整页投影

  protected projectTurnFromPage(
    agentId: string,
    proj: AgentProjection,
    state: Readonly<KapConvAgentState> | undefined,
    stored: KapStoredTurn,
    wasSeeded: boolean,
  ): void {
    const turnId = stored.header.turn_id;
    const liveTurnOrReconnect = stored.header.status === 'running' || wasSeeded;
    runScanToolMetadata(this.projectorCtx, agentId, stored, liveTurnOrReconnect);

    if (stored.header.kind === 'system') {
      proj.compactionTurns.add(turnId);
      for (const itemId of stored.itemOrder) {
        const item = stored.items.get(itemId);
        if (!item) continue;
        if (!wasSeeded) {
          if (item.type === 'system' && item.kind === 'compaction' && item.status === 'ended') {
            proj.compactionCompletedIds.add(item.item_id);
          }
        } else {
          runProjectSystemItem(this.projectorCtx, agentId, proj, item);
        }
      }
      return;
    }

    if (!wasSeeded) {
      this.seedColdTurn(agentId, proj, stored);
      return;
    }

    const tracked = proj.startedTurns.has(turnId) || proj.skeleton?.wireTurnId === turnId;
    if (stored.header.status === 'ended' && !tracked) {
      this.seedColdTurn(agentId, proj, stored);
      return;
    }
    if (!tracked && stored.header.status === 'running') this.beginTurnStored(agentId, stored);
    this.projectTurnSteps(agentId, proj, stored);
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (item) this.projectItem(agentId, proj, state, stored, item);
    }
    if (stored.header.status === 'ended') this.endTurnStored(agentId, stored);
  }

  private seedColdTurn(agentId: string, proj: AgentProjection, stored: KapStoredTurn): void {
    const turnId = stored.header.turn_id;
    const startedAt = isoMs(stored.header.started_at);
    const endedAt = isoMs(stored.header.ended_at);
    if (stored.header.status === 'ended') {
      const alreadyEnded = proj.endedTurns.has(turnId);
      proj.endedTurns.add(turnId);
      runSeedTurnItemsSilent(proj, stored);
      // 本会话期间刚结束的短子代理：WS 订阅首帧即 ended 时仍须补记 token 用量。
      const liveChildAfterAttach =
        agentId !== MAIN_AGENT_ID &&
        ((endedAt !== undefined && endedAt >= this.deps.attachedAt()) ||
          (startedAt !== undefined && startedAt >= this.deps.attachedAt()));
      if (liveChildAfterAttach) this.projectTurnSteps(agentId, proj, stored);
      else runSeedTurnStepsSilent(proj, stored);
      const hasFailure = Boolean(
        stored.header.error || stored.header.end_reason === 'filtered' || stored.header.end_reason === 'blocked',
      );
      const postAttachLive =
        endedAt !== undefined
          ? endedAt >= this.deps.attachedAt()
          : startedAt !== undefined && startedAt >= this.deps.attachedAt();
      if (agentId === MAIN_AGENT_ID && !alreadyEnded && hasFailure && postAttachLive) {
        const localTurn = this.deps.bindTranscriptTurn(
          agentId,
          turnId,
          stored.openerPromptIds[0],
          stored.header.ordinal,
        );
        this.emitMainTurnTerminal(
          agentId,
          turnId,
          stored.header,
          localTurn,
          mapTurnOutcomeToReason(stored.header.outcome),
        );
      }
      for (const pid of collectTurnPromptIds(stored)) {
        this.emitPromptTerminal(agentId, pid, mapTurnOutcomeToReason(stored.header.outcome), 'turn');
      }
      return;
    }
    // cold running turn：若早于 attachedAt 或尚无助手输出，先悬停 skeleton，待首个 live 帧触发 turn.started。
    const hasAssistantWork =
      stored.itemOrder.some((id) => stored.items.get(id)?.type !== 'user_message') ||
      stored.header.steps.length > 0;
    const beforeAttach = startedAt !== undefined && startedAt < this.deps.attachedAt();
    if (beforeAttach || !hasAssistantWork || agentId !== MAIN_AGENT_ID) {
      if (!proj.startedTurns.has(turnId) && !proj.skeleton) {
        proj.skeleton = {
          wireTurnId: turnId,
          localTurn: this.deps.bindTranscriptTurn(
            agentId,
            turnId,
            stored.openerPromptIds[0],
            stored.header.ordinal,
          ),
          ...(stored.openerPromptIds[0] === undefined ? {} : { promptId: stored.openerPromptIds[0] }),
          originKind: beforeAttach ? 'background' : 'user',
        };
      }
      runSeedTurnItemsSilent(proj, stored);
      const liveChild =
        agentId !== MAIN_AGENT_ID && (startedAt === undefined || startedAt >= this.deps.attachedAt());
      if (liveChild) this.projectTurnSteps(agentId, proj, stored);
      else runSeedTurnStepsSilent(proj, stored);
      return;
    }
    this.beginTurnStored(agentId, stored);
    this.projectTurnSteps(agentId, proj, stored);
    const state = this.deps.store.stateOf(agentId);
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (item) this.projectItem(agentId, proj, state, stored, item);
    }
  }

  // ---------------------------------------------------------------- 回合 / step / item 投影

  protected beginTurnStored(agentId: string, stored: KapStoredTurn): void {
    const header = stored.header;
    const wireTurnId = header.turn_id;
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(wireTurnId);
      return;
    }
    if (header.status !== 'running') return;
    const proj = this.projection(agentId);
    const promptId = stored.openerPromptIds[0];
    const started = proj.startedTurns.get(wireTurnId);
    if (started) {
      if (!started.promptId && promptId) {
        started.promptId = promptId;
        this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId, header.ordinal);
      }
      return;
    }
    if (proj.skeleton?.wireTurnId === wireTurnId) return;
    const startedAt = isoMs(header.started_at);
    if (startedAt !== undefined && startedAt < this.deps.attachedAt() && !proj.skeleton) {
      proj.skeleton = {
        wireTurnId,
        localTurn: this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId, header.ordinal),
        ...(promptId === undefined ? {} : { promptId }),
        originKind: 'background',
      };
      return;
    }
    this.ensureStarted(agentId, wireTurnId, promptId, 'user');
  }

  private emitMainTurnTerminal(
    agentId: string,
    wireTurnId: string,
    header: ConversationTurnHeader,
    localTurn: number,
    reason: string,
  ): void {
    const endedAtMs = isoMs(header.ended_at);
    const startedAtMs = isoMs(header.started_at);
    const durationMs =
      numOf(header.duration_ms) ??
      (endedAtMs !== undefined && startedAtMs !== undefined
        ? Math.max(0, endedAtMs - startedAtMs)
        : undefined);
    // 先于 turn.ended 发 error：turn.ended 会同步退休 turnId 并触发 retry/XAgent 结算，
    // 若后发则同回合 error 会被 TurnOrdering 按 retired-turn 静默丢弃且结算端拿不到报错。
    if (header.error || header.end_reason === 'filtered' || header.end_reason === 'blocked') {
      this.emitTurnError(agentId, wireTurnId, header, localTurn);
    }
    const quotaExhausted = Boolean(
      header.error &&
        mapKapNotice({
          ...(header.error.code ? { code: header.error.code } : {}),
          ...(header.error.name ? { name: header.error.name } : {}),
          ...(header.error.retryable === undefined ? {} : { retryable: header.error.retryable }),
        }).quotaExhausted,
    );
    this.emit('turn.ended', {
      agentId,
      turnId: this.ordinal(agentId, wireTurnId),
      localTurn,
      reason,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(header.error?.message === undefined ? {} : { error: header.error.message }),
      ...(quotaExhausted ? { quotaExhausted: true } : {}),
    });
  }

  protected endTurnStored(agentId: string, stored: KapStoredTurn): void {
    const header = stored.header;
    const wireTurnId = header.turn_id;
    if (header.kind === 'system' || header.status !== 'ended') return;
    const proj = this.projection(agentId);
    if (proj.endedTurns.has(wireTurnId)) return;
    const started = proj.startedTurns.get(wireTurnId);
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const reason = mapTurnOutcomeToReason(header.outcome);
    if (agentId === MAIN_AGENT_ID) {
      if (reason === 'completed') this.recoverRetries(agentId, wireTurnId);
      else if (reason === 'cancelled') this.cancelRetries(agentId, wireTurnId);
      else this.exhaustRetries(agentId, wireTurnId);
      const hasFailure = Boolean(header.error || header.end_reason === 'filtered' || header.end_reason === 'blocked');
      const startedAtMs = isoMs(header.started_at);
      const endedAtMs = isoMs(header.ended_at);
      const isLiveUnstarted =
        !started &&
        (skeleton?.originKind === 'user' ||
          (hasFailure &&
            (skeleton
              ? endedAtMs === undefined || endedAtMs >= this.deps.attachedAt()
              : startedAtMs === undefined || startedAtMs >= this.deps.attachedAt())));
      if (started || isLiveUnstarted) {
        const localTurn =
          started?.localTurn ??
          skeleton?.localTurn ??
          this.deps.bindTranscriptTurn(agentId, wireTurnId, stored.openerPromptIds[0], header.ordinal);
        this.emitMainTurnTerminal(agentId, wireTurnId, header, localTurn, reason);
      }
      for (const pid of collectTurnPromptIds(stored)) {
        this.emitPromptTerminal(agentId, pid, reason, 'turn');
      }
    }
    proj.endedTurns.add(wireTurnId);
    proj.startedTurns.delete(wireTurnId);
    if (skeleton) proj.skeleton = undefined;
  }

  protected ensureStarted(
    agentId: string,
    wireTurnId: string,
    promptId?: string,
    originKind = 'user',
  ): number {
    const proj = this.projection(agentId);
    const existing = proj.startedTurns.get(wireTurnId);
    if (existing) return existing.localTurn;
    const stored = this.deps.store.stateOf(agentId)?.turns.get(wireTurnId);
    const header = stored?.header;
    const turnOrdinal = header?.ordinal;
    const resolvedPromptId = promptId ?? stored?.openerPromptIds[0];
    if (header?.kind === 'system') {
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    }
    if (header && header.status === 'ended') {
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    }
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const localTurn = skeleton
      ? skeleton.localTurn
      : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    if (agentId === MAIN_AGENT_ID) {
      // Clear per-turn error dedup cache when a new live main turn enters startedTurns;
      // same-turn duplicates remain guarded by proj.turnErrors.
      proj.recentErrors.clear();
    }
    proj.startedTurns.set(wireTurnId, {
      localTurn,
      promptId: resolvedPromptId ?? skeleton?.promptId,
      originKind,
      startedAt: this.now(),
    });
    if (skeleton) proj.skeleton = undefined;
    if (agentId === MAIN_AGENT_ID) {
      this.emit('turn.started', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn,
        ...(resolvedPromptId ? { promptId: resolvedPromptId } : {}),
      });
    }
    return localTurn;
  }

  protected projectTurnSteps(agentId: string, proj: AgentProjection, stored: KapStoredTurn): void {
    for (const step of stored.header.steps) {
      this.emitStepUsage(agentId, proj, stored.header.turn_id, step);
    }
  }

  protected emitStepUsage(
    agentId: string,
    proj: AgentProjection,
    turnId: string,
    step: ConversationStepSummary,
  ): void {
    runEmitStepUsage(this.projectorCtx, agentId, proj, turnId, step);
  }

  protected projectItem(
    agentId: string,
    proj: AgentProjection,
    state: Readonly<KapConvAgentState> | undefined,
    stored: KapStoredTurn,
    item: ConversationItem,
  ): void {
    runProjectItem(this.projectorCtx, agentId, proj, state, stored, item);
  }

  protected emitGoalIfChanged(proj: AgentProjection, goal: GoalInfo | null): void {
    runEmitGoalIfChanged(this.projectorCtx, proj, goal);
  }

  // -------------------------------------------------------------- 位置/辅助

  protected noteSubagentModel(agentId: string, model: string | undefined): void {
    runNoteSubagentModel(this.projectorCtx, agentId, model);
  }

  protected isReplayTurn(
    agentId: string,
    state: Readonly<KapConvAgentState> | undefined,
    wireTurnId: string,
  ): boolean {
    if (!state) return false;
    const turn = state.turns.get(wireTurnId);
    if (!turn || turn.header.status !== 'ended') return false;
    const proj = this.projection(agentId);
    return !proj.startedTurns.has(wireTurnId);
  }

  protected latestTurnWire(state: Readonly<KapConvAgentState> | undefined, proj: AgentProjection): string {
    let latest = proj.skeleton?.wireTurnId ?? '';
    for (const [wireTurnId, started] of proj.startedTurns) {
      if (started.localTurn >= (proj.startedTurns.get(latest)?.localTurn ?? -1)) latest = wireTurnId;
    }
    if (!latest && state) {
      for (const entry of state.turns.values()) {
        if (entry.header.status === 'running') return entry.header.turn_id;
        latest = entry.header.turn_id;
      }
    }
    return latest;
  }

  public ordinal(agentId: string, wireTurnId: string): number {
    const fromStore = this.deps.store.turnOrdinal(agentId, wireTurnId);
    if (fromStore !== undefined && Number.isFinite(fromStore)) return fromStore;
    const first = !this.nonstandardTurnIds.has(wireTurnId);
    if (first) this.nonstandardTurnIds.add(wireTurnId);
    return engineTurnOrdinal(
      wireTurnId,
      first ? (kind, summary) => this.audit(kind, { agentId, ...summary }) : undefined,
    );
  }

  protected hasLiveTurn(agentId: string): boolean {
    const proj = this.projection(agentId);
    return proj.startedTurns.size > 0 || proj.skeleton !== undefined;
  }

  protected toolArgs(item: ConversationToolCallItem): { args?: unknown; description?: string } {
    return extractKapToolArgs(item);
  }

  protected requestResync(agentId: string, reason: 'turns-failed' | 'resync'): void {
    if (this.resyncStopped.has(agentId)) return;
    const now = this.now();
    const last = this.resyncAt.get(agentId);
    if (last !== undefined && now - last < RESYNC_THROTTLE_MS) return;
    const attempts = (this.resyncAttempts.get(agentId) ?? 0) + 1;
    if (attempts > RESYNC_MAX_ATTEMPTS) {
      this.resyncStopped.add(agentId);
      this.audit('transcript-resync-exhausted', { agentId, count: attempts });
      this.deps.notice(
        this.l(
          '转录同步连续失败，已停止自动重试（重连后恢复）',
          'Transcript catch-up failed twice; automatic resync stopped until reconnect',
        ),
      );
      return;
    }
    this.resyncAttempts.set(agentId, attempts);
    this.resyncAt.set(agentId, now);
    this.audit('transcript-resync', { agentId, count: attempts });
    this.deps.requestResync(agentId, reason);
  }

  protected hasSpawnedWithoutRef(agentId: string): boolean {
    for (const proj of this.agents.values()) {
      for (const task of proj.tasks.values()) {
        if (task.agentId === agentId && task.spawnedWithoutRef) return true;
      }
    }
    return false;
  }

  protected subagentView(agentId: string): SubagentViewState {
    let view = this.subagents.get(agentId);
    if (!view) {
      view = {
        spawned: false,
        terminal: false,
        historyLoading: false,
        buffer: [],
        bufferBytes: 0,
        overflowAudited: false,
      };
      this.subagents.set(agentId, view);
    }
    return view;
  }

  protected projection(agentId: string): AgentProjection {
    let proj = this.agents.get(agentId);
    if (!proj) {
      const retryKernel = new RetryKernelController(
        this.deps.retryProfile ?? DEFAULT_KIMI_RETRY_PROFILE,
        (frame) => this.handleRetryKernelFrame(frame),
        { clock: { now: () => this.now() } },
      );
      proj = newProjection(retryKernel);
      this.agents.set(agentId, proj);
    }
    return proj;
  }

  protected abstract handleRetryKernelFrame(frame: CanonicalFrame): void;

  protected sessionMatches(sessionId: string | undefined): boolean {
    return sessionId !== undefined && sessionId === this.deps.sessionId();
  }

  protected emit(type: string, payload: Record<string, unknown>): void {
    if (this.disposed) return;
    this.deps.emit(type, payload);
  }

  protected audit(kind: string, summary: KapAuditSummary): void {
    this.deps.audit(kind, summary);
  }

  protected l(zh: string, en: string): string {
    return this.deps.l ? this.deps.l(zh, en) : zh;
  }

  protected now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}
