import type { EngineEvent } from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import {
  interactionPersistenceOf,
  isBlockingInteraction,
  survivesTurnEnd,
  type InteractionPersistence,
  type TurnEndCtx,
} from '@shared/interactionPolicy';
import {
  withInteractionResolution,
  type InteractionResolutionSource,
} from '@shared/interactionResolution';

export interface QuestionKernelOptionView {
  readonly optionId: string;
  readonly name: string;
  readonly kind?: string;
}
import type { QuestionKernelProfile } from './protocolProfile';
import type { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame } from './types';

/**
 * QuestionKernel (K6) — 跨 8 引擎提问流 / 单卡作答与回带统一状态机内核（契约 521）。
 *
 * 硬约束：
 *  1) **作答永不丢失**：pending 内写入的答案仅由后写覆盖；settled 后拒写；结卡结论严格从账上
 *     答案推导（非空 → `'answered'`，显式空选择 → `'skipped'`，无答案时才采纳 requested 终态）；
 *  2) **零跨回合 / 跨流串号**：同一 pending requestId 在不同 turnId / flowId 下重开返回 conflict；
 *  3) **零引擎 id 字面量 & 零 wall-clock 副作用**：所有时钟由 `clockMs` / `atMs` 注入。
 */

export type QuestionOutcome = 'answered' | 'skipped' | 'cancelled';
export type QuestionSettleReason = 'turn-end' | 'cancel' | 'dispose' | 'error';

export const DEFAULT_QUESTION_KERNEL_PROFILE: QuestionKernelProfile = {
  authority: 'tool-lifecycle',
  flow: 'multi-step-form',
  settleOpenOnTurnEnd: false,
  supportsBackNavigation: true,
  defaultSkipOptionId: 'skip',
  emitResolvedOnSettleOpen: false,
  clearFlowsOnSettleOpen: true,
};

