/**
 * ompControlPlane —— oh-my-pi 控制面交互（审批 / 富 ask / 单值提问 / 宿主 MCP 工具桥）。
 *
 * 从 `OmpAdapter.ts` 拆出的双向控制协调层：
 *  - `extension_ui_request`（select 审批与提问、富 ask 整单收集、confirm/input/editor、cancel/notify）；
 *  - `QuestionFlowController` 状态唯一真源、审批应答路由、撤卡与终态结算；
 *  - `OmpHostToolsBridge` 建桥/注册/调用进度/帧预算收敛/cancel/URI 拒绝。
 */

import { readFileSync, statSync } from 'node:fs';

import { ASK_BACK_OPTION_ID, type PermissionOptionView } from '@shared/types';

import { L } from '../../i18n';
import { decideReadOnlyPermissionRequest, readOnlyToolCategory } from '../readOnlyPolicy';
import { log } from '../../log/logger';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import {
  classifyInboundFrame,
  DialectCensusTracker,
  reportProtocolIssue,
  type QuestionKernelController,
  type QuestionKernelStepResult,
  type SettleQuestionsOnTurnEndOptions,
  type TurnLifecycleKernel,
  type WireDecodeResult,
} from '../ir';
import {
  QuestionFlowController,
  questionResolvedEventFromState,
  type QuestionSettleReason,
  type QuestionState,
} from '../lifecycle/questionFlowController';
import type { TurnWatchdog } from '../turnWatchdog';
import type { OmpApprovalMode } from './approvalMode';
import {
  TOOL_APPROVAL_APPROVE,
  TOOL_APPROVAL_DENY,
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
import {
  type OmpFormValue,
  isOmpFormArrayChoice,
  ompFormDefaultData,
  ompFormFieldValue,
  parseOmpFormHtml,
} from './ompHtmlForm';
import type { OmpFrame, OmpTransport } from './rpcTransport';
import {
  type AskFlow,
  CONTROL_REQUEST_TIMEOUT_MS,
  type OmpFlow,
  type OmpFormFlow,
  type PendingApproval,
  type PendingHostCall,
  type PendingSingle,
  RPC_PLAN_APPROVE_OPTION,
  RPC_PLAN_REFINE_OPTION,
  approvalBody,
  approvalOptionViews,
  approvalTitle,
  autoResponseFor,
  defaultSingleTitle,
  extractPlanApprovalHeader,
  frameBytes,
  singleValueResponse,
  str,
  unknownApproval,
} from './ompWire';

const MAX_PLAN_FILE_BYTES = 4 * 1024 * 1024;

export interface OmpControlPlaneHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus'>;
  /** 统一解码入口（= `pipeline.applyDecodeResult`），turn.ended 时自动收口 K6。 */
  applyDecodeResult(result: WireDecodeResult): void;
  /** K6 单一权威账（= `EngineSessionPipeline.question`）：本控制面绝不自建第二份。 */
  readonly questionKernel: QuestionKernelController;
  /** 回合终态 / 取消 / dispose 的提问收口（= `pipeline.settleQuestionsOnTurnEnd`）。 */
  settleQuestionsOnTurnEnd: (opts?: SettleQuestionsOnTurnEndOptions) => QuestionKernelStepResult;
  readonly census?: DialectCensusTracker;
  readonly turnWatchdog: TurnWatchdog;
  readonly approvalMode: OmpApprovalMode;
  getCwd: () => string;
  getUnattended: () => boolean;
  getReadOnly?: () => boolean;
  isDisposed?: () => boolean;
  getSessionId?: () => string;
  onReadOnlySettlementFailed?: (reason: string) => void;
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
    /** 显式「返回上一题」重开（普通 requested 省略该键，不写 false）。 */
    reopen?: boolean;
  }) => void;
  /** 无人值守自动放行计划审批前投递完整计划文档。 */
  emitPlanDocument?: (turnId: number, text: string) => void;
  /** 计划审批应答后刷新引擎真实 `planModeEnabled`。 */
  onPlanApprovalSettled?: () => void;
}

