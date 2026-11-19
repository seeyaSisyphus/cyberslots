/**
 * ompControlPlane —— oh-my-pi 控制面交互（审批 / 富 ask / 单值提问 / 宿主 MCP 工具桥）。
 *
 * 从 `OmpAdapter.ts` 拆出的双向控制协调层：
 *  - `extension_ui_request`（select 审批与提问、富 ask 整单收集、confirm/input/editor、cancel/notify）；
 *  - `QuestionFlowController` 状态唯一真源、审批应答路由、撤卡与终态结算；
 *  - `OmpHostToolsBridge` 建桥/注册/调用进度/帧预算收敛/cancel/URI 拒绝。
 */

import { ASK_BACK_OPTION_ID, type PermissionOptionView } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import {
  classifyInboundFrame,
  DialectCensusTracker,
  reportProtocolIssue,
  type QuestionKernelProfile,
  type TurnLifecycleKernel,
} from '../ir';
import {
  QuestionFlowController,
  type QuestionSettleReason,
  type QuestionState,
} from '../lifecycle/questionFlowController';
import type { TurnWatchdog } from '../turnWatchdog';
import type { OmpApprovalMode } from './approvalMode';
import {
  TOOL_APPROVAL_APPROVE,
  isToolApprovalOptions,
  parseToolApprovalTitle,
} from './approvalTitle';
import {
  SKIP_OPTION_ID,
  askAnswerFor,
  autoAnswerFor,
  findSelectOtherOption,
  parseAskQuestions,
  parseGenericQuestion,
  recommendedLabel,
} from './askForm';
import { OMP_UI_REQUEST_CATALOG } from './dialect';
import { extractOmpControlPlaneArgs } from './dialect/wireParse';
import { OmpHostToolsBridge, type HostMcpServerSpec, type HostToolCallOutcome } from './hostToolsBridge';
import { ompAudit } from './identity';
import type { OmpFrame, OmpTransport } from './rpcTransport';
import {
  type AskFlow,
  CONTROL_REQUEST_TIMEOUT_MS,
  type PendingApproval,
  type PendingHostCall,
  type PendingSingle,
  approvalBody,
  approvalOptionViews,
  approvalTitle,
  autoResponseFor,
  defaultSingleTitle,
  frameBytes,
  singleValueResponse,
  str,
  unknownApproval,
} from './ompWire';

export interface OmpControlPlaneHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus' | 'applyDecodeResult'>;
  readonly census?: DialectCensusTracker;
  readonly turnWatchdog: TurnWatchdog;
  readonly approvalMode: OmpApprovalMode;
  getCwd: () => string;
  getUnattended: () => boolean;
  getHostMcpServers: () => readonly HostMcpServerSpec[] | undefined;
  getTurnId: () => number;
  hasActiveTurn: () => boolean;
  getTransport: () => Pick<OmpTransport, 'send' | 'request' | 'maxOutboundBytes'> | undefined;
  requireTransport: () => Pick<OmpTransport, 'request'>;
  emitError: (
    source: 'client' | 'engine' | 'provider',
    message: string,
    code?: string,
    status?: number,
    transient?: boolean,
  ) => void;
  emitQuestionRequest: (req: {
    turnId: number;
    requestId: string;
    title: string;
    body?: string;
    options: PermissionOptionView[];
    multiSelect?: boolean;
    canBack?: boolean;
    allowFreeText?: boolean;
  }) => void;
  readonly questionProfile?: QuestionKernelProfile;
}

export class OmpControlPlane {
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly questions: QuestionFlowController<AskFlow>;
  private readonly pendingSingles = new Map<string, PendingSingle>();
  /** 回退 select 选了「自定义」触发的两步接力：等待紧随其后的 input/editor 帧自动回填，不再出第二张卡。 */
  private pendingSelectOtherNote:
    | {
        readonly sourceUiId: string;
        readonly turnId: number;
        readonly note: string;
      }
    | undefined;
  hostTools: OmpHostToolsBridge | undefined;
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();