export interface QuestionAnswerSnapshot {
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface QuestionAnswerEcho {
  readonly optionId?: string | string[];
  readonly note?: string;
}

export interface QuestionRecord {
  readonly requestId: string;
  readonly flowId?: string;
  readonly stepIdx?: number;
  readonly turnId?: number;
  readonly header?: string;
  readonly multi: boolean;
  readonly options: readonly QuestionKernelOptionView[];
  readonly status: 'pending' | 'settled';
  readonly outcome?: QuestionOutcome;
  readonly answer?: QuestionAnswerSnapshot;
  /** 兼容旧字段：后台提问（等价于 `blocking === false`）。 */
  readonly background: boolean;
  /** 是否阻塞前台回合（正交维度，见 `@shared/interactionPolicy`）。 */
  readonly blocking: boolean;
  /** 存活维度：turn = 回合末收口；session = 跨回合等待作答。 */
  readonly persistence: InteractionPersistence;
  readonly toolCallId?: string;
  readonly openedAtMs: number;
  readonly settledAtMs?: number;
}

/** 工具调用先于 interaction 到达时的有界 detached 元数据（供 requested 原位升级）。 */
export interface DetachedQuestionRef {
  readonly toolCallId?: string;
  readonly flowId?: string;
  readonly atMs: number;
}

export interface QuestionKernelState {
  readonly records: Readonly<Record<string, QuestionRecord>>;
  readonly pendingOrder: readonly string[];
  readonly settledOrder: readonly string[];
  readonly steps: Readonly<Record<string, { readonly flowId: string; readonly idx: number }>>;
  readonly flows: readonly string[];
  /** 有界 detached 元数据（tool_call 或 interaction 任意先到）。 */
  readonly detached: readonly DetachedQuestionRef[];
  /** 已结清 requestId 的有界 FIFO tombstone（payload 淘汰后仍拒绝重放复活）。 */
  readonly settledTombstones: readonly string[];
  /** dispose 后拒绝一切迟到 requested/answer；`reset` 才重新开。 */
  readonly disposed: boolean;
  readonly lastTransitionAtMs: number;
}

export type QuestionKernelSignal =
  | {
      readonly kind: 'question.signal';
      readonly phase: 'requested';
      readonly requestId: string;
      readonly flowId?: string;
      readonly stepIdx?: number;
      readonly turnId?: number;
      readonly header?: string;
      readonly multi?: boolean;
      readonly options?: readonly QuestionKernelOptionView[];
      readonly toolCallId?: string;
      /** 后台提问兼容位。 */
      readonly background?: boolean;
      /** 是否阻塞前台（缺省由 background 推导）。 */
      readonly blocking?: boolean;
      /** 显式存活维度（缺省由 background / blocking 推导）。 */
      readonly persistence?: InteractionPersistence;
      /** 仅显式「返回上一题」才允许重开已结清卡（普通服务端重放永不重开）。 */
      readonly reopen?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.signal';
      readonly phase: 'answered' | 'skipped' | 'cancelled' | 'engine-settled';
      readonly requestId: string;
      readonly optionId?: string | string[];
      readonly note?: string;
      readonly selected?: readonly string[];
      readonly custom?: string;
      /** 仅写作答、保留 pending（如多问流最后一题在异步 POST 确认前暂不收卡）。 */
      readonly recordOnly?: boolean;
      readonly emitResolved?: boolean;
      readonly skipOptionId?: string | null;
      readonly dropStep?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.signal';
      readonly phase: 'step-back';
      readonly requestId: string;
      readonly emitResolved?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'begin-flow';
      readonly flowId: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'delete-flow';
      readonly flowId: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'drop-step';
      readonly requestId: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'clear-flow-steps';
      readonly flowId: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'finish-flow';
      readonly flowId: string;
      readonly settleOutcome?: QuestionOutcome;
      readonly emitResolved?: boolean;
      readonly skipOptionId?: string | null;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'upgrade-detached';
      readonly toolCallId?: string;
      readonly flowId?: string;
      readonly requestId?: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'turn-ended';
      readonly reason?: QuestionSettleReason;
      readonly turnId?: number;
      readonly forceSettle?: boolean;
      readonly emitResolved?: boolean;
      readonly skipOptionId?: string | null;
      readonly clearFlows?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'question.control';
      readonly op: 'reset';
      readonly atMs?: number;
    };

export interface QuestionKernelStepResult {
  readonly state: QuestionKernelState;
  readonly frames: readonly CanonicalFrame[];
  readonly settled: readonly QuestionRecord[];
  readonly echos: Readonly<Record<string, QuestionAnswerEcho | undefined>>;
  readonly conflict?: string;
  readonly duplicateIgnored: boolean;
  /** `upgrade-detached` 原位升级的 pending 卡（含 requested 命中 detached 元数据的升级）。 */
  readonly upgraded: readonly QuestionRecord[];
}

const MAX_SETTLED_RECORDS = 256;
const MAX_SETTLED_TOMBSTONES = 4096;
const MAX_DETACHED_REFS = 64;

export function createInitialQuestionState(): QuestionKernelState {
  return {
    records: {},
    pendingOrder: [],
    settledOrder: [],
    steps: {},
    flows: [],
    detached: [],
    settledTombstones: [],
    disposed: false,
    lastTransitionAtMs: 0,
  };
}

function rememberSettledTombstone(
  tombstones: readonly string[],
  requestId: string,
): readonly string[] {
  if (tombstones[tombstones.length - 1] === requestId) return tombstones;
  const kept = tombstones.filter((id) => id !== requestId);
  return [...kept, requestId].slice(-MAX_SETTLED_TOMBSTONES);
}

export function isQuestionBackOption(optionId: string | string[] | undefined, note?: string): boolean {
  if (note !== undefined && note.trim().length > 0) return false;
  if (optionId === ASK_BACK_OPTION_ID) return true;
  return Array.isArray(optionId) && optionId.length === 1 && optionId[0] === ASK_BACK_OPTION_ID;
}

function hasAnswer(answer: QuestionAnswerSnapshot | undefined): answer is QuestionAnswerSnapshot {
  if (answer === undefined) return false;
  return answer.selected.length > 0 || (answer.custom !== undefined && answer.custom.length > 0);
}

export function questionKernelEcho(
  record: Pick<QuestionRecord, 'multi' | 'answer'> | undefined,
  skipOptionId: string | null = 'skip',
): QuestionAnswerEcho | undefined {
  const answer = record?.answer;
  if (record === undefined || answer === undefined) return undefined;
  const hasCustom = answer.custom !== undefined && answer.custom.length > 0;
  if (answer.selected.length > 0) {
    const first = answer.selected[0];
    const optionId = record.multi || answer.selected.length > 1 ? [...answer.selected] : first;
    return {
      ...(optionId !== undefined ? { optionId } : {}),
      ...(hasCustom ? { note: answer.custom } : {}),
    };
  }
  if (hasCustom) {
    return { note: answer.custom };
  }
  if (skipOptionId !== null && skipOptionId.length > 0) {
    return { optionId: skipOptionId };
  }
  return undefined;
}

function outcomeFor(record: QuestionRecord, requested: QuestionOutcome): QuestionOutcome {
  if (record.answer === undefined) return requested === 'answered' ? 'skipped' : requested;
  return hasAnswer(record.answer) ? 'answered' : 'skipped';
}

function pruneSettledRecords(
  records: Record<string, QuestionRecord>,
  settledOrder: readonly string[],
  maxSettled = MAX_SETTLED_RECORDS,
): { records: Record<string, QuestionRecord>; settledOrder: readonly string[] } {
  if (settledOrder.length <= maxSettled) {
    return { records, settledOrder };
  }
  const excess = settledOrder.length - maxSettled;
  const evicted = settledOrder.slice(0, excess);
  const kept = settledOrder.slice(excess);
  const next = { ...records };
  for (const id of evicted) {
    if (next[id]?.status === 'settled') {
      delete next[id];
    }
  }
  return { records: next, settledOrder: kept };
}

function resolveQuestionProfile(profile: QuestionKernelProfile): Required<QuestionKernelProfile> {
  return {
    authority: profile.authority ?? 'tool-lifecycle',
    flow: profile.flow,
    settleOpenOnTurnEnd: profile.settleOpenOnTurnEnd,
    supportsBackNavigation: profile.supportsBackNavigation !== false,
    defaultSkipOptionId:
      profile.defaultSkipOptionId === undefined ? 'skip' : profile.defaultSkipOptionId,
    emitResolvedOnSettleOpen: profile.emitResolvedOnSettleOpen === true,
    clearFlowsOnSettleOpen: profile.clearFlowsOnSettleOpen !== false,
  };
}

function noopQuestionResult(
  state: QuestionKernelState,
  extra?: Partial<Omit<QuestionKernelStepResult, 'state'>>,
): QuestionKernelStepResult {
  return {
    state,
    frames: [],
    settled: [],
    echos: {},
    duplicateIgnored: false,
    upgraded: [],
    ...extra,
  };
}

function rememberDetachedRef(
  refs: readonly DetachedQuestionRef[],
  ref: DetachedQuestionRef,
): readonly DetachedQuestionRef[] {
  if (ref.toolCallId === undefined && ref.flowId === undefined) return refs;
  const kept = refs.filter(
    (entry) =>
      !(ref.toolCallId !== undefined && entry.toolCallId === ref.toolCallId) &&
      !(ref.flowId !== undefined && entry.flowId === ref.flowId),
  );
  return [...kept, ref].slice(-MAX_DETACHED_REFS);
}

function findDetachedRef(
  refs: readonly DetachedQuestionRef[],
  signal: { readonly toolCallId?: string; readonly flowId?: string },
): DetachedQuestionRef | undefined {
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i];
    if (ref === undefined) continue;
    if (signal.toolCallId !== undefined && ref.toolCallId === signal.toolCallId) return ref;
    if (signal.flowId !== undefined && ref.flowId === signal.flowId) return ref;
  }
  return undefined;
}

