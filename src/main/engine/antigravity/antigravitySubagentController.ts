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
import type { SubagentTranscriptEntry, ToolCallStatus } from '@shared/types';

import { log } from '../../log/logger';
import { acpToolStatus } from '../acp/acpWire';
import type { BackgroundLedger } from '../backgroundLedger';
import {
  SubagentCardKernelController,
  buildSubagentMetaFromRecord,
  type SubagentCardKernelProfile,
} from '../ir';
import type { ToolCardContentInput } from '../toolCard';
import {
  acpSubagentConversationIds,
  acpSubagentIsDetached,
  acpSwarmWorkerAction,
  acpToolKind,
  isInvokeSubagent,
} from './antigravityAcp';
import type { AntigravitySubagentMessage } from './antigravityContinuation';
import { str } from './antigravityProtocol';
import { AntigravitySubagentLifecycle } from './antigravitySubagentLifecycle';
import {
  AntigravitySubagentTranscriptTailer,
  type AntigravitySubagentTailSnapshot,
} from './antigravitySubagentTranscript';
import { subagentViewOf } from './antigravityToolViews';
import {
  antigravityTranscriptCandidates,
  resolveAntigravityTranscriptFile,
  type AntigravityTranscriptWatcher,
} from './antigravityTranscriptWatch';

/** 空回执等待原生派发证据的默认窗口（毫秒）。 */
export const DEFAULT_SUBAGENT_BIND_TIMEOUT_MS = 5_000;

const MAX_BUFFERED_COMPLETIONS = 32;
const MAX_HANDLED_CHILD_IDS = 128;

/** 空回执的账本占位键：真实 child 未到前先占一条可结算/可撤销的后台账。 */
function placeholderKey(callId: string): string {
  return `call:${callId}`;
}

interface BufferedCompletion {
  text: string;
  expiresAt: number;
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
  >;
  upsertTool(
    update: Record<string, unknown>,
    isUpdate: boolean,
    extraContent: ToolCardContentInput | undefined,
    forcedStatus: ToolCallStatus | undefined,
    turnId?: number,
  ): void;
  getTurnId?: () => number;
  /** 父代理计算：`!disposed && started && !turnActive && background.hasPending()`。 */
  canWatch(): boolean;
  isDisposed(): boolean;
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
  const progress =
    snap && (snap.line !== undefined || (snap.transcript && snap.transcript.length > 0))
      ? {
          ...(snap.line !== undefined ? { line: snap.line } : {}),
          ...(snap.transcript && snap.transcript.length > 0 ? { transcript: snap.transcript } : {}),
        }
      : undefined;
  const mergedModels: string[] = [];
  const prevList = prevMeta?.modelsUsed ?? (prevMeta?.model ? [prevMeta.model] : []);
  const nextList = snap?.modelsUsed ?? (snap?.model ? [snap.model] : []);
  for (const m of [...prevList, ...nextList]) {
    if (m && !mergedModels.includes(m)) mergedModels.push(m);
  }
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
  private readonly handled = new Set<string>();
  private readonly buffered = new Map<string, BufferedCompletion>();
  /** 已登记占位的 callId；真实 child 到达/超时/失败/中断时据此无重复地释放账本。 */
  private readonly placeholders = new Set<string>();
  private readonly callMeta = new Map<string, CallProgressMeta>();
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

  private ownerTurn(callId: string): number | undefined {
    return this.callMeta.get(callId)?.turnId ?? this.cardKernel.getTurnId(callId) ?? this.host.getTurnId?.();
  }

  /** 该 call 是否仍在等待原生证据；父代理据此让待绑定卡不占 `liveToolIds`。 */
  isBindingPending(callId: string): boolean {
    return this.lifecycle.isBindingPending(callId);
  }

  hasChild(childId: string): boolean {
    return this.lifecycle.hasChild(childId);
  }

  /** watcher 去重用：该 child 的完成通知已经结算或已进入有界缓冲。 */
  isCompletionHandled(childId: string): boolean {
    return this.handled.has(childId);
  }

