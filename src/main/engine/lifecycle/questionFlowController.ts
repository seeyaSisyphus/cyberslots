/**
 * QuestionFlowController —— 生命周期内核控制反转壳（Knife 1b）。
 *
 * 收口各适配器里重复实现的 `QuestionFlows` / `QuestionSteps` / `questionEcho` /
 * `carryBackAnswer` / `settleOpenQuestions` / `ASK_BACK_OPTION_ID` 回退处理。
 *
 * K6（`QuestionKernelController`，由 `EngineSessionPipeline.question` 注入）是唯一
 * 权威账：本门面只做 flow/step 视图与 `QuestionState` 映射，不再持有第二份
 * registry，也不会自行 new 内核。
 */

import type { EngineEvent } from '@shared/types';
import type { InteractionPersistence } from '@shared/interactionPolicy';
import {
  readInteractionResolution,
  withInteractionResolution,
} from '@shared/interactionResolution';
import {
  QuestionKernelController,
  isQuestionBackOption,
  questionKernelEcho,
  type QuestionRecord,
  type CanonicalFrame,
} from '../ir';
import {
  type QuestionAnswerInput,
  type QuestionOpenInput as RegistryQuestionOpenInput,
  type QuestionOutcome,
  type QuestionSettleReason,
  type QuestionState as RegistryQuestionState,
} from './questionRegistry';

export type {
  QuestionAnswerInput,
  QuestionAnswerSnapshot,
  QuestionOptionView,
  QuestionOutcome,
  QuestionSettleReason,
  QuestionStatus,
} from './questionRegistry';

/** 门面公开的提问状态：K6 记录映射后补充交互维度。 */
export interface QuestionState extends RegistryQuestionState {
  background?: boolean;
  blocking?: boolean;
  persistence?: InteractionPersistence;
  toolCallId?: string;
  /** 本次 open 是否是显式「返回上一题」的重开（供适配器透出到 fold）。 */
  reopened?: boolean;
}

/** 开卡入参：在公共字段上追加 K6 交互维度与显式 reopen。 */
export interface QuestionOpenInput extends RegistryQuestionOpenInput {
  background?: boolean;
  blocking?: boolean;
  persistence?: InteractionPersistence;
  toolCallId?: string;
  /** 仅合法「返回上一题」置 true；普通 requested/重放必须省略。 */
  reopen?: boolean;
}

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
  /** 唯一权威账（生产必须传 `EngineSessionPipeline.question`）。 */
  questionKernel: QuestionKernelController;
}

