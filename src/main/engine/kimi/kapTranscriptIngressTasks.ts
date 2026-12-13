
/**
 * kapTranscriptIngressTasks —— task/subagent/background/todo/retry/notice 投影。
 * 全部状态仍由 KapTranscriptIngressBase 单份持有，本类只做方法分组。
 */
import type { EngineEvent } from '@shared/types';
import { canonicalFrameToEngineEvent, type CanonicalFrame } from '../ir';

import { normalizeErrorStatus } from '@shared/errorDetail';
import { syntheticCardId } from '../toolCard';
import { isHardQuotaMessage } from '../turnRetry';

import { KAP_ERROR_META, mapKapNotice } from './kapCommon';
import type { ConversationTurnHeader } from './kapTranscriptTypes';
import { decodeKapInternalFrame, normalizeKapErrorNotice } from './kimiWireDecoder';
import {
  BUFFER_MAX_BYTES,
  BUFFER_MAX_ENTRIES,
  DEFAULT_TERMINAL_EVENT,
  IDLE_SETTLE_GRACE_MS,
  idOf,
  KapTranscriptIngressBase,
  lastLine,
  MAIN_AGENT_ID,
  normalizeStepUsage,
  numOf,
  safeJsonKey,
  strOf,
  SUBAGENT_SPAWN_GRACE_MS,
  TERMINAL_TASK_STATES,
  type AgentProjection,
  type Json,
  type KapConvAgentState,
  type KapStoredTurn,
  type KapSubagentTerminalExtra,
  type ParentRef,
  type RetryScheduleInput,
  type SubagentViewState,
  type TranscriptRetry,
  type TranscriptTask,
} from './kapTranscriptIngressBase';

