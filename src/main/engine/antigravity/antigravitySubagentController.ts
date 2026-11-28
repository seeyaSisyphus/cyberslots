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
  parseSwarmWakeupMessage,
  type SwarmSnapshot,
} from '@shared/swarmRail';
import type { ToolCallStatus } from '@shared/types';

import { log } from '../../log/logger';
import { lookupSwarmBoardPostSync, readSwarmSnapshotSync } from '../../swarm/swarmSnapshot';
import { acpToolStatus } from '../acp/acpWire';
import type { BackgroundLedger } from '../backgroundLedger';
import {
  SubagentCardKernelController,
  buildSubagentMetaFromRecord,
  type CanonicalFrame,
  type SubagentCardKernelProfile,
  type SubagentCardModelSource,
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
  isInvokeSubagent,
} from './antigravityAcp';
import type { AntigravitySubagentFailure, AntigravitySubagentMessage } from './antigravityContinuation';
import { str } from './antigravityProtocol';
import {
  AntigravitySubagentLifecycle,
  buildSettledSubagentCallMeta,
  buildSubagentCallMeta,
  buildSubagentCardPayloads,
  buildSubagentMetaPayload,
  clearChildTimestamplessHandledKeys,
  collectActiveExtraSwarmMembers,
  evaluateSettledWindowWakeup,
  extractAntigravitySendMessageRecipient,
  matchUnboundAuxiliarySubagent,
  rememberBounded,
  resolveSubagentTailSnapshot,
  resolveSwarmControlDispatch,
  resolveSwarmWakeupDecision,
  setBoundedMap,
  splitSubagentTailSnapshot,
  subagentDetailKey,
  subagentFailureHandledKey,
  subagentHandledKey,
  subagentMessageTimestampOf,
  subagentPlaceholderKey,
  type AntigravitySubagentDispatchEvidence,
  type SettledSubagentCallProgressMeta,
  type SubagentCallProgressMeta,
} from './antigravitySubagentLifecycle';
import {
  buildHydratedSettledMeta,
  buildOrdinalMap,
  buildReactivatedFloorMap,
  extractHydratedAntigravitySubagents,
  filterReattachTailSnapshot,
  hydrateCardInKernel,
  settleFailedSubagentsInKernel,
  type HydratedAntigravitySubagentCard,
  type SubagentReattachFloor,
} from './antigravitySubagentHydration';
import type { UnifiedMessage } from '@shared/types';
import {
  AntigravitySubagentTranscriptTailer,
  type AntigravitySubagentTailSnapshot,
} from './antigravitySubagentTranscript';
import type { SwarmControlToolName } from './dialect';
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

