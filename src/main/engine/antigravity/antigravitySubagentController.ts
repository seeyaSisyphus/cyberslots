/**
 * antigravitySubagentController — 异步子代理的派发、原生证据绑定与完成结算编排。
 *
 * 从 `AntigravityAdapter` 原样迁出，归属状态机仍只有 `AntigravitySubagentLifecycle`
 * 一份：本控制器只负责把 ACP 帧 / 原生转录证据 / SYSTEM_MESSAGE 完成通知接到
 * lifecycle 与父进程的 `background` 账本上，不持有第二份成员映射。
 *
 * 不能改的判据：
 *   · 空 ACP `completed` 回执的判据必须读 **ACP 原始 status**。适配器此时已把卡片
 *     status 纠正成 `in_progress`（回执不是任务终态），拿纠正后的 status 会把空回执
 *     当成普通进度帧，子会话永远绑不上、卡片永久运行态。
 *   · 原生证据等待是有界的：到点仍无证据必须显式 detached（收卡 + 不再跟踪），
 *     不能留下永久 `in_progress`。
 *   · 完成通知不能先被 `background.settle` 卡死：未知 child 先缓冲，已知 child 先
 *     幂等结算 lifecycle；账本回滚/tombstone 不能吞掉真实结果正文。
 */
import { antigravityChannelForModel } from '@shared/antigravity';
import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import {
  SWARM_WORKER_PROFILE,
  isSwarmCoordinator,
  isSwarmDonePost,
  parseSwarmWakeupMessage,
  type SwarmSnapshot,
} from '@shared/swarmRail';
import type { SubagentTranscriptEntry, ToolCallStatus } from '@shared/types';

import { log } from '../../log/logger';
import { lookupSwarmBoardPostSync, readSwarmSnapshotSync } from '../../swarm/swarmSnapshot';
import { acpToolStatus } from '../acp/acpWire';
import type { BackgroundLedger } from '../backgroundLedger';
import {
  SubagentCardKernelController,
  buildSubagentMetaFromRecord,
  type CanonicalFrame,
  type SubagentCardKernelProfile,
} from '../ir';
import type { ToolCardContentInput } from '../toolCard';
import {
  acpSubagentConversationIds,
  acpSubagentIsDetached,
  acpSwarmAction,
  acpSwarmAuxiliaryAction,
  acpSwarmWorkerAction,
  acpSwarmWorkerName,
  acpToolKind,
  antigravityArg,
  isExplicitNonSwarmTool,
  isInvokeSubagent,
} from './antigravityAcp';
import type { AntigravitySubagentFailure, AntigravitySubagentMessage } from './antigravityContinuation';
import { str } from './antigravityProtocol';
import { AntigravitySubagentLifecycle, sameSwarmAddInput } from './antigravitySubagentLifecycle';
import {
  AntigravitySubagentTranscriptTailer,
  type AntigravitySubagentTailSnapshot,
} from './antigravitySubagentTranscript';
import { canonicalSwarmToolName, type SwarmControlToolName } from './dialect';
import { subagentViewOf } from './antigravityToolViews';
import {
  antigravityTranscriptCandidates,
  resolveAntigravityTranscriptFile,
  type AntigravityTranscriptWatcher,
} from './antigravityTranscriptWatch';

/** 空回执等待原生派发证据的默认窗口（毫秒）。 */
export const DEFAULT_SUBAGENT_BIND_TIMEOUT_MS = 5_000;
const SWARM_POST_RECONCILE_DELAY_MS = 1_000;
const SWARM_IDLE_RECONCILE_INTERVAL_MS = 2_000;

const MAX_BUFFERED_COMPLETIONS = 32;
const MAX_HANDLED_CHILD_IDS = 128;
const MAX_TRACKED_EVIDENCE_KEYS = 512;

