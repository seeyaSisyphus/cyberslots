import type { EngineEvent } from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';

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
  readonly openedAtMs: number;
  readonly settledAtMs?: number;
}

export interface QuestionKernelState {
  readonly records: Readonly<Record<string, QuestionRecord>>;
  readonly pendingOrder: readonly string[];
  readonly settledOrder: readonly string[];
  readonly steps: Readonly<Record<string, { readonly flowId: string; readonly idx: number }>>;
  readonly flows: readonly string[];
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
}

const MAX_SETTLED_RECORDS = 256;

export function createInitialQuestionState(): QuestionKernelState {
  return {
    records: {},
    pendingOrder: [],
    settledOrder: [],
    steps: {},
    flows: [],
    lastTransitionAtMs: 0,
  };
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
    ...extra,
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

function settledFrameFor(
  requestId: string,
  echo: QuestionAnswerEcho | undefined,
): CanonicalFrame {
  return {
    kind: 'permission.resolved',
    requestId,
    ...(echo?.optionId === undefined ? {} : { optionId: echo.optionId }),
    ...(echo?.note === undefined ? {} : { note: echo.note }),
  };
}

export function reduceQuestionKernel(
  state: QuestionKernelState,
  signal: QuestionKernelSignal,
  profile: QuestionKernelProfile,
  clockMs: number,
): QuestionKernelStepResult {
  const p = resolveQuestionProfile(profile);
  const atMs = signal.atMs ?? clockMs;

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
              frames.push(settledFrameFor(reqId, echo));
            }
          } else {
            nextPendingOrder.push(reqId);
          }
        }

        const nextSteps = { ...state.steps };
        for (const [reqId, step] of Object.entries(nextSteps)) {
          if (step.flowId === signal.flowId) delete nextSteps[reqId];
        }
        const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
        return {
          state: {
            records: pruned.records,
            pendingOrder: nextPendingOrder,
            settledOrder: pruned.settledOrder,
            steps: nextSteps,
            flows: state.flows.filter((id) => id !== signal.flowId),
            lastTransitionAtMs: atMs,
          },
          frames,
          settled,
          echos,
          duplicateIgnored: false,
        };
      }

      case 'turn-ended': {
        const reason = signal.reason ?? 'turn-end';
        const isTurnEnd = reason === 'turn-end' || reason === 'error';
        if (isTurnEnd && !signal.forceSettle && !p.settleOpenOnTurnEnd) {
          return noopQuestionResult(state);
        }
        const requested: QuestionOutcome = isTurnEnd ? 'skipped' : 'cancelled';
        const skipOptionId =
          signal.skipOptionId !== undefined ? signal.skipOptionId : p.defaultSkipOptionId;
        const shouldEmitResolved =
          signal.emitResolved !== undefined ? signal.emitResolved : p.emitResolvedOnSettleOpen;
        const shouldClearFlows =
          signal.clearFlows !== undefined ? signal.clearFlows : p.clearFlowsOnSettleOpen;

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
          if (signal.turnId !== undefined && rec.turnId !== signal.turnId) {
            remainingPending.push(reqId);
            continue;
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
            frames.push(settledFrameFor(reqId, echo));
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

        const pruned = pruneSettledRecords(nextRecords, nextSettledOrder);
        return {
          state: {
            records: pruned.records,
            pendingOrder: remainingPending,
            settledOrder: pruned.settledOrder,
            steps: nextSteps,
            flows: nextFlows,
            lastTransitionAtMs: atMs,
          },
          frames,
          settled,
          echos,
          duplicateIgnored: false,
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
        return noopQuestionResult({ ...state, steps: nextSteps });
      }

      const record: QuestionRecord = {
        requestId: signal.requestId,
        multi: signal.multi === true,
        options: signal.options ? [...signal.options] : [],
        status: 'pending',
        openedAtMs: atMs,
        ...(signal.header === undefined ? {} : { header: signal.header }),
        ...(signal.flowId === undefined ? {} : { flowId: signal.flowId }),
        ...(signal.stepIdx === undefined ? {} : { stepIdx: signal.stepIdx }),
        ...(signal.turnId === undefined ? {} : { turnId: signal.turnId }),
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
          ? [{ kind: 'permission.resolved', requestId: signal.requestId }]
          : [];
      return {
        state: {
          records: pruned.records,
          pendingOrder: state.pendingOrder.filter((id) => id !== signal.requestId),
          settledOrder: pruned.settledOrder,
          steps: nextSteps,
          flows: state.flows,
          lastTransitionAtMs: atMs,
        },
        frames,
        settled: [done],
        echos: {},
        duplicateIgnored: false,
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
        signal.emitResolved === true ? [settledFrameFor(signal.requestId, echo)] : [];
      return {
        state: {
          records: pruned.records,
          pendingOrder: state.pendingOrder.filter((id) => id !== signal.requestId),
          settledOrder: pruned.settledOrder,
          steps: nextSteps,
          flows: state.flows,
          lastTransitionAtMs: atMs,
        },
        frames,
        settled: [done],
        echos: { [signal.requestId]: echo },
        duplicateIgnored: false,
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