/** 内部 `turn.retry` → 既有 `turn.retry.*` EngineEvent（委托 kimiWireDecoder + canonicalFrameToEngineEvent）。 */
export function buildKapInternalEvent(
  type: 'turn.retry' | 'permission.resolved',
  p: Record<string, unknown>,
): EngineEvent | undefined {
  const frame = decodeKapInternalFrame(type, p);
  return frame ? canonicalFrameToEngineEvent(frame) : undefined;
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

  /** 根据子代理 id（child_agent_id，回落 task_id）定位所属 owner agent 与 task_id，供 WS `task.stop` 寻址。 */
  public findTaskBySubagentId(subagentId: string): {
    ownerAgentId: string;
    taskId: string;
    state: TranscriptTask['state'];
  } | undefined {
    let fallback: { ownerAgentId: string; taskId: string; state: TranscriptTask['state'] } | undefined;
    for (const [ownerAgentId, proj] of this.agents) {
      for (const [taskId, task] of proj.tasks) {
        if (task.agentId === subagentId && task.kind === 'subagent') {
          const match = { ownerAgentId, taskId, state: task.state };
          if (!TERMINAL_TASK_STATES.has(task.state)) return match;
          fallback ??= match;
        } else if (taskId === subagentId) {
          const match = { ownerAgentId, taskId, state: task.state };
          fallback ??= match;
        }
      }
    }
    return fallback;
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
    state: Readonly<KapConvAgentState> | undefined,
    rawItems: ReadonlyArray<{ title?: string; content?: string; status?: string }>,
  ): void {
    const entries = rawItems.map((record) => {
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
      ...(activeTurn ? { turnId: this.ordinal(agentId, activeTurn) } : {}),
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

  /**
   * 扁平 `task` 帧（KAP 1.0 的 task 实体线，**没有** transcript op 包装）→ 同一套
   * task 投影。帧上 `parent_tool_call_id` 是父卡绑定证据（与 turn header 的
   * `agent_refs` 二选一，见 kapSubagentPolicy 注释）。
   *
   * 这里只补齐「父 ref + 任务实体」，spawn / 终态 / 去重 / live 缓冲回放全部复用
   * `processTask` —— 绝不在适配器侧另写一套子代理状态机。`ownerAgentId` 是发起
   * 任务的 agent（主 agent 或嵌套子代理）；嵌套任务在父时间线之外，由策略判独立卡。
   */
  public applyTaskFrame(
    task: TranscriptTask,
    options?: {
      ownerAgentId?: string;
      parent?: {
        parentToolCallId?: string;
        role?: 'child' | 'member';
        order?: number;
        displayName?: string;
      };
    },
  ): void {
    if (this.disposed) return;
    const taskId = idOf(task.taskId);
    if (!taskId) return;
    const owner = idOf(options?.ownerAgentId) ?? MAIN_AGENT_ID;
    const agentId = idOf(task.agentId);
    if (task.kind === 'subagent' && !agentId) {
      this.audit('subagent-agentid-missing', { id: taskId });
      return;
    }
    const parentToolCallId = idOf(options?.parent?.parentToolCallId);
    if (task.kind === 'subagent' && agentId) {
      let ref: ParentRef | undefined;
      if (parentToolCallId) {
        const proj = this.projection(owner);
        ref = proj.parentRefs.get(agentId);
        if (!ref) {
          ref = {
            parentToolCallId,
            role: options?.parent?.role === 'member' ? 'member' : 'child',
            parentAgentId: owner,
            order: options?.parent?.order ?? 0,
            ...(options?.parent?.displayName === undefined
              ? {}
              : { displayName: options.parent.displayName }),
          };
          proj.parentRefs.set(agentId, ref);
        }
      }
      this.noteSubagentModel(agentId, task.model);
      if (!TERMINAL_TASK_STATES.has(task.state)) this.deps.onChildAgentDiscovered?.(agentId);
      // 扁平帧不经过 store 的 `tasks` 投影，`processTask` 的无 ref 宽限分支
      // （`flushPendingSpawns`）需要通过 PendingSpawn.task 读取实体；且首帧可能就是终态。
      // 故未开卡时在此直接走同一 spawn 路径，随后仍交给 `processTask` 做
      // 终态 / 后台账 / 去重（spawnSubagent 自身幂等）。
      if (!this.subagentView(agentId).spawned) this.spawnSubagent(owner, task, ref);
    }
    this.processTask(owner, this.deps.store.stateOf(owner), task);
  }

  /**
   * `task.list` 全量快照 → 同一套 per-agent 任务投影（只动 owner 自己的切片）。
   *
   * `turns` 快照不携带任务，`task.list` 是冷启动 / 重连 / 热重启**唯一**的任务种子
   * （`subscribe` 应答内同步入队、ack 前到齐）。语义「replaces the client list」：
   * 有则补种，**已登记**（进过账本）且缺席者 2s 宽限后收 lost。
   * 结算只能是 `lost` 不是 `completed` —— 断线期间结束 / 引擎进程被 kill / ghost
   * 无法区分，`lost` 是唯一诚实标签（`kapBackgroundTaskTerminalStatus('lost')→'lost'`）。
   *
   * `keep`：**列表里有、但实体解析失败**的 task_id（调用方已落 protocol-mismatch）。
   * 存在性由权威全量列表给出，只是状态不可读 —— 它们必须算 present，绝不能进清扫
   *（否则条目级形态漂移 = 误杀在跑任务，且 tombstone 不可复活）。缺省空数组向后兼容。
   */
  public applyTaskList(
    ownerAgentId: string,
    tasks: readonly TranscriptTask[],
    keep: readonly string[] = [],
  ): void {
    if (this.disposed) return;
    const owner = idOf(ownerAgentId) ?? MAIN_AGENT_ID;
    const proj = this.projection(owner);
    // 解析失败的条目同样证明「任务还在」：直接算 present（存在性），不据此伪造
    // running/注册状态 —— 状态不可读就不推导，只保证不参与缺席清扫。
    // 同时必须撤掉**此前已排程**的 lost：权威全量列表里它还在，宽限到点再收就会
    // 把活任务判死（tombstone + 终态粘滞不可复活）。只留 present 不够 —— 排程是
    // 上一次对账留下的，present 只挡本次清扫。
    for (const id of keep) proj.lostTasks.delete(id);
    const present = new Set<string>(keep);
    for (const task of tasks) {
      const taskId = idOf(task.taskId);
      if (!taskId) continue;
      present.add(taskId);
      // 迟到/乱序的宽限可被任何新观测取消（R2-03）。
      proj.lostTasks.delete(taskId);
      // 父卡绑定必须从实体转成 options.parent：`applyTaskFrame` 的 ref 建在
      // options.parent 上（它同时服务适配器已知 displayName 的路径）。list 条目
      // 只带帧字段，故在入口处补齐 role/order（swarmIndex 已在实体里）。
      const parentToolCallId = idOf(task.parentToolCallId);
      this.applyTaskFrame(task, {
        ownerAgentId: owner,
        ...(parentToolCallId === undefined
          ? {}
          : {
              parent: {
                parentToolCallId,
                ...(task.swarmIndex === undefined
                  ? { role: 'child' as const }
                  : { role: 'member' as const, order: task.swarmIndex }),
              },
            }),
      });
    }
    // 「replaces the client list」：**已登记**且缺席者收口。未登记的（前台 shell /
    // 前台归并子代理）不在这里收：它们没有账本项要清，卡面由随后的 transcript
    // 重放自愈；对它们发 lost 会把重放出来的 completed 卡翻成 failed
    //（真实次序：task.list → reset 重放 → 2s lost）。
    for (const [taskId, prev] of [...proj.tasks]) {
      if (present.has(taskId) || TERMINAL_TASK_STATES.has(prev.state)) continue;
      if (prev.registered !== true) continue;
      proj.lostTasks.set(taskId, {
        agentId: prev.agentId,
        title: prev.title,
        detached: prev.detached,
        kind: prev.kind,
        dueAt: this.now() + IDLE_SETTLE_GRACE_MS,
      });
    }
  }

  protected processTask(
    agentId: string,
    state: Readonly<KapConvAgentState> | undefined,
    task: TranscriptTask,
  ): void {
    const taskId = idOf(task.taskId);
    if (!taskId) return;
    const proj = this.projection(agentId);
    const prev = proj.tasks.get(taskId);
    proj.lostTasks.delete(taskId);
    const terminal = TERMINAL_TASK_STATES.has(task.state);
    if (prev && TERMINAL_TASK_STATES.has(prev.state) && !terminal) return;
    const taskAgentId = idOf(task.agentId) ?? taskId;
    if (task.kind === 'subagent' && idOf(task.agentId) === undefined) {
      this.audit('subagent-agentid-missing', { id: taskId });
    }
    const detached =
      task.detached === undefined ? task.kind !== 'shell' : task.detached === true;
    if (!detached && task.kind !== 'subagent' && prev?.registered !== true) return;
    const ref = proj.parentRefs.get(taskAgentId);
    const title = strOf(task.description) ?? taskId;
    if (task.kind === 'subagent') this.noteSubagentModel(taskAgentId, task.model);
    if (state) this.projectTaskOutputTail(agentId, state, task);
    if (!terminal) {
      if (task.stateReason && prev?.stateReason !== task.stateReason && prev?.spawned) {
        this.route(taskAgentId, 'subagent.suspended', {
          subagentId: taskAgentId,
          reason: task.stateReason,
        });
      }
      if (task.kind === 'subagent') {
        this.deps.onChildAgentDiscovered?.(taskAgentId);
        if (!this.subagentView(taskAgentId).spawned && !prev?.spawned) {
          if (ref) this.spawnSubagent(agentId, task, ref);
          else if (!proj.pendingSpawns.has(taskId)) {
            proj.pendingSpawns.set(taskId, {
              taskId,
              agentId: taskAgentId,
              dueAt: this.now() + SUBAGENT_SPAWN_GRACE_MS,
              task,
            });
          }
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
    // 终态按**登记事实**结算，而不是按终态帧的 detached：已登记即已进账本，
    // 缺/错 detached 的终态帧不得把 alive 永久留在 1（见上方早退注释）。
    if (registered) {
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
    state: Readonly<KapConvAgentState>,
    task: TranscriptTask,
  ): void {
    const tail = task.outputTail;
    if (!tail) return;
    for (const turn of state.turns.values()) {
      for (const item of turn.items.values()) {
        if (item.type !== 'tool_call' || item.task_id !== task.taskId) continue;
        const line = lastLine(tail);
        const proj = this.projection(agentId);
        if (!line || proj.toolProgress.get(item.item_id) === line) continue;
        proj.toolProgress.set(item.item_id, line);
        const wireTurnId = turn.header.turn_id;
        if (this.isReplayTurn(agentId, state, wireTurnId)) return;
        this.route(agentId, 'tool.progress', {
          agentId,
          turnId: this.ordinal(agentId, wireTurnId),
          toolCallId: item.item_id,
          update: { text: line },
        });
        return;
      }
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
    // shell / other 没有 parentRef（那只对 subagent 建），父工具调用只能来自帧上的
    // parent_tool_call_id —— 不带它 rail 就丢了 link.toolCallId（契约 04-326 §13）。
    const parentToolCallId = ref?.parentToolCallId ?? task.parentToolCallId;
    return {
      taskId: task.taskId,
      kind: task.kind === 'subagent' ? 'agent' : task.kind,
      agentId: taskAgentId,
      description: strOf(task.description) ?? task.taskId,
      detached,
      ...(ref?.displayName === undefined ? {} : { subagentType: ref.displayName }),
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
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
    // 终态先于历史补种就绪（短子代理 / REST 慢或失败）：缓冲里是**已经发生的**
    // 过程和流，必须先按序回放再收卡。旧实现直接清空缓冲 → 卡有终态但过程流
    // 整段丢失（实测 short subagent 的 thinking/正文全在缓冲里）。
    if (view.buffer.length > 0) this.flushBuffer(taskAgentId);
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

  private notificationOriginKind(agentId: string, wireTurnId: string): string | undefined {
    const stored = this.deps.store.stateOf(agentId)?.turns.get(wireTurnId);
    for (const item of stored?.items.values() ?? []) {
      if (item.type === 'notification') return item.source.kind;
    }
    return undefined;
  }

  protected override hasNonUserLiveTurn(agentId: string): boolean {
    const proj = this.projection(agentId);
    for (const [wireTurnId, turn] of proj.startedTurns) {
      if (turn.originKind !== 'user' || this.notificationOriginKind(agentId, wireTurnId) !== undefined) return true;
    }
    return false;
  }

  protected override settleIdleTurns(agentId: string): void {
    const proj = this.projection(agentId);
    for (const [wireTurnId, turn] of [...proj.startedTurns]) {
      const originKind = this.notificationOriginKind(agentId, wireTurnId) ?? turn.originKind;
      if (originKind === 'user') continue;
      proj.startedTurns.delete(wireTurnId);
      proj.endedTurns.add(wireTurnId);
      if (agentId === MAIN_AGENT_ID) this.cancelRetries(agentId, wireTurnId);
      this.emit('turn.ended', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn: turn.localTurn,
        reason: originKind === 'compaction' ? 'cancelled' : 'background',
        ...(originKind === 'compaction' ? { backgroundKind: 'compact' } : {}),
      });
    }
  }

  protected override handleRemovedTurns(agentId: string, removedTurns: KapStoredTurn[]): void {
    const proj = this.projection(agentId);
    for (const turn of removedTurns) {
      const wireTurnId = turn.header.turn_id;
      const started = proj.startedTurns.get(wireTurnId);
      if (!started) continue;
      proj.startedTurns.delete(wireTurnId);
      proj.endedTurns.add(wireTurnId);
      if (agentId === MAIN_AGENT_ID) this.cancelRetries(agentId, wireTurnId);
      this.emit('turn.ended', {
        agentId,
        turnId: turn.header.ordinal ?? this.ordinal(agentId, wireTurnId),
        localTurn: started.localTurn,
        reason: 'cancelled',
      });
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
        const task = pending.task;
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

  protected override scheduleRetry(
    agentId: string,
    proj: AgentProjection,
    input: RetryScheduleInput,
  ): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const failedAttempt = numOf(input.retry.failedAttempt);
    const attempt = numOf(input.retry.nextAttempt) ?? (failedAttempt ?? 0) + 1;
    const retryId = `${agentId}:${input.stepId}:${failedAttempt ?? attempt}`;
    const message = this.retryMessage(input.retry);
    const hardQuota = Boolean(message && isHardQuotaMessage(message));
    if (
      hardQuota &&
      Object.values(proj.retryKernel.currentState.chainsById).some(
        (c) => c.wireTurnId === input.wireTurnId && c.message && isHardQuotaMessage(c.message),
      )
    ) {
      return;
    }
    const maxAttempts = numOf(input.retry.maxAttempts);
    const delayMs = numOf(input.retry.delayMs);
    if (proj.retryKernel.getByRetryId(retryId) !== undefined) return;
    const localTurn = this.ensureTurnLocal(agentId, input.wireTurnId);
    const needNotice = !hardQuota && (failedAttempt === undefined || maxAttempts === undefined);
    proj.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      turnId: localTurn,
      retryId,
      stepId: input.stepId,
      wireTurnId: input.wireTurnId,
      attempt,
      ...(maxAttempts === undefined ? {} : { maxAttempts }),
      ...(delayMs === undefined ? {} : { delayMs }),
      ...(message === undefined ? {} : { message }),
      source: 'provider',
      atMs: input.since ?? this.now(),
      ...(needNotice
        ? {
            noticeKey: `${input.stepId}:${attempt}`,
            noticeText: this.l(
              `第 ${attempt}/${maxAttempts ?? attempt} 次重试`,
              `Retry ${attempt}/${maxAttempts ?? attempt}`,
            ),
          }
        : { skipNotice: true }),
    });
  }

  protected override startRetry(agentId: string, proj: AgentProjection, stepId: string): void {
    const chain = proj.retryKernel.getByStep(stepId);
    if (!chain || !chain.wireTurnId) return;
    proj.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'attempt-started',
      stepId,
      turnId: this.ensureTurnLocal(agentId, chain.wireTurnId),
      source: 'provider',
    });
  }

  protected override recoverRetry(agentId: string, proj: AgentProjection, stepId: string): void {
    const chain = proj.retryKernel.getByStep(stepId);
    if (!chain || !chain.wireTurnId) return;
    proj.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'recovered',
      stepId,
      turnId: this.ensureTurnLocal(agentId, chain.wireTurnId),
      source: 'provider',
    });
  }

  protected override recoverRetries(agentId: string, wireTurnId: string): void {
    const proj = this.projection(agentId);
    const hasTurnChain = Object.values(proj.retryKernel.currentState.chainsById).some(
      (c) => c.wireTurnId === wireTurnId && (c.phase === 'scheduled' || c.phase === 'started'),
    );
    if (!hasTurnChain) return;
    // **同一波只上报一条**：`RetryKernelController` 在 step/wireTurnId 模式下于波次收口时仅发一条 `recovered`。
    proj.retryKernel.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnStatus: 'completed',
      wireTurnId,
      turnId: this.ensureTurnLocal(agentId, wireTurnId),
    });
  }

  /** 回合被中止 / 回合消失 / 投影重建：未终结的重试链统一撤销并向渲染层上报一次。 */
  protected override cancelRetries(agentId: string, wireTurnId?: string): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    const matching = Object.values(proj.retryKernel.currentState.chainsById).find(
      (c) =>
        (c.phase === 'scheduled' || c.phase === 'started') &&
        (wireTurnId === undefined || c.wireTurnId === wireTurnId),
    );
    if (!matching?.wireTurnId) return;
    proj.retryKernel.submit({
      kind: 'retry.control',
      op: 'cancel',
      ...(wireTurnId === undefined ? {} : { wireTurnId }),
      turnId: this.ensureTurnLocal(agentId, matching.wireTurnId),
    });
  }

  protected override exhaustRetries(agentId: string, wireTurnId: string): void {
    const proj = this.projection(agentId);
    const hasOpen = Object.values(proj.retryKernel.currentState.chainsById).some(
      (c) => c.wireTurnId === wireTurnId && c.phase !== 'recovered' && c.phase !== 'exhausted',
    );
    if (!hasOpen) return;
    proj.retryKernel.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnStatus: 'failed',
      wireTurnId,
      turnId: this.ensureTurnLocal(agentId, wireTurnId),
    });
  }

  protected override handleRetryKernelFrame(frame: CanonicalFrame): void {
    switch (frame.kind) {
      case 'system.notice':
        this.deps.notice(frame.text);
        return;
      case 'turn.retry.scheduled':
        this.emit('turn.retry', {
          turnId: frame.turnId,
          retryId: frame.retryId,
          phase: 'scheduled',
          attempt: frame.attempt,
          maxAttempts: frame.maxAttempts,
          delayMs: frame.delayMs,
          nextAt: frame.nextAt,
          ...(frame.message ? { message: frame.message } : {}),
          source: 'provider',
        });
        return;
      case 'turn.retry.started':
        this.emit('turn.retry', {
          turnId: frame.turnId,
          retryId: frame.retryId,
          phase: 'started',
          attempt: frame.attempt,
          maxAttempts: frame.maxAttempts,
          message: frame.message,
          source: frame.source,
        });
        return;
      case 'turn.retry.recovered':
        this.emit('turn.retry', {
          turnId: frame.turnId,
          retryId: frame.retryId,
          phase: 'recovered',
          attempt: frame.attempts,
          source: frame.source,
        });
        return;
      case 'turn.retry.exhausted':
        this.emit('turn.retry', {
          turnId: frame.turnId,
          retryId: frame.retryId,
          phase: 'exhausted',
          attempt: frame.attempts,
          ...(frame.message ? { message: frame.message } : {}),
          source: frame.source,
        });
        return;
      case 'turn.retry.cancelled':
        this.emit('turn.retry', {
          turnId: frame.turnId,
          retryId: frame.retryId,
          phase: 'cancelled',
        });
        return;
    }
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

  private rememberRecentError(proj: AgentProjection, code: string, text: string): boolean {
    if (!code && !text) return false;
    const recent = `${code}:${text}`;
    if (proj.recentErrors.has(recent)) return false;
    if (proj.recentErrors.size >= 32) {
      const oldest = proj.recentErrors.values().next().value;
      if (oldest !== undefined) proj.recentErrors.delete(oldest);
    }
    proj.recentErrors.add(recent);
    return true;
  }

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
      if (code === 'model.not_configured' && message) {
        this.deps.notice(
          this.l(
            `当前会话所选模型「${message}」未配置或已失效，请切换模型或检查配置`,
            `Configured model "${message}" is not configured or unavailable — switch model or check config`,
          ),
        );
        return;
      }
      if (message) this.deps.notice(message);
      return;
    }
    const proj = this.projection(agentId);
    const title = strOf(event?.title);
    if (proj.recentErrors.has(`${code}:${message}`) || (title && proj.recentErrors.has(`${code}:${title}`))) {
      return;
    }
    const dedupKeyText = title || message;
    this.rememberRecentError(proj, code, dedupKeyText);
    if (title && message && message !== dedupKeyText) {
      this.rememberRecentError(proj, code, message);
    }
    if (code && !(code in KAP_ERROR_META)) this.audit('unknown-error-code', { agentId, code });
    const normalized = normalizeKapErrorNotice(
      {
        code,
        title,
        detail: event?.detail,
        name: event?.name,
        source: event?.source,
        retryable: event?.retryable,
        quotaExhausted: event?.quotaExhausted,
        status: event?.status,
      },
      this.l('未知错误', 'Unknown error'),
      message,
    );
    this.emit('error', {
      ...(normalized.code ? { code: normalized.code } : {}),
      message: normalized.message,
      source: normalized.source,
      retryable: normalized.transient,
      quotaExhausted: normalized.quotaExhausted,
      ...(normalized.status === undefined ? {} : { status: normalized.status }),
    });
  }

  protected override emitTurnError(
    agentId: string,
    wireTurnId: string,
    turn: ConversationTurnHeader,
    localTurn?: number,
  ): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    const code = turn.error?.code ?? (turn.end_reason === 'filtered' || turn.end_reason === 'blocked' ? `turn.${turn.end_reason}` : '');
    const message =
      strOf(turn.error?.message) ??
      (turn.end_reason === 'filtered'
        ? this.l('输出被内容安全过滤截断', 'Output filtered by safety policy')
        : turn.end_reason === 'blocked'
          ? this.l('回合被策略阻断', 'Turn blocked by policy')
          : '');
    if (!message && !code) return;
    const key = `${wireTurnId}:${code}:${message}`;
    if (proj.turnErrors.has(key)) return;
    proj.turnErrors.add(key);
    if (!this.rememberRecentError(proj, code, message)) return;
    const meta = mapKapNotice({
      ...(code ? { code } : {}),
      ...(turn.error?.name ? { name: turn.error.name } : {}),
      ...(turn.error?.retryable === undefined ? {} : { retryable: turn.error.retryable }),
    });
    const status = normalizeErrorStatus(turn.error?.status_code);
    this.emit('error', {
      ...(code ? { code } : {}),
      message: message || code,
      source: meta.source,
      retryable: meta.transient,
      quotaExhausted: meta.quotaExhausted,
      ...(status === undefined ? {} : { status }),
      ...(localTurn === undefined ? {} : { localTurn, turnId: this.ordinal(agentId, wireTurnId) }),
    });
  }
}