/** 记录级交互维度：只允许「升级」（background/session），绝不因重复帧降级。 */
function mergeInteractionFlags(
  record: QuestionRecord,
  incoming: {
    readonly background: boolean;
    readonly blocking: boolean;
    readonly persistence: InteractionPersistence;
    readonly toolCallId?: string;
  },
): QuestionRecord {
  const background = record.background || incoming.background;
  const blocking = record.blocking && incoming.blocking;
  const persistence: InteractionPersistence =
    record.persistence === 'session' || incoming.persistence === 'session' ? 'session' : 'turn';
  const toolCallId = record.toolCallId ?? incoming.toolCallId;
  if (
    background === record.background &&
    blocking === record.blocking &&
    persistence === record.persistence &&
    toolCallId === record.toolCallId
  ) {
    return record;
  }
  return {
    ...record,
    background,
    blocking,
    persistence,
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
}

function interactionDefaults(signal: {
  readonly background?: boolean;
  readonly blocking?: boolean;
  readonly persistence?: InteractionPersistence;
}): {
  background: boolean;
  blocking: boolean;
  persistence: InteractionPersistence;
} {
  const shape = {
    background: signal.background === true,
    blocking: signal.blocking,
    persistence: signal.persistence,
  };
  return {
    background: shape.background,
    blocking: isBlockingInteraction(shape),
    persistence: interactionPersistenceOf(shape),
  };
}

function buildAnswerSnapshot(
  signal: Extract<
    QuestionKernelSignal,
    { kind: 'question.signal'; phase: 'answered' | 'skipped' | 'cancelled' | 'engine-settled' }
  >,
  skipOptionId: string | null,
): QuestionAnswerSnapshot | undefined {
  if (signal.phase === 'cancelled' || signal.phase === 'engine-settled') return undefined;
  if (signal.selected !== undefined || signal.custom !== undefined) {
    const custom = signal.custom === undefined || signal.custom.length === 0 ? undefined : signal.custom;
    return {
      selected: [...(signal.selected ?? [])],
      ...(custom === undefined ? {} : { custom }),
    };
  }
  const rawList = Array.isArray(signal.optionId)
    ? signal.optionId
    : signal.optionId !== undefined
      ? [signal.optionId]
      : [];
  const selectedRaw = rawList.filter((id): id is string => typeof id === 'string' && id.length > 0);
  const trimmedNote = signal.note?.trim();
  const noteText = trimmedNote !== undefined && trimmedNote.length > 0 ? trimmedNote : undefined;
  const hasExplicitInput = signal.optionId !== undefined || noteText !== undefined;
  if (!hasExplicitInput) return undefined;
  const explicitSkip =
    signal.phase === 'skipped' &&
    noteText === undefined &&
    skipOptionId !== null &&
    selectedRaw.length === 1 &&
    selectedRaw[0] === skipOptionId;
  if (explicitSkip) {
    return { selected: [] };
  }
  if (signal.phase === 'answered') {
    const isSkipOnly =
      skipOptionId !== null &&
      skipOptionId.length > 0 &&
      noteText === undefined &&
      selectedRaw.length === 1 &&
      selectedRaw[0] === skipOptionId;
    if (selectedRaw.length === 0 && noteText === undefined) return undefined;
    return {
      selected: isSkipOnly ? [] : selectedRaw,
      ...(noteText === undefined ? {} : { custom: noteText }),
    };
  }
  return undefined;
}

/** 回合收口原因 → 收口来源；本地 turn-end/error 不冒充服务端权威终态。 */
function settleReasonResolution(reason: QuestionSettleReason): InteractionResolutionSource | undefined {
  switch (reason) {
    case 'cancel':
    case 'dispose':
      return 'local-cancel';
    case 'error':
    case 'turn-end':
      return undefined;
  }
}

/** 单卡终结信号 → 合法收口来源。 */
function signalResolution(
  phase: 'answered' | 'skipped' | 'cancelled' | 'engine-settled',
  echo: QuestionAnswerEcho | undefined,
): InteractionResolutionSource {
  if (phase === 'answered' || phase === 'skipped') return echo === undefined ? 'local-cancel' : 'answered';
  if (phase === 'cancelled') return 'local-cancel';
  return 'authoritative-ended';
}

function settledFrameFor(
  requestId: string,
  echo: QuestionAnswerEcho | undefined,
  source: InteractionResolutionSource | undefined,
): CanonicalFrame {
  const frame = {
    kind: 'permission.resolved',
    requestId,
    ...(echo?.optionId === undefined ? {} : { optionId: echo.optionId }),
    ...(echo?.note === undefined ? {} : { note: echo.note }),
  } as const;
  return source === undefined ? frame : withInteractionResolution(frame, source);
}

export function reduceQuestionKernel(
  state: QuestionKernelState,
  signal: QuestionKernelSignal,
  profile: QuestionKernelProfile,
  clockMs: number,
): QuestionKernelStepResult {
  const p = resolveQuestionProfile(profile);
  const atMs = signal.atMs ?? clockMs;

  if (state.disposed && !(signal.kind === 'question.control' && signal.op === 'reset')) {
    return noopQuestionResult(state, { duplicateIgnored: true });
  }

  if (signal.kind === 'question.control') {
    switch (signal.op) {
      case 'reset':
        return noopQuestionResult({
          ...createInitialQuestionState(),
          lastTransitionAtMs: atMs,
        });

      case 'begin-flow': {
        if (!signal.flowId.trim()) {
          return noopQuestionResult(state, { conflict: 'empty flowId' });
        }
        const nextFlows = state.flows.includes(signal.flowId)
          ? state.flows
          : [...state.flows, signal.flowId];
        return noopQuestionResult({
          ...state,
          flows: nextFlows,
          lastTransitionAtMs: atMs,
        });
      }

      case 'delete-flow': {
        if (!state.flows.includes(signal.flowId)) {
          return noopQuestionResult(state);
        }
        return noopQuestionResult({
          ...state,
          flows: state.flows.filter((id) => id !== signal.flowId),
          lastTransitionAtMs: atMs,
        });
      }

      case 'drop-step': {
        if (!state.steps[signal.requestId]) {
          return noopQuestionResult(state);
        }
        const nextSteps = { ...state.steps };
        delete nextSteps[signal.requestId];
        return noopQuestionResult({
          ...state,
          steps: nextSteps,
          lastTransitionAtMs: atMs,
        });
      }

      case 'clear-flow-steps': {
        const nextSteps = { ...state.steps };
        let changed = false;
        for (const [reqId, step] of Object.entries(nextSteps)) {
          if (step.flowId === signal.flowId) {
            delete nextSteps[reqId];
            changed = true;
          }
        }
        if (!changed) return noopQuestionResult(state);
        return noopQuestionResult({
          ...state,
          steps: nextSteps,
          lastTransitionAtMs: atMs,
        });
      }

      case 'upgrade-detached': {
        const toolCallId =
          signal.toolCallId !== undefined && signal.toolCallId.trim().length > 0
            ? signal.toolCallId
            : undefined;
        const flowId =
          signal.flowId !== undefined && signal.flowId.trim().length > 0 ? signal.flowId : undefined;
        if (toolCallId === undefined && flowId === undefined && signal.requestId === undefined) {
          return noopQuestionResult(state, { conflict: 'empty detached ref' });
        }
        const detached = rememberDetachedRef(state.detached, {
          ...(toolCallId === undefined ? {} : { toolCallId }),
          ...(flowId === undefined ? {} : { flowId }),
          atMs,
        });
        const nextRecords: Record<string, QuestionRecord> = { ...state.records };
        const upgraded: QuestionRecord[] = [];
        for (const requestId of state.pendingOrder) {
          const rec = nextRecords[requestId];
          if (rec === undefined || rec.status !== 'pending') continue;
          const matchesRequest = signal.requestId !== undefined && requestId === signal.requestId;
          const matchesTool =
            toolCallId !== undefined && rec.toolCallId !== undefined && rec.toolCallId === toolCallId;
          const matchesFlow = flowId !== undefined && rec.flowId === flowId;
          if (!matchesRequest && !matchesTool && !matchesFlow) continue;
          const next = mergeInteractionFlags(rec, {
            background: true,
            blocking: false,
            persistence: 'session',
            ...(toolCallId === undefined ? {} : { toolCallId }),
          });
          if (next === rec) continue;
          nextRecords[requestId] = next;
          upgraded.push(next);
        }
        return noopQuestionResult(
          upgraded.length > 0
            ? { ...state, records: nextRecords, detached, lastTransitionAtMs: atMs }
            : { ...state, detached },
          { upgraded },
        );
      }

      case 'finish-flow': {
        const nextRecords: Record<string, QuestionRecord> = { ...state.records };
        let nextSettledOrder = [...state.settledOrder];
        const nextPendingOrder: string[] = [];
        const settled: QuestionRecord[] = [];
        const frames: CanonicalFrame[] = [];
        const echos: Record<string, QuestionAnswerEcho | undefined> = {};
        const skipOptionId =
          signal.skipOptionId !== undefined ? signal.skipOptionId : p.defaultSkipOptionId;

        for (const reqId of state.pendingOrder) {
          const rec = nextRecords[reqId];
          const step = state.steps[reqId];
          const belongs = step?.flowId === signal.flowId || rec?.flowId === signal.flowId;
          if (
            signal.settleOutcome !== undefined &&
            belongs &&
            rec &&
            rec.status === 'pending'
          ) {
            const done: QuestionRecord = {
              ...rec,
              status: 'settled',
              outcome: outcomeFor(rec, signal.settleOutcome),
              settledAtMs: atMs,
            };
            nextRecords[reqId] = done;
            nextSettledOrder.push(reqId);
            settled.push(done);
            const echo = questionKernelEcho(done, skipOptionId);
            echos[reqId] = echo;
            if (signal.emitResolved === true) {
              frames.push(
                settledFrameFor(
                  reqId,
                  echo,
                  signal.settleOutcome === 'cancelled' ? 'local-cancel' : 'authoritative-ended',
                ),
              );
            }
          } else {
            nextPendingOrder.push(reqId);
          }
        }

        const nextSteps = { ...state.steps };
        for (const [reqId, step] of Object.entries(nextSteps)) {
          if (step.flowId === signal.flowId) delete nextSteps[reqId];
        }
        let nextTombstones = state.settledTombstones;
        for (const record of settled) {
          nextTombstones = rememberSettledTombstone(nextTombstones, record.requestId);
        }
        const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
        return {
          state: {
            records: pruned.records,
            pendingOrder: nextPendingOrder,
            settledOrder: pruned.settledOrder,
            steps: nextSteps,
            flows: state.flows.filter((id) => id !== signal.flowId),
            detached: state.detached,
            settledTombstones: nextTombstones,
            disposed: state.disposed,
            lastTransitionAtMs: atMs,
          },
          frames,
          settled,
          echos,
          duplicateIgnored: false,
          upgraded: [],
        };
      }

      case 'turn-ended': {
        const reason = signal.reason ?? 'turn-end';
        const isTurnEnd = reason === 'turn-end';
        if (isTurnEnd && !signal.forceSettle && !p.settleOpenOnTurnEnd) {
          return noopQuestionResult(state);
        }
        const requested: QuestionOutcome =
          reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
        const skipOptionId =
          signal.skipOptionId !== undefined ? signal.skipOptionId : p.defaultSkipOptionId;
        const shouldEmitResolved =
          signal.emitResolved !== undefined ? signal.emitResolved : p.emitResolvedOnSettleOpen;
        const shouldClearFlows =
          signal.clearFlows !== undefined ? signal.clearFlows : p.clearFlowsOnSettleOpen;
        const turnEndCtx: TurnEndCtx = isTurnEnd
          ? { stopReason: 'end_turn' }
          : reason === 'dispose'
            ? { dispose: true }
            : reason === 'error'
              ? { stopReason: 'error' }
              : { userStopped: true };

        const nextRecords: Record<string, QuestionRecord> = { ...state.records };
        const nextSettledOrder = [...state.settledOrder];
        const remainingPending: string[] = [];
        const nextSteps = { ...state.steps };
        const settled: QuestionRecord[] = [];
        const frames: CanonicalFrame[] = [];
        const echos: Record<string, QuestionAnswerEcho | undefined> = {};

        for (const reqId of state.pendingOrder) {
          const rec = nextRecords[reqId];
          if (!rec || rec.status !== 'pending') continue;
          // 正常回合末：只有「明确属于后续在途回合」的卡才保留（避免把新回合的
          // 提问误收口）；同回合 / 旧回合 / 无 turnId 的回合级卡一律结清，
          // 会话级卡仍由 survivesTurnEnd 决定是否跨回合存活。
          if (isTurnEnd) {
            if (
              signal.turnId !== undefined &&
              rec.turnId !== undefined &&
              rec.turnId > signal.turnId
            ) {
              remainingPending.push(reqId);
              continue;
            }
            if (survivesTurnEnd(rec, turnEndCtx)) {
              remainingPending.push(reqId);
              continue;
            }
          }
          const done: QuestionRecord = {
            ...rec,
            status: 'settled',
            outcome: outcomeFor(rec, requested),
            settledAtMs: atMs,
          };
          nextRecords[reqId] = done;
          nextSettledOrder.push(reqId);
          delete nextSteps[reqId];
          settled.push(done);
          const echo = questionKernelEcho(done, skipOptionId);
          echos[reqId] = echo;
          if (shouldEmitResolved) {
            // turn-end 一律裸 resolved：recordOnly 的未确认答案不得当成作答回带。
            // cancel/dispose 标本地取消；turn-end/error 留空，绝不冒充服务端权威终态。
            frames.push(settledFrameFor(reqId, undefined, settleReasonResolution(reason)));
          }
        }

        for (const reqId of Object.keys(nextSteps)) {
          if (nextRecords[reqId]?.status !== 'pending') {
            delete nextSteps[reqId];
          }
        }

        let nextFlows = state.flows;
        if (shouldClearFlows && nextFlows.length > 0) {
          const activeFlowIds = new Set<string>();
          for (const reqId of remainingPending) {
            const flowId = nextSteps[reqId]?.flowId ?? nextRecords[reqId]?.flowId;
            if (flowId !== undefined) activeFlowIds.add(flowId);
          }
          nextFlows = nextFlows.filter((id) => activeFlowIds.has(id));
        }

        let nextTombstones = state.settledTombstones;
        for (const record of settled) {
          nextTombstones = rememberSettledTombstone(nextTombstones, record.requestId);
        }
        const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
        return {
          state: {
            records: pruned.records,
            pendingOrder: remainingPending,
            settledOrder: pruned.settledOrder,
            steps: nextSteps,
            flows: nextFlows,
            detached: state.detached,
            settledTombstones: nextTombstones,
            disposed: state.disposed || reason === 'dispose',
            lastTransitionAtMs: atMs,
          },
          frames,
          settled,
          echos,
          duplicateIgnored: false,
          upgraded: [],
        };
      }
    }
  }

  // `question.signal` 处理
  if (!signal.requestId) {
    return noopQuestionResult(state, { conflict: 'empty requestId' });
  }

  switch (signal.phase) {
    case 'requested': {
      const existing = state.records[signal.requestId];
      const reopen = signal.reopen === true;
      const tombstoned = state.settledTombstones.includes(signal.requestId);
      // 已答 / 已取消卡的服务端重放：payload 即使已淘汰，tombstone 仍拒绝复活。
      // 只有显式 reopen（多问「返回上一题」）才允许开新代。
      if (!reopen && (existing?.status === 'settled' || (existing === undefined && tombstoned))) {
        return noopQuestionResult(state, { duplicateIgnored: true });
      }
      const detachedHit = findDetachedRef(state.detached, signal);
      const incoming = detachedHit !== undefined
        ? { background: true, blocking: false, persistence: 'session' as const }
        : interactionDefaults(signal);
      if (existing && existing.status === 'pending') {
        if (
          existing.turnId !== undefined &&
          signal.turnId !== undefined &&
          existing.turnId !== signal.turnId
        ) {
          return noopQuestionResult(state, {
            conflict: `turn mismatch: pending on ${existing.turnId}, got ${signal.turnId}`,
          });
        }
        if (
          existing.flowId !== undefined &&
          signal.flowId !== undefined &&
          existing.flowId !== signal.flowId
        ) {
          return noopQuestionResult(state, {
            conflict: `flow mismatch: pending on ${existing.flowId}, got ${signal.flowId}`,
          });
        }
        const nextSteps =
          signal.flowId !== undefined && signal.stepIdx !== undefined
            ? { ...state.steps, [signal.requestId]: { flowId: signal.flowId, idx: signal.stepIdx } }
            : state.steps;
        const merged = mergeInteractionFlags(existing, {
          ...incoming,
          ...(signal.toolCallId === undefined ? {} : { toolCallId: signal.toolCallId }),
        });
        const upgraded = merged === existing ? [] : [merged];
        return noopQuestionResult(
          {
            ...state,
            records: merged === existing ? state.records : { ...state.records, [signal.requestId]: merged },
            steps: nextSteps,
            ...(tombstoned
              ? { settledTombstones: state.settledTombstones.filter((id) => id !== signal.requestId) }
              : {}),
            ...(upgraded.length > 0 ? { lastTransitionAtMs: atMs } : {}),
          },
          { upgraded },
        );
      }

      const record: QuestionRecord = {
        requestId: signal.requestId,
        multi: signal.multi === true,
        options: signal.options ? [...signal.options] : [],
        status: 'pending',
        openedAtMs: atMs,
        background: incoming.background,
        blocking: incoming.blocking,
        persistence: incoming.persistence,
        ...(signal.header === undefined ? {} : { header: signal.header }),
        ...(signal.flowId === undefined ? {} : { flowId: signal.flowId }),
        ...(signal.stepIdx === undefined ? {} : { stepIdx: signal.stepIdx }),
        ...(signal.turnId === undefined ? {} : { turnId: signal.turnId }),
        ...(signal.toolCallId === undefined ? {} : { toolCallId: signal.toolCallId }),
      };
      const nextSettledOrder = state.settledOrder.filter((id) => id !== signal.requestId);
      const nextPendingOrder = state.pendingOrder.includes(signal.requestId)
        ? state.pendingOrder
        : [...state.pendingOrder, signal.requestId];
      const nextSteps =
        signal.flowId !== undefined && signal.stepIdx !== undefined
          ? { ...state.steps, [signal.requestId]: { flowId: signal.flowId, idx: signal.stepIdx } }
          : state.steps;
      const nextFlows =
        signal.flowId !== undefined && !state.flows.includes(signal.flowId)
          ? [...state.flows, signal.flowId]
          : state.flows;

      return noopQuestionResult({
        ...state,
        records: { ...state.records, [signal.requestId]: record },
        pendingOrder: nextPendingOrder,
        settledOrder: nextSettledOrder,
        steps: nextSteps,
        flows: nextFlows,
        settledTombstones: state.settledTombstones.filter((id) => id !== signal.requestId),
        lastTransitionAtMs: atMs,
      });
    }

    case 'step-back': {
      if (!p.supportsBackNavigation) {
        return noopQuestionResult(state);
      }
      const existing = state.records[signal.requestId];
      const step = state.steps[signal.requestId];
      if (!existing || existing.status !== 'pending' || !step || step.idx <= 0) {
        return noopQuestionResult(state);
      }
      const nextSteps = { ...state.steps };
      delete nextSteps[signal.requestId];
      const done: QuestionRecord = {
        ...existing,
        status: 'settled',
        outcome: outcomeFor(existing, 'cancelled'),
        settledAtMs: atMs,
      };
      const nextRecords = { ...state.records, [signal.requestId]: done };
      const nextSettledOrder = [...state.settledOrder, signal.requestId];
      const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
      const frames: CanonicalFrame[] =
        signal.emitResolved !== false
          ? [settledFrameFor(signal.requestId, undefined, 'navigation')]
          : [];
      return {
        state: {
          records: pruned.records,
          pendingOrder: state.pendingOrder.filter((id) => id !== signal.requestId),
          settledOrder: pruned.settledOrder,
          steps: nextSteps,
          flows: state.flows,
          detached: state.detached,
          settledTombstones: rememberSettledTombstone(state.settledTombstones, signal.requestId),
          disposed: state.disposed,
          lastTransitionAtMs: atMs,
        },
        frames,
        settled: [done],
        echos: {},
        duplicateIgnored: false,
        upgraded: [],
      };
    }

    case 'answered':
    case 'skipped':
    case 'cancelled':
    case 'engine-settled': {
      const existing = state.records[signal.requestId];
      if (!existing) {
        return noopQuestionResult(state, { duplicateIgnored: true });
      }
      const skipOptionId =
        signal.skipOptionId !== undefined ? signal.skipOptionId : p.defaultSkipOptionId;

      if (existing.status === 'settled') {
        const nextSteps =
          signal.dropStep !== false && state.steps[signal.requestId]
            ? (() => {
                const copy = { ...state.steps };
                delete copy[signal.requestId];
                return copy;
              })()
            : state.steps;
        return {
          state: { ...state, steps: nextSteps },
          frames: [],
          settled: [existing],
          echos: { [signal.requestId]: questionKernelEcho(existing, skipOptionId) },
          duplicateIgnored: true,
          upgraded: [],
        };
      }

      const incomingAnswer = buildAnswerSnapshot(signal, skipOptionId);
      const withAnswer: QuestionRecord =
        incomingAnswer !== undefined ? { ...existing, answer: incomingAnswer } : existing;

      if (signal.recordOnly) {
        return noopQuestionResult({
          ...state,
          records: { ...state.records, [signal.requestId]: withAnswer },
          lastTransitionAtMs: atMs,
        });
      }

      const requestedOutcome: QuestionOutcome =
        signal.phase === 'answered'
          ? 'answered'
          : signal.phase === 'skipped'
            ? 'skipped'
            : 'cancelled';
      const done: QuestionRecord = {
        ...withAnswer,
        status: 'settled',
        outcome: outcomeFor(withAnswer, requestedOutcome),
        settledAtMs: atMs,
      };
      const nextRecords = { ...state.records, [signal.requestId]: done };
      const nextSettledOrder = [...state.settledOrder, signal.requestId];
      const nextSteps = { ...state.steps };
      if (signal.dropStep !== false) {
        delete nextSteps[signal.requestId];
      }
      const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
      const echo = questionKernelEcho(done, skipOptionId);
      const frames: CanonicalFrame[] =
        signal.emitResolved === true
          ? [settledFrameFor(signal.requestId, echo, signalResolution(signal.phase, echo))]
          : [];
      return {
        state: {
          records: pruned.records,
          pendingOrder: state.pendingOrder.filter((id) => id !== signal.requestId),
          settledOrder: pruned.settledOrder,
          steps: nextSteps,
          flows: state.flows,
          detached: state.detached,
          settledTombstones: rememberSettledTombstone(state.settledTombstones, signal.requestId),
          disposed: state.disposed,
          lastTransitionAtMs: atMs,
        },
        frames,
        settled: [done],
        echos: { [signal.requestId]: echo },
        duplicateIgnored: false,
        upgraded: [],
      };
    }
  }
}

export interface QuestionKernelControllerOptions {
  readonly clock?: { now: () => number };
  readonly shadow?: ShadowDualRunComparator;
}

export class QuestionKernelController {
  private state: QuestionKernelState = createInitialQuestionState();
  private readonly emitFrame: (frame: CanonicalFrame) => void;
  private readonly clock: { now: () => number };
  private readonly shadow?: ShadowDualRunComparator;

  constructor(
    private readonly profile: QuestionKernelProfile = DEFAULT_QUESTION_KERNEL_PROFILE,
    emitOrKernel?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void },
    opts?: QuestionKernelControllerOptions,
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
    this.clock = opts?.clock ?? { now: () => Date.now() };
    this.shadow = opts?.shadow;
  }

  get currentState(): QuestionKernelState {
    return this.state;
  }

  get currentProfile(): QuestionKernelProfile {
    return this.profile;
  }

  getQuestion(requestId: string): QuestionRecord | undefined {
    return this.state.records[requestId];
  }

  pendingIds(): string[] {
    return [...this.state.pendingOrder];
  }

  pendingCount(): number {
    return this.state.pendingOrder.length;
  }

  getStep(requestId: string): { readonly flowId: string; readonly idx: number } | undefined {
    return this.state.steps[requestId];
  }

  echo(requestId: string, skipOptionId?: string | null): QuestionAnswerEcho | undefined {
    const resolvedSkip =
      skipOptionId !== undefined
        ? skipOptionId
        : (this.profile.defaultSkipOptionId === undefined ? 'skip' : this.profile.defaultSkipOptionId);
    return questionKernelEcho(this.state.records[requestId], resolvedSkip);
  }

  submit(signal: QuestionKernelSignal): QuestionKernelStepResult {
    const res = reduceQuestionKernel(this.state, signal, this.profile, this.clock.now());
    this.state = res.state;
    for (const frame of res.frames) {
      if (this.shadow && frame.kind === 'permission.resolved') {
        const { kind, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    return res;
  }
}