export interface HandleBackOptions {
  /**
   * Controls emission of `permission.resolved` on back navigation:
   * - `undefined` / `true`: emits `{ type: 'permission.resolved', requestId }` via `controller.emit` if configured.
   * - `false`: suppresses emission.
   * - function: custom callback invoked after settling `'cancelled'` and dropping the step.
   */
  emitResolved?: boolean | ((requestId: string, state: QuestionState) => void);
  /**
   * Optional explicit target step index to reopen on back navigation.
   * Defaults to `step.idx - 1`; multi-question flows with conditional skips pass the actual previous shown step.
   */
  targetIdx?: number;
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

/** 门面手工 emit 的收口来源：本地 turn-end/error 不冒充服务端权威终态。 */
function withSettleOpenResolution<T extends object>(target: T, reason: QuestionSettleReason): T {
  return reason === 'turn-end' || reason === 'error'
    ? target
    : withInteractionResolution(target, 'local-cancel');
}

export function isAskBackOption(optionId: string | string[] | undefined, note?: string): boolean {
  return isQuestionBackOption(optionId, note);
}

export function questionEchoFromState(
  state: QuestionState | undefined,
  skipOptionId: string | null = 'skip',
): QuestionAnswerEcho | undefined {
  return state === undefined
    ? undefined
    : questionKernelEcho({ multi: state.multi, answer: state.answer }, skipOptionId);
}

export function questionResolvedEventFromState(
  state: RegistryQuestionState,
): Extract<CanonicalFrame, { kind: 'permission.resolved' }> {
  const event = { kind: 'permission.resolved', requestId: state.requestId } as const;
  const source = readInteractionResolution(state);
  return source === undefined ? event : withInteractionResolution(event, source);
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

function questionStateFromRecord(record: QuestionRecord, reopened = false): QuestionState {
  return {
    requestId: record.requestId,
    multi: record.multi,
    options: [...record.options],
    status: record.status,
    openedAt: record.openedAtMs,
    ...(record.flowId === undefined ? {} : { flowId: record.flowId }),
    ...(record.turnId === undefined ? {} : { turnId: record.turnId }),
    ...(record.header === undefined ? {} : { header: record.header }),
    ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
    ...(record.answer === undefined
      ? {}
      : { answer: { selected: [...record.answer.selected], ...(record.answer.custom === undefined ? {} : { custom: record.answer.custom }) } }),
    ...(record.settledAtMs === undefined ? {} : { settledAt: record.settledAtMs }),
    background: record.background,
    blocking: record.blocking,
    persistence: record.persistence,
    ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
    ...(reopened ? { reopened: true } : {}),
  };
}

export class QuestionFlowController<TFlow = unknown> {
  readonly questionKernel: QuestionKernelController;
  private readonly flows = new Map<string, TFlow>();
  private readonly steps = new Map<string, QuestionFlowStep<TFlow>>();
  private readonly emitFn?: (event: EngineEvent) => void;
  /** `handleBack` 标记下一次匹配 flowId+idx 的 openStep 为显式 reopen。 */
  private nextReopen: { flowId: string; idx: number } | undefined;
  /** `handleBack` 收掉的卡（同一 flow 向前走时，重出该卡也是合法 reopen）。 */
  private readonly backSettled = new Set<string>();

  constructor(options: QuestionFlowControllerOptions) {
    this.questionKernel = options.questionKernel;
    this.emitFn = options.emit;
  }

  private takeReopen(flowId: string, idx: number): boolean {
    const marker = this.nextReopen;
    if (marker !== undefined && marker.flowId === flowId && marker.idx === idx) {
      this.nextReopen = undefined;
      return true;
    }
    const backKey = `${flowId}#${idx}`;
    if (this.backSettled.delete(backKey)) return true;
    return false;
  }

  private forgetBackSettled(flowId: string): void {
    const prefix = `${flowId}#`;
    for (const key of this.backSettled) {
      if (key.startsWith(prefix)) this.backSettled.delete(key);
    }
  }

  /** 唯一默认跳过源：profile 显式 null 表示不补 skip，其余未声明回落 `'skip'`。 */
  private defaultSkipOptionId(): string | null {
    const configured = this.questionKernel.currentProfile.defaultSkipOptionId;
    return configured === undefined ? 'skip' : configured;
  }

  getQuestion(requestId: string): QuestionState | undefined {
    const record = this.questionKernel.getQuestion(requestId);
    return record === undefined ? undefined : questionStateFromRecord(record);
  }

  snapshot(): readonly QuestionState[] {
    const state = this.questionKernel.currentState;
    const out: QuestionState[] = [];
    for (const id of state.pendingOrder) {
      const record = state.records[id];
      if (record !== undefined) out.push(questionStateFromRecord(record));
    }
    for (const id of state.settledOrder) {
      const record = state.records[id];
      if (record !== undefined && record.status === 'settled') out.push(questionStateFromRecord(record));
    }
    return out;
  }

  pendingIds(): string[] {
    return this.questionKernel.pendingIds();
  }

  pendingCount(): number {
    return this.questionKernel.pendingCount();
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
    this.forgetBackSettled(flowId);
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
    const previous = this.questionKernel.getQuestion(requestId);
    const reopen = input.reopen === true;
    const res = this.questionKernel.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId,
      ...(input.flowId === undefined ? {} : { flowId: input.flowId }),
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      ...(input.header === undefined ? {} : { header: input.header }),
      multi: input.multi === true,
      options: input.options,
      ...(input.background === true ? { background: true } : {}),
      ...(input.blocking === undefined ? {} : { blocking: input.blocking }),
      ...(input.persistence === undefined ? {} : { persistence: input.persistence }),
      ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      ...(reopen ? { reopen: true } : {}),
    });
    if (res.conflict !== undefined) {
      throw new Error(`QuestionFlowController.openQuestion：${res.conflict}`);
    }
    const record = this.questionKernel.getQuestion(requestId);
    if (record === undefined) {
      throw new Error(`QuestionFlowController.openQuestion：${requestId} 未被 K6 记账`);
    }
    return questionStateFromRecord(record, reopen && previous?.status === 'settled');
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

    const previous = this.questionKernel.getQuestion(requestId);
    const reopen = this.takeReopen(flowId, stepIdx) || openInput.reopen === true;
    const res = this.questionKernel.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId,
      flowId,
      stepIdx,
      ...(openInput.turnId === undefined ? {} : { turnId: openInput.turnId }),
      ...(openInput.header === undefined ? {} : { header: openInput.header }),
      multi: openInput.multi === true,
      options: openInput.options,
      ...(openInput.background === true ? { background: true } : {}),
      ...(openInput.blocking === undefined ? {} : { blocking: openInput.blocking }),
      ...(openInput.persistence === undefined ? {} : { persistence: openInput.persistence }),
      ...(openInput.toolCallId === undefined ? {} : { toolCallId: openInput.toolCallId }),
      ...(reopen ? { reopen: true } : {}),
    });
    if (res.conflict !== undefined) {
      throw new Error(`QuestionFlowController.openStep：${res.conflict}`);
    }
    const record = this.questionKernel.getQuestion(requestId);
    if (record === undefined) {
      throw new Error(`QuestionFlowController.openStep：${requestId} 未被 K6 记账`);
    }
    if (record.status === 'pending') {
      this.steps.set(requestId, { flowId, flow, idx: stepIdx });
    }
    return questionStateFromRecord(record, reopen && previous?.status === 'settled');
  }

  getStep(requestId: string): QuestionFlowStep<TFlow> | undefined {
    return this.steps.get(requestId);
  }

  pendingStep(requestId: string): QuestionFlowStep<TFlow> | undefined {
    const state = this.getQuestion(requestId);
    if (state === undefined || state.status !== 'pending') return undefined;
    return this.steps.get(requestId);
  }

  dropStep(requestId: string): boolean {
    this.questionKernel.submit({ kind: 'question.control', op: 'drop-step', requestId });
    return this.steps.delete(requestId);
  }

  getStepIdsForFlow(flowId: string): string[] {
    const ids: string[] = [];
    for (const id of this.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.getQuestion(id)?.flowId;
      if (cardFlowId === flowId) {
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
    const skipOptionId = opts?.skipOptionId !== undefined ? opts.skipOptionId : this.defaultSkipOptionId();
    const res = this.questionKernel.submit({
      kind: 'question.control',
      op: 'finish-flow',
      flowId,
      ...(opts?.settleOutcome !== undefined ? { settleOutcome: opts.settleOutcome } : {}),
      skipOptionId,
      emitResolved: false,
    });
    const settledList = res.settled.map((record) => questionStateFromRecord(record));
    if (opts?.settleOutcome !== undefined) {
      for (const state of settledList) {
        // finishFlow 是强制收口：resolved 一律裸，绝不回带未确认答案。
        if (typeof opts?.emitResolved === 'function') {
          opts.emitResolved(
            withInteractionResolution(
              state,
              opts.settleOutcome === 'cancelled' ? 'local-cancel' : 'authoritative-ended',
            ),
            undefined,
            flow,
          );
        } else if (opts?.emitResolved === true && this.emitFn !== undefined) {
          this.emitFn(
            withInteractionResolution(
              { type: 'permission.resolved', requestId: state.requestId },
              opts.settleOutcome === 'cancelled' ? 'local-cancel' : 'authoritative-ended',
            ),
          );
        }
      }
    }

    this.clearFlowSteps(flowId);
    this.flows.delete(flowId);
    this.forgetBackSettled(flowId);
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
    if (step === undefined) return undefined;
    const targetIdx = opts?.targetIdx ?? step.idx - 1;
    if (targetIdx < 0 || targetIdx >= step.idx) return undefined;

    this.questionKernel.submit({ kind: 'question.signal', phase: 'step-back', requestId, emitResolved: false });
    const settled = this.getQuestion(requestId);
    // 必须确认 K6 真受理 step-back（settled）后才删本地 step / 发事件 / 标记 reopen。
    if (settled === undefined || settled.status !== 'settled') return undefined;
    this.steps.delete(requestId);
    // 显式「返回上一题」：下一次匹配 flowId+idx 的 openStep 才是合法 reopen，
    // 普通服务端重放永远不会命中该标记；同时记住被回切收掉的这张卡，向前重出
    // 同 idx 时同样属于本次合法导航（多问流改答后继续下一题）。
    this.nextReopen = { flowId: step.flowId, idx: targetIdx };
    this.backSettled.add(`${step.flowId}#${step.idx}`);

    if (typeof opts?.emitResolved === 'function') {
      opts.emitResolved(requestId, withInteractionResolution(settled, 'navigation'));
    } else if (opts?.emitResolved !== false && this.emitFn !== undefined) {
      this.emitFn(
        withInteractionResolution({ type: 'permission.resolved', requestId }, 'navigation'),
      );
    }

    return {
      flowId: step.flowId,
      flow: step.flow,
      prevIdx: targetIdx,
      settled,
    };
  }

  answerPending(requestId: string, input: QuestionAnswerInput): boolean {
    if (this.getQuestion(requestId)?.status !== 'pending') return false;
    const res = this.questionKernel.submit({
      kind: 'question.signal',
      phase: 'answered',
      requestId,
      selected: input.selected,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
      recordOnly: true,
    });
    return res.duplicateIgnored !== true && this.getQuestion(requestId)?.status === 'pending';
  }

  settle(
    requestId: string,
    outcome: QuestionOutcome,
    opts?: { emitResolved?: boolean; dropStep?: boolean; skipOptionId?: string | null },
  ): QuestionState | undefined {
    const wasPending = this.getQuestion(requestId)?.status === 'pending';
    const res = this.questionKernel.submit({
      kind: 'question.signal',
      phase: outcome,
      requestId,
      dropStep: opts?.dropStep,
      ...(opts?.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
    });
    if (opts?.dropStep !== false) {
      this.steps.delete(requestId);
    }
    const record = this.questionKernel.getQuestion(requestId);
    if (record === undefined) return undefined;
    if (wasPending && opts?.emitResolved === true && this.emitFn !== undefined) {
      const skipOptionId =
        opts.skipOptionId !== undefined ? opts.skipOptionId : this.defaultSkipOptionId();
      const echo = res.echos[requestId] ?? questionEchoFromState(questionStateFromRecord(record), skipOptionId);
      this.emitFn(
        withInteractionResolution(
          { type: 'permission.resolved', requestId, ...(echo ?? {}) },
          echo === undefined ? 'local-cancel' : 'answered',
        ),
      );
    }
    return questionStateFromRecord(record);
  }

  recordAnswer(
    requestId: string,
    input: QuestionAnswerInput,
    outcome: 'answered' | 'skipped' = 'answered',
    skipOptionId?: string | null,
  ): RecordAnswerResult {
    if (this.getQuestion(requestId)?.status !== 'pending') return {};
    const resolvedSkip = skipOptionId !== undefined ? skipOptionId : this.defaultSkipOptionId();
    this.steps.delete(requestId);
    this.questionKernel.submit({
      kind: 'question.signal',
      phase: outcome,
      requestId,
      selected: input.selected,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
      skipOptionId: resolvedSkip,
    });
    const record = this.questionKernel.getQuestion(requestId);
    if (record === undefined || record.status !== 'settled') return {};
    return {
      settled: questionStateFromRecord(record),
      echo: questionKernelEcho(record, resolvedSkip),
    };
  }

  echo(
    requestId: string,
    skipOptionId?: string | null,
  ): QuestionAnswerEcho | undefined {
    return this.questionKernel.echo(requestId, skipOptionId);
  }

  carryBackAnswer(
    flowId: string,
    flowPrefix?: string,
    skipOptionId?: string | null,
  ): QuestionAnswerEcho | undefined {
    const matches: string[] = [];
    for (const id of this.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.getQuestion(id)?.flowId;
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
      const res = this.questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason,
        forceSettle: true,
        clearFlows: opts?.clearFlows,
        emitResolved: false,
        ...(opts?.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
      });
      settledList = res.settled.map((record) => questionStateFromRecord(record));
    } else {
      const fallbackOutcome: QuestionOutcome =
        reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
      const matched: QuestionState[] = [];
      for (const id of this.pendingIds()) {
        const state = this.getQuestion(id);
        if (state === undefined || !filter(state)) continue;
        this.questionKernel.submit({
          kind: 'question.signal',
          phase: fallbackOutcome,
          requestId: id,
          ...(opts?.skipOptionId !== undefined ? { skipOptionId: opts.skipOptionId } : {}),
        });
        const settled = this.getQuestion(id);
        if (settled !== undefined) matched.push(settled);
      }
      settledList = matched;
    }

    for (const state of settledList) {
      this.steps.delete(state.requestId);
    }
    for (const [id] of this.steps) {
      if (this.getQuestion(id)?.status !== 'pending') {
        this.steps.delete(id);
      }
    }

    const shouldEmit =
      opts?.emitResolved !== undefined
        ? opts.emitResolved
        : this.questionKernel.currentProfile.emitResolvedOnSettleOpen === true;
    for (const state of settledList) {
      // 强制收口（cancel / turn-end / error / dispose）一律裸 resolved：
      // recordOnly 的未确认答案不得当成作答回带。
      if (typeof shouldEmit === 'function') {
        shouldEmit(withSettleOpenResolution(state, reason), undefined);
      } else if (shouldEmit === true && this.emitFn !== undefined) {
        this.emitFn(withSettleOpenResolution({ type: 'permission.resolved', requestId: state.requestId }, reason));
      }
    }

    const clearFlows =
      opts?.clearFlows !== undefined
        ? opts.clearFlows
        : this.questionKernel.currentProfile.clearFlowsOnSettleOpen !== false;
    if (clearFlows) {
      this.pruneFlowsWithoutPendingSteps(opts?.onFlowCleared);
    }

    return settledList;
  }

  /** 清理已 settled 卡的本地 step 镜像（K6 已是权威账，不再提交 K6）。 */
  dropSettledSteps(requestIds?: readonly string[]): void {
    const ids = requestIds ?? [...this.steps.keys()];
    for (const requestId of ids) {
      if (this.getQuestion(requestId)?.status === 'settled') this.steps.delete(requestId);
    }
  }

  clear(): void {
    this.flows.clear();
    this.steps.clear();
    this.backSettled.clear();
    this.nextReopen = undefined;
    this.questionKernel.submit({ kind: 'question.control', op: 'reset' });
  }

  private pruneFlowsWithoutPendingSteps(
    onFlowCleared?: (flowId: string, flow: TFlow) => void,
  ): void {
    if (this.flows.size === 0) return;
    const activeFlowIds = new Set<string>();
    for (const id of this.pendingIds()) {
      const cardFlowId = this.steps.get(id)?.flowId ?? this.getQuestion(id)?.flowId;
      if (cardFlowId !== undefined) activeFlowIds.add(cardFlowId);
    }
    for (const [flowId, flow] of this.flows) {
      if (!activeFlowIds.has(flowId)) {
        this.flows.delete(flowId);
        this.forgetBackSettled(flowId);
        if (this.nextReopen?.flowId === flowId) this.nextReopen = undefined;
        onFlowCleared?.(flowId, flow);
      }
    }
  }
}