function rememberBounded<T>(set: Set<T>, key: T, max = MAX_HANDLED_CHILD_IDS): void {
  set.delete(key);
  set.add(key);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** 空回执的账本占位键：真实 child 未到前先占一条可结算/可撤销的后台账。 */
function placeholderKey(callId: string): string {
  return `call:${callId}`;
}

interface BufferedCompletion {
  text: string;
  expiresAt: number;
  expectContinuation?: boolean;
}

/**
 * 控制器对父适配器的最小依赖面。**晚绑定**：适配器在构造期才装配 `background` /
 * `transcriptWatcher`，控制器字段初始化时还不能持有它们。
 */
export interface AntigravitySubagentControllerHost {
  background: Pick<BackgroundLedger, 'register' | 'revoke' | 'settle'>;
  transcript: Pick<
    AntigravityTranscriptWatcher,
    'turnEndSubagentDispatches' | 'collectTurnEndRunningTaskIds' | 'startWatching'
  > &
    Partial<Pick<AntigravityTranscriptWatcher, 'peekSubagentDispatches'>>;
  upsertTool(
    update: Record<string, unknown>,
    isUpdate: boolean,
    extraContent: ToolCardContentInput | undefined,
    forcedStatus: ToolCallStatus | undefined,
    turnId?: number,
  ): void;
  emitIntent?: (frame: CanonicalFrame) => void;
  getTurnId?: () => number;
  /** 父代理计算：`canResumeIdleTranscriptWatch(...)`。 */
  canWatch(): boolean;
  isDisposed(): boolean;
  isTurnActive?: () => boolean;
  sessionId?: () => string;
  cwd?: () => string;
  acpArgs?: () => readonly string[];
  env?: () => NodeJS.ProcessEnv | undefined;
  pollMs: number;
  bindTimeoutMs: number;
  subagentCardProfile?: SubagentCardKernelProfile;
}

interface CallProgressMeta {
  turnId?: number;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: string[];
  model?: string;
  modelsUsed?: string[];
}

function splitTailSnapshot(
  snap: AntigravitySubagentTailSnapshot | undefined,
  prevMeta?: Pick<CallProgressMeta, 'model' | 'modelsUsed'>,
): {
  progress?: { line?: string; transcript?: SubagentTranscriptEntry[] };
  model?: string;
  modelsUsed?: string[];
} {
  const line = snap?.line;
  const transcript = snap?.transcript?.length ? snap.transcript : undefined;
  const progress =
    line !== undefined || transcript
      ? {
          ...(line !== undefined ? { line } : {}),
          ...(transcript ? { transcript } : {}),
        }
      : undefined;
  const mergedModels = [
    ...new Set(
      [prevMeta?.modelsUsed ?? prevMeta?.model ?? [], snap?.modelsUsed ?? snap?.model ?? []]
        .flat()
        .filter(Boolean),
    ),
  ];
  const model = mergedModels.at(-1);
  const modelsUsed = mergedModels.length > 1 ? mergedModels : undefined;
  return {
    ...(progress ? { progress } : {}),
    ...(model ? { model } : {}),
    ...(modelsUsed ? { modelsUsed } : {}),
  };
}

export class AntigravitySubagentController {
  private readonly lifecycle = new AntigravitySubagentLifecycle();
  private timer: NodeJS.Timeout | undefined;
  private deadline = 0;
  private disposed = false;
  private bindingFromTranscript = false;
  private readonly handled = new Set<string>();
  private readonly buffered = new Map<string, BufferedCompletion>();
  /** 已登记占位的 callId；真实 child 到达/超时/失败/中断时据此无重复地释放账本。 */
  private readonly placeholders = new Set<string>();
  private readonly detailIds = new Set<string>();
  private readonly callMeta = new Map<string, CallProgressMeta>();
  private readonly callToolNames = new Map<string, SwarmControlToolName>();
  /** 守护型 swarm 成员（`monitor`/`narrator`）：待从回合末转录补齐 `conversation_id`，不占后台活性账。 */
  private readonly unboundAuxiliary = new Map<string, { callId: string; title: string; rawInput: Record<string, unknown> }>();
  private readonly claimedAuxChildren = new Set<string>();
  private readonly consumedDispatchSteps = new Set<number>();
  /** 非本轮 `add` 新建、但在 Swarm 面板中处于 `working` 的成员活性键（按 wave 单调分配防 ledger tombstone）。 */
  private readonly swarmExtraWorking = new Map<string, { ledgerKey: string; title: string }>();
  private swarmExtraWaveSeq = 0;
  private swarmReconcileTimer: NodeJS.Timeout | undefined;
  private swarmParkedOnWait = false;
  private swarmDispatchedTurn = false;
  private swarmPostedTurn = false;
  private idleParkedTicks = 0;
  private readonly tailer = new AntigravitySubagentTranscriptTailer(() => ({
    cwd: () => this.host.cwd?.() ?? '',
    acpArgs: () => this.host.acpArgs?.() ?? ['acp'],
    env: () => this.host.env?.(),
    pollMs: () => this.host.pollMs,
    isDisposed: () => this.disposed || this.host.isDisposed(),
    onProgress: (callId, progress) => this.emitCardProgress(callId, progress),
  }));
  private flushScheduled = false;
  private _cardKernel: SubagentCardKernelController | undefined;

  constructor(private readonly hostRef: () => AntigravitySubagentControllerHost) {}

  private get host(): AntigravitySubagentControllerHost {
    return this.hostRef();
  }

  get cardKernel(): SubagentCardKernelController {
    this._cardKernel ??= new SubagentCardKernelController(
      this.host.subagentCardProfile ?? {
        cardMode: 'snapshot',
        closeDebounceMs: 0,
        splitCardsSupported: false,
        emitCancelOnInterrupt: true,
      },
    );
    return this._cardKernel;
  }

  get hasBindingPending(): boolean {
    return this.lifecycle.bindingPendingCount > 0;
  }

  get hasUnboundTranscriptBinding(): boolean {
    return this.hasAnyUnbound;
  }

  get hasPendingWork(): boolean {
    return (
      this.lifecycle.activeCallCount > 0 ||
      this.hasAnyUnbound ||
      this.swarmExtraWorking.size > 0 ||
      this.placeholders.size > 0 ||
      this.swarmReconcileTimer !== undefined
    );
  }

  private get hasAnyUnbound(): boolean {
    return this.lifecycle.bindingPendingCount > 0 || this.unboundAuxiliary.size > 0;
  }

  private hasActiveSwarmLifecycleCalls(): boolean {
    return this.lifecycle.hasActiveMatching((rawInput) => acpSwarmAction(rawInput) === 'add');
  }

  private ownerTurn(callId: string): number | undefined {
    return this.callMeta.get(callId)?.turnId ?? this.cardKernel.getTurnId(callId) ?? this.host.getTurnId?.();
  }

  /** 该 call 是否仍在等待原生证据；父代理据此让待绑定卡不占 `liveToolIds`。 */
  isBindingPending(callId: string): boolean {
    return this.lifecycle.isBindingPending(callId);
  }

  /** 自唤醒回合内，异步派发/待绑定/守护成员工具卡均不得阻塞父回合结束判定。 */
  isDetachedFromTurn(callId: string): boolean {
    return (
      this.lifecycle.isBindingPending(callId) ||
      this.lifecycle.isCallTracked(callId) ||
      this.unboundAuxiliary.has(callId)
    );
  }

  /** 回合结束钩子：转录投影收尾时补做绑定与对账；仅当无待绑定项时重置回合级标记。 */
  onTurnFinished(fromTranscript: boolean): void {
    if (fromTranscript) {
      this.bindFromTranscript();
      return;
    }
    if (this.hasAnyUnbound) {
      if (!this.host.isTurnActive?.() && !this.deadline) {
        this.deadline = Date.now() + this.host.bindTimeoutMs;
      }
      this.scheduleBinding();
      return;
    }
    this.resetTurnFlags();
    if (!this.host.isTurnActive?.() && this.hasIdleSwarmWorkToMonitor()) {
      this.scheduleSwarmReconcile(SWARM_IDLE_RECONCILE_INTERVAL_MS);
    }
  }

  hasChild(childId: string): boolean {
    return this.lifecycle.hasChild(childId);
  }

  /** watcher 去重用：该通知已经结算或已进入有界缓冲（Swarm 唤醒按 `childId#swarm:seq` 精确去重，支持多波次复醒）。 */
  isCompletionHandled(childId: string, msg?: AntigravitySubagentMessage): boolean {
    if (msg) return this.handled.has(this.handledKeyOf(msg.childId, msg.text));
    return this.handled.has(childId);
  }

  /** 读取该 callId 已收敛的子代理元数据（跨回合 `toolCards.clear()` 后仍保住权威 model）。 */
  observedSubagentMeta(callId: string): NonNullable<ToolCardContentInput['subagent']> | undefined {
    const active = this._cardKernel?.getCard(callId);
    if (active) return buildSubagentMetaFromRecord(active);
    return this._cardKernel?.currentState.closedMeta[callId];
  }

  /** 读取该子会话已知模型（优先转录实测模型，其次派发入参显式指定的模型），供配额故障跨通道判别。 */
  observedChildModel(childId: string): string | undefined {
    for (const meta of this.callMeta.values()) {
      if (!meta.transcriptIds.includes(childId)) continue;
      return meta.model ?? subagentViewOf(meta.rawInput, {}, 'in_progress')?.model;
    }
    return undefined;
  }

  /** 是否所有在途子代理均已明确运行在与父会话不同的模型通道上（用于拦截无归属日志的异通道误升级）。 */
  hasOnlyDifferentChannelWork(parentModel: string | undefined): boolean {
    const parentChannel = parentModel ? antigravityChannelForModel(parentModel) : 'unknown';
    if (parentChannel === 'unknown') return false;
    if (this.hasAnyUnbound || this.swarmExtraWorking.size > 0) return false;
    let trackedCount = 0;
    for (const meta of this.callMeta.values()) {
      const activeIds = meta.transcriptIds.filter((id) => this.lifecycle.hasChild(id));
      if (activeIds.length === 0) continue;
      trackedCount += activeIds.length;
      const model = meta.model ?? subagentViewOf(meta.rawInput, {}, 'in_progress')?.model;
      const ch = model ? antigravityChannelForModel(model) : 'unknown';
      if (ch === 'unknown' || ch === parentChannel) return false;
    }
    return trackedCount > 0;
  }

  private handledKeyOf(childId: string, text?: string): string {
    const wakeup = text ? parseSwarmWakeupMessage(text) : undefined;
    if (!wakeup) return childId;
    const scopeId = this.host.sessionId?.() || childId;
    return `${scopeId}#swarm:${String(wakeup.endSeq ?? wakeup.seq)}`;
  }

  private agentTypeForInput(rawInput: Record<string, unknown> | undefined): string {
    if (acpSwarmAction(rawInput) === 'add') return SWARM_WORKER_PROFILE;
    return subagentViewOf(rawInput, {}, 'in_progress')?.agentType ?? 'subagent';
  }

  private upsertBgDetail(taskId: string, title: string, agentType: string, callId?: string): void {
    // 仅 Swarm 业务成员需要实时镜像进 BackgroundTaskRegistry 供 countRunningSwarmTasks 汇总；
    // 普通 invoke_subagent 仍沿用既有 tool.upsert + deriveBackgroundTasks 派生路径，避免破坏回放快照与双份任务条目。
    if (agentType !== SWARM_WORKER_PROFILE) return;
    const emitIntent = this.host.emitIntent;
    if (!emitIntent) return;
    const now = Date.now();
    const task: BackgroundTaskView = {
      id: taskId,
      engine: 'antigravity',
      kind: 'subagent',
      status: 'running',
      title,
      startedAt: now,
      updatedAt: now,
      cancellable: false,
      tracking: 'live',
      ...(callId ? { link: { toolCallId: callId } } : {}),
      source: 'engine',
      detail: { agentType },
    };
    this.detailIds.add(taskId);
    emitIntent({ kind: 'background.task.upsert', task });
  }

  private settleBgDetail(taskId: string, status: BackgroundTaskStatus): void {
    if (!this.detailIds.delete(taskId)) return;
    this.host.emitIntent?.({
      kind: 'background.task.settled',
      taskId,
      status,
      endedAt: Date.now(),
    });
  }

  /**
   * ACP `tool_call{,_update}` 帧的派发/终态跟踪（原 `trackSubagentDispatch`）。
   * `isResult` = 该帧是父代理自己回填的完成结果（`extraContent.receipt === false`），
   * 正文里的 `conversationId` 不得再被认成新的派发证据。
   */
  dispatch(
    update: Record<string, unknown>,
    rawInput: Record<string, unknown> | undefined,
    status: ToolCallStatus | undefined,
    title: string,
    isResult = false,
  ): void {
    if (isResult) return;
    const callId = str(update.toolCallId);
    if (!callId) return;
    const host = this.host;
    const terminalStatus = status === 'completed' || status === 'failed' || status === 'canceled';
    const terminalFailure = status === 'failed' || status === 'canceled';
    const receiptStatus = acpToolStatus(update.status) ?? status;
    const canonicalTool = !isExplicitNonSwarmTool(update, rawInput)
      ? canonicalSwarmToolName(str(update.name)) ??
        canonicalSwarmToolName(antigravityArg(rawInput, 'toolName', 'name')) ??
        canonicalSwarmToolName(str(update.title)) ??
        this.callToolNames.get(callId) ??
        (acpSwarmWorkerAction(update, rawInput) ? 'swarm' : undefined)
      : undefined;
    if (canonicalTool) {
      if (terminalStatus) this.callToolNames.delete(callId);
      else this.callToolNames.set(callId, canonicalTool);
    }
    if (canonicalTool === 'swarm_wait' && receiptStatus === 'completed') {
      this.swarmParkedOnWait = true;
    } else if (canonicalTool === 'post_message' && receiptStatus === 'completed') {
      const posted = antigravityArg(rawInput, 'message', 'text') ?? '';
      if (posted.length > 0 && !isSwarmDonePost(posted)) this.swarmPostedTurn = true;
    }
    const isSwarmControlTool = canonicalTool !== undefined;

    const kind = acpToolKind(update.kind, rawInput, title, str(update.name));
    const frameChildIds = acpSubagentConversationIds(update);
    if (terminalFailure) {
      // 普通工具（含标题里带 invoke_subagent 子串的命令）失败不碰子代理账，仅维持既有后台观察。
      if (kind !== 'task') {
        if (!this.hasAnyUnbound) this.maybeStartWatching();
        return;
      }
      // 派发占位不是真实成员：失败只撤销占位，不能播完成快照。
      this.releasePlaceholder(callId);
      this.unboundAuxiliary.delete(callId);
      this.tailer.forgetCall(callId);
      this.callMeta.delete(callId);
      const owned = this.lifecycle.forget(callId);
      const revoked = new Set(owned);
      const cancelStatus: BackgroundTaskStatus = status === 'failed' ? 'failed' : 'canceled';
      for (const childId of owned) {
        host.background.revoke(childId);
        this.settleBgDetail(childId, cancelStatus);
      }
      // 失败帧常常不带 rawOutput：本帧 ids 只有在确认是异步派发时才并入清理。
      if (isInvokeSubagent(rawInput, update) || acpSwarmWorkerAction(update, rawInput)) {
        for (const childId of frameChildIds) {
          if (revoked.has(childId)) continue;
          revoked.add(childId);
          host.background.revoke(childId);
          this.settleBgDetail(childId, cancelStatus);
        }
      }
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'settled',
        toolCallId: callId,
        status,
        emitFrame: false,
      });
      this.clearIfNoPending();
      if (!this.hasAnyUnbound) this.maybeStartWatching();
      return;
    }
    if (kind !== 'task') {
      if (isSwarmControlTool && status === 'completed') {
        this.reconcileSwarmFromDisk(false);
      }
      return;
    }
    // `monitor` / `narrator` 守护成员没有交付终态：不登记后台账本，仅在拿到子会话 id 或 completed 空回执时挂载过程流寻址。
    if (acpSwarmAuxiliaryAction(update, rawInput)) {
      if (frameChildIds.length > 0) {
        this.unboundAuxiliary.delete(callId);
        for (const id of frameChildIds) rememberBounded(this.claimedAuxChildren, id, MAX_TRACKED_EVIDENCE_KEYS);
      } else if (receiptStatus === 'completed') {
        this.unboundAuxiliary.set(callId, { callId, title, rawInput: rawInput ?? {} });
      }
      this.clearIfNoPending();
      if (frameChildIds.length === 0) this.tryBindDuringTurn();
      return;
    }
    if (!acpSubagentIsDetached(update, rawInput, receiptStatus)) return;
    if (frameChildIds.length === 0 && receiptStatus !== 'completed') return;
    if (acpSwarmWorkerAction(update, rawInput)) {
      this.swarmDispatchedTurn = true;
    }
    const added = this.lifecycle.track({ callId, title, rawInput: rawInput ?? {} }, frameChildIds);
    const agentType = this.agentTypeForInput(rawInput);
    if (added.length > 0) {
      // 真实 child 已到：先撤销占位再登记，账本净增仍是一个任务。
      this.releasePlaceholder(callId);
      for (const childId of added) {
        host.background.register(childId, { title });
        this.upsertBgDetail(childId, title, agentType, callId);
      }
      this.recordCallChildren(callId, title, rawInput ?? {}, added);
      const turnId = this.ownerTurn(callId);
      this.tailer.track(callId, added);
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'opened',
        toolCallId: callId,
        ...(turnId !== undefined ? { turnId } : {}),
        title,
        isBackground: true,
        transcriptIds: [...added],
        emitFrame: false,
      });
    } else if (frameChildIds.length === 0 && this.lifecycle.isBindingPending(callId)) {
      // 空回执没有 child 可登记：先占一条 `call:<id>`，让 backgroundPending 有
      // 可撤销/可结算的账，而不是一个永远无法 drain 的布尔值。
      this.ensurePlaceholder(callId, title, agentType);
      this.recordCallChildren(callId, title, rawInput ?? {}, []);
      const turnId = this.ownerTurn(callId);
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'opened',
        toolCallId: callId,
        ...(turnId !== undefined ? { turnId } : {}),
        title,
        isBackground: true,
        emitFrame: false,
      });
    }
    this.clearIfNoPending();
    if (added.length > 0) this.scheduleFlush();
    if (frameChildIds.length === 0) this.tryBindDuringTurn();
  }

  private tryBindDuringTurn(): void {
    const turnActive = this.host.isTurnActive?.() ?? false;
    if (turnActive) this.deadline = 0;
    if (this.bindingFromTranscript || !this.hasAnyUnbound || !this.host.transcript.peekSubagentDispatches) return;
    this.bindFromTranscript({ activeTurn: turnActive });
    if (this.hasAnyUnbound) this.scheduleBinding();
  }

  /** 用原生转录证据补齐空回执的子会话 id（支持活跃回合只读探测与回合末全量绑定）。 */
  bindFromTranscript(opts?: { activeTurn?: boolean; reconcileTurnEnd?: boolean }): void {
    if (this.bindingFromTranscript) return;
    const host = this.host;
    const activeTurn = opts?.activeTurn ?? false;
    const evidences = (
      activeTurn
        ? host.transcript.peekSubagentDispatches?.()
        : host.transcript.turnEndSubagentDispatches()
    ) ?? [];
    this.bindingFromTranscript = true;
    try {
      for (const evidence of evidences) {
        if (this.consumedDispatchSteps.has(evidence.resultStepIndex)) continue;
        if (this.bindAuxiliaryFromEvidence(evidence)) {
          rememberBounded(this.consumedDispatchSteps, evidence.resultStepIndex, MAX_TRACKED_EVIDENCE_KEYS);
          continue;
        }
        const bound = this.lifecycle.bind(evidence);
        if (!bound) continue;
        rememberBounded(this.consumedDispatchSteps, evidence.resultStepIndex, MAX_TRACKED_EVIDENCE_KEYS);
        log.info('engine.antigravity', 'subagent dispatch bound', {
          callId: bound.callId,
          children: bound.childIds.length,
          step: evidence.resultStepIndex,
        });
        const ownerTurnId = this.ownerTurn(bound.callId);
        // 走父代理的 upsertTool（而不是直接 track）：rawOutput 里的 childIds 会在
        // 同一条工具卡管道里回到 dispatch，撤销占位、登记 background 并保持卡片运行态。
        host.upsertTool({
          toolCallId: bound.callId,
          title: bound.title,
          status: 'in_progress',
          rawInput: bound.rawInput,
          rawOutput: bound.childIds.map((conversationId) => ({ conversationId })),
        }, true, undefined, undefined, ownerTurnId);
      }
    } finally {
      this.bindingFromTranscript = false;
    }
    // 绑定完成后才冲刷：此刻 upsert 已返回，不会在它的栈内嵌套写完成帧。
    this.flushBuffered();
    if (activeTurn || opts?.reconcileTurnEnd === false) {
      if (!this.hasAnyUnbound) this.clearBinding();
      if (!activeTurn) this.maybeStartWatching();
      return;
    }
    if (this.hasAnyUnbound) {
      this.reconcileSwarmFromDisk(false);
      return;
    }
    this.reconcileSwarmFromDisk(true);
    this.resetTurnFlags();
    this.clearBinding();
    this.maybeStartWatching();
  }

  /** 有界重试绑定：活跃回合只轮询探测、不计时超时；回合结束后在 `bindTimeoutMs` 内仍无证据才降级 detached。 */
  scheduleBinding(): void {
    const host = this.host;
    if (this.disposed || host.isDisposed()) return;
    if (this.timer || (this.lifecycle.bindingPendingCount === 0 && this.unboundAuxiliary.size === 0)) return;
    const turnActive = host.isTurnActive?.() ?? false;
    if (turnActive) this.deadline = 0;
    else if (!this.deadline) this.deadline = Date.now() + host.bindTimeoutMs;
    const delay = turnActive
      ? host.pollMs
      : Math.max(0, Math.min(host.pollMs, this.deadline - Date.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.host.isDisposed()) return;
      const activeNow = this.host.isTurnActive?.() ?? false;
      if (activeNow) {
        this.deadline = 0;
        this.bindFromTranscript({ activeTurn: true });
      } else {
        if (!this.deadline) this.deadline = Date.now() + this.host.bindTimeoutMs;
        this.host.transcript.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
        this.bindFromTranscript();
      }
      if (this.lifecycle.bindingPendingCount === 0 && this.unboundAuxiliary.size === 0) return;
      if (!activeNow && this.deadline > 0 && Date.now() >= this.deadline) {
        log.warn('engine.antigravity', 'subagent dispatch binding timed out', {
          pending: this.lifecycle.bindingPendingCount,
          auxiliary: this.unboundAuxiliary.size,
        });
        this.detachUnbound();
        return;
      }
      this.scheduleBinding();
    }, delay);
    this.timer.unref?.();
  }

  /** 证据不足：显式收卡为 detached，不再等待（原 `detachUnboundSubagents`）。 */
  detachUnbound(): void {
    const host = this.host;
    this.clearSwarmReconcile();
    this.unboundAuxiliary.clear();
    for (const call of this.lifecycle.detachUnbound()) {
      const ownerTurnId = this.ownerTurn(call.callId);
      // 用 terminated 快照收口占位，deferred completion 不会只看到 reset。
      this.settlePlaceholder(call.callId, call.title);
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'settled',
        toolCallId: call.callId,
        ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
        title: call.title,
        status: 'completed',
        isBackground: false,
        receipt: true,
        bgTracking: 'detached',
        immediate: true,
        emitFrame: false,
      });
      host.upsertTool({
        toolCallId: call.callId,
        title: call.title,
        status: 'completed',
        rawInput: call.rawInput,
      }, true, { background: false, receipt: true, bgTracking: 'detached' }, undefined, ownerTurnId);
    }
    this.reconcileSwarmFromDisk(true);
    this.resetTurnFlags();
    this.clearBinding();
    this.maybeStartWatching();
  }

  /**
   * 子代理完成通知（原 `settleSubagentCompletion`）。返回是否接受该通知：
   * 重复通知返回 false；未知 child 先有界缓冲并返回 true，登记/绑定后冲刷。
   * 日志与是否接续由父代理决定。
   */
  complete(message: AntigravitySubagentMessage, opts?: { expectContinuation?: boolean }): boolean {
    const swarmWakeup = parseSwarmWakeupMessage(message.text);
    const handledKey = this.handledKeyOf(message.childId, message.text);
    const allowContinuation = opts?.expectContinuation !== false;
    let targetChildId = message.childId;
    let expectContinuation = allowContinuation;
    if (swarmWakeup) {
      const resolved = this.lookupSwarmPost(swarmWakeup.seq, message.childId, swarmWakeup.endSeq);
      if (resolved.snapshot.status !== 'ok') {
        const seen = this.handled.has(handledKey);
        this.rememberHandled(handledKey);
        return !seen;
      }
      this.syncExtraSwarmWorking(resolved.snapshot);
      const coord = resolved.snapshot.members.find((m) => isSwarmCoordinator(m));
      const anyWorking = resolved.snapshot.members.some((m) => m.state === 'working');
      const hasUnread = resolved.snapshot.headSeq > (coord?.lastReadSeq ?? 0);
      expectContinuation = allowContinuation && !resolved.snapshot.swarmDone && (anyWorking || hasUnread);

      const authorMember = resolved.post?.agent
        ? resolved.snapshot.members.find((m) => m.name === resolved.post?.agent)
        : undefined;
      const nonCoordAuthor = authorMember && !isSwarmCoordinator(authorMember) ? authorMember : undefined;
      const nonCoordSender = resolved.member && !isSwarmCoordinator(resolved.member) ? resolved.member : undefined;
      const targetMember = nonCoordAuthor ?? nonCoordSender;
      if (targetMember?.conversationId) {
        targetChildId = targetMember.conversationId;
      }
      if (targetMember?.auxiliary) {
        const seen = this.handled.has(handledKey);
        this.rememberHandled(handledKey);
        return !seen && allowContinuation && (!resolved.snapshot.swarmDone && (anyWorking || hasUnread));
      }
      const finished = Boolean(
        (resolved.post && isSwarmDonePost(resolved.post.text)) ||
        targetMember?.completed ||
        targetMember?.killed ||
        resolved.snapshot.swarmDone,
      );
      if (!finished) {
        const seen = this.handled.has(handledKey);
        this.rememberHandled(handledKey);
        return !seen;
      }
      let postText = resolved.post?.text;
      if (
        targetMember?.conversationId &&
        (resolved.post?.agent !== targetMember.name ||
          (!isSwarmDonePost(postText ?? '') && targetMember.completed))
      ) {
        const memberLatest = this.lookupSwarmPost(undefined, targetMember.conversationId);
        postText = memberLatest.post?.text ?? postText;
      }
      message = {
        childId: targetChildId,
        text: postText ?? (targetMember?.killed ? 'Retired' : ''),
      };
    }
    const alreadyHandled = this.handled.has(handledKey);
    this.rememberHandled(handledKey);
    if (!this.lifecycle.hasChild(targetChildId)) {
      if (alreadyHandled) return false;
      // 多波次复醒成员或成员自建 helper：不再向 buffered 挂孤立完成项，按是否仍需接续决定是否放行唤醒。
      if (swarmWakeup && !this.hasBindingPending) return expectContinuation;
      this.bufferCompletion(message, expectContinuation);
      return true;
    }
    this.buffered.delete(targetChildId);
    return this.settleCompletion(message, expectContinuation);
  }

  /** 进程重签 / 异常退出：全部在途卡按取消收口，保留任务书与 transcriptIds。 */
  interrupt(): void {
    this.settleAll('canceled');
  }

  failWorker(failure: AntigravitySubagentFailure): {
    accepted: boolean;
    owned: boolean;
    childModel?: string;
  } {
    const handledKey = `worker-failure:${failure.childId}:${failure.detail}`;
    if (this.handled.has(handledKey)) return { accepted: false, owned: false };
    this.rememberHandled(handledKey);
    if (this.lifecycle.hasChild(failure.childId)) {
      const childModel = this.detachParkedChild(failure.childId, failure);
      return {
        accepted: true,
        owned: true,
        ...(childModel ? { childModel } : {}),
      };
    }
    this.host.background.settle({
      key: failure.childId,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.settleBgDetail(failure.childId, 'failed');
    return { accepted: true, owned: false };
  }

  /** 账号级终态失败：全部在途卡带同一原因按失败收口，迟到完成不得复活任务。 */
  failAll(errorMessage: string): void {
    this.settleAll('failed', errorMessage);
  }

  private settleAll(status: 'canceled' | 'failed', errorMessage?: string): void {
    const failed = status === 'failed';
    this.clearBinding();
    this.clearSwarmReconcile();
    const snapshots = this.tailer.interruptAll();
    const prevCallMeta = new Map(this.callMeta);
    this.callMeta.clear();
    this.callToolNames.clear();
    this.unboundAuxiliary.clear();
    this.revokeAllSwarmExtraWorking();
    this.resetTurnFlags();
    const { active, unbound } = this.lifecycle.interrupt({ rememberSettled: failed });
    if (failed) {
      for (const call of active) {
        for (const childId of call.transcriptIds) this.rememberHandled(childId);
      }
    }
    this.buffered.clear();
    for (const call of [...active, ...unbound]) this.settlePlaceholder(call.callId, call.title, status);
    let tracked = 0;
    for (const call of active) {
      for (const childId of call.tracked) {
        tracked += 1;
        this.host.background.revoke(childId);
        this.settleBgDetail(childId, status);
      }
    }
    for (const call of [...active, ...unbound]) {
      const tail = splitTailSnapshot(snapshots.get(call.callId), prevCallMeta.get(call.callId));
      const ownerTurnId = prevCallMeta.get(call.callId)?.turnId ?? this.cardKernel.getTurnId(call.callId);
      const subagent = this.buildSubagentMeta(call.transcriptIds, tail);
      this.host.upsertTool({
        toolCallId: call.callId,
        title: call.title,
        status,
        rawInput: call.rawInput,
        ...(errorMessage !== undefined
          ? { content: [{ type: 'content', content: { type: 'text', text: errorMessage } }] }
          : {}),
      }, true, {
        background: false,
        ...(errorMessage !== undefined ? { receipt: false, text: errorMessage } : {}),
        ...(tail.progress ? { progress: tail.progress } : {}),
        ...(subagent ? { subagent } : {}),
      }, status, ownerTurnId);
    }
    if (!failed) this.cardKernel.submit({ kind: 'subagent.control', op: 'cancel-all', forceEmit: false });
    log.warn('engine.antigravity', failed ? 'subagent dispatch failed' : 'subagent dispatch interrupted', {
      active: active.length,
      unbound: unbound.length,
      tracked,
    });
  }

  /** 释放：清定时器与全部状态；不写卡，也不动账本（父侧负责 rollback）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearBinding();
    this.clearSwarmReconcile();
    this.tailer.dispose();
    this.callMeta.clear();
    this.callToolNames.clear();
    this.unboundAuxiliary.clear();
    this.claimedAuxChildren.clear();
    this.consumedDispatchSteps.clear();
    this.swarmExtraWorking.clear();
    this.resetTurnFlags();
    this.lifecycle.clear();
    this.buffered.clear();
    this.handled.clear();
    this.placeholders.clear();
    if (this.detailIds.size > 0) {
      this.detailIds.clear();
      this.host.emitIntent?.({ kind: 'background.task.reset' });
    }
    this._cardKernel?.submit({ kind: 'subagent.control', op: 'reset' });
    this.flushScheduled = false;
  }

  private settleCompletion(message: AntigravitySubagentMessage, expectContinuation = true): boolean {
    const result = this.lifecycle.complete(message.childId, message.text);
    if (!result) return false;
    const prevMeta = this.callMeta.get(result.callId);
    const tail = splitTailSnapshot(
      this.tailer.settleChild(
        message.childId,
        !this.disposed && !this.host.isDisposed(),
      ),
      prevMeta,
    );
    const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(result.callId) ?? this.host.getTurnId?.();
    if (result.done) {
      this.callMeta.delete(result.callId);
    } else {
      this.callMeta.set(result.callId, {
        ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
        title: result.title,
        rawInput: result.rawInput,
        transcriptIds: [...(prevMeta?.transcriptIds ?? result.transcriptIds)],
        ...(tail.model ? { model: tail.model } : {}),
        ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
      });
    }
    // 先 lifecycle 后账本：账本被 rollback / tombstone 时真实结果仍要写卡。
    this.host.background.settle({
      key: message.childId,
      onUnderflow: 'compensate',
      expectContinuation,
    });
    this.settleBgDetail(message.childId, 'completed');
    this.emitSubagentCardWithTail({
      callId: result.callId,
      title: result.title,
      rawInput: result.rawInput,
      status: result.done ? 'completed' : 'in_progress',
      phase: result.done ? 'settled' : 'progress',
      transcriptIds: result.transcriptIds,
      tail,
      isBackground: !result.done,
      bgTracking: 'live',
      receipt: false,
      text: result.text,
      ...(result.done ? { summary: result.text } : {}),
      ...(ownerTurnId !== undefined ? { signalTurnId: ownerTurnId, upsertTurnId: ownerTurnId } : {}),
    });
    return true;
  }

  private recordCallChildren(
    callId: string,
    title: string,
    rawInput: Record<string, unknown>,
    added: readonly string[],
  ): void {
    const prev = this.callMeta.get(callId);
    const turnId = prev?.turnId ?? this.cardKernel.getTurnId(callId) ?? this.host.getTurnId?.();
    const ids = prev ? [...prev.transcriptIds] : [];
    for (const id of added) {
      if (!ids.includes(id)) ids.push(id);
    }
    this.callMeta.set(callId, {
      ...(turnId !== undefined ? { turnId } : {}),
      title: title || prev?.title || callId,
      rawInput: Object.keys(rawInput).length > 0 ? rawInput : (prev?.rawInput ?? {}),
      transcriptIds: ids,
      ...(prev?.model ? { model: prev.model } : {}),
      ...(prev?.modelsUsed ? { modelsUsed: prev.modelsUsed } : {}),
    });
  }

  private emitCardProgress(
    callId: string,
    snap: AntigravitySubagentTailSnapshot,
  ): void {
    if (this.disposed || this.host.isDisposed()) return;
    const meta = this.callMeta.get(callId);
    if (!meta) return;
    const ownerTurnId = meta.turnId ?? this.cardKernel.getTurnId(callId) ?? this.host.getTurnId?.();
    const tail = splitTailSnapshot(snap, meta);
    if (tail.model && (tail.model !== meta.model || tail.modelsUsed?.length !== meta.modelsUsed?.length)) {
      this.callMeta.set(callId, {
        ...meta,
        model: tail.model,
        ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
      });
    }
    this.emitSubagentCardWithTail({
      callId,
      title: meta.title,
      rawInput: meta.rawInput,
      status: 'in_progress',
      phase: 'progress',
      transcriptIds: meta.transcriptIds,
      tail,
      isBackground: true,
      bgTracking: 'live',
      ...(ownerTurnId !== undefined ? { signalTurnId: ownerTurnId, upsertTurnId: ownerTurnId } : {}),
    });
  }

  private buildSubagentMeta(
    transcriptIds: readonly string[],
    tail: { model?: string; modelsUsed?: string[] },
    baseSubagent?: ToolCardContentInput['subagent'],
  ): ToolCardContentInput['subagent'] | undefined {
    const hasIds = transcriptIds.length > 0;
    if (!baseSubagent && !hasIds && !tail.model) return undefined;
    const primaryId = transcriptIds[0];
    const sessionFile = primaryId ? this.resolveSessionFile(primaryId) : undefined;
    return {
      ...(baseSubagent ?? {}),
      ...(hasIds ? { transcriptIds: [...transcriptIds] } : {}),
      ...(sessionFile ? { sessionFile } : {}),
      ...(tail.model
        ? {
            model: tail.model,
            modelSource: 'engine' as const,
            ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
          }
        : {}),
    };
  }

  private emitSubagentCardWithTail(opts: {
    callId: string;
    title: string;
    rawInput: Record<string, unknown>;
    status: 'in_progress' | 'completed' | 'failed' | 'canceled';
    phase: 'progress' | 'settled';
    transcriptIds: readonly string[];
    tail: ReturnType<typeof splitTailSnapshot>;
    isBackground: boolean;
    bgTracking: 'live' | 'detached';
    receipt?: boolean;
    text?: string;
    summary?: string;
    forcedStatus?: 'in_progress' | 'completed' | 'failed' | 'canceled';
    signalTurnId?: number;
    upsertTurnId?: number;
  }): void {
    const subagent = this.buildSubagentMeta(
      opts.transcriptIds,
      opts.tail,
      subagentViewOf(opts.rawInput, {}, opts.status),
    );
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: opts.phase,
      toolCallId: opts.callId,
      ...(opts.signalTurnId !== undefined ? { turnId: opts.signalTurnId } : {}),
      title: opts.title,
      ...(opts.phase === 'settled' ? { status: opts.status, immediate: true } : {}),
      ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
      isBackground: opts.isBackground,
      ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}),
      bgTracking: opts.bgTracking,
      ...(subagent?.transcriptIds ? { transcriptIds: subagent.transcriptIds } : {}),
      ...(subagent?.sessionFile ? { sessionFile: subagent.sessionFile } : {}),
      ...(opts.tail.model ? { model: opts.tail.model, modelSource: 'engine' } : {}),
      ...(opts.tail.modelsUsed ? { modelsUsed: opts.tail.modelsUsed } : {}),
      ...(opts.tail.progress?.line !== undefined ? { line: opts.tail.progress.line } : {}),
      ...(opts.tail.progress?.transcript ? { transcript: opts.tail.progress.transcript } : {}),
      emitFrame: false,
    });
    this.host.upsertTool(
      {
        toolCallId: opts.callId,
        title: opts.title,
        status: opts.status,
        rawInput: opts.rawInput,
        ...(opts.text !== undefined
          ? { content: [{ type: 'content', content: { type: 'text', text: opts.text } }] }
          : {}),
      },
      true,
      {
        background: opts.isBackground,
        ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}),
        bgTracking: opts.bgTracking,
        ...(opts.text !== undefined ? { text: opts.text } : {}),
        ...(opts.tail.progress ? { progress: opts.tail.progress } : {}),
        ...(subagent ? { subagent } : {}),
      },
      opts.forcedStatus,
      opts.upsertTurnId,
    );
  }

  private resolveSessionFile(childId: string): string | undefined {
    const acpArgs = this.host.acpArgs?.() ?? ['acp'];
    const env = this.host.env?.();
    return resolveAntigravityTranscriptFile(childId, acpArgs, env)
      ?? antigravityTranscriptCandidates(childId, acpArgs, env)[0];
  }

  private bufferCompletion(message: AntigravitySubagentMessage, expectContinuation = true): void {
    // 先冲刷已归属结果并清掉真正未归属的过期条目，再为新通知腾位置。
    this.flushBuffered();
    this.buffered.delete(message.childId);
    if (this.buffered.size >= MAX_BUFFERED_COMPLETIONS) {
      const oldest = this.buffered.keys().next().value;
      if (oldest !== undefined) this.buffered.delete(oldest);
    }
    this.buffered.set(message.childId, {
      text: message.text,
      expiresAt: Date.now() + this.host.bindTimeoutMs,
      ...(expectContinuation === false ? { expectContinuation: false } : {}),
    });
  }

  /**
   * 已归属 child 的过期通知仍要补结算（绑定成功不能被缓冲过期否决）；
   * 只有真正无归属的条目才按过期丢弃，绝不按任务书猜归属。
   */
  private flushBuffered(): void {
    const now = Date.now();
    for (const [childId, entry] of [...this.buffered]) {
      if (!this.lifecycle.hasChild(childId)) continue;
      this.buffered.delete(childId);
      this.settleCompletion({ childId, text: entry.text }, entry.expectContinuation ?? true);
    }
    if (this.lifecycle.bindingPendingCount > 0) return;
    for (const [childId, entry] of [...this.buffered]) {
      if (entry.expiresAt <= now) this.buffered.delete(childId);
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.buffered.size === 0) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      if (this.disposed) return;
      this.flushBuffered();
    });
  }

  private rememberHandled(childId: string): void {
    rememberBounded(this.handled, childId);
  }

  private ensurePlaceholder(callId: string, title: string, agentType: string): void {
    const key = placeholderKey(callId);
    // 账本按键去重：重复空回执不会重复占活；Set 只记「本控制器登记过」。
    this.host.background.register(key, { title });
    this.upsertBgDetail(key, title, agentType, callId);
    this.placeholders.add(callId);
  }

  private releasePlaceholder(callId: string): void {
    if (!this.placeholders.delete(callId)) return;
    const key = placeholderKey(callId);
    this.host.background.revoke(key);
    this.settleBgDetail(key, 'canceled');
  }

  private settlePlaceholder(callId: string, title: string, status: BackgroundTaskStatus = 'completed'): void {
    if (!this.placeholders.delete(callId)) return;
    const key = placeholderKey(callId);
    this.host.background.settle({
      key,
      title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.settleBgDetail(key, status);
  }

  private clearIfNoPending(): void {
    if (this.lifecycle.bindingPendingCount === 0 && this.unboundAuxiliary.size === 0) {
      this.clearBinding();
    }
  }

  private clearBinding(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.deadline = 0;
  }

  private bindAuxiliaryFromEvidence(evidence: {
    rawInput: Record<string, unknown>;
    childIds: readonly string[];
  }): boolean {
    if (
      acpSwarmAction(evidence.rawInput) !== 'add' ||
      evidence.childIds.length === 0 ||
      evidence.childIds.some((id) => this.claimedAuxChildren.has(id) || this.lifecycle.wasChildClaimed(id))
    ) {
      return false;
    }
    const matches = [...this.unboundAuxiliary.values()].filter((entry) =>
      sameSwarmAddInput(entry.rawInput, evidence.rawInput),
    );
    if (matches.length !== 1) return false;
    const target = matches[0]!;
    this.unboundAuxiliary.delete(target.callId);
    for (const id of evidence.childIds) rememberBounded(this.claimedAuxChildren, id, MAX_TRACKED_EVIDENCE_KEYS);
    const primaryId = evidence.childIds[0];
    const sessionFile = primaryId ? this.resolveSessionFile(primaryId) : undefined;
    this.host.upsertTool(
      {
        toolCallId: target.callId,
        title: target.title,
        status: 'completed',
        rawInput: target.rawInput,
        rawOutput: evidence.childIds.map((conversationId) => ({ conversationId })),
      },
      true,
      {
        background: false,
        receipt: true,
        bgTracking: 'detached',
        subagent: {
          transcriptIds: [...evidence.childIds],
          ...(sessionFile ? { sessionFile } : {}),
        },
      },
      undefined,
    );
    return true;
  }

  private lookupSwarmPost(seq: number | undefined, memberConversationId: string, endSeq?: number) {
    return lookupSwarmBoardPostSync({
      engineSessionId: this.host.sessionId?.(),
      acpArgs: this.host.acpArgs?.() ?? ['acp'],
      env: this.host.env?.(),
      ...(seq !== undefined ? { seq } : {}),
      ...(endSeq !== undefined ? { endSeq } : {}),
      memberConversationId,
    });
  }

  private reconcileSwarmFromDisk(atTurnEnd: boolean, fromTimer = false): void {
    const engineSessionId = this.host.sessionId?.();
    if (!engineSessionId || this.disposed || this.host.isDisposed()) return;
    const snap = readSwarmSnapshotSync({
      engineSessionId,
      acpArgs: this.host.acpArgs?.() ?? ['acp'],
      env: this.host.env?.(),
      runtimeLive: true,
    });
    if (snap.status !== 'ok') {
      if ((atTurnEnd && this.swarmPostedTurn) || (!this.host.isTurnActive?.() && this.hasIdleSwarmWorkToMonitor())) {
        this.scheduleSwarmReconcile(atTurnEnd ? SWARM_POST_RECONCILE_DELAY_MS : SWARM_IDLE_RECONCILE_INTERVAL_MS);
      }
      return;
    }

    const coord = snap.members.find((m) => isSwarmCoordinator(m));
    const anyWorking = snap.members.some((m) => m.state === 'working');
    const coordCaughtUp = !coord || snap.headSeq <= (coord.lastReadSeq ?? 0);
    const hasUnread = !coordCaughtUp;
    const allParkedAfterReply =
      atTurnEnd &&
      !this.swarmParkedOnWait &&
      !this.swarmDispatchedTurn &&
      !this.swarmPostedTurn &&
      !anyWorking &&
      coordCaughtUp;

    for (const member of snap.members) {
      if (!member.conversationId || isSwarmCoordinator(member)) continue;
      if (!this.lifecycle.hasChild(member.conversationId)) continue;
      if (member.auxiliary) {
        // 混合派发批次（如 [monitor, coder]）里的守护成员立即从 remaining/ledger 抽离，仅留普通工人等待终态。
        this.settleCompletion({ childId: member.conversationId, text: '' }, false);
        continue;
      }
      if (member.completed || member.killed || snap.swarmDone) {
        const lookup = this.lookupSwarmPost(member.completed ? undefined : member.lastPostSeq, member.conversationId);
        const text = lookup.post?.text ?? (member.killed ? 'Retired' : '');
        if (member.lastPostSeq !== undefined) {
          this.rememberHandled(`${engineSessionId}#swarm:${String(member.lastPostSeq)}`);
          this.rememberHandled(`${member.conversationId}#swarm:${String(member.lastPostSeq)}`);
        } else {
          this.rememberHandled(member.conversationId);
        }
        this.buffered.delete(member.conversationId);
        this.settleCompletion(
          { childId: member.conversationId, text },
          !snap.swarmDone && !allParkedAfterReply && (anyWorking || hasUnread),
        );
        continue;
      }
      if (allParkedAfterReply) {
        this.detachParkedChild(member.conversationId);
      }
    }

    if (
      !atTurnEnd &&
      fromTimer &&
      !this.host.isTurnActive?.() &&
      !this.hasAnyUnbound &&
      !anyWorking &&
      coordCaughtUp &&
      !snap.swarmDone &&
      this.hasActiveSwarmLifecycleCalls()
    ) {
      this.idleParkedTicks += 1;
      if (this.idleParkedTicks >= 2) {
        for (const member of snap.members) {
          if (!member.conversationId || member.auxiliary || isSwarmCoordinator(member)) continue;
          if (!this.lifecycle.hasChild(member.conversationId)) continue;
          this.detachParkedChild(member.conversationId);
        }
        this.idleParkedTicks = 0;
      }
    } else {
      this.idleParkedTicks = 0;
    }

    this.syncExtraSwarmWorking(snap);
    if (snap.swarmDone) {
      this.clearSwarmReconcile();
    } else if (atTurnEnd && this.swarmPostedTurn && !anyWorking) {
      this.scheduleSwarmReconcile(SWARM_POST_RECONCILE_DELAY_MS);
    } else if (this.swarmExtraWorking.size > 0 || (!this.host.isTurnActive?.() && this.hasActiveSwarmLifecycleCalls())) {
      this.scheduleSwarmReconcile(SWARM_IDLE_RECONCILE_INTERVAL_MS);
    } else {
      this.clearSwarmReconcile();
    }
    if (this.swarmExtraWorking.size > 0) this.maybeStartWatching();
  }

  private hasIdleSwarmWorkToMonitor(): boolean {
    return this.swarmExtraWorking.size > 0 || this.hasActiveSwarmLifecycleCalls();
  }

  private detachParkedChild(childId: string, failure?: AntigravitySubagentFailure): string | undefined {
    const detached = this.lifecycle.detachChild(childId);
    if (!detached) return undefined;
    this.buffered.delete(childId);
    const prevMeta = this.callMeta.get(detached.callId);
    const tail = splitTailSnapshot(
      this.tailer.settleChild(childId, !this.disposed && !this.host.isDisposed()),
      prevMeta,
    );
    const resolvedChildModel =
      tail.model ?? prevMeta?.model ?? subagentViewOf(detached.rawInput, {}, 'in_progress')?.model;
    this.host.background.settle({
      key: childId,
      title: detached.title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.settleBgDetail(childId, failure ? 'failed' : 'completed');
    if (!detached.detached) {
      if (prevMeta && tail.model) {
        this.callMeta.set(detached.callId, {
          ...prevMeta,
          model: tail.model,
          ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
        });
      }
      return resolvedChildModel;
    }
    this.callMeta.delete(detached.callId);
    const status = failure ? 'failed' : 'completed';
    const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(detached.callId) ?? this.host.getTurnId?.();
    this.emitSubagentCardWithTail({
      callId: detached.callId,
      title: detached.title,
      rawInput: detached.rawInput,
      status,
      phase: 'settled',
      transcriptIds: detached.transcriptIds,
      tail,
      isBackground: false,
      bgTracking: failure ? 'live' : 'detached',
      receipt: !failure,
      ...(failure ? { text: failure.detail, summary: failure.detail, forcedStatus: status } : {}),
      ...(failure && ownerTurnId !== undefined ? { signalTurnId: ownerTurnId, upsertTurnId: ownerTurnId } : {}),
    });
    return resolvedChildModel;
  }

  private resetTurnFlags(): void {
    this.swarmParkedOnWait = false;
    this.swarmDispatchedTurn = false;
    this.swarmPostedTurn = false;
    this.idleParkedTicks = 0;
  }

  private maybeStartWatching(): void {
    if (!this.disposed && this.host.canWatch()) {
      this.host.transcript.startWatching();
    }
  }

  private scheduleSwarmReconcile(delayMs = SWARM_POST_RECONCILE_DELAY_MS): void {
    if (this.swarmReconcileTimer || this.disposed || this.host.isDisposed()) return;
    this.swarmReconcileTimer = setTimeout(() => {
      this.swarmReconcileTimer = undefined;
      if (this.disposed || this.host.isDisposed()) return;
      this.reconcileSwarmFromDisk(false, true);
    }, delayMs);
    this.swarmReconcileTimer.unref?.();
  }

  private clearSwarmReconcile(): void {
    if (this.swarmReconcileTimer) clearTimeout(this.swarmReconcileTimer);
    this.swarmReconcileTimer = undefined;
  }

  private syncExtraSwarmWorking(snap: SwarmSnapshot): void {
    const activeExtra = new Map<string, string>();
    if (!snap.swarmDone) {
      for (const member of snap.members) {
        if (isSwarmCoordinator(member) || member.auxiliary || !member.conversationId) continue;
        if (member.completed || member.killed || member.state !== 'working') continue;
        if (this.lifecycle.hasChild(member.conversationId)) continue;
        if (this.lifecycle.hasUnboundMatching((rawInput) => acpSwarmWorkerName(rawInput) === member.name)) continue;
        activeExtra.set(member.conversationId, member.name);
      }
    }

    const coord = snap.members.find((m) => isSwarmCoordinator(m));
    const hasUnread = snap.headSeq > (coord?.lastReadSeq ?? 0);
    for (const [cid, entry] of [...this.swarmExtraWorking]) {
      if (activeExtra.has(cid)) continue;
      this.swarmExtraWorking.delete(cid);
      if (this.lifecycle.hasChild(cid)) {
        // 所有权移交到 lifecycle：撤销临时键而不是报错/报假已完成。
        this.host.background.revoke(entry.ledgerKey);
        this.settleBgDetail(entry.ledgerKey, 'canceled');
      } else {
        this.host.background.settle({
          key: entry.ledgerKey,
          title: entry.title,
          onUnderflow: 'ignore',
          expectContinuation: !snap.swarmDone && hasUnread,
        });
        this.settleBgDetail(entry.ledgerKey, 'completed');
      }
    }
    for (const [cid, title] of activeExtra) {
      if (this.swarmExtraWorking.has(cid)) continue;
      const ledgerKey = `swarm:live:${cid}:${String(++this.swarmExtraWaveSeq)}`;
      if (!this.host.background.register(ledgerKey, { title })) continue;
      this.swarmExtraWorking.set(cid, { ledgerKey, title });
      this.upsertBgDetail(ledgerKey, title, SWARM_WORKER_PROFILE);
    }
  }

  private revokeAllSwarmExtraWorking(): void {
    const entries = [...this.swarmExtraWorking.values()];
    this.swarmExtraWorking.clear();
    for (const entry of entries) {
      this.host.background.revoke(entry.ledgerKey);
      this.settleBgDetail(entry.ledgerKey, 'canceled');
    }
  }
}
