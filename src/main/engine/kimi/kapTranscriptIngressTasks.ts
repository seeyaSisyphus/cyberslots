
/**
 * kapTranscriptIngressTasks —— task/subagent/background/marker/seed 投影。
 * 全部状态仍由 KapTranscriptIngressBase 单份持有，本类只做方法分组。
 */
import type { EngineEvent } from '@shared/types';

import { syntheticCardId } from '../toolCard';

import { asRecord, KAP_ERROR_META, mapKapNotice } from './kapCommon';
import {
  BUFFER_MAX_BYTES,
  BUFFER_MAX_ENTRIES,
  DEFAULT_TERMINAL_EVENT,
  IDLE_SETTLE_GRACE_MS,
  idOf,
  KapTranscriptIngressBase,
  KNOWN_MARKERS,
  lastLine,
  MAIN_AGENT_ID,
  mergeGoal,
  normalizeStepUsage,
  numOf,
  safeJsonKey,
  strOf,
  SUBAGENT_SPAWN_GRACE_MS,
  TERMINAL_TASK_STATES,
  type AgentProjection,
  type Json,
  type KapAgentState,
  type KapSubagentTerminalExtra,
  type ParentRef,
  type RetryChain,
  type RetryScheduleInput,
  type SubagentViewState,
  type TranscriptInteraction,
  type TranscriptMarker,
  type TranscriptMeta,
  type TranscriptPrompt,
  type TranscriptRetry,
  type TranscriptSnapshot,
  type TranscriptTask,
  type TranscriptTodo,
  type TranscriptTurn,
} from './kapTranscriptIngressBase';

/** 内部 `turn.retry` → 既有 `turn.retry.*` EngineEvent（唯一物化点，spec §7.3）。 */
export function buildKapInternalEvent(
  type: 'turn.retry' | 'permission.resolved',
  p: Record<string, unknown>,
): EngineEvent | undefined {
  if (type === 'permission.resolved') {
    const requestId = idOf(p.requestId);
    if (!requestId) return undefined;
    const optionId =
      typeof p.optionId === 'string'
        ? p.optionId
        : Array.isArray(p.optionId)
          ? p.optionId.filter((v): v is string => typeof v === 'string')
          : undefined;
    const note = strOf(p.note);
    return {
      type: 'permission.resolved',
      requestId,
      ...(optionId === undefined ? {} : { optionId }),
      ...(note === undefined ? {} : { note }),
    };
  }
  const phase = strOf(p.phase);
  const turnId = numOf(p.turnId);
  const retryId = idOf(p.retryId);
  if (!retryId || turnId === undefined) return undefined;
  const attempt = Math.max(1, numOf(p.attempt) ?? 1);
  const maxAttempts = numOf(p.maxAttempts);
  const message = strOf(p.message);
  const source =
    p.source === 'client' || p.source === 'provider' || p.source === 'engine' ? p.source : undefined;
  switch (phase) {
    case 'scheduled':
      return {
        type: 'turn.retry.scheduled',
        turnId,
        retryId,
        attempt,
        maxAttempts: maxAttempts ?? attempt,
        delayMs: Math.max(0, numOf(p.delayMs) ?? 0),
        nextAt: numOf(p.nextAt) ?? 0,
        message: message ?? '',
      };
    case 'started':
      return {
        type: 'turn.retry.started',
        turnId,
        retryId,
        attempt,
        ...(maxAttempts === undefined ? {} : { maxAttempts }),
        ...(message === undefined ? {} : { message }),
        ...(source === undefined ? {} : { source }),
      };
    case 'recovered':
      return {
        type: 'turn.retry.recovered',
        turnId,
        retryId,
        ...(numOf(p.attempt) === undefined ? {} : { attempts: attempt }),
        ...(source === undefined ? {} : { source }),
      };
    case 'exhausted':
      return {
        type: 'turn.retry.exhausted',
        turnId,
        retryId,
        attempts: Math.max(1, numOf(p.attempt) ?? maxAttempts ?? 1),
        ...(message === undefined ? {} : { message }),
        ...(source === undefined ? {} : { source }),
      };
    case 'cancelled':
      // 回合被中止 / 消失时的撤销（不是「重试成功」，不得复用 recovered 语义 ——
      // 错误卡会因此打出「（已自动恢复）」，把一次被中断的重试说成自愈）。
      return { type: 'turn.retry.cancelled', turnId, retryId };
    default:
      return undefined;
  }
}

export class KapTranscriptIngressTasks extends KapTranscriptIngressBase {

  public markSubagentHistory(agentId: string, state: 'loading' | 'ready'): void {
    if (this.disposed || agentId === MAIN_AGENT_ID) return;
    const view = this.subagentView(agentId);
    if (state === 'loading') {
      view.historyLoading = true;
      return;
    }
    view.historyLoading = false;
    if (view.terminal) {
      view.buffer = [];
      view.bufferBytes = 0;
      return;
    }
    if (view.spawned) this.flushBuffer(agentId);
  }