  /** 读取该 callId 已收敛的子代理元数据（跨回合 `toolCards.clear()` 后仍保住权威 model）。 */
  observedSubagentMeta(callId: string): NonNullable<ToolCardContentInput['subagent']> | undefined {
    const active = this._cardKernel?.getCard(callId);
    if (active) return buildSubagentMetaFromRecord(active);
    return this._cardKernel?.currentState.closedMeta[callId];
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
    const kind = acpToolKind(update.kind, rawInput, title, str(update.name));
    const frameChildIds = acpSubagentConversationIds(update);
    if (status === 'failed' || status === 'canceled') {
      // 普通工具（含标题里带 invoke_subagent 子串的命令）失败不碰子代理账。
      if (kind !== 'task') return;
      // 派发占位不是真实成员：失败只撤销占位，不能播完成快照。
      this.releasePlaceholder(callId);
      this.tailer.forgetCall(callId);
      this.callMeta.delete(callId);
      const owned = this.lifecycle.forget(callId);
      const revoked = new Set(owned);
      for (const childId of owned) host.background.revoke(childId);
      // 失败帧常常不带 rawOutput：本帧 ids 只有在确认是异步派发时才并入清理。
      if (isInvokeSubagent(rawInput, update)) {
        for (const childId of frameChildIds) {
          if (revoked.has(childId)) continue;
          revoked.add(childId);
          host.background.revoke(childId);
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
      return;
    }
    if (kind !== 'task') return;
    // swarm 只有 detached 表达，没有可结算的完成通道：不进待绑定、不登记账本。
    if (acpSwarmWorkerAction(update, rawInput)) {
      this.clearIfNoPending();
      return;
    }
    // 判空回执只能看 ACP 原始 status：调用方传入的 status 可能已被工具卡纠正为
    // in_progress，用它会把「completed + 空输出」误判成普通进度帧。
    const receiptStatus = acpToolStatus(update.status) ?? status;
    if (!acpSubagentIsDetached(update, rawInput, receiptStatus)) return;
    const added = this.lifecycle.track({ callId, title, rawInput: rawInput ?? {} }, frameChildIds);
    if (added.length > 0) {
      // 真实 child 已到：先撤销占位再登记，账本净增仍是一个任务。
      this.releasePlaceholder(callId);
      for (const childId of added) host.background.register(childId, { title });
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
      this.ensurePlaceholder(callId, title);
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
  }

  /** 用回合末原生转录证据补齐空回执的子会话 id（原 `bindSubagentDispatchesFromTranscript`）。 */
  bindFromTranscript(): void {
    const host = this.host;
    for (const evidence of host.transcript.turnEndSubagentDispatches()) {
      const bound = this.lifecycle.bind(evidence);
      if (!bound) continue;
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
    // 绑定完成后才冲刷：此刻 upsert 已返回，不会在它的栈内嵌套写完成帧。
    this.flushBuffered();
    if (this.lifecycle.bindingPendingCount > 0) return;
    this.clearBinding();
    if (!this.disposed && host.canWatch()) host.transcript.startWatching();
  }

  /** 有界重试绑定：到 `bindTimeoutMs` 仍无证据则降级 detached（原 `scheduleSubagentDispatchBinding`）。 */
  scheduleBinding(): void {
    const host = this.host;
    if (this.disposed || host.isDisposed()) return;
    if (this.timer || this.lifecycle.bindingPendingCount === 0) return;
    if (!this.deadline) this.deadline = Date.now() + host.bindTimeoutMs;
    const delay = Math.max(0, Math.min(host.pollMs, this.deadline - Date.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.host.isDisposed()) return;
      this.host.transcript.collectTurnEndRunningTaskIds();
      this.bindFromTranscript();
      if (this.lifecycle.bindingPendingCount === 0) return;
      if (Date.now() >= this.deadline) {
        log.warn('engine.antigravity', 'subagent dispatch binding timed out', {
          pending: this.lifecycle.bindingPendingCount,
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
    this.clearBinding();
    if (!this.disposed && host.canWatch()) host.transcript.startWatching();
  }

  /**
   * 子代理完成通知（原 `settleSubagentCompletion`）。返回是否接受该通知：
   * 重复通知返回 false；未知 child 先有界缓冲并返回 true，登记/绑定后冲刷。
   * 日志与是否接续由父代理决定。
   */
  complete(message: AntigravitySubagentMessage): boolean {
    const alreadyHandled = this.handled.has(message.childId);
    this.rememberHandled(message.childId);
    if (!this.lifecycle.hasChild(message.childId)) {
      // 同一 child 的重复通知（含已缓冲过的）不再改写缓冲，也不重复减账。
      if (alreadyHandled) return false;
      this.bufferCompletion(message);
      return true;
    }
    this.buffered.delete(message.childId);
    return this.settleCompletion(message);
  }

  /**
   * 进程重签 / 异常退出：清定时器、归属与缓冲，但保留控制器可继续使用。
   * 已绑定/未绑定卡按 `canceled` 收口（保留任务书与 transcriptIds），不伪造 completed。
   */
  interrupt(): void {
    this.clearBinding();
    const snapshots = this.tailer.interruptAll();
    const prevCallMeta = new Map(this.callMeta);
    this.callMeta.clear();
    const { active, unbound } = this.lifecycle.interrupt();
    this.buffered.clear();
    // 占位用 terminated 快照收口；真实成员照旧 revoke（未真正跑起来的不得报完成）。
    for (const call of [...active, ...unbound]) this.settlePlaceholder(call.callId, call.title);
    let tracked = 0;
    for (const call of active) {
      for (const childId of call.tracked) {
        tracked += 1;
        this.host.background.revoke(childId);
      }
    }
    for (const call of [...active, ...unbound]) {
      const tail = splitTailSnapshot(snapshots.get(call.callId), prevCallMeta.get(call.callId));
      const primaryId = call.transcriptIds[0];
      const sessionFile = primaryId ? this.resolveSessionFile(primaryId) : undefined;
      const ownerTurnId = prevCallMeta.get(call.callId)?.turnId ?? this.cardKernel.getTurnId(call.callId);
      this.host.upsertTool({
        toolCallId: call.callId,
        title: call.title,
        status: 'canceled',
        rawInput: call.rawInput,
      }, true, {
        background: false,
        ...(tail.progress ? { progress: tail.progress } : {}),
        ...(call.transcriptIds.length > 0 || tail.model
          ? {
              subagent: {
                ...(call.transcriptIds.length > 0 ? { transcriptIds: [...call.transcriptIds] } : {}),
                ...(sessionFile ? { sessionFile } : {}),
                ...(tail.model
                  ? {
                      model: tail.model,
                      modelSource: 'engine' as const,
                      ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
                    }
                  : {}),
              },
            }
          : {}),
      }, 'canceled', ownerTurnId);
    }
    this.cardKernel.submit({ kind: 'subagent.control', op: 'cancel-all', forceEmit: false });
    log.warn('engine.antigravity', 'subagent dispatch interrupted', {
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
    this.tailer.dispose();
    this.callMeta.clear();
    this.lifecycle.clear();
    this.buffered.clear();
    this.handled.clear();
    this.placeholders.clear();
    this._cardKernel?.submit({ kind: 'subagent.control', op: 'reset' });
    this.flushScheduled = false;
  }

  private settleCompletion(message: AntigravitySubagentMessage): boolean {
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
      expectContinuation: true,
    });
    const subagent = subagentViewOf(result.rawInput, {}, result.done ? 'completed' : 'in_progress');
    const primaryId = result.transcriptIds[0];
    const sessionFile = primaryId ? this.resolveSessionFile(primaryId) : undefined;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: result.done ? 'settled' : 'progress',
      toolCallId: result.callId,
      ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
      title: result.title,
      ...(result.done ? { status: 'completed', immediate: true, summary: result.text } : {}),
      isBackground: !result.done,
      receipt: false,
      bgTracking: 'live',
      transcriptIds: [...result.transcriptIds],
      ...(sessionFile ? { sessionFile } : {}),
      ...(tail.model ? { model: tail.model, modelSource: 'engine' } : {}),
      ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
      ...(tail.progress?.line !== undefined ? { line: tail.progress.line } : {}),
      ...(tail.progress?.transcript ? { transcript: tail.progress.transcript } : {}),
      emitFrame: false,
    });
    this.host.upsertTool({
      toolCallId: result.callId,
      title: result.title,
      status: result.done ? 'completed' : 'in_progress',
      rawInput: result.rawInput,
      content: [{ type: 'content', content: { type: 'text', text: result.text } }],
    }, true, {
      background: !result.done,
      receipt: false,
      bgTracking: 'live',
      text: result.text,
      ...(tail.progress ? { progress: tail.progress } : {}),
      subagent: {
        ...(subagent ?? {}),
        transcriptIds: [...result.transcriptIds],
        ...(sessionFile ? { sessionFile } : {}),
        ...(tail.model
          ? {
              model: tail.model,
              modelSource: 'engine',
              ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
            }
          : {}),
      },
    }, undefined, ownerTurnId);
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
    const primaryId = meta.transcriptIds[0];
    const sessionFile = primaryId ? this.resolveSessionFile(primaryId) : undefined;
    const subagent = subagentViewOf(meta.rawInput, {}, 'in_progress');
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: callId,
      ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
      title: meta.title,
      isBackground: true,
      bgTracking: 'live',
      transcriptIds: [...meta.transcriptIds],
      ...(sessionFile ? { sessionFile } : {}),
      ...(tail.model ? { model: tail.model, modelSource: 'engine' } : {}),
      ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
      ...(tail.progress?.line !== undefined ? { line: tail.progress.line } : {}),
      ...(tail.progress?.transcript ? { transcript: tail.progress.transcript } : {}),
      emitFrame: false,
    });
    this.host.upsertTool({
      toolCallId: callId,
      title: meta.title,
      status: 'in_progress',
      rawInput: meta.rawInput,
    }, true, {
      background: true,
      bgTracking: 'live',
      ...(tail.progress ? { progress: tail.progress } : {}),
      subagent: {
        ...(subagent ?? {}),
        transcriptIds: [...meta.transcriptIds],
        ...(sessionFile ? { sessionFile } : {}),
        ...(tail.model
          ? {
              model: tail.model,
              modelSource: 'engine',
              ...(tail.modelsUsed ? { modelsUsed: tail.modelsUsed } : {}),
            }
          : {}),
      },
    }, undefined, ownerTurnId);
  }

  private resolveSessionFile(childId: string): string | undefined {
    const acpArgs = this.host.acpArgs?.() ?? ['acp'];
    const env = this.host.env?.();
    return resolveAntigravityTranscriptFile(childId, acpArgs, env)
      ?? antigravityTranscriptCandidates(childId, acpArgs, env)[0];
  }

  private bufferCompletion(message: AntigravitySubagentMessage): void {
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
      this.settleCompletion({ childId, text: entry.text });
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
    this.handled.delete(childId);
    this.handled.add(childId);
    while (this.handled.size > MAX_HANDLED_CHILD_IDS) {
      const oldest = this.handled.values().next().value;
      if (oldest === undefined) break;
      this.handled.delete(oldest);
    }
  }

  private ensurePlaceholder(callId: string, title: string): void {
    // 账本按键去重：重复空回执不会重复占活；Set 只记「本控制器登记过」。
    this.host.background.register(placeholderKey(callId), { title });
    this.placeholders.add(callId);
  }

  private releasePlaceholder(callId: string): void {
    if (!this.placeholders.delete(callId)) return;
    this.host.background.revoke(placeholderKey(callId));
  }

  private settlePlaceholder(callId: string, title: string): void {
    if (!this.placeholders.delete(callId)) return;
    this.host.background.settle({
      key: placeholderKey(callId),
      title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
  }

  private clearIfNoPending(): void {
    if (this.lifecycle.bindingPendingCount === 0) this.clearBinding();
  }

  private clearBinding(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.deadline = 0;
  }
}