export class OmpControlPlane {
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly questions: QuestionFlowController<OmpFlow>;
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
    this.questions = new QuestionFlowController<OmpFlow>({
      // K6 单一权威账：直接复用 pipeline 的提问内核，绝不再 private new 第二个
      // （否则回合末结算只收口流水线账本，本地卡会留下永远 pending 的孤账）。
      questionKernel: host.questionKernel,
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
    return [...this.pendingApprovals.entries()]
      .filter(([, pending]) => !pending.planReview)
      .map(([id]) => id);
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
    this.host.applyDecodeResult(uiClass.result);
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
      if (frame.approval === true) {
        const planFilePath = str(frame.planFilePath)?.trim();
        if (planFilePath) {
          this.onPlanApprovalRequest(id, options, planFilePath, frame);
          return;
        }
        this.onApprovalRequest(id, options, frame);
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
    if (method === 'form') {
      this.pendingSelectOtherNote = undefined;
      this.onFormRequest(id, frame);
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
      if (step.flow.kind === 'form') {
        this.answerFormStep(step.flow, step.idx, requestId, optionId, noteText);
      } else {
        this.answerAskStep(step.flow, step.idx, requestId, optionId, noteText);
      }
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

  /**
   * 中止/销毁路径：撤挂起审批，并把开放提问交给 K6 统一结清（`pipeline.settleQuestionsOnTurnEnd`，
   * 裸 `permission.resolved` 由 K6 经 turnKernel 发出）。本方法只补做引擎侧取消回执与
   * 本地镜像（flow / step / pendingSingle / 两步接力 note）清理。
   */
  withdrawPendingInputs(reason: QuestionSettleReason = 'cancel'): void {
    for (const [requestId] of this.pendingApprovals) {
      this.respondUi(requestId, { cancelled: true });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
    }
    this.pendingApprovals.clear();
    const res = this.host.settleQuestionsOnTurnEnd({
      reason,
      turnId: this.host.getTurnId(),
      emitResolved: true,
    });
    // 回执必须先于镜像清理读取（flow / single 台账是应答路由的唯一真源）。
    for (const uiId of [...this.questions.flowKeys()]) {
      this.respondUi(uiId, { cancelled: true });
    }
    for (const [, pending] of this.pendingSingles) {
      this.respondUi(pending.uiId, { cancelled: true });
    }
    this.pendingSingles.clear();
    this.pendingSelectOtherNote = undefined;
    this.applySettledQuestions(res.settled);
  }

  /**
   * 回合终态：开放提问统一交给 pipeline/K6 结清，本方法只按 K6 结果清理本地镜像。
   *
   * 顺序必须是「先 K6 结算、后清镜像」：K6 账本若被提前 `questions.clear()` reset，
   * 本次结算会变成空操作，卡片在 K6 侧永久 pending。K6 自己把裸 `permission.resolved`
   * 推进 turnKernel；这里不再重复发帧。
   */
  settleOpenQuestions(reason: QuestionSettleReason): readonly QuestionState[] {
    this.pendingSelectOtherNote = undefined;
    const res = this.host.settleQuestionsOnTurnEnd({
      reason,
      turnId: this.host.getTurnId(),
      emitResolved: true,
    });
    const settled = this.applySettledQuestions(res.settled);
    if (settled.length > 0) {
      log.debug('engine.omp', 'settled open questions', {
        reason,
        count: settled.length,
        answered: settled.filter((state) => state.outcome === 'answered').length,
      });
    }
    return settled;
  }

  /** 把 K6 已结算的记录同步到本地 flow/step/pendingSingle 镜像（不碰 K6 账本）。 */
  private applySettledQuestions(
    records: QuestionKernelStepResult['settled'],
  ): readonly QuestionState[] {
    const settled: QuestionState[] = [];
    for (const record of records) {
      this.pendingSingles.delete(record.requestId);
      const state = this.questions.getQuestion(record.requestId);
      if (state !== undefined) settled.push(state);
      this.questions.dropStep(record.requestId);
    }
    for (const requestId of [...this.pendingSingles.keys()]) {
      if (this.questions.getQuestion(requestId)?.status !== 'pending') this.pendingSingles.delete(requestId);
    }
    for (const uiId of [...this.questions.flowKeys()]) {
      if (this.questions.getStepIdsForFlow(uiId).length === 0) this.questions.deleteFlow(uiId);
    }
    return settled;
  }

  /** 已收口 flow 的服务端重放：不留空 flow（K6 与本地镜像同删）。 */
  private dropFlowIfNoPending(flowId: string): void {
    if (this.questions.getStepIdsForFlow(flowId).length === 0) this.questions.deleteFlow(flowId);
  }

  /** 异步连接宿主 MCP 桥（与 spawnEngine 解耦，支持并行预连；只读或空清单直接返回 undefined）。 */
  async connectHostTools(): Promise<OmpHostToolsBridge | undefined> {
    if (this.host.getReadOnly?.()) return undefined;
    const specs = this.host.getHostMcpServers();
    if (!specs || specs.length === 0) return undefined;
    return OmpHostToolsBridge.connect([...specs], {
      cwd: this.host.getCwd(),
      audit: (kind, detail, raw) => ompAudit(kind, detail, raw),
      warn: (message, data) => log.warn('engine.omp', message, data ?? {}),
    }).catch((err: unknown) => {
      ompAudit('rejected-method', 'host-tools-bridge-connect-failed', String(err));
      return undefined;
    });
  }

  /**
   * 连接（或采纳预连）并注册宿主工具桥；结算后必检 `isDisposed` / `isStillCurrent`，
   * 杜绝并发 dispose 或启动换代时遗留孤儿 stdio MCP 子进程。
   */
  async setupHostTools(
    preconnected?: Promise<OmpHostToolsBridge | undefined>,
    isStillCurrent?: () => boolean,
  ): Promise<void> {
    if (this.host.getReadOnly?.()) {
      if (preconnected) {
        const stale = await preconnected.catch(() => undefined);
        await stale?.close().catch(() => undefined);
      }
      return;
    }
    const bridge = preconnected ? await preconnected : await this.connectHostTools();
    if (!bridge) return;
    if (this.host.isDisposed?.() || (isStillCurrent && !isStillCurrent())) {
      await bridge.close().catch(() => undefined);
      return;
    }
    const prev = this.hostTools;
    this.hostTools = bridge;
    if (prev && prev !== bridge) {
      await prev.close().catch(() => undefined);
    }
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
        emitResolved: (settled) => {
          this.host.kernel.applyIntent(questionResolvedEventFromState(settled));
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

  private readPlanApprovalBody(planFilePath: string, preview: string | undefined): string | undefined {
    try {
      const stat = statSync(planFilePath);
      if (!stat.isFile()) {
        ompAudit('protocol-mismatch', 'plan-file-not-regular', { planFilePath });
        return preview;
      }
      if (stat.size > MAX_PLAN_FILE_BYTES) {
        ompAudit('protocol-mismatch', 'plan-file-too-large', { planFilePath, size: stat.size });
        log.warn('engine.omp', 'plan file exceeded read cap — falling back to preview', {
          size: stat.size,
          limit: MAX_PLAN_FILE_BYTES,
        });
        const notice = L(
          `（计划文件超过 ${MAX_PLAN_FILE_BYTES}B，仅展示预览）`,
          `(Plan file exceeded ${MAX_PLAN_FILE_BYTES}B; showing preview only)`,
        );
        return preview ? `${preview}\n\n${notice}` : notice;
      }
      const content = readFileSync(planFilePath, 'utf8');
      if (content.trim().length > 0) return content;
      return preview;
    } catch (err) {
      ompAudit('protocol-mismatch', 'plan-file-read-failed', {
        planFilePath,
        detail: err instanceof Error ? err.message : String(err),
      });
      log.warn('engine.omp', 'failed to read plan file — falling back to preview', {
        reason: err instanceof Error ? err.name : 'read-failed',
      });
      return preview;
    }
  }

  private onPlanApprovalRequest(id: string, options: string[], planFilePath: string, frame: OmpFrame): void {
    const rawTitle = str(frame.title);
    const { planTitle, preview } = extractPlanApprovalHeader(rawTitle);
    const body = this.readPlanApprovalBody(planFilePath, preview);
    if (this.host.getReadOnly?.() === true) {
      log.warn('session', 'read-only plan approval denied', {
        sessionId: this.host.getSessionId?.() ?? 'omp',
        engine: 'omp',
        reason: 'plan-approval-deny',
      });
      const response = options.includes(RPC_PLAN_REFINE_OPTION)
        ? { value: RPC_PLAN_REFINE_OPTION }
        : { cancelled: true as const };
      if (!this.respondUi(id, response)) {
        this.host.onReadOnlySettlementFailed?.('deny-send-failed');
      }
      return;
    }
    const turnId = this.host.getTurnId();
    if (this.host.getUnattended()) {
      if (body) this.host.emitPlanDocument?.(turnId, body);
      const approveValue = options.includes(RPC_PLAN_APPROVE_OPTION) ? RPC_PLAN_APPROVE_OPTION : options[0];
      log.info('engine.omp', 'unattended: auto-approving plan approval', { requestId: id });
      this.respondUi(id, approveValue ? { value: approveValue } : { cancelled: true });
      this.host.onPlanApprovalSettled?.();
      return;
    }
    const descriptor = { ...unknownApproval(body), toolName: 'propose' };
    this.pendingApprovals.set(id, { kind: 'approval', options, descriptor, planReview: true });
    this.host.turnWatchdog.pause();
    const title = planTitle
      ? L(
          `批准计划「${planTitle}」并开始执行？`,
          `Approve plan "${planTitle}" and start implementation?`,
        )
      : L('批准计划并开始执行？', 'Approve the plan and start executing?');
    this.host.kernel.applyIntent({
      kind: 'permission.request',
      turnId,
      requestId: id,
      isQuestion: false,
      title,
      ...(body ? { body } : {}),
      planReview: true,
      options: approvalOptionViews(options, true),
    });
    this.host.kernel.setStatus('awaiting');
  }

  private onApprovalRequest(id: string, options: string[], frame: OmpFrame): void {
    const rawTitle = str(frame.title);
    const descriptor = parseToolApprovalTitle(rawTitle) ?? unknownApproval(rawTitle);
    if (this.host.getReadOnly?.() === true) {
      const decision = decideReadOnlyPermissionRequest({
        toolName: descriptor?.toolName,
        ...(rawTitle === undefined ? {} : { title: rawTitle }),
      });
      if (!decision.allow) {
        log.warn('session', 'read-only tool request denied', {
          sessionId: this.host.getSessionId?.() ?? 'omp',
          engine: 'omp',
          toolCategory: readOnlyToolCategory(descriptor?.toolName),
          reason: 'tool-deny',
        });
      }
      const allowValue = options.find((o) => o === TOOL_APPROVAL_APPROVE || o.startsWith(`${TOOL_APPROVAL_APPROVE} `)) ?? options[0];
      const denyValue = options.includes(TOOL_APPROVAL_DENY) ? TOOL_APPROVAL_DENY : undefined;
      const response = decision.allow
        ? allowValue
          ? { value: allowValue }
          : { cancelled: true as const }
        : denyValue
          ? { value: denyValue }
          : { cancelled: true as const };
      const sent = this.respondUi(id, response);
      if (!sent) {
        this.host.onReadOnlySettlementFailed?.(decision.allow ? 'allow-send-failed' : 'deny-send-failed');
      }
      return;
    }
    const unattended = this.host.getUnattended();
    if (this.host.approvalMode.autoApproves(unattended)) {
      log.info('engine.omp', 'auto-approving permission request', {
        requestId: id,
        tool: descriptor?.toolName ?? 'unknown',
        reason: unattended ? 'unattended' : 'yolo',
      });
      const approveValue = options.includes(TOOL_APPROVAL_APPROVE) ? TOOL_APPROVAL_APPROVE : options[0];
      this.respondUi(id, { value: approveValue });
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
    if (pending.planReview) this.host.onPlanApprovalSettled?.();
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
    const flow: AskFlow = { kind: 'ask', uiId: id, questions, step: 0 };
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
    const opened = this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      multi: question.multi,
      ...(question.header === undefined ? {} : { header: question.header }),
      turnId,
    });
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（settled），绝不再出卡、
    // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
    if (opened.status !== 'pending') {
      this.dropFlowIfNoPending(flow.uiId);
      return;
    }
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
      // 合法「返回上一题」= true（折叠层复位旧卡）；普通 requested 省略该键，
      // 保持既有卡帧逐字段不变。
      ...(opened.reopened === true ? { reopen: true } : {}),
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

  // ------------------------------------------------------------------ HTML form（omp 19.1.0+）

  /**
   * `omp 19.1.0` 起 RPC 宿主无条件提供 `ui.formDialog`，`ask` 工具因此改发整张 HTML
   * `<form>`（`extension_ui_request{method:"form",html}`），不再走逐字段回退。
   * 这里把表单**按字段**降维成既有逐问卡：语义（字段名/选项值/必填）与引擎一致，
   * 只是不再一次性渲染整版式（`<img>`/`<svg>` 无法在卡面渲染，计数后提示）。
   */
  private onFormRequest(id: string, frame: OmpFrame): void {
    const html = str(frame.html);
    if (!html) {
      ompAudit('protocol-mismatch', 'form-without-html', frame);
      this.respondUi(id, { cancelled: true });
      return;
    }
    const parsed = parseOmpFormHtml(html);
    const steps = [...parsed.fields, ...parsed.cards];
    if (steps.length === 0) {
      // 一个可作答字段/卡片都没有（模型写了非法表单）：退出提问，由引擎把取消交回模型。
      ompAudit('parse-error', 'form-without-fields', frame);
      this.respondUi(id, { cancelled: true });
      return;
    }
    if (parsed.droppedBlocks > 0) {
      ompAudit('protocol-mismatch', 'form-block-dropped', {
        requestId: id,
        dropped: parsed.droppedBlocks,
      });
    }
    if (parsed.droppedControls > 0) {
      // 无名控件引擎不会提交（`data` 里没有它的键），本端也不出卡：如实记账。
      ompAudit('protocol-mismatch', 'form-control-unnamed', {
        requestId: id,
        dropped: parsed.droppedControls,
      });
    }
    if (this.host.getUnattended()) {
      log.info('engine.omp', 'unattended: auto-answering HTML form with its defaults', {
        requestId: id,
        fields: steps.length,
      });
      this.respondUi(id, { data: ompFormDefaultData(parsed) });
      return;
    }
    const flow: OmpFormFlow = {
      kind: 'form',
      uiId: id,
      questions: steps,
      step: 0,
      droppedBlocks: parsed.droppedBlocks,
      droppedControls: parsed.droppedControls,
      hidden: parsed.hidden,
    };
    this.questions.beginFlow(id, flow);
    this.surfaceFormStep(flow, 0);
  }

  private surfaceFormStep(flow: OmpFormFlow, idx: number): void {
    const field = flow.questions[idx];
    if (!field) return;
    flow.step = idx;
    const requestId = `${flow.uiId}#${idx}`;
    const options: PermissionOptionView[] =
      field.kind === 'choice'
        ? field.options.map((option) => ({
            optionId: option.value,
            name: option.label,
            kind: 'allow_once',
          }))
        : field.kind === 'card'
          ? [
              {
                optionId: 'true',
                name: field.yes === 'Yes' ? L('是', 'Yes') : field.yes,
                kind: 'allow_once',
              },
              {
                optionId: 'false',
                name: field.no === 'No' ? L('否', 'No') : field.no,
                kind: 'allow_once',
              },
            ]
          : [];
    // 必填项不给「跳过」：引擎对 required 是硬校验（`fieldError` 抛错），
    // 递上空值会让整张提问卡失败；用户仍可用卡面关闭（= 取消整表单）。
    // 选项值恰好等于 `skip` 哨兵时不加跳过项（否则真实选项会被当哨兵过滤掉）。
    if (!field.required && !options.some((option) => option.optionId === SKIP_OPTION_ID)) {
      options.push({ optionId: SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
    }
    const opened = this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      multi: field.kind === 'choice' && isOmpFormArrayChoice(field),
      turnId: this.host.getTurnId(),
    });
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（settled），绝不再出卡、
    // 也不把会话切回 awaiting。
    if (opened.status !== 'pending') {
      this.dropFlowIfNoPending(flow.uiId);
      return;
    }
    const bodyLines: string[] = [];
    for (const line of field.context) bodyLines.push(line);
    if (flow.droppedBlocks > 0) {
      bodyLines.push(
        L(
          `（表单含 ${flow.droppedBlocks} 个图片/图示块，客户端未渲染）`,
          `(${flow.droppedBlocks} image/diagram block(s) in this form are not rendered here)`,
        ),
      );
    }
    if (flow.droppedControls > 0) {
      bodyLines.push(
        L(
          `（表单含 ${flow.droppedControls} 个未命名控件，引擎不接受其作答，已跳过）`,
          `(${flow.droppedControls} unnamed control(s) skipped: the engine does not accept answers for them)`,
        ),
      );
    }
    if (field.kind === 'text') {
      if (field.placeholder) {
        bodyLines.push(L(`占位提示：${field.placeholder}`, `Placeholder: ${field.placeholder}`));
      }
      if (field.value) bodyLines.push(L(`预填：${field.value}`, `Prefilled: ${field.value}`));
    }
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    this.host.turnWatchdog.pause();
    this.host.emitQuestionRequest({
      turnId: this.host.getTurnId(),
      requestId,
      ...(field.kind === 'choice' && isOmpFormArrayChoice(field) ? { multiSelect: true } : {}),
      ...(idx > 0 ? { canBack: true } : {}),
      allowFreeText: field.kind === 'text' || (field.kind === 'choice' && field.other),
      // 合法「返回上一题」= true；普通 requested 省略该键。
      ...(opened.reopened === true ? { reopen: true } : {}),
      title: `${prefix}${field.question}`,
      ...(bodyLines.length > 0 ? { body: bodyLines.join('\n') } : {}),
      options,
    });
    this.host.kernel.setStatus('awaiting');
  }

  private answerFormStep(
    flow: OmpFormFlow,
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
    const raw = Array.isArray(optionId) ? optionId.filter((item) => typeof item === 'string') : optionId;
    const selectedRaw: string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];

    if (!noteText && selectedRaw.length === 1 && selectedRaw[0] === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questions.handleBack(requestId, { emitResolved: true });
        this.surfaceFormStep(flow, idx - 1);
        return;
      }
      const { echo } = this.questions.recordAnswer(requestId, { selected: [] }, 'answered', SKIP_OPTION_ID);
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
      if (flow.questions.length > idx + 1) this.surfaceFormStep(flow, idx + 1);
      else this.finishFormFlow(flow);
      return;
    }

    if (!noteText && selectedRaw.length === 0) {
      // 卡面被关掉：整张表单按取消回引擎（引擎把取消当「用户没作答」）。
      this.questions.settle(requestId, 'cancelled', { skipOptionId: SKIP_OPTION_ID });
      this.questions.dropStep(requestId);
      this.questions.deleteFlow(flow.uiId);
      this.respondUi(flow.uiId, { cancelled: true });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
      this.settleOpenQuestions('cancel');
      if (this.host.hasActiveTurn()) this.host.kernel.setStatus('running');
      return;
    }

    const field = flow.questions[idx];
    const selected = selectedRaw.filter((id) => id !== SKIP_OPTION_ID);
    const { echo } = this.questions.recordAnswer(
      requestId,
      {
        selected,
        ...(noteText === undefined ? {} : { custom: noteText }),
      },
      'answered',
      SKIP_OPTION_ID,
    );
    this.host.kernel.applyIntent({
      kind: 'permission.resolved',
      requestId,
      ...(selected.length > 0 ? { optionId: selected.length === 1 ? selected[0] : selected } : {}),
      ...(noteText === undefined ? {} : { note: noteText }),
      ...(echo ?? {}),
    });
    if (!field) {
      this.questions.dropStep(requestId);
      return;
    }
    if (idx + 1 < flow.questions.length) {
      this.surfaceFormStep(flow, idx + 1);
      return;
    }
    this.finishFormFlow(flow);
  }

  private finishFormFlow(flow: OmpFormFlow): void {
    // 与引擎同口径（上游 `requestRpcFormDialog` → `data`）：hidden 先铺底，
    // **无名控件不产生键**，字段值覆盖同名 hidden。
    const data: Record<string, OmpFormValue> = {};
    for (const [name, value] of flow.hidden) data[name] = value;
    for (const [idx, field] of flow.questions.entries()) {
      if (!field.name) continue;
      const answer = this.questions.getQuestion(`${flow.uiId}#${idx}`)?.answer;
      const value = ompFormFieldValue(field, {
        options: answer === undefined ? [] : [...answer.selected],
        ...(answer?.custom === undefined ? {} : { note: answer.custom }),
      });
      if (value === undefined) continue;
      data[field.name] = value;
    }
    this.questions.deleteFlow(flow.uiId);
    this.respondUi(flow.uiId, { data });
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
    // 已收口卡的服务端重放：K6 保留原结论（settled），不再造卡、也不切回 awaiting。
    // 单值帧没有「返回上一题」语义，故不存在合法 reopen。
    if (this.questions.getQuestion(id)?.status === 'settled') return;
    const opened = this.questions.openQuestion(id, { options, turnId });
    if (opened.status !== 'pending') return;
    this.pendingSingles.set(id, { question, uiId: id });
    const allowFreeText =
      question.method === 'input' ||
      question.method === 'editor' ||
      (question.method === 'select' && findSelectOtherOption(question.options) !== undefined);
    this.host.turnWatchdog.pause();
    this.host.emitQuestionRequest({
      turnId,
      requestId: id,
      allowFreeText,
      // 普通 requested 省略该键；只有合法「返回上一题」才带 reopen:true。
      ...(opened.reopened === true ? { reopen: true } : {}),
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
      | { answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> }
      | { data: Record<string, OmpFormValue> },
  ): boolean {
    return this.respondUiLike({ type: 'extension_ui_response', id, ...response });
  }

  private respondUiLike(frame: OmpFrame): boolean {
    try {
      const transport = this.host.getTransport();
      if (!transport) throw new Error('omp transport unavailable');
      transport.send(frame);
      return true;
    } catch (err) {
      const type = str(frame.type) ?? '?';
      log.warn('engine.omp', 'outbound frame send failed', {
        type,
        id: str(frame.id) ?? '',
        reason: err instanceof Error ? err.name : 'send-failed',
      });
      ompAudit('protocol-mismatch', `outbound-send-failed:${type}`, { detail: 'send-failed' });
      return false;
    }
  }
}