  constructor(private readonly host: OmpControlPlaneHost) {
    this.questions = new QuestionFlowController<AskFlow>({
      profile: host.questionProfile,
      emit: (event) => {
        if (event.type !== 'permission.resolved') return;
        this.host.kernel.applyIntent({
          kind: 'permission.resolved',
          requestId: event.requestId,
          ...(event.optionId !== undefined ? { optionId: event.optionId } : {}),
          ...(event.note !== undefined ? { note: event.note } : {}),
        });
      },
    });
  }

  pendingApprovalIds(): string[] {
    return [...this.pendingApprovals.keys()];
  }

  clearPendingSelectOtherNote(): void {
    this.pendingSelectOtherNote = undefined;
  }

  clearQuestions(): void {
    this.questions.clear();
    this.pendingSingles.clear();
    this.pendingSelectOtherNote = undefined;
  }

  private readonly uiDialectCensus = new DialectCensusTracker('omp');

  onExtensionUiRequest(frame: OmpFrame): void {
    const id = str(frame.id);
    const method = str(frame.method);
    if (!id || !method) return;
    const uiClass = classifyInboundFrame(OMP_UI_REQUEST_CATALOG, method, frame, {
      census: this.host.census ?? this.uiDialectCensus,
      issueDetail: `extension_ui_request:${method}`,
    });
    this.host.kernel.applyDecodeResult(uiClass.result);
    if (uiClass.status === 'ignored') return;
    if (uiClass.status === 'unknown') {
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (method === 'select') {
      this.pendingSelectOtherNote = undefined;
      const rawOptions = frame.options;
      if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
        ompAudit('protocol-mismatch', 'select-without-options', frame);
        this.respondUi(id, { cancelled: true });
        return;
      }
      if (isToolApprovalOptions(rawOptions)) {
        this.onApprovalRequest(id, rawOptions, frame);
        return;
      }
      const options = rawOptions.filter((o): o is string => typeof o === 'string');
      if (options.length === 0) {
        ompAudit('protocol-mismatch', 'select-without-options', frame);
        this.respondUi(id, { cancelled: true });
        return;
      }
      this.onSingleValueRequest(id, frame);
      return;
    }
    if (method === 'ask') {
      this.pendingSelectOtherNote = undefined;
      this.onAskRequest(id, frame);
      return;
    }
    if (method === 'confirm') {
      this.pendingSelectOtherNote = undefined;
      this.onSingleValueRequest(id, frame);
      return;
    }
    if (method === 'input' || method === 'editor') {
      if (this.tryRelaySelectOtherNote(id, method)) return;
      this.onSingleValueRequest(id, frame);
      return;
    }
    if (method === 'cancel') {
      const targetId = str(frame.targetId) ?? id;
      this.withdrawRequest(targetId);
      return;
    }
    if (method === 'notify') {
      const message = str(frame.message);
      if (message) {
        if (str(frame.notifyType) === 'error') this.host.emitError('engine', message, 'omp-notify-error');
        else this.host.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text: message });
      }
      return;
    }
  }

  answerPermission(
    requestId: string,
    optionId?: string | string[],
    noteText?: string,
    rawNote?: string,
  ): void {
    const approval = this.pendingApprovals.get(requestId);
    if (approval) {
      this.host.turnWatchdog.resume();
      this.answerApproval(requestId, approval, optionId, rawNote);
      return;
    }
    const step = this.questions.pendingStep(requestId);
    if (step) {
      this.host.turnWatchdog.resume();
      this.answerAskStep(step.flow, step.idx, requestId, optionId, noteText);
      return;
    }
    const single = this.pendingSingles.get(requestId);
    if (this.questions.getQuestion(requestId)?.status === 'pending' && single) {
      this.answerSingleQuestion(requestId, single, optionId, noteText);
      return;
    }
    this.host.turnWatchdog.resume();
    log.debug('engine.omp', 'answerPermission for unknown requestId', { requestId });
  }

  withdrawPendingInputs(reason: QuestionSettleReason = 'cancel'): void {
    for (const [requestId] of this.pendingApprovals) {
      this.respondUi(requestId, { cancelled: true });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
    }
    this.questions.settleOpen(reason, { clearFlows: false });
    for (const [uiId, flow] of this.questions.flowsIterable()) {
      this.respondUi(uiId, { cancelled: true });
      for (let idx = 0; idx < flow.questions.length; idx += 1) {
        const requestId = `${uiId}#${idx}`;
        this.host.kernel.applyIntent({
          kind: 'permission.resolved',
          requestId,
          ...(this.questions.echo(requestId, SKIP_OPTION_ID) ?? {}),
        });
      }
    }
    for (const [requestId, pending] of this.pendingSingles) {
      this.respondUi(pending.uiId, { cancelled: true });
      this.host.kernel.applyIntent({
        kind: 'permission.resolved',
        requestId,
        ...(this.questions.echo(requestId, SKIP_OPTION_ID) ?? {}),
      });
    }
    this.pendingApprovals.clear();
    for (const uiId of [...this.questions.flowKeys()]) {
      this.questions.deleteFlow(uiId);
    }
    this.pendingSingles.clear();
    this.pendingSelectOtherNote = undefined;
  }

  settleOpenQuestions(reason: QuestionSettleReason): readonly QuestionState[] {
    this.pendingSelectOtherNote = undefined;
    const settled = this.questions.settleOpen(reason, { clearFlows: false });
    for (const requestId of [...this.pendingSingles.keys()]) {
      if (this.questions.getQuestion(requestId)?.status !== 'pending') this.pendingSingles.delete(requestId);
    }
    for (const uiId of [...this.questions.flowKeys()]) {
      if (this.questions.getStepIdsForFlow(uiId).length === 0) this.questions.deleteFlow(uiId);
    }
    if (settled.length > 0) {
      log.debug('engine.omp', 'settled open questions', {
        reason,
        count: settled.length,
        answered: settled.filter((state) => state.outcome === 'answered').length,
      });
    }
    return settled;
  }

  async setupHostTools(): Promise<void> {
    const specs = this.host.getHostMcpServers();
    if (!specs || specs.length === 0) return;
    this.hostTools = await OmpHostToolsBridge.connect([...specs], {
      cwd: this.host.getCwd(),
      audit: (kind, detail, raw) => ompAudit(kind, detail, raw),
      warn: (message, data) => log.warn('engine.omp', message, data ?? {}),
    }).catch((err: unknown) => {
      ompAudit('rejected-method', 'host-tools-bridge-connect-failed', String(err));
      return undefined;
    });
    await this.registerHostTools();
  }

  async registerHostTools(): Promise<void> {
    const bridge = this.hostTools;
    if (!bridge || bridge.definitions.length === 0) return;
    const names = bridge.definitions.map((definition) => definition.name);
    try {
      const res = await this.host.requireTransport().request(
        { type: 'set_host_tools', tools: bridge.definitions },
        { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
      );
      if (res.success !== true) {
        ompAudit('rejected-method', 'host-tools-register-rejected', {
          detail: str(res.error) ?? res,
          tools: names,
        });
        await this.closeHostTools();
        return;
      }
      log.info('engine.omp', 'host tools registered', { count: names.length });
    } catch (err) {
      ompAudit('rejected-method', 'host-tools-register-failed', String(err));
      await this.closeHostTools();
    }
  }

  async closeHostTools(): Promise<void> {
    const bridge = this.hostTools;
    this.hostTools = undefined;
    await bridge?.close().catch(() => undefined);
  }

  settleHostCalls(): void {
    for (const [, pending] of this.pendingHostCalls) {
      pending.canceled = true;
      pending.controller.abort(new Error('omp: host tool call settled'));
    }
    this.pendingHostCalls.clear();
  }

  onHostToolCall(frame: OmpFrame): void {
    const callId = str(frame.id);
    const toolName = str(frame.toolName);
    if (!callId || !toolName) {
      ompAudit('parse-error', 'host_tool_call-incomplete', frame);
      return;
    }
    const pending: PendingHostCall = {
      callId,
      toolCallId: str(frame.toolCallId) ?? '',
      toolName,
      controller: new AbortController(),
      canceled: false,
    };
    this.pendingHostCalls.set(callId, pending);
    const args = extractOmpControlPlaneArgs(frame);
    void this.executeHostCall(pending, args).catch((err: unknown) => {
      log.warn('engine.omp', 'host tool call failed', { toolName, detail: String(err) });
    });
  }

  sendHostToolResult(id: string, outcome: HostToolCallOutcome): void {
    const transport = this.host.getTransport();
    if (!transport) return;
    const budget = transport.maxOutboundBytes;
    const full: OmpFrame = {
      type: 'host_tool_result',
      id,
      result: {
        content: outcome.content,
        ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      },
      ...(outcome.isError ? { isError: true } : {}),
    };
    if (!Number.isFinite(budget) || budget <= 0 || frameBytes(full) <= budget) {
      this.respondUiLike(full);
      return;
    }
    const bytes = frameBytes(full);
    ompAudit('protocol-mismatch', 'host-tool-result-over-limit', { id, bytes, limit: budget });
    log.warn('engine.omp', 'host tool result exceeded outbound frame budget — truncated', { id, bytes, limit: budget });
    this.respondUiLike({
      type: 'host_tool_result',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: L(
              `宿主工具结果超过传输上限（${budget}B）已被截断；请缩小请求范围后重试`,
              `Host tool result exceeded the ${budget}B transport limit and was truncated; retry with a narrower request`,
            ),
          },
        ],
      },
      isError: true,
    });
  }

  onHostToolCancel(frame: OmpFrame): void {
    const targetId = str(frame.targetId);
    if (!targetId) return;
    const pending = this.pendingHostCalls.get(targetId);
    if (!pending) return;
    pending.canceled = true;
    pending.controller.abort(new Error(`host tool call ${targetId} cancelled by the engine`));
    this.pendingHostCalls.delete(targetId);
  }

  onHostUriRequest(frame: OmpFrame): void {
    const id = str(frame.id);
    if (!id) {
      ompAudit('parse-error', 'host_uri_request-without-id', frame);
      return;
    }
    ompAudit('rejected-method', 'host-uri-scheme-unsupported', {
      operation: str(frame.operation) ?? '',
      url: str(frame.url) ?? '',
    });
    this.respondUiLike({
      type: 'host_uri_result',
      id,
      isError: true,
      error: 'Cyberslots publishes no URI schemes',
    });
  }

  private withdrawRequest(requestId: string): void {
    if (this.pendingApprovals.delete(requestId)) {
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
      this.host.turnWatchdog.resume();
      return;
    }
    const step = this.questions.getStep(requestId);
    if (step) {
      this.questions.dropStep(requestId);
      this.questions.deleteFlow(step.flowId);
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.host.kernel.applyIntent({
        kind: 'permission.resolved',
        requestId,
        ...(this.questions.echo(requestId, SKIP_OPTION_ID) ?? {}),
      });
      this.host.turnWatchdog.resume();
      return;
    }
    if (this.questions.hasFlow(requestId)) {
      this.questions.finishFlow(requestId, {
        settleOutcome: 'cancelled',
        skipOptionId: SKIP_OPTION_ID,
        emitResolved: (settled, echo) => {
          this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId: settled.requestId, ...(echo ?? {}) });
        },
      });
      this.host.turnWatchdog.resume();
      return;
    }
    const single = this.pendingSingles.get(requestId);
    if (single) {
      this.pendingSingles.delete(requestId);
      if (this.pendingSelectOtherNote?.sourceUiId === single.uiId) {
        this.pendingSelectOtherNote = undefined;
      }
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.host.kernel.applyIntent({
        kind: 'permission.resolved',
        requestId,
        ...(this.questions.echo(requestId, SKIP_OPTION_ID) ?? {}),
      });
      this.host.turnWatchdog.resume();
    } else if (this.pendingSelectOtherNote?.sourceUiId === requestId) {
      this.pendingSelectOtherNote = undefined;
    }
  }

  private onApprovalRequest(id: string, options: string[], frame: OmpFrame): void {
    const rawTitle = str(frame.title);
    const descriptor = parseToolApprovalTitle(rawTitle) ?? unknownApproval(rawTitle);
    const unattended = this.host.getUnattended();
    if (this.host.approvalMode.autoApproves(unattended)) {
      log.info('engine.omp', 'auto-approving permission request', {
        requestId: id,
        tool: descriptor?.toolName ?? 'unknown',
        reason: unattended ? 'unattended' : 'yolo',
      });
      this.respondUi(id, { value: TOOL_APPROVAL_APPROVE });
      return;
    }
    this.pendingApprovals.set(id, { kind: 'approval', options, descriptor });
    this.host.turnWatchdog.pause();
    const turnId = this.host.getTurnId();
    const body = approvalBody(descriptor);
    this.host.kernel.applyIntent({
      kind: 'permission.request',
      turnId,
      requestId: id,
      isQuestion: false,
      title: approvalTitle(descriptor),
      ...(body ? { body } : {}),
      options: approvalOptionViews(options),
    });
    this.host.kernel.setStatus('awaiting');
  }

  private answerApproval(
    requestId: string,
    pending: PendingApproval,
    optionId: string | string[] | undefined,
    note: string | undefined,
  ): void {
    this.pendingApprovals.delete(requestId);
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;
    log.debug('engine.omp', 'permission answered', {
      requestId,
      tool: pending.descriptor.toolName,
      optionId: selected ?? '(cancelled)',
    });
    if (typeof selected === 'string' && pending.options.includes(selected)) {
      this.respondUi(requestId, { value: selected });
    } else {
      this.respondUi(requestId, { cancelled: true });
      if (selected !== undefined) {
        ompAudit('protocol-mismatch', 'permission-option-unmapped', { requestId, optionId: selected });
      }
    }
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId: selected, note });
    if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
  }

  private onAskRequest(id: string, frame: OmpFrame): void {
    const { questions, dropped } = parseAskQuestions(frame);
    if (dropped > 0) ompAudit('parse-error', 'ask-question-dropped', { requestId: id, dropped });
    if (questions.length === 0) {
      ompAudit('parse-error', 'ask-without-questions', frame);
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (this.host.getUnattended()) {
      log.info('engine.omp', 'unattended: auto-answering ask form', {
        requestId: id,
        questions: questions.length,
      });
      this.respondUi(id, { answers: questions.map((question) => autoAnswerFor(question)) });
      return;
    }
    const flow: AskFlow = { uiId: id, questions, step: 0 };
    this.questions.beginFlow(id, flow);
    this.surfaceAskStep(flow, 0);
  }

  private surfaceAskStep(flow: AskFlow, idx: number): void {
    const question = flow.questions[idx];
    if (!question) return;
    flow.step = idx;
    const requestId = `${flow.uiId}#${idx}`;
    const options: PermissionOptionView[] = question.options.map((option) => ({
      optionId: option.label,
      name: option.label,
      kind: 'allow_once',
    }));
    options.push({ optionId: SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
    const turnId = this.host.getTurnId();
    this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      multi: question.multi,
      ...(question.header === undefined ? {} : { header: question.header }),
      turnId,
    });
    const recommended = recommendedLabel(question);
    const bodyLines = [
      question.header ?? '',
      ...question.options
        .filter((option) => option.description)
        .map((option) => `• ${option.label} — ${option.description}`),
      recommended ? L(`推荐：${recommended}`, `Recommended: ${recommended}`) : '',
    ].filter((line) => line.length > 0);
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    this.host.turnWatchdog.pause();
    this.host.emitQuestionRequest({
      turnId,
      requestId,
      ...(question.multi ? { multiSelect: true } : {}),
      ...(idx > 0 ? { canBack: true } : {}),
      allowFreeText: true,
      title: `${prefix}${question.question}`,
      ...(bodyLines.length > 0 ? { body: bodyLines.join('\n') } : {}),
      options,
    });
    this.host.kernel.setStatus('awaiting');
  }

  private answerAskStep(
    flow: AskFlow,
    idx: number,
    requestId: string,
    optionId: string | string[] | undefined,
    note: string | undefined,
  ): void {
    const noteText = note?.trim() || undefined;
    if (!this.questions.pendingStep(requestId)) {
      this.questions.dropStep(requestId);
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      return;
    }
    const raw = Array.isArray(optionId) ? optionId.filter((o) => typeof o === 'string') : optionId;
    const selectedRaw: string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    const question = flow.questions[idx];

    if (!noteText && selectedRaw.length === 1 && selectedRaw[0] === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questions.handleBack(requestId, { emitResolved: true });
        this.surfaceAskStep(flow, idx - 1);
        return;
      }
      const { echo } = this.questions.recordAnswer(requestId, { selected: [] }, 'answered', SKIP_OPTION_ID);
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
      if (flow.questions.length > idx + 1) this.surfaceAskStep(flow, idx + 1);
      else this.finishAskFlow(flow);
      return;
    }

    if (!noteText && selectedRaw.length === 0) {
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.questions.dropStep(requestId);
      this.questions.deleteFlow(flow.uiId);
      this.respondUi(flow.uiId, { cancelled: true });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
      this.settleOpenQuestions('cancel');
      if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
      return;
    }

    if (!question) {
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.questions.dropStep(requestId);
      return;
    }
    const selected = selectedRaw.filter((id) => id !== SKIP_OPTION_ID);
    const { echo } = this.questions.recordAnswer(
      requestId,
      {
        selected: noteText !== undefined && !question.multi ? [] : selected,
        ...(noteText === undefined ? {} : { custom: noteText }),
      },
      'answered',
      SKIP_OPTION_ID,
    );
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });

    if (idx + 1 < flow.questions.length) {
      this.surfaceAskStep(flow, idx + 1);
      return;
    }
    this.finishAskFlow(flow);
  }

  private finishAskFlow(flow: AskFlow): void {
    const answers = flow.questions.map((question, idx) => {
      const answer = this.questions.getQuestion(`${flow.uiId}#${idx}`)?.answer;
      return askAnswerFor(question, {
        options: answer === undefined ? [] : [...answer.selected],
        ...(answer?.custom === undefined ? {} : { note: answer.custom }),
      });
    });
    this.questions.deleteFlow(flow.uiId);
    this.respondUi(flow.uiId, { answers });
    if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
  }

  private onSingleValueRequest(id: string, frame: OmpFrame): void {
    const question = parseGenericQuestion(frame);
    if (!question) {
      reportProtocolIssue({
        kind: 'unknown',
        engine: 'omp',
        detail: `extension_ui_request:${str(frame.method) ?? '?'}`,
        raw: frame,
      });
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (this.host.getUnattended()) {
      this.respondUi(id, autoResponseFor(question));
      return;
    }
    this.host.turnWatchdog.pause();
    const options: PermissionOptionView[] =
      question.method === 'confirm'
        ? [
            { optionId: 'yes', name: L('是', 'Yes'), kind: 'allow_once' },
            { optionId: 'no', name: L('否', 'No'), kind: 'reject_once' },
          ]
        : question.options.map((label) => ({ optionId: label, name: label, kind: 'allow_once' }));
    const bodyParts = [
      question.message ?? '',
      question.placeholder ? L(`占位提示：${question.placeholder}`, `Placeholder: ${question.placeholder}`) : '',
      question.prefill ? L(`预填：${question.prefill}`, `Prefilled: ${question.prefill}`) : '',
    ].filter((part) => part.length > 0);
    const turnId = this.host.getTurnId();
    this.questions.openQuestion(id, { options, turnId });
    this.pendingSingles.set(id, { question, uiId: id });
    const allowFreeText =
      question.method === 'input' ||
      question.method === 'editor' ||
      (question.method === 'select' && findSelectOtherOption(question.options) !== undefined);
    this.host.emitQuestionRequest({
      turnId,
      requestId: id,
      allowFreeText,
      title: question.title || defaultSingleTitle(question.method),
      ...(bodyParts.length > 0 ? { body: bodyParts.join('\n') } : {}),
      options,
    });
    this.host.kernel.setStatus('awaiting');
  }

  private tryRelaySelectOtherNote(id: string, method: 'input' | 'editor'): boolean {
    const pending = this.pendingSelectOtherNote;
    if (!pending) return false;
    this.pendingSelectOtherNote = undefined;
    if (pending.turnId !== this.host.getTurnId()) return false;
    this.respondUi(id, { value: pending.note });
    log.debug('engine.omp', 'select Other follow-up auto-filled', {
      sourceUiId: pending.sourceUiId,
      requestId: id,
      method,
    });
    return true;
  }

  private answerSingleQuestion(
    requestId: string,
    pending: PendingSingle,
    optionId: string | string[] | undefined,
    noteText: string | undefined,
  ): void {
    const state = this.questions.getQuestion(requestId);
    if (state === undefined || state.status !== 'pending') {
      this.pendingSingles.delete(requestId);
      this.host.turnWatchdog.resume();
      return;
    }
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;
    if (noteText !== undefined) {
      if (pending.question.method === 'confirm' && selected !== 'yes' && selected !== 'no') {
        ompAudit('protocol-mismatch', 'ui-note-rejected', {
          requestId,
          method: pending.question.method,
        });
        throw new AskFreeTextUnsupportedError();
      }
      if (pending.question.method === 'select') {
        const otherOption = findSelectOtherOption(pending.question.options);
        if (otherOption === undefined || (selected !== undefined && selected !== otherOption)) {
          ompAudit('protocol-mismatch', 'ui-note-rejected', {
            requestId,
            method: pending.question.method,
          });
          throw new AskFreeTextUnsupportedError();
        }
        this.pendingSingles.delete(requestId);
        this.host.turnWatchdog.resume();
        this.pendingSelectOtherNote = {
          sourceUiId: pending.uiId,
          turnId: this.host.getTurnId(),
          note: noteText,
        };
        this.questions.recordAnswer(
          requestId,
          {
            selected: selected === undefined ? [] : [selected],
            custom: noteText,
          },
          'answered',
          SKIP_OPTION_ID,
        );
        this.respondUi(pending.uiId, { value: otherOption });
        const echo = this.questions.echo(requestId, SKIP_OPTION_ID);
        this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
        if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
        log.debug('engine.omp', 'select free-text relayed via Other option', {
          requestId,
          otherOption,
        });
        return;
      }
    }
    this.pendingSingles.delete(requestId);
    this.host.turnWatchdog.resume();
    const response = singleValueResponse(pending.question, selected, noteText);
    if (response === undefined) {
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.respondUi(pending.uiId, { cancelled: true });
      if (selected !== undefined) {
        ompAudit('protocol-mismatch', 'ui-option-unmapped', {
          requestId,
          method: pending.question.method,
          optionId: selected,
        });
      }
    } else {
      this.questions.recordAnswer(
        requestId,
        {
          selected: selected === undefined ? [] : [selected],
          ...(noteText === undefined ? {} : { custom: noteText }),
        },
        'answered',
        SKIP_OPTION_ID,
      );
      this.respondUi(pending.uiId, response);
    }
    const echo: { optionId?: string | string[]; note?: string } | undefined =
      response === undefined
        ? {
            ...(selected === undefined ? {} : { optionId: selected }),
          }
        : this.questions.echo(requestId, SKIP_OPTION_ID);
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
    if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
  }

  private async executeHostCall(pending: PendingHostCall, args: Record<string, unknown>): Promise<void> {
    let outcome: HostToolCallOutcome;
    try {
      const bridge = this.hostTools;
      if (!bridge || !bridge.has(pending.toolName)) {
        outcome = {
          content: [
            {
              type: 'text',
              text: `Host tool "${pending.toolName}" is not registered (CyberSlots did not publish it)`,
            },
          ],
          isError: true,
        };
      } else {
        outcome = await bridge.call(pending.toolName, args, {
          signal: pending.controller.signal,
          onProgress: (partial) => {
            if (pending.canceled || pending.controller.signal.aborted) return;
            this.respondUiLike({
              type: 'host_tool_update',
              id: pending.callId,
              partialResult: {
                content: partial.content,
                ...(partial.details !== undefined ? { details: partial.details } : {}),
              },
            });
          },
        });
      }
    } catch (err) {
      if (pending.canceled || pending.controller.signal.aborted) return;
      outcome = {
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    } finally {
      this.pendingHostCalls.delete(pending.callId);
    }
    if (pending.canceled || pending.controller.signal.aborted) return;
    this.sendHostToolResult(pending.callId, outcome);
  }

  private respondUi(
    id: string,
    response:
      | { value?: string; cancelled?: boolean }
      | { confirmed?: boolean; cancelled?: boolean }
      | { answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> },
  ): void {
    this.respondUiLike({ type: 'extension_ui_response', id, ...response });
  }

  private respondUiLike(frame: OmpFrame): void {
    try {
      this.host.getTransport()?.send(frame);
    } catch (err) {
      const type = str(frame.type) ?? '?';
      log.warn('engine.omp', 'outbound frame send failed', {
        type,
        id: str(frame.id) ?? '',
        detail: String(err),
      });
      ompAudit('protocol-mismatch', `outbound-send-failed:${type}`, { detail: String(err) });
    }
  }
}