export interface KapBlockedRetryAbortHost {
  readonly sessionId: string;
  isDisposed: () => boolean;
  getActivePrompt: () => { localTurn: number; promptId?: string; resolve: (reason: string) => void } | undefined;
  hasBgTurn: (turnId: number) => boolean;
  takeBgTurn: (turnId: number) => { localTurn: number } | undefined;
  onBeforeCancel: (turnId: number) => void;
  api: (method: string, path: string, body: Record<string, unknown>) => Promise<unknown>;
  stopHost: () => void;
  emitBgTurnEnded: (turnId: number) => void;
  onWarn: (msg: string, turnId: number, err: unknown) => void;
}

/**
 * KAP 阻断引擎重试的严格强停编排（叶子辅助件，控 `KimiKapAdapter` 分支预算）：
 * 不吞错 resolve；先试 prompt:abort，失败降级 session:cancel；全失败或 escalate=true
 * 时按回合代际复核后强停共享 kap-server 并以 error 结清目标回合。
 */
export async function abortKapBlockedRetryTurn(
  host: KapBlockedRetryAbortHost,
  turnId: number,
  opts?: { escalate?: boolean },
): Promise<void> {
  const isTargetTurnActive = (): boolean => {
    if (host.isDisposed()) return false;
    const active = host.getActivePrompt();
    return active?.localTurn === turnId || host.hasBgTurn(turnId);
  };
  const forceStop = (): void => {
    if (host.isDisposed()) return;
    const active = host.getActivePrompt();
    if (active?.localTurn === turnId) {
      host.stopHost();
      active.resolve('error');
      return;
    }
    const bg = host.takeBgTurn(turnId);
    if (bg) {
      host.stopHost();
      host.emitBgTurnEnded(bg.localTurn);
    }
  };
  if (!isTargetTurnActive()) return;
  if (opts?.escalate) {
    forceStop();
    return;
  }
  host.onBeforeCancel(turnId);
  const active = host.getActivePrompt();
  const activePromptId =
    active?.localTurn === turnId && active.promptId && !active.promptId.startsWith('skill:')
      ? active.promptId
      : undefined;
  try {
    if (activePromptId) {
      await host.api('POST', `/sessions/${host.sessionId}/prompts/${activePromptId}:abort`, {});
      return;
    }
    await host.api('POST', `/sessions/${host.sessionId}:cancel`, {});
    return;
  } catch (primaryErr) {
    host.onWarn('abortBlockedRetry primary abort failed; trying session:cancel fallback', turnId, primaryErr);
  }
  if (!isTargetTurnActive()) return;
  if (activePromptId) {
    try {
      await host.api('POST', `/sessions/${host.sessionId}:cancel`, {});
      return;
    } catch (fallbackErr) {
      host.onWarn('abortBlockedRetry session:cancel fallback failed; force-stopping kap host', turnId, fallbackErr);
    }
  }
  if (!isTargetTurnActive()) return;
  forceStop();
}
