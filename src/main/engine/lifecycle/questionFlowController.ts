/**
 * QuestionFlowController —— 生命周期内核控制反转壳（Knife 1b）。
 *
 * 收口各适配器里重复实现的 `QuestionFlows` / `QuestionSteps` / `questionEcho` /
 * `carryBackAnswer` / `settleOpenQuestions` / `ASK_BACK_OPTION_ID` 回退处理，
 * 保留 `QuestionRegistry` 作为待答 / 作答 / 结清状态的唯一真源。
 */

import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';
import {
  DEFAULT_QUESTION_KERNEL_PROFILE,
  QuestionKernelController,
  type QuestionKernelProfile,
} from '../ir';
import {
  QuestionRegistry,
  type QuestionAnswerInput,
  type QuestionOpenInput,
  type QuestionOutcome,
  type QuestionSettleReason,
  type QuestionState,
} from './questionRegistry';

export type {
  QuestionAnswerInput,
  QuestionAnswerSnapshot,
  QuestionOpenInput,
  QuestionOptionView,
  QuestionOutcome,
  QuestionSettleReason,
  QuestionState,
  QuestionStatus,
} from './questionRegistry';

export interface QuestionFlowStep<TFlow> {
  flowId: string;
  flow: TFlow;
  idx: number;
}

export interface QuestionAnswerEcho {
  optionId?: string | string[];
  note?: string;
}

export interface NormalizeQuestionInputOptions {
  /** Option ID representing an explicit skip (e.g. `'skip'`). Cleared from `input.selected` when matched alone. */
  skipOptionId?: string;
  /** Whether to trim `note` in `input.custom`. Defaults to `true`; set `false` to preserve raw spacing when non-blank. */
  trimNote?: boolean;
}

export interface NormalizedQuestionInput {
  input: QuestionAnswerInput;
  selectedRaw: string[];
  noteText: string | undefined;
  isExplicitSkip: boolean;
}

export interface QuestionFlowControllerOptions {
  emit?: (event: EngineEvent) => void;
  registry?: QuestionRegistry;
  profile?: QuestionKernelProfile;
  clock?: { now: () => number };
}

export interface HandleBackOptions {
  /**
   * Controls emission of `permission.resolved` on back navigation:
   * - `undefined` / `true`: emits `{ type: 'permission.resolved', requestId }` via `controller.emit` if configured.
   * - `false`: suppresses emission.
   * - function: custom callback invoked after settling `'cancelled'` and dropping the step.
   */
  emitResolved?: boolean | ((requestId: string, state: QuestionState) => void);
}

export interface HandleBackResult<TFlow> {
  flowId: string;
  flow: TFlow;
  prevIdx: number;
  settled: QuestionState;
}

export interface RecordAnswerResult {
  settled?: QuestionState;
  echo?: QuestionAnswerEcho;
}

export interface FinishFlowOptions<TFlow> {
  /** If provided, settles pending steps belonging to the flow before removing its steps and flow record. */
  settleOutcome?: QuestionOutcome;
  emitResolved?:
    | boolean
    | ((state: QuestionState, echo: QuestionAnswerEcho | undefined, flow: TFlow | undefined) => void);
  skipOptionId?: string | null;
}

export interface SettleOpenOptions<TFlow> {
  /**
   * Controls emission of `permission.resolved` for settled cards:
   * - `undefined` / `false`: silent cleanup (default for turn-end).
   * - `true`: emits `{ type: 'permission.resolved', requestId, ...(echo ?? {}) }` via `controller.emit`.
   * - function: custom per-card callback `(state, echo)`.
   */
  emitResolved?: boolean | ((state: QuestionState, echo: QuestionAnswerEcho | undefined) => void);
  /** Restricts settling to pending cards matching this predicate (e.g. matching `turnId`). */
  filter?: (state: QuestionState) => boolean;
  /** Prunes flows with no remaining pending steps. Defaults to `true`. */
  clearFlows?: boolean;
  /** Invoked for each flow pruned from `flows`. */
  onFlowCleared?: (flowId: string, flow: TFlow) => void;
  /** Option ID echoed when a pending answer had empty `selected` and no `custom` note. Defaults to `'skip'`. */
  skipOptionId?: string | null;
}