  protected override seed(agentId: string, snapshot: TranscriptSnapshot): void {
    const state = this.deps.store.stateOf(agentId);
    if (!state) return;
    const proj = this.projection(agentId);
    const meta = snapshot.meta ?? state.meta;
    this.projectMeta(agentId, state);
    this.seedTodos(agentId, state, snapshot.todos ?? []);
    this.seedInteractions(agentId, snapshot.interactions ?? []);
    this.seedTasks(agentId, state);
    this.seedPrompts(agentId, state, meta);
    this.armColdSkeleton(agentId, state, meta);
    const activity = state.activity ?? meta.activity;
    const hasNonUserLive = [...proj.startedTurns.values()].some((turn) => turn.originKind !== 'user');
    if (activity === 'idle' && (hasNonUserLive || proj.skeleton || proj.resetSettles.size > 0 || proj.resetCompactionDue !== undefined)) {
      proj.idleGraceAt = this.now() + IDLE_SETTLE_GRACE_MS;
    }
  }

  protected override processMarker(agentId: string, marker: TranscriptMarker): void {
    const proj = this.projection(agentId);
    if (proj.markerSeen.has(marker.markerId)) return;
    proj.markerSeen.add(marker.markerId);
    const payload = asRecord(marker.payload) ?? {};
    switch (marker.marker) {
      case 'compaction':
        this.processCompaction(agentId, payload);
        return;
      case 'notice': {
        const event = asRecord(payload.event);
        const level = strOf(payload.level) ?? 'info';
        const message = strOf(payload.message) ?? strOf(event?.message) ?? '';
        this.handleNotice(
          agentId,
          level === 'error' || level === 'warning' || level === 'info' ? level : 'info',
          message,
          event,
        );
        return;
      }
      case 'goal':
        this.processGoalMarker(agentId, payload);
        return;
      case 'plan.revision':
        return;
      default:
        if (!KNOWN_MARKERS.has(marker.marker) && !this.unknownMarkerKinds.has(marker.marker)) {
          if (this.unknownMarkerKinds.size < 64) this.unknownMarkerKinds.add(marker.marker);
          this.audit('unknown-marker', { kind: marker.marker });
        }
    }
  }