export class AntigravitySubagentController {
  private readonly lifecycle = new AntigravitySubagentLifecycle();
  private timer: NodeJS.Timeout | undefined;
  private deadline = 0;
  private disposed = false;
  private bindingFromTranscript = false;
  private settlingAll = false;
  private readonly handled = new Set<string>();
  private readonly handledChildren = new Set<string>();
  private readonly buffered = new Map<string, BufferedCompletion>();
  /** 已登记占位的 callId；真实 child 到达/超时/失败/中断时据此无重复地释放账本。 */
  private readonly placeholders = new Set<string>();
  private readonly detailIds = new Set<string>();
  private readonly activeDetailKeys = new Map<string, string>();
  private readonly callMeta = new Map<string, SubagentCallProgressMeta>();
  private readonly settledCallMeta = new Map<string, SettledSubagentCallProgressMeta>();
  private readonly callToolNames = new Map<string, SwarmControlToolName>();
  private readonly consumedWakeupCallIds = new Set<string>();
  private readonly acpWakeupsInTurn = new Map<string, number>();
  private readonly turnReactivatedCount = new Map<string, number>();
  private readonly reopenedCalls = new Set<string>();
  private readonly reattachSeqFloor = new Map<
    string,
    SubagentReattachFloor | Readonly<Record<string, SubagentReattachFloor>>
  >();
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
    parentSessionId: () => this.host.sessionId?.(),
    pollMs: () => this.host.pollMs,
    isDisposed: () => this.isStopped(),
    onProgress: (callId, progress) => this.emitCardProgress(callId, progress),
  }));
  private flushScheduled = false;
  private _cardKernel: SubagentCardKernelController | undefined;

  constructor(private readonly hostRef: () => AntigravitySubagentControllerHost) {}

  private get host(): AntigravitySubagentControllerHost {
    return this.hostRef();
  }

  private isStopped(): boolean {
    return this.disposed || this.host.isDisposed();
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

  get hasHistoricalSubagents(): boolean {
    return this.lifecycle.historicalCallCount > 0;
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

  wasChildClaimed(childId: string): boolean {
    return this.lifecycle.wasChildClaimed(childId);
  }

  isReopenedCall(callId: string): boolean {
    return this.reopenedCalls.has(callId);
  }

  /** 将同窗前序轮次或被后续复醒覆盖的通知标记为已消费，避免被尾随器重复投影。 */
  markCompletionHandled(message: AntigravitySubagentMessage, timestamp?: string): void {
    this.rememberHandled(this.handledKeyOf(message.childId, message, timestamp));
  }

  markFailureHandled(failure: AntigravitySubagentFailure): void {
    this.rememberHandled(subagentFailureHandledKey(failure));
  }

  /** watcher 去重用：该通知已经结算或已进入有界缓冲（普通子代理按消息指纹+时间戳去重，Swarm 按 `swarm:seq` 去重）。 */
  isCompletionHandled(childId: string, msg?: AntigravitySubagentMessage, timestamp?: string): boolean {
    if (!msg) return this.handled.has(childId) || this.handledChildren.has(childId);
    const key = this.handledKeyOf(msg.childId, msg, timestamp);
    return this.handled.has(key) || (!parseSwarmWakeupMessage(msg.text) && this.handled.has(msg.childId));
  }

  /** 读取该 callId 已收敛的子代理元数据（跨回合 `toolCards.clear()` 后仍保住权威 model）。 */
  observedSubagentMeta(callId: string): NonNullable<ToolCardContentInput['subagent']> | undefined {
    const active = this._cardKernel?.getCard(callId);
    const base = active ? buildSubagentMetaFromRecord(active) : this._cardKernel?.currentState.closedMeta[callId];
    const meta = this.callMeta.get(callId) ?? this.settledCallMeta.get(callId);
    if (!meta?.model) return base;
    const source = meta.modelSource ?? base?.modelSource ?? 'engine';
    return {
      ...(base ?? {}),
      model: meta.model,
      modelSource: source,
      ...(meta.modelsUsed ? { modelsUsed: [...meta.modelsUsed] } : {}),
    };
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

  private handledKeyOf(
    childId: string,
    msg?: AntigravitySubagentMessage,
    explicitTimestamp?: string,
  ): string {
    return subagentHandledKey({
      childId,
      text: msg?.text,
      timestamp: explicitTimestamp ?? subagentMessageTimestampOf(msg),
      sessionId: this.host.sessionId?.(),
    });
  }

  private agentTypeForInput(rawInput: Record<string, unknown> | undefined): string {
    if (acpSwarmAction(rawInput) === 'add') return SWARM_WORKER_PROFILE;
    return subagentViewOf(rawInput, {}, 'in_progress')?.agentType ?? 'subagent';
  }

  private upsertBgDetail(taskId: string, title: string, agentType: string, callId?: string): void {
    // 契约 419/502/506：Swarm 业务成员与普通 invoke_subagent 均实时镜像进 BackgroundTaskRegistry，
    // 确保双端 rail 在混用后台命令 / workflow / XAgent 时始终展示真实标题、类型、耗时与跳转锚点。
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

  private settleCallDetail(callId: string, wave: number, status: BackgroundTaskStatus): void {
    const key = this.activeDetailKeys.get(callId) ?? subagentDetailKey(callId, wave);
    this.activeDetailKeys.delete(callId);
    this.settleBgDetail(key, status);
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
    if (isResult || this.settlingAll) return;
    const callId = str(update.toolCallId);
    if (!callId) return;
    const host = this.host;
    const terminalStatus = status === 'completed' || status === 'failed' || status === 'canceled';
    const terminalFailure = status === 'failed' || status === 'canceled';
    const receiptStatus = acpToolStatus(update.status) ?? status;
    const swarmControl = resolveSwarmControlDispatch({
      callId,
      update,
      rawInput,
      terminalStatus,
      receiptStatus,
      callToolNames: this.callToolNames,
    });
    if (swarmControl.parkedOnWait) this.swarmParkedOnWait = true;
    if (swarmControl.postedTurn) this.swarmPostedTurn = true;
    const isSwarmControlTool = swarmControl.isSwarmControlTool;

    const kind = acpToolKind(update.kind, rawInput, title, str(update.name));
    const frameChildIds = acpSubagentConversationIds(update);
    if (terminalFailure) {
      // 普通工具（含标题里带 invoke_subagent 子串的命令）失败不碰子代理账，仅维持既有后台观察。
      if (kind !== 'task') {
        if (!this.hasAnyUnbound) this.maybeStartWatching();
        return;
      }
      // 派发占位不是真实成员：失败只撤销占位，不能播完成快照。
      const ledgerKeys = this.lifecycle.snapshotActiveLedgerKeys();
      const wave = this.lifecycle.callWaveOf(callId);
      this.releasePlaceholder(callId);
      this.unboundAuxiliary.delete(callId);
      this.tailer.forgetCall(callId);
      this.callMeta.delete(callId);
      this.settledCallMeta.delete(callId);
      this.reopenedCalls.delete(callId);
      this.reattachSeqFloor.delete(callId);
      const owned = this.lifecycle.forget(callId);
      const revoked = new Set(owned);
      const cancelStatus: BackgroundTaskStatus = status === 'failed' ? 'failed' : 'canceled';
      this.settleCallDetail(callId, wave, cancelStatus);
      for (const childId of owned) {
        const ledgerKey = ledgerKeys.get(childId) ?? childId;
        host.background.revoke(ledgerKey);
        this.settleBgDetail(ledgerKey, cancelStatus);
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
        return;
      }
      const recipient = extractAntigravitySendMessageRecipient({ update, rawInput, status, title });
      if (recipient) this.reactivateSubagent(recipient, { source: 'acp', wakeupCallId: callId });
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
        if (agentType === SWARM_WORKER_PROFILE) this.upsertBgDetail(childId, title, agentType, callId);
      }
      if (agentType !== SWARM_WORKER_PROFILE) {
        const detailKey = subagentDetailKey(callId);
        this.activeDetailKeys.set(callId, detailKey);
        this.upsertBgDetail(detailKey, title, agentType, callId);
      }
      this.recordCallChildren(callId, title, rawInput ?? {}, added);
      const turnId = this.ownerTurn(callId);
      const addedIds = this.callMeta.get(callId)?.transcriptIds ?? added;
      this.tailer.track(callId, added, { ordinals: buildOrdinalMap(addedIds) });
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'opened',
        toolCallId: callId,
        ...(turnId !== undefined ? { turnId } : {}),
        title,
        isBackground: true,
        transcriptIds: [...addedIds],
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
    if (!turnActive) return;
    this.deadline = 0;
    if (this.bindingFromTranscript || !this.hasAnyUnbound) return;
    if (this.host.transcript.peekSubagentDispatches) {
      this.bindFromTranscript({ activeTurn: true });
    }
    if (this.hasAnyUnbound) this.scheduleBinding();
  }

  /** 新回合开始（清零上一回合残留的空回执绑定倒计时与本回合复醒去重计数）。 */
  onTurnStarted(): void {
    this.deadline = 0;
    this.acpWakeupsInTurn.clear();
    this.turnReactivatedCount.clear();
    // 仍处于跟踪中的复醒调用跨越用户新回合时不得被清除，否则 SettledTools 会将后续进度钳回 Wave 1 completed。
    for (const callId of [...this.reopenedCalls]) {
      if (!this.lifecycle.isCallTracked(callId)) {
        this.reopenedCalls.delete(callId);
      }
    }
  }

  /** 从持久化历史消息恢复子代理生命周期与 wave 状态（重启或空闲挂起重建后支持原地续跑）。 */
  hydrateFromMessages(messages: readonly UnifiedMessage[]): void {
    const cards = extractHydratedAntigravitySubagents(messages);
    this.hydrateCards(cards);
  }

  hydrateCards(cards: readonly HydratedAntigravitySubagentCard[]): void {
    if (cards.length === 0) return;
    this.lifecycle.hydrateHistoricalCalls(cards);
    for (const card of cards) {
      if (!this.settledCallMeta.has(card.callId)) {
        setBoundedMap(this.settledCallMeta, card.callId, buildHydratedSettledMeta(card));
      }
      if (!this.cardKernel.getCard(card.callId)) {
        hydrateCardInKernel(this.cardKernel, card);
      }
    }
  }

  /** watcher 迟到窗口扫描用（只读）：判断一条派发证据是否能匹配当前仍未绑定的空回执调用。 */
  matchesUnboundDispatch(evidence: AntigravitySubagentDispatchEvidence): boolean {
    if (this.consumedDispatchSteps.has(evidence.resultStepIndex)) return false;
    if (this.lifecycle.bind(evidence)) return true;
    return (
      matchUnboundAuxiliarySubagent(
        this.unboundAuxiliary,
        this.claimedAuxChildren,
        (id) => this.lifecycle.wasChildClaimed(id),
        evidence,
      ) !== undefined
    );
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
    if (this.isStopped()) return;
    const turnActive = host.isTurnActive?.() ?? false;
    if (turnActive) this.deadline = 0;
    if (this.timer || !this.hasAnyUnbound) return;
    if (!turnActive && !this.deadline) this.deadline = Date.now() + host.bindTimeoutMs;
    const delay = turnActive
      ? host.pollMs
      : Math.max(0, Math.min(host.pollMs, this.deadline - Date.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.isStopped()) return;
      const activeNow = this.host.isTurnActive?.() ?? false;
      if (activeNow) {
        this.deadline = 0;
        this.bindFromTranscript({ activeTurn: true });
      } else {
        if (!this.deadline) this.deadline = Date.now() + this.host.bindTimeoutMs;
        this.host.transcript.collectTurnEndRunningTaskIds({ stopOnSubagentNotify: true });
        this.bindFromTranscript();
      }
      if (!this.hasAnyUnbound) return;
      if (!activeNow && Date.now() >= this.deadline) {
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
   * 仅从转录窗口观测到尾随 `send_message` 复醒（ACP 未投递该工具帧）时补复醒。
   * 若本回合 ACP 已登记同等次数的复醒（含刚复醒后又被取消/失败），避免重复复醒。
   */
  reactivateFromTranscriptWindow(childId: string, wakeupCount: number): boolean {
    if (this.lifecycle.hasChild(childId)) {
      this.maybeStartWatching();
      return false;
    }
    if (wakeupCount <= (this.acpWakeupsInTurn.get(childId) ?? 0)) return false;
    return this.reactivateSubagent(childId, { source: 'transcript' });
  }

  /**
   * 同窗口内前序波次已在 ACP 结清、后续由 `send_message` 触发的新波次直接在转录窗内完成：
   * 按最新终态结论 + 子会话最新转录快照覆写原卡，不重复增删后台账本。
   */
  completeSettledWindowWakeup(
    message: AntigravitySubagentMessage,
    timestamp?: string,
    wakeupStepIndex?: number,
    wakeupCount?: number,
  ): boolean {
    return this.settleSettledWindowWakeup(
      { status: 'completed', childId: message.childId, text: message.text, message },
      timestamp,
      wakeupStepIndex,
      wakeupCount,
    ).accepted;
  }

  /** 同窗口内前序波次已结清、后续 `send_message` 复醒波次直接失败：更新原卡失败态并返回归属模型供配额判别。 */
  failSettledWindowWakeup(
    failure: AntigravitySubagentFailure,
    wakeupStepIndex?: number,
    wakeupCount?: number,
  ): {
    accepted: boolean;
    owned: boolean;
    childModel?: string;
  } {
    const hist = this.lifecycle.historicalCallForChild(failure.childId);
    if (!hist || hist.isSwarm) return this.failWorker(failure);
    const res = this.settleSettledWindowWakeup(
      { status: 'failed', childId: failure.childId, text: failure.detail, failure },
      undefined,
      wakeupStepIndex,
      wakeupCount,
    );
    return {
      accepted: res.accepted,
      owned: res.accepted,
      ...(res.childModel ? { childModel: res.childModel } : {}),
    };
  }

  private settleSettledWindowWakeup(
    outcome:
      | { status: 'completed'; childId: string; text: string; message: AntigravitySubagentMessage }
      | { status: 'failed'; childId: string; text: string; failure: AntigravitySubagentFailure },
    timestamp?: string,
    wakeupStepIndex?: number,
    wakeupCount?: number,
  ): { accepted: boolean; childModel?: string } {
    const hist = this.lifecycle.historicalCallForChild(outcome.childId);
    if (!hist || hist.isSwarm) return { accepted: false };
    const prevMeta = this.settledCallMeta.get(hist.callId);
    const alreadyReactivatedCount = this.turnReactivatedCount.get(outcome.childId) ?? 0;
    const gate = evaluateSettledWindowWakeup({
      outcome,
      handled: this.handled,
      sessionId: this.host.sessionId?.(),
      timestamp,
      wakeupStepIndex,
      prevLastWakeupStepIndex: prevMeta?.lastWakeupStepIndex,
      wakeupCount,
      alreadyReactivatedCount,
    });
    if (!gate.accept) return { accepted: false };
    if (gate.clearTimestampless) {
      clearChildTimestamplessHandledKeys(this.handled, outcome.childId);
    }
    if (this.lifecycle.isCallTracked(hist.callId)) {
      this.reactivateSubagent(outcome.childId, { source: 'transcript' });
      if (wakeupCount !== undefined) {
        this.turnReactivatedCount.set(
          outcome.childId,
          Math.max(this.turnReactivatedCount.get(outcome.childId) ?? 0, wakeupCount),
        );
      }
      if (outcome.status === 'completed') {
        const accepted = this.complete(outcome.message, { expectContinuation: true, timestamp });
        return { accepted };
      }
      const res = this.failWorker(outcome.failure);
      return {
        accepted: res.accepted,
        ...(res.childModel ? { childModel: res.childModel } : {}),
      };
    }
    if (wakeupCount !== undefined && wakeupCount > alreadyReactivatedCount) {
      this.turnReactivatedCount.set(outcome.childId, wakeupCount);
    }
    this.rememberHandled(gate.handledKey);
    if (outcome.status === 'completed') {
      rememberBounded(this.handledChildren, outcome.childId, MAX_HANDLED_CHILD_IDS);
    } else {
      this.handledChildren.delete(outcome.childId);
    }
    const advanced = this.lifecycle.advanceSettledWave(outcome.childId);
    const tail = resolveSubagentTailSnapshot({
      snap: this.readChildSnapshotSilently(hist.callId, outcome.childId, hist.transcriptIds),
      prevMeta,
      settledTsBySeq: prevMeta?.settledTsBySeq,
      totalMembers: hist.transcriptIds.length,
      trackedCount: 1,
    });
    const childModel = tail.model ?? prevMeta?.model ?? subagentViewOf(hist.rawInput, {}, 'in_progress')?.model;
    const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(hist.callId) ?? this.host.getTurnId?.();
    this.saveSettledCallMeta(
      hist.callId,
      { ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}), title: hist.title, rawInput: hist.rawInput, transcriptIds: hist.transcriptIds },
      tail,
      prevMeta,
      wakeupStepIndex ?? prevMeta?.lastWakeupStepIndex,
    );
    this.emitSubagentCardWithTail({
      callId: hist.callId,
      title: hist.title,
      rawInput: hist.rawInput,
      status: outcome.status,
      phase: 'settled',
      transcriptIds: hist.transcriptIds,
      tail,
      isBackground: false,
      bgTracking: 'live',
      receipt: false,
      text: outcome.text,
      summary: outcome.text,
      forcedStatus: outcome.status,
      ...(advanced ? { wave: advanced.wave } : {}),
      ...(ownerTurnId !== undefined ? { signalTurnId: ownerTurnId, upsertTurnId: ownerTurnId } : {}),
    });
    return { accepted: true, ...(childModel ? { childModel } : {}) };
  }

  private reactivateSubagent(
    childId: string,
    opts: { source: 'acp' | 'transcript'; wakeupCallId?: string },
  ): boolean {
    if (this.isStopped()) return false;
    if (opts.wakeupCallId && this.consumedWakeupCallIds.has(opts.wakeupCallId)) return false;
    const reactivated = this.lifecycle.reactivate(childId);
    if (!reactivated) return false;
    if (opts.wakeupCallId) {
      rememberBounded(this.consumedWakeupCallIds, opts.wakeupCallId, MAX_TRACKED_EVIDENCE_KEYS);
    }
    if (opts.source === 'acp') {
      this.acpWakeupsInTurn.set(childId, (this.acpWakeupsInTurn.get(childId) ?? 0) + 1);
    }
    this.turnReactivatedCount.set(childId, (this.turnReactivatedCount.get(childId) ?? 0) + 1);
    this.handledChildren.delete(childId);
    clearChildTimestamplessHandledKeys(this.handled, childId);
    const prevSettled = this.settledCallMeta.get(reactivated.callId);
    const prevMeta = this.callMeta.get(reactivated.callId) ?? prevSettled;
    const ownerTurnId =
      prevMeta?.turnId ?? this.cardKernel.getTurnId(reactivated.callId) ?? this.host.getTurnId?.();
    this.host.background.register(reactivated.ledgerKey, { title: reactivated.title });
    this.callMeta.set(
      reactivated.callId,
      buildSubagentCallMeta({
        turnId: ownerTurnId,
        title: reactivated.title,
        rawInput: reactivated.rawInput,
        transcriptIds: reactivated.transcriptIds,
        model: prevMeta?.model,
        modelSource: prevMeta?.modelSource,
        modelsUsed: prevMeta?.modelsUsed,
        stats: prevMeta?.stats,
      }),
    );
    if (reactivated.reopenedCard) {
      const detailKey = subagentDetailKey(reactivated.callId, reactivated.wave);
      this.activeDetailKeys.set(reactivated.callId, detailKey);
      this.upsertBgDetail(detailKey, reactivated.title, this.agentTypeForInput(reactivated.rawInput), reactivated.callId);
      this.reopenedCalls.add(reactivated.callId);
      this.emitSubagentCardWithTail({
        callId: reactivated.callId,
        title: reactivated.title,
        rawInput: reactivated.rawInput,
        status: 'in_progress',
        phase: 'progress',
        transcriptIds: reactivated.transcriptIds,
        tail: splitSubagentTailSnapshot(undefined, prevMeta),
        isBackground: true,
        bgTracking: 'live',
        receipt: false,
        forcedStatus: 'in_progress',
        signalTurnId: ownerTurnId,
        upsertTurnId: ownerTurnId,
      });
    }
    const floors = buildReactivatedFloorMap({
      childId,
      transcriptIds: reactivated.transcriptIds,
      prevSettled,
      existingFloor: this.reattachSeqFloor.get(reactivated.callId),
    });
    if (floors) this.reattachSeqFloor.set(reactivated.callId, floors);
    this.tailer.track(reactivated.callId, [childId], {
      ordinals: buildOrdinalMap(reactivated.transcriptIds),
      reactivate: true,
    });
    log.info('engine.antigravity', 'subagent reactivated by send_message', {
      callId: reactivated.callId,
      childId,
      wave: reactivated.wave,
      reopenedCard: reactivated.reopenedCard,
      source: opts.source,
    });
    this.maybeStartWatching();
    return true;
  }

  private readChildSnapshotSilently(
    callId: string,
    childId: string,
    transcriptIds: readonly string[],
  ): AntigravitySubagentTailSnapshot | undefined {
    if (this.isStopped() || this.lifecycle.isCallTracked(callId)) return undefined;
    const prevFloor = this.reattachSeqFloor.get(callId);
    this.reattachSeqFloor.set(callId, { seq: Number.MAX_SAFE_INTEGER, textLen: Number.MAX_SAFE_INTEGER });
    try {
      this.tailer.track(callId, [childId], {
        ordinals: buildOrdinalMap(transcriptIds),
        reactivate: true,
      });
      return this.tailer.settleChild(childId, true);
    } finally {
      if (prevFloor === undefined) this.reattachSeqFloor.delete(callId);
      else this.reattachSeqFloor.set(callId, prevFloor);
    }
  }

  private saveSettledCallMeta(
    callId: string,
    base: { turnId?: number; title: string; rawInput: Record<string, unknown>; transcriptIds: readonly string[] },
    tail: ReturnType<typeof splitSubagentTailSnapshot>,
    prevMeta?: SettledSubagentCallProgressMeta,
    lastWakeupStepIndex?: number,
  ): void {
    setBoundedMap(
      this.settledCallMeta,
      callId,
      buildSettledSubagentCallMeta({
        ...base,
        tail,
        prevLastSeq: prevMeta?.lastSeq,
        prevLastTextLen: prevMeta?.lastTextLen,
        prevLastOutputLen: prevMeta?.lastOutputLen,
        prevLastOk: prevMeta?.lastOk,
        settledTurnId: this.host.getTurnId?.(),
        prevChildFloors: prevMeta?.childFloors,
        prevSettledTsBySeq: prevMeta?.settledTsBySeq,
        lastWakeupStepIndex: lastWakeupStepIndex ?? prevMeta?.lastWakeupStepIndex,
      }),
    );
  }

  /**
   * 子代理完成通知（原 `settleSubagentCompletion`）。返回是否接受该通知：
   * 重复通知返回 false；未知 child 先有界缓冲并返回 true，登记/绑定后冲刷。
   * 日志与是否接续由父代理决定。
   */
  complete(
    message: AntigravitySubagentMessage,
    opts?: { expectContinuation?: boolean; timestamp?: string },
  ): boolean {
    const swarmWakeup = parseSwarmWakeupMessage(message.text);
    const handledKey = this.handledKeyOf(message.childId, message, opts?.timestamp);
    const allowContinuation = opts?.expectContinuation !== false;
    let targetChildId = message.childId;
    let expectContinuation = allowContinuation;
    if (swarmWakeup) {
      const resolved = this.lookupSwarmPost(swarmWakeup.seq, message.childId, swarmWakeup.endSeq);
      if (resolved.snapshot.status === 'ok') this.syncExtraSwarmWorking(resolved.snapshot);
      const decision = resolveSwarmWakeupDecision({
        resolved,
        seen: this.handled.has(handledKey),
        allowContinuation,
        originalChildId: message.childId,
        lookupLatestMemberPost: (conversationId) => this.lookupSwarmPost(undefined, conversationId),
      });
      if (decision.kind === 'short-circuit') {
        this.rememberHandled(handledKey);
        return decision.accept;
      }
      targetChildId = decision.targetChildId;
      message = decision.message;
      expectContinuation = decision.expectContinuation;
    }
    const alreadyHandled =
      this.handled.has(handledKey) || (!swarmWakeup && this.handled.has(targetChildId));
    if (!this.lifecycle.hasChild(targetChildId)) {
      if (alreadyHandled) return false;
      if (!swarmWakeup && this.lifecycle.wasChildClaimed(targetChildId)) return false;
      this.rememberHandled(handledKey);
      if (!swarmWakeup) rememberBounded(this.handledChildren, targetChildId, MAX_HANDLED_CHILD_IDS);
      // 多波次复醒成员或成员自建 helper：不再向 buffered 挂孤立完成项，按是否仍需接续决定是否放行唤醒。
      if (swarmWakeup && !this.hasBindingPending) return expectContinuation;
      this.bufferCompletion(message, expectContinuation);
      return true;
    }
    if (alreadyHandled) return false;
    this.rememberHandled(handledKey);
    if (!swarmWakeup) rememberBounded(this.handledChildren, targetChildId, MAX_HANDLED_CHILD_IDS);
    this.buffered.delete(targetChildId);
    return this.settleCompletion(message, expectContinuation);
  }

  /** 进程重签 / 异常退出：全部在途卡按取消收口，保留任务书与 transcriptIds。 */
  interrupt(): void {
    this.settleAll('canceled');
  }

  /** watcher 扫描/重绑去重用：已消费过的子代理失败通知不再拦中段扫描。 */
  isFailureHandled(failure: AntigravitySubagentFailure): boolean {
    return this.handled.has(subagentFailureHandledKey(failure));
  }

  failWorker(failure: AntigravitySubagentFailure): {
    accepted: boolean;
    owned: boolean;
    childModel?: string;
  } {
    const handledKey = subagentFailureHandledKey(failure);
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
    const ledgerKeys = this.lifecycle.snapshotActiveLedgerKeys();
    const callWaves = this.lifecycle.snapshotActiveCallWaves();
    const trackedCounts = new Map<string, number>();
    for (const callId of callWaves.keys()) {
      trackedCounts.set(callId, this.tailer.trackedChildCount(callId));
    }
    this.clearBinding();
    this.clearSwarmReconcile();
    const snapshots = this.tailer.interruptAll();
    const prevCallMeta = new Map(this.callMeta);
    this.callMeta.clear();
    this.callToolNames.clear();
    this.reopenedCalls.clear();
    this.reattachSeqFloor.clear();
    this.acpWakeupsInTurn.clear();
    this.turnReactivatedCount.clear();
    this.unboundAuxiliary.clear();
    this.revokeAllSwarmExtraWorking();
    this.resetTurnFlags();
    const { active, unbound } = this.lifecycle.interrupt({ rememberSettled: failed });
    const prevSettledMap = new Map(this.settledCallMeta);
    if (failed) {
      for (const call of [...active, ...unbound]) this.settledCallMeta.delete(call.callId);
      for (const call of active) {
        for (const childId of call.transcriptIds) this.rememberHandled(childId);
      }
    }
    this.buffered.clear();
    for (const call of [...active, ...unbound]) {
      this.settlePlaceholder(call.callId, call.title, status);
      this.settleCallDetail(call.callId, callWaves.get(call.callId) ?? 1, status);
    }
    let tracked = 0;
    for (const call of active) {
      for (const childId of call.tracked) {
        tracked += 1;
        const ledgerKey = ledgerKeys.get(childId) ?? childId;
        this.host.background.revoke(ledgerKey);
        this.settleBgDetail(ledgerKey, status);
      }
    }
    this.settlingAll = true;
    try {
      for (const call of [...active, ...unbound]) {
        const prevSettled = prevSettledMap.get(call.callId);
        const prevMeta = prevCallMeta.get(call.callId);
        const tail = resolveSubagentTailSnapshot({
          snap: snapshots.get(call.callId),
          prevMeta,
          settledTsBySeq: prevSettled?.settledTsBySeq,
          fallbackTotalMembers: call.transcriptIds.length,
          trackedCount: trackedCounts.get(call.callId) ?? 0,
        });
        const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(call.callId);
        const wave = callWaves.get(call.callId) ?? 1;
        if (!failed && call.transcriptIds.length > 0) {
          this.saveSettledCallMeta(
            call.callId,
            {
              ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
              title: call.title,
              rawInput: call.rawInput,
              transcriptIds: call.transcriptIds,
            },
            tail,
            prevSettled,
          );
        }
        const subagent = this.buildSubagentMeta(
          call.transcriptIds,
          tail,
          wave > 1 ? { wave } : undefined,
        );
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
    } finally {
      this.settlingAll = false;
    }
    if (!failed) {
      this.cardKernel.submit({ kind: 'subagent.control', op: 'cancel-all', forceEmit: false });
    } else {
      settleFailedSubagentsInKernel(this.cardKernel, [...active, ...unbound], prevCallMeta, errorMessage);
    }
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
    this.settledCallMeta.clear();
    this.callToolNames.clear();
    this.consumedWakeupCallIds.clear();
    this.acpWakeupsInTurn.clear();
    this.turnReactivatedCount.clear();
    this.reopenedCalls.clear();
    this.reattachSeqFloor.clear();
    this.unboundAuxiliary.clear();
    this.claimedAuxChildren.clear();
    this.consumedDispatchSteps.clear();
    this.swarmExtraWorking.clear();
    this.resetTurnFlags();
    this.lifecycle.clear();
    this.buffered.clear();
    this.handled.clear();
    this.handledChildren.clear();
    this.placeholders.clear();
    this.activeDetailKeys.clear();
    if (this.detailIds.size > 0) {
      this.detailIds.clear();
      this.host.emitIntent?.({ kind: 'background.task.reset' });
    }
    this._cardKernel?.submit({ kind: 'subagent.control', op: 'reset' });
    this.flushScheduled = false;
  }

  private settleCompletion(message: AntigravitySubagentMessage, expectContinuation = true): boolean {
    const ledgerKey = this.lifecycle.ledgerKeyOf(message.childId);
    const wave = this.lifecycle.callWaveOfChild(message.childId);
    const result = this.lifecycle.complete(message.childId, message.text);
    if (!result) return false;
    const prevMeta = this.callMeta.get(result.callId);
    const prevSettled = this.settledCallMeta.get(result.callId);
    // 必须在 settleChild 清空尾随跟踪前读取仍在途成员数，否则局部重唤醒错判为全员结清而覆盖聚合 stats。
    const trackedCount = this.tailer.trackedChildCount(result.callId);
    const tail = resolveSubagentTailSnapshot({
      snap: this.tailer.settleChild(message.childId, !this.isStopped()),
      prevMeta,
      settledTsBySeq: prevSettled?.settledTsBySeq,
      fallbackTotalMembers: result.transcriptIds.length,
      trackedCount,
    });
    const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(result.callId) ?? this.host.getTurnId?.();
    if (result.done) {
      this.callMeta.delete(result.callId);
      this.reopenedCalls.delete(result.callId);
      this.reattachSeqFloor.delete(result.callId);
      this.saveSettledCallMeta(
        result.callId,
        { ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}), title: result.title, rawInput: result.rawInput, transcriptIds: result.transcriptIds },
        tail,
        prevSettled,
      );
      this.settleCallDetail(result.callId, wave, 'completed');
    } else {
      const modelSource = tail.modelSource ?? prevMeta?.modelSource;
      this.callMeta.set(
        result.callId,
        buildSubagentCallMeta({
          turnId: ownerTurnId,
          title: result.title,
          rawInput: result.rawInput,
          transcriptIds: [...(prevMeta?.transcriptIds ?? result.transcriptIds)],
          model: tail.model ?? prevMeta?.model,
          modelSource,
          modelsUsed: tail.modelsUsed ?? prevMeta?.modelsUsed,
          stats: tail.stats ?? prevMeta?.stats,
        }),
      );
    }
    // 先 lifecycle 后账本：账本被 rollback / tombstone 时真实结果仍要写卡。
    this.host.background.settle({
      key: ledgerKey,
      onUnderflow: 'compensate',
      expectContinuation,
    });
    this.settleBgDetail(ledgerKey, 'completed');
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
    this.callMeta.set(
      callId,
      buildSubagentCallMeta({
        turnId,
        title: title || prev?.title || callId,
        rawInput: Object.keys(rawInput).length > 0 ? rawInput : (prev?.rawInput ?? {}),
        transcriptIds: ids,
        model: prev?.model,
        modelSource: prev?.modelSource,
        modelsUsed: prev?.modelsUsed,
        stats: prev?.stats,
      }),
    );
  }

  private emitCardProgress(
    callId: string,
    snap: AntigravitySubagentTailSnapshot,
  ): void {
    if (this.isStopped()) return;
    const meta = this.callMeta.get(callId);
    if (!meta) return;
    const seqFloor = this.reattachSeqFloor.get(callId);
    const effectiveSnap =
      seqFloor !== undefined
        ? filterReattachTailSnapshot(snap, meta, seqFloor)
        : snap;
    if (!effectiveSnap) return;
    const ownerTurnId = meta.turnId ?? this.cardKernel.getTurnId(callId) ?? this.host.getTurnId?.();
    const tail = resolveSubagentTailSnapshot({
      snap: effectiveSnap,
      prevMeta: meta,
      trackedCount: this.tailer.trackedChildCount(callId),
    });
    const nextSource = tail.modelSource ?? meta.modelSource;
    if (
      tail.model &&
      (tail.model !== meta.model ||
        nextSource !== meta.modelSource ||
        tail.modelsUsed?.length !== meta.modelsUsed?.length)
    ) {
      this.callMeta.set(callId, {
        ...meta,
        model: tail.model,
        ...(nextSource ? { modelSource: nextSource } : {}),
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
      ...(this.reopenedCalls.has(callId) ? { forcedStatus: 'in_progress' } : {}),
      ...(ownerTurnId !== undefined ? { signalTurnId: ownerTurnId, upsertTurnId: ownerTurnId } : {}),
    });
  }

  private buildSubagentMeta(
    transcriptIds: readonly string[],
    tail: {
      model?: string;
      modelSource?: SubagentCardModelSource;
      modelsUsed?: string[];
      stats?: AntigravitySubagentTailSnapshot['stats'];
    },
    baseSubagent?: ToolCardContentInput['subagent'],
  ): ToolCardContentInput['subagent'] | undefined {
    const primaryId = transcriptIds[0];
    return buildSubagentMetaPayload(
      transcriptIds,
      tail,
      primaryId ? this.resolveSessionFile(primaryId) : undefined,
      baseSubagent,
    );
  }

  private emitSubagentCardWithTail(opts: {
    callId: string;
    title: string;
    rawInput: Record<string, unknown>;
    status: 'in_progress' | 'completed' | 'failed' | 'canceled';
    phase: 'progress' | 'settled';
    transcriptIds: readonly string[];
    tail: ReturnType<typeof splitSubagentTailSnapshot>;
    isBackground: boolean;
    bgTracking: 'live' | 'detached';
    receipt?: boolean;
    text?: string;
    summary?: string;
    forcedStatus?: 'in_progress' | 'completed' | 'failed' | 'canceled';
    signalTurnId?: number;
    upsertTurnId?: number;
    wave?: number;
  }): void {
    const primaryId = opts.transcriptIds[0];
    const wave = opts.wave ?? this.lifecycle.callWaveOf(opts.callId);
    const payloads = buildSubagentCardPayloads(
      { ...opts, wave },
      primaryId ? this.resolveSessionFile(primaryId) : undefined,
    );
    this.cardKernel.submit(payloads.signal);
    this.host.upsertTool(payloads.update, true, payloads.extra, opts.forcedStatus, opts.upsertTurnId);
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
    const key = subagentPlaceholderKey(callId);
    // 账本按键去重：重复空回执不会重复占活；Set 只记「本控制器登记过」。
    this.host.background.register(key, { title });
    this.upsertBgDetail(agentType === SWARM_WORKER_PROFILE ? key : subagentDetailKey(callId), title, agentType, callId);
    this.placeholders.add(callId);
  }

  private releasePlaceholder(callId: string): void {
    if (!this.placeholders.delete(callId)) return;
    const key = subagentPlaceholderKey(callId);
    this.host.background.revoke(key);
    this.settleBgDetail(key, 'canceled');
  }

  private settlePlaceholder(callId: string, title: string, status: BackgroundTaskStatus = 'completed'): void {
    if (!this.placeholders.delete(callId)) return;
    const key = subagentPlaceholderKey(callId);
    this.host.background.settle({
      key,
      title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.settleBgDetail(key, status);
    this.settleBgDetail(subagentDetailKey(callId), status);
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

  private bindAuxiliaryFromEvidence(evidence: AntigravitySubagentDispatchEvidence): boolean {
    const target = matchUnboundAuxiliarySubagent(
      this.unboundAuxiliary,
      this.claimedAuxChildren,
      (id) => this.lifecycle.wasChildClaimed(id),
      evidence,
    );
    if (!target) return false;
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
    if (!engineSessionId || this.isStopped()) return;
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
    const ledgerKey = this.lifecycle.ledgerKeyOf(childId);
    const wave = this.lifecycle.callWaveOfChild(childId);
    const detached = this.lifecycle.detachChild(childId);
    if (!detached) return undefined;
    this.buffered.delete(childId);
    const prevMeta = this.callMeta.get(detached.callId);
    const prevSettled = this.settledCallMeta.get(detached.callId);
    // 必须在 settleChild 前读取仍在途成员数，避免同批尚有 sibling 在跑时被错判为全员结清。
    const trackedCount = this.tailer.trackedChildCount(detached.callId);
    const tail = resolveSubagentTailSnapshot({
      snap: this.tailer.settleChild(childId, !this.isStopped()),
      prevMeta,
      settledTsBySeq: prevSettled?.settledTsBySeq,
      fallbackTotalMembers: detached.transcriptIds.length,
      trackedCount,
    });
    const resolvedChildModel =
      tail.model ?? prevMeta?.model ?? subagentViewOf(detached.rawInput, {}, 'in_progress')?.model;
    this.host.background.settle({
      key: ledgerKey,
      title: detached.title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.settleBgDetail(ledgerKey, failure ? 'failed' : 'completed');
    if (!detached.detached) {
      if (prevMeta && tail.model) {
        const nextSource = tail.modelSource ?? prevMeta.modelSource;
        this.callMeta.set(detached.callId, {
          ...prevMeta,
          model: tail.model,
          ...(nextSource ? { modelSource: nextSource } : {}),
          ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
        });
      }
      return resolvedChildModel;
    }
    this.callMeta.delete(detached.callId);
    this.reopenedCalls.delete(detached.callId);
    this.reattachSeqFloor.delete(detached.callId);
    const status = failure ? 'failed' : 'completed';
    const ownerTurnId = prevMeta?.turnId ?? this.cardKernel.getTurnId(detached.callId) ?? this.host.getTurnId?.();
    this.saveSettledCallMeta(
      detached.callId,
      { ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}), title: detached.title, rawInput: detached.rawInput, transcriptIds: detached.transcriptIds },
      tail,
      prevSettled,
    );
    this.settleCallDetail(detached.callId, wave, status);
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
    if (this.swarmReconcileTimer || this.isStopped()) return;
    this.swarmReconcileTimer = setTimeout(() => {
      this.swarmReconcileTimer = undefined;
      if (this.isStopped()) return;
      this.reconcileSwarmFromDisk(false, true);
    }, delayMs);
    this.swarmReconcileTimer.unref?.();
  }

  private clearSwarmReconcile(): void {
    if (this.swarmReconcileTimer) clearTimeout(this.swarmReconcileTimer);
    this.swarmReconcileTimer = undefined;
  }

  private syncExtraSwarmWorking(snap: SwarmSnapshot): void {
    const activeExtra = collectActiveExtraSwarmMembers(
      snap,
      (id) => this.lifecycle.hasChild(id),
      (name) => this.lifecycle.hasUnboundMatching((rawInput) => acpSwarmWorkerName(rawInput) === name),
    );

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