export function isAskBackOption(optionId: string | string[] | undefined, note?: string): boolean {
  if (note !== undefined && note.trim().length > 0) return false;
  if (optionId === ASK_BACK_OPTION_ID) return true;
  return (
    Array.isArray(optionId) &&
    optionId.length === 1 &&
    optionId[0] === ASK_BACK_OPTION_ID
  );
}

export function questionEchoFromState(
  state: QuestionState | undefined,
  skipOptionId: string | null = 'skip',
): QuestionAnswerEcho | undefined {
  const answer = state?.answer;
  if (state === undefined || answer === undefined) return undefined;

  const hasCustom = answer.custom !== undefined && answer.custom.length > 0;
  if (answer.selected.length > 0) {
    const first = answer.selected[0];
    const optionId =
      state.multi || answer.selected.length > 1
        ? [...answer.selected]
        : first;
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

export function questionAnswerInputFrom(
  optionId?: string | string[],
  note?: string,
  options?: NormalizeQuestionInputOptions,
): NormalizedQuestionInput {
  const rawList = Array.isArray(optionId)
    ? optionId
    : optionId !== undefined
      ? [optionId]
      : [];
  const selectedRaw = rawList.filter((id): id is string => typeof id === 'string' && id.length > 0);
  const trimmedNote = note?.trim();
  const noteText = trimmedNote !== undefined && trimmedNote.length > 0 ? trimmedNote : undefined;
  const skipId = options?.skipOptionId;
  const isExplicitSkip =
    skipId !== undefined &&
    skipId.length > 0 &&
    noteText === undefined &&
    selectedRaw.length === 1 &&
    selectedRaw[0] === skipId;

  const selected = isExplicitSkip ? [] : selectedRaw;
  const custom =
    noteText !== undefined
      ? options?.trimNote === false
        ? note
        : noteText
      : undefined;

  return {
    input: custom !== undefined ? { selected, custom } : { selected },
    selectedRaw,
    noteText,
    isExplicitSkip,
  };
}

export class QuestionFlowController<TFlow = unknown> {
  private readonly registry: QuestionRegistry;
  readonly questionKernel: QuestionKernelController;
  private readonly flows = new Map<string, TFlow>();
  private readonly steps = new Map<string, QuestionFlowStep<TFlow>>();
  private readonly emitFn?: (event: EngineEvent) => void;

  constructor(options?: QuestionFlowControllerOptions) {
    this.registry = options?.registry ?? new QuestionRegistry();
    this.questionKernel = new QuestionKernelController(
      options?.profile ?? DEFAULT_QUESTION_KERNEL_PROFILE,
      undefined,
      { clock: options?.clock },
    );
    this.emitFn = options?.emit;
  }

  getRegistry(): QuestionRegistry {
    return this.registry;
  }

  getQuestion(requestId: string): QuestionState | undefined {
    return this.registry.get(requestId);
  }

  snapshot(): readonly QuestionState[] {
    return this.registry.snapshot();
  }

  pendingIds(): string[] {
    return this.registry.pendingIds();
  }

  pendingCount(): number {
    return this.registry.pendingCount();
  }

  get flowCount(): number {
    return this.flows.size;
  }

  beginFlow(flowId: string, flow: TFlow): void {
    if (!flowId.trim()) {
      throw new Error('QuestionFlowController.beginFlow: empty flowId');
    }
    this.flows.set(flowId, flow);
    this.questionKernel.submit({ kind: 'question.control', op: 'begin-flow', flowId });
  }

  hasFlow(flowId: string): boolean {
    return this.flows.has(flowId);
  }

  getFlow(flowId: string): TFlow | undefined {
    return this.flows.get(flowId);
  }

  deleteFlow(flowId: string): boolean {
    this.questionKernel.submit({ kind: 'question.control', op: 'delete-flow', flowId });
    return this.flows.delete(flowId);
  }

  flowsIterable(): IterableIterator<[string, TFlow]> {
    return this.flows.entries();
  }

  flowValues(): IterableIterator<TFlow> {
    return this.flows.values();
  }

  flowKeys(): IterableIterator<string> {
    return this.flows.keys();
  }

  openQuestion(requestId: string, input: QuestionOpenInput): QuestionState {
    const state = this.registry.open(requestId, input);
    this.questionKernel.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId,
      ...(input.flowId === undefined ? {} : { flowId: input.flowId }),
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      ...(input.header === undefined ? {} : { header: input.header }),
      multi: input.multi === true,
      options: input.options,
    });
    return state;
  }

  openStep(
    requestId: string,
    step: QuestionFlowStep<TFlow>,
    input: Omit<QuestionOpenInput, 'flowId'>,
  ): QuestionState;
  openStep(
    requestId: string,
    flowId: string,
    flow: TFlow,
    idx: number,
    input: Omit<QuestionOpenInput, 'flowId'>,
  ): QuestionState;
  openStep(
    requestId: string,
    stepOrFlowId: QuestionFlowStep<TFlow> | string,
    flowOrInput: TFlow | Omit<QuestionOpenInput, 'flowId'>,
    idx?: number,
    maybeInput?: Omit<QuestionOpenInput, 'flowId'>,
  ): QuestionState {
    let flowId: string;
    let flow: TFlow;
    let stepIdx: number;
    let openInput: Omit<QuestionOpenInput, 'flowId'>;

    if (typeof stepOrFlowId === 'string') {
      if (idx === undefined || maybeInput === undefined) {
        throw new Error('QuestionFlowController.openStep: missing idx or input');
      }
      flowId = stepOrFlowId;
      flow = flowOrInput as TFlow;
      stepIdx = idx;
      openInput = maybeInput;
    } else {
      flowId = stepOrFlowId.flowId;
      flow = stepOrFlowId.flow;
      stepIdx = stepOrFlowId.idx;
      openInput = flowOrInput as Omit<QuestionOpenInput, 'flowId'>;
    }

    if (!flowId.trim()) {
      throw new Error('QuestionFlowController.openStep: empty flowId');
    }

    const state = this.registry.open(requestId, { ...openInput, flowId });
    this.steps.set(requestId, { flowId, flow, idx: stepIdx });
    this.questionKernel.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId,
      flowId,
      stepIdx,
      ...(openInput.turnId === undefined ? {} : { turnId: openInput.turnId }),
      ...(openInput.header === undefined ? {} : { header: openInput.header }),
      multi: openInput.multi === true,
      options: openInput.options,
    });
    return state;
  }

  getStep(requestId: string): QuestionFlowStep<TFlow> | undefined {
    return this.steps.get(requestId);
  }

  pendingStep(requestId: string): QuestionFlowStep<TFlow> | undefined {
    const state = this.registry.get(requestId);
    if (state === undefined || state.status !== 'pending') return undefined;
    return this.steps.get(requestId);
  }

  dropStep(requestId: string): boolean {
    this.questionKernel.submit({ kind: 'question.control', op: 'drop-step', requestId });
    return this.steps.delete(requestId);
  }

  getStepIdsForFlow(flowId: string): string[] {
    const ids: string[] = [];
    for (const id of this.registry.pendingIds()) {
      if (this.steps.get(id)?.flowId === flowId) {
        ids.push(id);
      }
    }
    return ids;
  }

  clearFlowSteps(flowId: string): number {
    this.questionKernel.submit({ kind: 'question.control', op: 'clear-flow-steps', flowId });
    let removed = 0;
    for (const [requestId, step] of this.steps) {
      if (step.flowId === flowId) {
        this.steps.delete(requestId);
        removed += 1;
      }
    }
    return removed;
  }

  finishFlow(flowId: string, opts?: FinishFlowOptions<TFlow>): readonly QuestionState[] {
    const flow = this.flows.get(flowId);
    const settledList: QuestionState[] = [];

    if (opts?.settleOutcome !== undefined) {
      const pendingFlowIds = this.collectPendingIdsForFlow(flowId);
      const skipOptionId = opts.skipOptionId !== undefined ? opts.skipOptionId : 'skip';
      for (const id of pendingFlowIds) {
        const wasPending = this.registry.get(id)?.status === 'pending';
        const settled = this.registry.settle(id, opts.settleOutcome);
        if (settled !== undefined && wasPending) {
          settledList.push(settled);
          const echo = questionEchoFromState(settled, skipOptionId);
          if (typeof opts.emitResolved === 'function') {
            opts.emitResolved(settled, echo, flow);
          } else if (opts.emitResolved === true && this.emitFn !== undefined) {
            this.emitFn({ type: 'permission.resolved', requestId: id, ...(echo ?? {}) });
          }
        }
      }
    }

    this.clearFlowSteps(flowId);
    this.flows.delete(flowId);
    this.questionKernel.submit({
      kind: 'question.control',
      op: 'finish-flow',
      flowId,
      ...(opts?.settleOutcome !== undefined ? { settleOutcome: opts.settleOutcome } : {}),
    });
    return settledList;
  }

  isBack(optionId: string | string[] | undefined, note?: string): boolean {
    return isAskBackOption(optionId, note);
  }

  handleBack(
    requestId: string,
    opts?: HandleBackOptions,
  ): HandleBackResult<TFlow> | undefined {
    const step = this.pendingStep(requestId);
    if (step === undefined || step.idx <= 0) return undefined;

    const settled = this.registry.settle(requestId, 'cancelled');
    this.steps.delete(requestId);
    this.questionKernel.submit({ kind: 'question.signal', phase: 'step-back', requestId, emitResolved: false });
    if (settled === undefined) return undefined;

    if (typeof opts?.emitResolved === 'function') {
      opts.emitResolved(requestId, settled);
    } else if (opts?.emitResolved !== false && this.emitFn !== undefined) {
      this.emitFn({ type: 'permission.resolved', requestId });
    }

    return {
      flowId: step.flowId,
      flow: step.flow,
      prevIdx: step.idx - 1,
      settled,
    };
  }

  answerPending(requestId: string, input: QuestionAnswerInput): boolean {
    const hit = this.registry.answer(requestId, input);
    if (hit) {
      this.questionKernel.submit({
        kind: 'question.signal',
        phase: 'answered',
        requestId,
        selected: input.selected,
        ...(input.custom === undefined ? {} : { custom: input.custom }),
        recordOnly: true,
      });
    }
    return hit;
  }

  settle(
    requestId: string,
    outcome: QuestionOutcome,
    opts?: { emitResolved?: boolean; dropStep?: boolean; skipOptionId?: string | null },
  ): QuestionState | undefined {
    const wasPending = this.registry.get(requestId)?.status === 'pending';
    const settled = this.registry.settle(requestId, outcome);
    if (opts?.dropStep !== false) {
      this.steps.delete(requestId);
    }
    this.questionKernel.submit({
      kind: 'question.signal',
      phase: outcome,
      requestId,
      dropStep: opts?.dropStep,
      ...(opts?.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
    });
    if (settled !== undefined && wasPending && opts?.emitResolved === true && this.emitFn !== undefined) {
      const skipOptionId = opts.skipOptionId !== undefined ? opts.skipOptionId : 'skip';
      const echo = questionEchoFromState(settled, skipOptionId);
      this.emitFn({ type: 'permission.resolved', requestId, ...(echo ?? {}) });
    }
    return settled;
  }

  recordAnswer(
    requestId: string,
    input: QuestionAnswerInput,
    outcome: 'answered' | 'skipped' = 'answered',
    skipOptionId: string | null = 'skip',
  ): RecordAnswerResult {
    const recorded = this.registry.answer(requestId, input);
    this.steps.delete(requestId);
    this.questionKernel.submit({
      kind: 'question.signal',
      phase: outcome,
      requestId,
      selected: input.selected,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
      skipOptionId,
    });
    if (!recorded) return {};
    const settled = this.registry.settle(requestId, outcome);
    if (settled === undefined) return {};
    return {
      settled,
      echo: questionEchoFromState(settled, skipOptionId),
    };
  }

  echo(
    requestId: string,
    skipOptionId: string | null = 'skip',
  ): QuestionAnswerEcho | undefined {
    return questionEchoFromState(this.registry.get(requestId), skipOptionId);
  }

  carryBackAnswer(
    flowId: string,
    flowPrefix?: string,
    skipOptionId: string | null = 'skip',
  ): QuestionAnswerEcho | undefined {
    const matches: string[] = [];
    for (const id of this.registry.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.registry.get(id)?.flowId;
      const matchesPrefix =
        flowPrefix !== undefined && flowPrefix.length > 0 && id.startsWith(flowPrefix);
      if (cardFlowId === flowId || matchesPrefix) {
        matches.push(id);
      }
    }
    if (matches.length !== 1) return undefined;
    const onlyId = matches[0];
    if (onlyId === undefined) return undefined;
    return this.echo(onlyId, skipOptionId);
  }

  settleOpen(
    reason: QuestionSettleReason,
    opts?: SettleOpenOptions<TFlow>,
  ): readonly QuestionState[] {
    const filter = opts?.filter;
    let settledList: readonly QuestionState[];
    if (filter === undefined) {
      settledList = this.registry.settleOpen(reason);
    } else {
      const fallbackOutcome: QuestionOutcome =
        reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
      const matched: QuestionState[] = [];
      for (const id of this.registry.pendingIds()) {
        const state = this.registry.get(id);
        if (state === undefined || !filter(state)) continue;
        const settled = this.registry.settle(id, fallbackOutcome);
        if (settled !== undefined) matched.push(settled);
      }
      settledList = matched;
    }

    for (const state of settledList) {
      this.steps.delete(state.requestId);
    }
    for (const [id] of this.steps) {
      if (this.registry.get(id)?.status !== 'pending') {
        this.steps.delete(id);
      }
    }

    const defaultSkip =
      this.questionKernel.currentProfile.defaultSkipOptionId === undefined
        ? 'skip'
        : this.questionKernel.currentProfile.defaultSkipOptionId;
    const skipOptionId = opts?.skipOptionId !== undefined ? opts.skipOptionId : defaultSkip;
    const shouldEmit =
      opts?.emitResolved !== undefined
        ? opts.emitResolved
        : this.questionKernel.currentProfile.emitResolvedOnSettleOpen === true;
    for (const state of settledList) {
      const echo = questionEchoFromState(state, skipOptionId);
      if (typeof shouldEmit === 'function') {
        shouldEmit(state, echo);
      } else if (shouldEmit === true && this.emitFn !== undefined) {
        this.emitFn({
          type: 'permission.resolved',
          requestId: state.requestId,
          ...(echo ?? {}),
        });
      }
    }

    const clearFlows =
      opts?.clearFlows !== undefined
        ? opts.clearFlows
        : this.questionKernel.currentProfile.clearFlowsOnSettleOpen !== false;
    if (opts?.filter === undefined) {
      this.questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason,
        forceSettle: true,
        clearFlows,
        ...(opts?.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
      });
    } else {
      const phase = reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
      for (const state of settledList) {
        this.questionKernel.submit({ kind: 'question.signal', phase, requestId: state.requestId });
      }
    }

    if (clearFlows) {
      this.pruneFlowsWithoutPendingSteps(opts?.onFlowCleared);
    }

    return settledList;
  }

  clear(): void {
    this.flows.clear();
    this.steps.clear();
    this.registry.clear();
    this.questionKernel.submit({ kind: 'question.control', op: 'reset' });
  }

  private collectPendingIdsForFlow(flowId: string): string[] {
    const ids: string[] = [];
    for (const id of this.registry.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.registry.get(id)?.flowId;
      if (cardFlowId === flowId) {
        ids.push(id);
      }
    }
    return ids;
  }

  private pruneFlowsWithoutPendingSteps(
    onFlowCleared?: (flowId: string, flow: TFlow) => void,
  ): void {
    if (this.flows.size === 0) return;
    const activeFlowIds = new Set<string>();
    for (const id of this.registry.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.registry.get(id)?.flowId;
      if (cardFlowId !== undefined) activeFlowIds.add(cardFlowId);
    }
    for (const [flowId, flow] of this.flows) {
      if (!activeFlowIds.has(flowId)) {
        this.flows.delete(flowId);
        onFlowCleared?.(flowId, flow);
      }
    }
  }
}