  protected processCompaction(agentId: string, payload: Json): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const phase = strOf(payload.phase);
    const proj = this.projection(agentId);
    if (phase === 'started') {
      if (!this.hasLiveTurn(agentId)) {
        proj.compactionActive = true;
        this.emit('compaction.started', {});
      }
      return;
    }
    proj.compactionActive = false;
    if (phase === 'completed') {
      const result = asRecord(payload.result);
      this.emit('compaction.completed', {
        result: {
          tokensBefore: numOf(result?.tokensBefore) ?? 0,
          tokensAfter: numOf(result?.tokensAfter) ?? 0,
        },
      });
      return;
    }
    if (phase === 'blocked') this.emit('compaction.blocked', {});
    else if (phase === 'cancelled') this.emit('compaction.cancelled', {});
  }

  protected processGoalMarker(agentId: string, payload: Json): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    const snapshot = asRecord(payload.snapshot) ?? payload;
    if (payload.snapshot === null) {
      proj.goal = null;
      this.emitGoalIfChanged(agentId, proj, null);
      return;
    }
    const budget = asRecord(snapshot.budget);
    const merged = mergeGoal(proj.goal ?? null, {
      objective: strOf(snapshot.objective),
      status: strOf(snapshot.status),
      budgetUsed: numOf(snapshot.tokensUsed),
      budgetLimit: numOf(budget?.tokenBudget),
    });
    if (merged) {
      const wallClockMs = numOf(snapshot.wallClockMs);
      if (wallClockMs !== undefined) merged.timeUsedSeconds = Math.max(0, Math.round(wallClockMs / 1000));
    }
    proj.goal = merged;
    this.emitGoalIfChanged(agentId, proj, merged);
  }

  protected override processPrompt(agentId: string, prompt: TranscriptPrompt): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const status = strOf(prompt.status);
    if (status !== 'completed' && status !== 'failed' && status !== 'aborted' && status !== 'cancelled') {
      return;
    }
    this.emitPromptTerminal(agentId, prompt.promptId, status, 'prompt');
  }

  protected override emitPromptTerminal(
    agentId: string,
    promptId: string,
    status: string,
    source: 'prompt' | 'turn',
  ): void {
    if (agentId !== MAIN_AGENT_ID || !promptId) return;
    const proj = this.projection(agentId);
    if (proj.promptTerminal.has(promptId)) return;
    proj.promptTerminal.add(promptId);
    if (source === 'prompt' && (status === 'aborted' || status === 'cancelled')) {
      this.emit('prompt.aborted', { promptId });
      return;
    }
    this.emit('prompt.completed', {
      promptId,
      reason: status === 'cancelled' ? 'cancelled' : status,
    });
  }

  protected override processTodo(
    agentId: string,
    state: Readonly<KapAgentState>,
    todo: TranscriptTodo,
  ): void {
    const todoRaw = asRecord(todo) ?? {};
    const raw = Array.isArray(todo.items)
      ? todo.items
      : Array.isArray(todoRaw.todos)
        ? (todoRaw.todos as Array<Record<string, unknown>>)
        : (todoRaw.entries as Array<Record<string, unknown>> | undefined);
    const items = Array.isArray(raw) ? raw : [];
    const entries = items.map((item) => {
      const record = asRecord(item) ?? {};
      const status = strOf(record.status) ?? 'pending';
      return {
        content: strOf(record.title) ?? strOf(record.content) ?? '',
        status: status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
      };
    });
    const key = safeJsonKey(entries);
    const proj = this.projection(agentId);
    if (key === proj.todoKey) return;
    proj.todoKey = key;
    const activeTurn = this.latestTurnWire(state, proj);
    if (proj.todoCardTurn !== activeTurn) {
      proj.todoCardTurn = activeTurn;
      proj.todoCardId = syntheticCardId('kap-todo');
    }
    const toolCallId = proj.todoCardId ?? syntheticCardId('kap-todo');
    proj.todoCardId = toolCallId;
    this.route(agentId, 'tool.call.started', {
      agentId,
      turnId: activeTurn ? this.ordinal(agentId, activeTurn) : 0,
      toolCallId,
      name: 'TodoList',
      args: {
        todos: entries.map((entry) => ({
          title: entry.content,
          status: entry.status === 'completed' ? 'done' : entry.status,
        })),
      },
    });
  }

  protected override processInteraction(agentId: string, interaction: TranscriptInteraction): void {
    const id = idOf(interaction.interactionId) ?? idOf(asRecord(interaction)?.id);
    if (!id) return;
    const proj = this.projection(agentId);
    const state = strOf(interaction.state) ?? strOf(interaction.status) ?? 'pending';
    proj.interactions.set(id, state);
    if (state === 'pending') return;
    this.resolveInteractionOnce(agentId, id);
  }

  protected resolveInteractionOnce(agentId: string, interactionId: string): void {
    const proj = this.projection(agentId);
    if (proj.resolvedInteractions.has(interactionId)) return;
    proj.resolvedInteractions.add(interactionId);
    this.deps.resolveInteraction(interactionId);
  }

  protected override processTask(
    agentId: string,
    state: Readonly<KapAgentState>,
    task: TranscriptTask,
  ): void {
    const taskId = idOf(task.taskId);
    if (!taskId) return;
    const proj = this.projection(agentId);
    const prev = proj.tasks.get(taskId);
    const terminal = TERMINAL_TASK_STATES.has(task.state);
    if (prev && TERMINAL_TASK_STATES.has(prev.state) && !terminal) return;
    const taskAgentId = idOf(task.agentId) ?? taskId;
    if (task.kind === 'subagent' && idOf(task.agentId) === undefined) {
      this.audit('subagent-agentid-missing', { id: taskId });
    }
    const detached =
      task.detached === undefined ? task.kind !== 'shell' : task.detached === true;
    const ref = proj.parentRefs.get(taskAgentId);
    const title = strOf(task.description) ?? taskId;
    if (task.kind === 'subagent') this.noteSubagentModel(taskAgentId, task.model);
    this.projectTaskOutputTail(agentId, state, task);
    if (!terminal) {
      if (task.stateReason && prev?.stateReason !== task.stateReason && prev?.spawned) {
        this.route(taskAgentId, 'subagent.suspended', {
          subagentId: taskAgentId,
          reason: task.stateReason,
        });
      }
      if (task.kind === 'subagent' && !this.subagentView(taskAgentId).spawned && !prev?.spawned) {
        if (ref) this.spawnSubagent(agentId, task, ref);
        else if (!proj.pendingSpawns.has(taskId)) {
          proj.pendingSpawns.set(taskId, {
            taskId,
            agentId: taskAgentId,
            dueAt: this.now() + SUBAGENT_SPAWN_GRACE_MS,
          });
        }
      }
      const wasRegistered = proj.tasks.get(taskId)?.registered === true;
      if (detached && !wasRegistered) {
        this.emitBackgroundStarted(agentId, task, taskAgentId, detached, ref);
      }
      proj.tasks.set(taskId, {
        state: task.state,
        stateReason: task.stateReason,
        spawned: this.subagentView(taskAgentId).spawned || (prev?.spawned ?? false),
        spawnedWithoutRef: prev?.spawnedWithoutRef ?? (this.subagentView(taskAgentId).spawned && !ref),
        registered: detached || wasRegistered,
        title,
        detached,
        kind: task.kind,
        agentId: taskAgentId,
      });
      return;
    }
    if (task.kind === 'subagent' && this.subagentView(taskAgentId).spawned) {
      this.emitSubagentTerminal(agentId, taskId, taskAgentId, task.state, {
        title,
        detached,
        kind: task.kind,
        resultSummary: task.resultSummary,
        error: task.error,
        usage: task.usage,
        model: task.model,
      });
    }
    const registered = proj.tasks.get(taskId)?.registered === true;
    if (detached && registered) {
      this.emitBackgroundTerminated(agentId, task, taskAgentId, detached, ref, title);
    }
    proj.pendingSpawns.delete(taskId);
    proj.tasks.set(taskId, {
      state: task.state,
      stateReason: task.stateReason,
      spawned: this.subagentView(taskAgentId).spawned || (prev?.spawned ?? false),
      spawnedWithoutRef: prev?.spawnedWithoutRef ?? false,
      registered: false,
      title,
      detached,
      kind: task.kind,
      agentId: taskAgentId,
    });
  }

  protected projectTaskOutputTail(
    agentId: string,
    state: Readonly<KapAgentState>,
    task: TranscriptTask,
  ): void {
    const tail = task.outputTail;
    if (!tail) return;
    for (const frameState of state.frames.values()) {
      const frame = frameState.frame;
      if (frame.kind !== 'tool' || frame.taskId !== task.taskId) continue;
      const toolCallId = idOf(frame.toolCallId);
      if (!toolCallId) continue;
      const line = lastLine(tail);
      const proj = this.projection(agentId);
      if (!line || proj.toolProgress.get(toolCallId) === line) continue;
      proj.toolProgress.set(toolCallId, line);
      const stepId = this.resolveStepId(state, frame.frameId);
      const wireTurnId = stepId ? this.resolveTurnId(state, stepId) : undefined;
      if (wireTurnId && this.isReplayTurn(agentId, state, wireTurnId)) return;
      this.route(agentId, 'tool.progress', {
        agentId,
        turnId: wireTurnId ? this.ordinal(agentId, wireTurnId) : 0,
        toolCallId,
        update: { text: line },
      });
      return;
    }
  }

  protected spawnSubagent(
    agentId: string,
    task: TranscriptTask,
    ref: ParentRef | undefined,
  ): void {
    const taskId = idOf(task.taskId);
    const taskAgentId = idOf(task.agentId) ?? taskId;
    if (!taskAgentId) return;
    const proj = this.projection(agentId);
    const detached =
      task.detached === undefined ? task.kind !== 'shell' : task.detached === true;
    proj.pendingSpawns.delete(taskId ?? '');
    const view = this.subagentView(taskAgentId);
    if (view.spawned) return;
    view.spawned = true;
    view.terminal = false;
    this.markSubagentHistory(taskAgentId, 'loading');
    this.emit('subagent.spawned', {
      subagentId: taskAgentId,
      ...(ref?.displayName === undefined ? {} : { subagentName: ref.displayName }),
      ...(task.description === undefined ? {} : { description: task.description }),
      ...(view.model === undefined && task.model === undefined ? {} : { model: task.model ?? view.model }),
      ...(ref === undefined ? {} : { parentToolCallId: ref.parentToolCallId }),
      ...(ref?.role === 'member' ? { swarmIndex: ref.order } : {}),
      ...(ref === undefined ? {} : { swarmRole: ref.role, parentFrameAgentId: ref.parentAgentId }),
      runInBackground: detached,
      v2: true,
    });
    this.route(taskAgentId, 'subagent.started', { subagentId: taskAgentId });
    proj.tasks.set(taskId ?? taskAgentId, {
      state: task.state,
      stateReason: task.stateReason,
      spawned: true,
      spawnedWithoutRef: ref === undefined,
      registered: false,
      title: strOf(task.description) ?? taskId ?? taskAgentId,
      detached,
      kind: task.kind,
      agentId: taskAgentId,
    });
    if (ref === undefined) this.audit('subagent-spawn-no-ref', { agentId: taskAgentId });
  }

  protected emitBackgroundStarted(
    agentId: string,
    task: TranscriptTask,
    taskAgentId: string,
    detached: boolean,
    ref: ParentRef | undefined,
  ): void {
    const proj = this.projection(agentId);
    proj.registered.add(task.taskId);
    this.emit('background.task.started', {
      info: this.backgroundInfo(task, taskAgentId, detached, ref),
    });
  }

  protected backgroundInfo(
    task: TranscriptTask,
    taskAgentId: string,
    detached: boolean,
    ref: ParentRef | undefined,
  ): Json {
    return {
      taskId: task.taskId,
      kind: task.kind === 'subagent' ? 'agent' : task.kind,
      agentId: taskAgentId,
      description: strOf(task.description) ?? task.taskId,
      detached,
      ...(ref?.displayName === undefined ? {} : { subagentType: ref.displayName }),
      ...(ref?.parentToolCallId === undefined ? {} : { parentToolCallId: ref.parentToolCallId }),
      ...(task.state === 'running' ? { status: 'running' } : { status: task.state }),
      ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
    };
  }

  protected emitBackgroundTerminated(
    agentId: string,
    task: TranscriptTask,
    taskAgentId: string,
    detached: boolean,
    ref: ParentRef | undefined,
    title: string,
  ): void {
    const proj = this.projection(agentId);
    proj.registered.delete(task.taskId);
    this.emit('background.task.terminated', {
      info: {
        ...this.backgroundInfo(task, taskAgentId, detached, ref),
        description: title,
        status: task.state,
      },
    });
  }

  protected override emitSubagentTerminal(
    agentId: string,
    taskId: string,
    taskAgentId: string,
    state: TranscriptTask['state'],
    extra: KapSubagentTerminalExtra,
  ): void {
    const view = this.subagentView(taskAgentId);
    if (view.terminal) return;
    view.terminal = true;
    const type = this.deps.policy?.mapTaskTerminal(state) ?? DEFAULT_TERMINAL_EVENT[state];
    if (type) {
      const usage = normalizeStepUsage(extra.usage);
      // 终态必须立即到达（收卡/清流），不得滞留在历史补种缓冲里。
      this.emit(type, {
        subagentId: taskAgentId,
        ...(type === 'subagent.completed' && extra.resultSummary !== undefined
          ? { resultSummary: extra.resultSummary }
          : {}),
        ...(type === 'subagent.failed'
          ? { error: extra.error ?? (state === 'lost' ? 'lost' : '') }
          : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(extra.model === undefined && view.model === undefined ? {} : { model: extra.model ?? view.model }),
        v2: true,
      });
    }
    view.buffer = [];
    view.bufferBytes = 0;
    this.projection(agentId).pendingSpawns.delete(taskId);
  }

  protected seedTasks(agentId: string, state: Readonly<KapAgentState>): void {
    const proj = this.projection(agentId);
    const snapshot = new Map<string, TranscriptTask>();
    for (const task of state.tasks.values()) {
      const taskId = idOf(task.taskId);
      if (taskId) snapshot.set(taskId, task);
    }
    for (const [taskId, task] of snapshot) {
      if (!TERMINAL_TASK_STATES.has(task.state)) {
        const taskAgentId = idOf(task.agentId) ?? taskId;
        const ref = proj.parentRefs.get(taskAgentId);
        if (task.kind === 'subagent' && !this.subagentView(taskAgentId).spawned) {
          if (ref) this.spawnSubagent(agentId, task, ref);
          else
            proj.pendingSpawns.set(taskId, {
              taskId,
              agentId: taskAgentId,
              dueAt: this.now() + SUBAGENT_SPAWN_GRACE_MS,
            });
        }
        const detached = task.detached === undefined ? task.kind !== 'shell' : task.detached === true;
        if (detached && !proj.tasks.get(taskId)?.registered) {
          this.emitBackgroundStarted(agentId, task, taskAgentId, detached, ref);
        }
        proj.tasks.set(taskId, {
          state: task.state,
          stateReason: task.stateReason,
          spawned: this.subagentView(taskAgentId).spawned,
          spawnedWithoutRef: this.subagentView(taskAgentId).spawned && !ref,
          registered: detached || proj.tasks.get(taskId)?.registered === true,
          title: strOf(task.description) ?? taskId,
          detached,
          kind: task.kind,
          agentId: taskAgentId,
        });
        continue;
      }
      const prev = proj.tasks.get(taskId);
      const taskAgentId = idOf(task.agentId) ?? taskId;
      if (
        task.kind === 'subagent' &&
        this.subagentView(taskAgentId).spawned &&
        !this.subagentView(taskAgentId).terminal
      ) {
        this.emitSubagentTerminal(agentId, taskId, taskAgentId, task.state, {
          title: strOf(task.description) ?? taskId,
          detached: task.detached === true,
          kind: task.kind,
          resultSummary: task.resultSummary,
          error: task.error,
          usage: task.usage,
          model: task.model,
        });
      }
      const detached = task.detached === undefined ? task.kind !== 'shell' : task.detached === true;
      if (detached && prev?.registered) {
        this.emitBackgroundTerminated(
          agentId,
          task,
          taskAgentId,
          detached,
          proj.parentRefs.get(taskAgentId),
          strOf(task.description) ?? taskId,
        );
      }
      proj.tasks.set(taskId, {
        state: task.state,
        stateReason: task.stateReason,
        spawned: this.subagentView(taskAgentId).spawned,
        spawnedWithoutRef: false,
        registered: false,
        title: strOf(task.description) ?? taskId,
        detached,
        kind: task.kind,
        agentId: taskAgentId,
      });
    }
    for (const [taskId, prev] of proj.tasks) {
      if (snapshot.has(taskId) || TERMINAL_TASK_STATES.has(prev.state)) continue;
      // 快照里已消失的 running task：无论有没有子代理视图，都必须在 2s 后收尾。
      proj.lostTasks.set(taskId, {
        agentId: prev.agentId,
        title: prev.title,
        detached: prev.detached,
        kind: prev.kind,
        dueAt: this.now() + IDLE_SETTLE_GRACE_MS,
      });
    }
  }

  protected seedTodos(
    agentId: string,
    state: Readonly<KapAgentState>,
    snapshotTodos: TranscriptTodo[],
  ): void {
    const proj = this.projection(agentId);
    if (snapshotTodos.length === 0) {
      // reset 快照的 todos 是权威集合：空集合要清空既有计划（最多一次）。
      if (proj.todoKey !== undefined && proj.todoKey !== '[]') {
        this.processTodo(agentId, state, { todoId: `snapshot-${agentId}`, items: [] });
      }
      return;
    }
    for (const todo of snapshotTodos) {
      const todoId = idOf(todo.todoId) ?? `snapshot-${agentId}`;
      this.processTodo(agentId, state, { ...todo, todoId });
    }
  }

  protected seedInteractions(agentId: string, snapshot: TranscriptInteraction[]): void {
    const proj = this.projection(agentId);
    const present = new Map<string, string>();
    const knownPending = [...proj.interactions.entries()].filter(([, state]) => state === 'pending');
    proj.interactions.clear();
    for (const interaction of snapshot) {
      const id = idOf(interaction.interactionId) ?? idOf(asRecord(interaction)?.id);
      if (!id) continue;
      const state = strOf(interaction.state) ?? strOf(interaction.status) ?? 'pending';
      present.set(id, state);
      proj.interactions.set(id, state);
      if (state !== 'pending') this.resolveInteractionOnce(agentId, id);
    }
    for (const [id] of knownPending) {
      if (!present.has(id)) this.resolveInteractionOnce(agentId, id);
    }
    // 宿主本地的 pending 卡（扁平 interaction 帧建立，不在 proj.interactions）也要做差集。
    this.deps.syncLocalInteractions?.(agentId, [...present.keys()]);
  }

  protected seedPrompts(
    agentId: string,
    state: Readonly<KapAgentState>,
    meta: TranscriptMeta,
  ): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const phase = asRecord(asRecord(meta.agent)?.phase) ?? asRecord(state.phase);
    const phaseTurn = idOf(phase?.turnId);
    const activeTurnIds = new Set<string>();
    for (const entry of state.turns.values()) {
      if (entry.header.state === 'running' || entry.header.state === 'queued') {
        activeTurnIds.add(entry.header.turnId);
      }
    }
    if (phaseTurn) activeTurnIds.add(phaseTurn.startsWith('t') ? phaseTurn : `t${phaseTurn}`);
    for (const prompt of state.prompts.values()) {
      const status = strOf(prompt.status);
      if (!status || !['completed', 'failed', 'aborted', 'cancelled'].includes(status)) continue;
      const turnId = idOf(asRecord(prompt)?.turnId);
      const matches = turnId !== undefined && activeTurnIds.has(turnId.startsWith('t') ? turnId : `t${turnId}`);
      if (!matches) continue;
      this.emitPromptTerminal(agentId, prompt.promptId, status, 'prompt');
    }
  }

  protected armColdSkeleton(
    agentId: string,
    state: Readonly<KapAgentState>,
    meta: TranscriptMeta,
  ): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    const phase = asRecord(asRecord(meta.agent)?.phase) ?? asRecord(state.phase);
    const kind = strOf(phase?.kind);
    const activity = state.activity ?? meta.activity;
    const running =
      activity === 'turn' ||
      kind === 'running' ||
      kind === 'tool_call' ||
      kind === 'retrying' ||
      kind === 'awaiting_approval';
    const turnId = idOf(phase?.turnId);
    if (!running || !turnId) return;
    const wireTurnId = turnId.startsWith('t') ? turnId : `t${turnId}`;
    if (proj.startedTurns.has(wireTurnId)) return;
    proj.skeleton = {
      wireTurnId,
      localTurn: this.deps.bindTranscriptTurn(agentId, wireTurnId),
      originKind: 'user',
    };
  }

  protected override settleIdleTurns(agentId: string): void {
    const proj = this.projection(agentId);
    for (const [wireTurnId, turn] of [...proj.startedTurns]) {
      if (turn.originKind === 'user') continue;
      proj.startedTurns.delete(wireTurnId);
      proj.endedTurns.add(wireTurnId);
      // 空闲差分收尾同属「回合消失」：不结清重试链，条目会停在 waiting 扣住队列。
      if (agentId === MAIN_AGENT_ID) this.cancelRetries(agentId, wireTurnId);
      this.emit('turn.ended', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn: turn.localTurn,
        reason: turn.originKind === 'compaction' ? 'cancelled' : 'background',
        ...(turn.originKind === 'compaction' ? { backgroundKind: 'compact' } : {}),
      });
    }
  }

  protected override handleRemoved(
    agentId: string,
    state: Readonly<KapAgentState>,
    beforeTurns: Set<string>,
  ): void {
    const proj = this.projection(agentId);
    const afterTurns = new Set(this.turnIds(state));
    for (const wireTurnId of beforeTurns) {
      if (afterTurns.has(wireTurnId)) continue;
      const started = proj.startedTurns.get(wireTurnId);
      if (!started) continue;
      proj.startedTurns.delete(wireTurnId);
      proj.endedTurns.add(wireTurnId);
      // 引擎侧回合被移除（归档/清理）也是「回合消失」，重试链一并撤销。
      if (agentId === MAIN_AGENT_ID) this.cancelRetries(agentId, wireTurnId);
      this.emit('turn.ended', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn: started.localTurn,
        reason: 'cancelled',
      });
    }
    for (const [id, interactionState] of proj.interactions) {
      if (interactionState === 'pending' && !state.interactions.has(id)) {
        this.resolveInteractionOnce(agentId, id);
      }
    }
  }

  // ------------------------------------------------------------ 子代理缓冲

  protected override route(agentId: string, type: string, payload: Record<string, unknown>): void {
    if (this.disposed) return;
    if (agentId === MAIN_AGENT_ID) {
      this.emit(type, payload);
      return;
    }
    const view = this.subagentView(agentId);
    if (view.terminal) return;
    if (view.spawned && !view.historyLoading) {
      this.emit(type, payload);
      return;
    }
    this.bufferEvent(agentId, view, type, payload);
  }

  protected bufferEvent(
    agentId: string,
    view: SubagentViewState,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    const bytes = safeJsonKey(payload).length;
    view.buffer.push({ type, payload, bytes });
    view.bufferBytes += bytes;
    while (
      view.buffer.length > BUFFER_MAX_ENTRIES ||
      (view.bufferBytes > BUFFER_MAX_BYTES && view.buffer.length > 1)
    ) {
      const dropped = view.buffer.shift();
      if (!dropped) break;
      view.bufferBytes -= dropped.bytes;
      if (!view.overflowAudited) {
        view.overflowAudited = true;
        this.audit('subagent-history-buffer-overflow', { agentId, count: view.buffer.length });
      }
    }
  }

  protected flushBuffer(agentId: string): void {
    const view = this.subagentView(agentId);
    const buffered = view.buffer;
    view.buffer = [];
    view.bufferBytes = 0;
    for (const event of buffered) this.emit(event.type, event.payload);
  }

  protected override flushPendingSpawns(now: number, forceDue: boolean): void {
    for (const [agentId, proj] of this.agents) {
      for (const [taskId, pending] of [...proj.pendingSpawns]) {
        if (!forceDue && pending.dueAt > now) continue;
        const state = this.deps.store.stateOf(agentId);
        const task = state?.tasks.get(taskId);
        if (!task || TERMINAL_TASK_STATES.has(task.state)) {
          proj.pendingSpawns.delete(taskId);
          continue;
        }
        proj.pendingSpawns.delete(taskId);
        this.spawnSubagent(agentId, task, proj.parentRefs.get(pending.agentId));
      }
    }
  }

  // ------------------------------------------------------------- retry 状态

  protected override observePhaseRetry(
    agentId: string,
    proj: AgentProjection,
    phase: Json | undefined,
  ): void {
    if (!phase) return;
    const kind = strOf(phase.kind);
    const stepId = idOf(phase.stepId);
    if (kind === 'retrying' && stepId) {
      this.scheduleRetry(agentId, proj, {
        stepId,
        wireTurnId: this.wireTurnOfPhase(phase),
        retry: {
          failedAttempt: numOf(phase.failedAttempt),
          nextAttempt: numOf(phase.nextAttempt),
          maxAttempts: numOf(phase.maxAttempts),
          delayMs: numOf(phase.delayMs),
          errorName: strOf(phase.errorName),
          statusCode: numOf(phase.statusCode),
        },
        since: numOf(phase.since),
      });
    } else if (proj.lastPhaseKind === 'retrying' && (kind === 'running' || kind === 'tool_call') && stepId) {
      this.startRetry(agentId, proj, stepId);
    }
    proj.lastPhaseKind = kind;
  }

  protected wireTurnOfPhase(phase: Json): string {
    const turnId = idOf(phase.turnId);
    if (!turnId) return 't0';
    return turnId.startsWith('t') ? turnId : `t${turnId}`;
  }

  protected override scheduleRetry(
    agentId: string,
    proj: AgentProjection,
    input: RetryScheduleInput,
  ): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const failedAttempt = numOf(input.retry.failedAttempt);
    const attempt = numOf(input.retry.nextAttempt) ?? (failedAttempt ?? 0) + 1;
    const retryId = `${agentId}:${input.stepId}:${failedAttempt ?? attempt}`;
    const existing = proj.retries.get(retryId);
    if (existing) return;
    const message = this.retryMessage(input.retry);
    const chain: RetryChain = {
      retryId,
      stepId: input.stepId,
      wireTurnId: input.wireTurnId,
      attempt,
      maxAttempts: numOf(input.retry.maxAttempts),
      delayMs: numOf(input.retry.delayMs),
      message,
      phase: 'scheduled',
      emitted: new Set(['scheduled']),
    };
    proj.retries.set(retryId, chain);
    proj.retryByStep.set(input.stepId, retryId);
    const localTurn = this.ensureTurnLocal(agentId, input.wireTurnId);
    this.emit('turn.retry', {
      turnId: localTurn,
      retryId,
      phase: 'scheduled',
      attempt,
      ...(chain.maxAttempts === undefined ? {} : { maxAttempts: chain.maxAttempts }),
      ...(chain.delayMs === undefined ? {} : { delayMs: chain.delayMs }),
      ...(chain.delayMs === undefined
        ? {}
        : { nextAt: (input.since ?? this.now()) + chain.delayMs }),
      ...(message === undefined ? {} : { message }),
      source: 'provider',
    });
    if (failedAttempt === undefined || chain.maxAttempts === undefined) {
      const noticeKey = `${input.stepId}:${attempt}`;
      if (!proj.retryNotices.has(noticeKey)) {
        proj.retryNotices.add(noticeKey);
        this.deps.notice(
          this.l(
            `第 ${attempt}/${chain.maxAttempts ?? attempt} 次重试`,
            `Retry ${attempt}/${chain.maxAttempts ?? attempt}`,
          ),
        );
      }
    }
  }

  protected override startRetry(agentId: string, proj: AgentProjection, stepId: string): void {
    const retryId = proj.retryByStep.get(stepId);
    const chain = retryId ? proj.retries.get(retryId) : undefined;
    if (!chain || chain.phase !== 'scheduled') return;
    chain.phase = 'started';
    chain.emitted.add('started');
    this.emit('turn.retry', {
      turnId: this.ensureTurnLocal(agentId, chain.wireTurnId),
      retryId: chain.retryId,
      phase: 'started',
      attempt: chain.attempt,
      ...(chain.maxAttempts === undefined ? {} : { maxAttempts: chain.maxAttempts }),
      ...(chain.message === undefined ? {} : { message: chain.message }),
      source: 'provider',
    });
  }

  protected override recoverRetry(agentId: string, proj: AgentProjection, stepId: string): void {
    const retryId = proj.retryByStep.get(stepId);
    const chain = retryId ? proj.retries.get(retryId) : undefined;
    if (!chain || chain.phase === 'recovered' || chain.phase === 'exhausted') return;
    this.markRetryRecovered(agentId, proj, chain);
  }

  protected override recoverRetries(agentId: string, wireTurnId: string): void {
    const proj = this.projection(agentId);
    // **同一波只上报一条**：渲染层每会话只持一条重试条目，逐链补发会让它重复派发队列
    //（出队到真正发送有 500ms 窗口）。被同 step 新链取代的陈旧链静默置态即可。
    let notified = false;
    for (const chain of proj.retries.values()) {
      if (chain.wireTurnId !== wireTurnId) continue;
      if (chain.phase !== 'scheduled' && chain.phase !== 'started') continue;
      const current = proj.retryByStep.get(chain.stepId) === chain.retryId;
      if (notified || !current) {
        chain.phase = 'recovered';
        chain.emitted.add('recovered');
        if (current) proj.retryByStep.delete(chain.stepId);
        continue;
      }
      this.markRetryRecovered(agentId, proj, chain);
      notified = true;
    }
  }

  /** 回合被中止 / 回合消失 / 投影重建：未终结的重试链统一撤销并向渲染层上报一次。 */
  protected override cancelRetries(agentId: string, wireTurnId?: string): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    let notified = false;
    const settled = new Set<string>();
    for (const chain of proj.retries.values()) {
      if (wireTurnId !== undefined && chain.wireTurnId !== wireTurnId) continue;
      if (chain.phase !== 'scheduled' && chain.phase !== 'started') continue;
      chain.phase = 'cancelled';
      chain.emitted.add('cancelled');
      settled.add(chain.retryId);
      if (notified) continue; // 同 recoverRetries：一波只上报一条
      notified = true;
      this.emit('turn.retry', {
        turnId: this.ensureTurnLocal(agentId, chain.wireTurnId),
        retryId: chain.retryId,
        phase: 'cancelled',
      });
    }
    for (const [stepId, retryId] of [...proj.retryByStep]) {
      if (settled.has(retryId)) proj.retryByStep.delete(stepId);
    }
  }

  private markRetryRecovered(agentId: string, proj: AgentProjection, chain: RetryChain): void {
    chain.phase = 'recovered';
    chain.emitted.add('recovered');
    this.emit('turn.retry', {
      turnId: this.ensureTurnLocal(agentId, chain.wireTurnId),
      retryId: chain.retryId,
      phase: 'recovered',
      attempt: chain.attempt,
      source: 'provider',
    });
    if (proj.retryByStep.get(chain.stepId) === chain.retryId) proj.retryByStep.delete(chain.stepId);
  }

  protected override exhaustRetries(agentId: string, wireTurnId: string): void {
    const proj = this.projection(agentId);
    for (const chain of proj.retries.values()) {
      if (chain.wireTurnId !== wireTurnId) continue;
      if (chain.phase === 'recovered' || chain.phase === 'exhausted') continue;
      chain.phase = 'exhausted';
      chain.emitted.add('exhausted');
      this.emit('turn.retry', {
        turnId: this.ensureTurnLocal(agentId, wireTurnId),
        retryId: chain.retryId,
        phase: 'exhausted',
        attempt: chain.maxAttempts ?? chain.attempt,
        ...(chain.message === undefined ? {} : { message: chain.message }),
        source: 'provider',
      });
      proj.retryByStep.delete(chain.stepId);
    }
  }

  protected override phaseRetryOwnsStep(proj: AgentProjection, stepId: string): boolean {
    return proj.lastPhaseKind === 'retrying' && proj.retryByStep.get(stepId) !== undefined;
  }

  protected retryMessage(retry: TranscriptRetry): string | undefined {
    if (retry.errorMessage) return retry.errorMessage;
    if (retry.errorName && retry.statusCode !== undefined) {
      return `${retry.errorName} (${retry.statusCode})`;
    }
    return retry.errorName ?? (retry.statusCode === undefined ? undefined : String(retry.statusCode));
  }

  protected ensureTurnLocal(agentId: string, wireTurnId: string): number {
    const proj = this.projection(agentId);
    const started = proj.startedTurns.get(wireTurnId);
    if (started) return started.localTurn;
    if (proj.skeleton?.wireTurnId === wireTurnId) return proj.skeleton.localTurn;
    return this.deps.bindTranscriptTurn(agentId, wireTurnId);
  }

  // ---------------------------------------------------------------- notice

  protected override handleNotice(
    agentId: string,
    level: 'error' | 'warning' | 'info',
    message: string,
    event: Json | undefined,
  ): void {
    const code = strOf(event?.code) ?? '';
    if (agentId !== MAIN_AGENT_ID) {
      this.route(agentId, 'subagent.notice', {
        agentId,
        level,
        text: message || code,
      });
      return;
    }
    if (level === 'info') return;
    if (level === 'warning') {
      if (message) this.deps.notice(message);
      return;
    }
    if (code && !(code in KAP_ERROR_META)) this.audit('unknown-error-code', { agentId, code });
    const retryable = event?.retryable;
    const quota = event?.quotaExhausted;
    const meta = mapKapNotice({
      code,
      source: strOf(event?.source),
      retryable: typeof retryable === 'boolean' ? retryable : undefined,
      quotaExhausted: typeof quota === 'boolean' ? quota : undefined,
    });
    this.emit('error', {
      ...(code ? { code } : {}),
      message: message || code || this.l('未知错误', 'Unknown error'),
      source: meta.source,
      retryable: meta.transient,
      quotaExhausted: meta.quotaExhausted,
    });
  }

  protected override emitTurnError(agentId: string, wireTurnId: string, turn: TranscriptTurn): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    const code = turn.wedged === true ? 'turn-wedged' : '';
    const message =
      strOf(turn.error) ??
      (turn.wedged === true
        ? this.l('上一回合异常中断（引擎标记 wedged）', 'Previous turn was interrupted abnormally (engine marked wedged)')
        : '');
    if (!message && !code) return;
    const key = `${wireTurnId}:${code}:${message}`;
    if (proj.turnErrors.has(key)) return;
    proj.turnErrors.add(key);
    const recent = `${code}:${message}`;
    if (proj.recentErrors.has(recent)) return;
    if (proj.recentErrors.size >= 32) {
      const oldest = proj.recentErrors.values().next().value;
      if (oldest !== undefined) proj.recentErrors.delete(oldest);
    }
    proj.recentErrors.add(recent);
    this.emit('error', {
      ...(code ? { code } : {}),
      message: message || code,
      source: 'engine',
    });
  }
}
