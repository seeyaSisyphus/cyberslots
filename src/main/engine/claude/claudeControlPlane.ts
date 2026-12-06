/**
 * claudeControlPlane — Claude Code 控制平面：
 *  - `control_request`（`can_use_tool` / `request_user_dialog`）与 `control_cancel_request`
 *  - `AskUserQuestion` 多步提问流（委托共享 `QuestionFlowController`，账本即 pipeline K6）
 *  - 回合内 `steer` / `cancelSteer` 与 `command_lifecycle` 命运跟踪
 */

import { randomUUID } from 'node:crypto';

import type { PermissionMode, PermissionOptionView } from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { SteerCancelResult } from '../EngineAdapter';
import {
  reportProtocolIssue,
  type QuestionKernelController,
  type QuestionKernelStepResult,
  type SteerKernelController,
  type TurnLifecycleKernel,
} from '../ir';
import { QuestionFlowController, questionResolvedEventFromState, type QuestionSettleReason } from '../lifecycle/questionFlowController';
import type {
  ClaudeDecodedCommandLifecycle,
  ClaudeDecodedControlRequest,
  ClaudeDecodedQuestionItem,
} from './claudeWireDecoder';
import {
  type PendingPermission,
  type PendingQuestionFlow,
  STEER_CANCEL_LIFECYCLE_TIMEOUT_MS,
  STEER_CANCEL_RESPONSE_TIMEOUT_MS,
} from './claudeWire';

export interface ClaudeControlPlaneHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus'>;
  emitQuestionCard: (payload: {
    turnId: number;
    requestId: string;
    multiSelect: boolean;
    canBack: boolean;
    allowFreeText?: boolean;
    /** 合法「返回上一题」重开；普通请求省略该键（不写 false）。 */
    reopen?: boolean;
    title: string;
    body?: string;
    options: PermissionOptionView[];
  }) => void;
  hasChild: () => boolean;
  send: (obj: Record<string, unknown>) => boolean;
  hasCapability: (capability: string) => boolean;
  captureSession: (rawId: unknown) => boolean | void;
  buildUserContent: (text: string, attachments?: string[]) => Array<Record<string, unknown>>;
  getMode: () => PermissionMode;
  isUnattended: () => boolean;
  isDisposed: () => boolean;
  isPromptActive: () => boolean;
  isInjectedTurnActive: () => boolean;
  getTurnId: () => number;
  pauseTurnWatchdog: () => void;
  resumeTurnWatchdog: () => void;
  onGoalProposalApproved: () => void;
  onVisibleOutput?: () => void;
  /** K6 单一权威账（`pipeline.question`）：提问流只做映射，不再持有第二份账。 */
  questionKernel: QuestionKernelController;
  /** K8 唯一权威账（`pipeline.steer`）：在途 steer、确认幂等与撤回竞态归口。 */
  steerKernel: SteerKernelController;
  /** 回合终态统一收口（`pipeline.settleQuestionsOnTurnEnd`）：K6 发裸 resolved。 */
  settleQuestionsOnTurnEnd: (opts: {
    stopReason: string;
    turnId?: number;
    userStopped?: boolean;
  }) => QuestionKernelStepResult;
}

/** claude 撤回的协议相位（control_response → command_lifecycle）；裁决与去重归 K8。 */
export interface PendingClaudeSteerCancel {
  readonly requestId: string;
  phase: 'response' | 'lifecycle';
  timer: NodeJS.Timeout | undefined;
}

export class ClaudeControlPlane {
  readonly pendingPermissions = new Map<string, PendingPermission>();
  readonly questions: QuestionFlowController<PendingQuestionFlow>;
  readonly pendingSteerCancels = new Map<string, PendingClaudeSteerCancel>();
  private readonly completedSteerTurns = new Set<number>();
  private readonly pendingInterTurnSteerUuids = new Set<string>();
  private readonly recentlyCancelledCliRequestIds = new Set<string>();

  constructor(private readonly host: ClaudeControlPlaneHost) {
    this.questions = new QuestionFlowController<PendingQuestionFlow>({
      // K6 单一权威账：直接复用 pipeline 的提问内核，绝不再 private new 第二个。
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

  hasPendingUserPrompts(): boolean {
    return this.pendingPermissions.size > 0 || this.questions.flowCount > 0;
  }

  pendingSteerCount(): number {
    return this.host.steerKernel.pendingCount();
  }

  private rememberCancelledCliRequestId(id: string): void {
    if (!id) return;
    if (this.recentlyCancelledCliRequestIds.has(id)) this.recentlyCancelledCliRequestIds.delete(id);
    this.recentlyCancelledCliRequestIds.add(id);
    while (this.recentlyCancelledCliRequestIds.size > 32) {
      const oldest = this.recentlyCancelledCliRequestIds.values().next().value;
      if (oldest === undefined) break;
      this.recentlyCancelledCliRequestIds.delete(oldest);
    }
  }

  private closeOpenPermissions(opts: { denyReason?: string }): number {
    if (this.pendingPermissions.size === 0) return 0;
    let count = 0;
    for (const [uiId, pending] of [...this.pendingPermissions]) {
      this.pendingPermissions.delete(uiId);
      this.rememberCancelledCliRequestId(pending.cliRequestId);
      if (opts.denyReason !== undefined) {
        pending.resolve({ behavior: 'deny', message: opts.denyReason });
      }
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId: uiId });
      count += 1;
    }
    return count;
  }

  /** 进程重开或会话重置时作废在途撤回与 steer 台账（旧进程不会再发回执/命运帧）。 */
  resetGenerationSteers(): void {
    this.clearPendingSteerCancels();
    this.completedSteerTurns.clear();
    this.pendingInterTurnSteerUuids.clear();
    this.recentlyCancelledCliRequestIds.clear();
    this.host.steerKernel.reset('session');
  }

  /** `conversation_reset`：关闭仍挂起的权限卡并作废整代提问卡。 */
  clearPromptsOnReset(): void {
    this.closeOpenPermissions({});
    for (const flow of this.questions.flowValues()) {
      this.rememberCancelledCliRequestId(flow.cliRequestId);
    }
    this.abandonOpenQuestions('cancel');
  }

  /** 会话销毁：拒绝所有未结权限/提问流、作废 steer 账本与撤回等待器。 */
  dispose(): void {
    this.closeOpenPermissions({ denyReason: 'session disposed' });
    this.recentlyCancelledCliRequestIds.clear();
    for (const flow of this.questions.flowValues()) {
      this.respondPermission(flow.cliRequestId, { behavior: 'deny', message: 'session disposed' });
    }
    // K6 的 dispose 结清统一由 `pipeline.dispose` 负责（reason=dispose，逐卡发裸 resolved）。
    // 这里只摘本地 flow/step 镜像：先清 step 再删 flow，绝不在 K6 结清前 reset 账本。
    for (const uiId of [...this.questions.flowKeys()]) {
      this.questions.clearFlowSteps(uiId);
      this.questions.deleteFlow(uiId);
    }
    this.clearPendingSteerCancels();
    this.completedSteerTurns.clear();
    this.pendingInterTurnSteerUuids.clear();
    this.host.steerKernel.reset('session');
  }

  // ------------------------------------------------ control_request / cancel

  /** 引擎撤回在途 control_request（权限/提问卡）。 */
  handleControlCancelRequest(requestId: string, auditRaw?: unknown): void {
    if (!requestId) {
      compatAudit.record('claude', 'parse-error', 'control_cancel_request:missing-request_id', auditRaw ?? {});
      return;
    }
    let closed = false;
    for (const [uiId, pending] of [...this.pendingPermissions]) {
      if (pending.cliRequestId !== requestId) continue;
      this.pendingPermissions.delete(uiId);
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId: uiId });
      closed = true;
    }
    for (const [uiId, flow] of [...this.questions.flowsIterable()]) {
      if (flow.cliRequestId !== requestId) continue;
      this.questions.finishFlow(uiId, {
        settleOutcome: 'cancelled',
        emitResolved: (settled) => {
          this.host.kernel.applyIntent(questionResolvedEventFromState(settled));
        },
      });
      closed = true;
    }
    if (closed) {
      if (this.pendingPermissions.size === 0 && this.questions.flowCount === 0) {
        this.host.resumeTurnWatchdog();
      }
      this.emitStatusAfterAnswer();
      log.info('engine.claude', 'control request cancelled by engine', { requestId });
    } else if (this.recentlyCancelledCliRequestIds.delete(requestId)) {
      log.debug('engine.claude', 'control cancel matched already-cancelled request', { requestId });
    } else {
      reportProtocolIssue({
        kind: 'unknown',
        engine: 'claude',
        detail: 'control_cancel_request:untracked',
        raw: auditRaw ?? { requestId },
      });
    }
  }

  /** 用户应答权限/提问。 */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    this.host.resumeTurnWatchdog();
    const step = this.questions.pendingStep(requestId);
    if (step) {
      this.answerQuestionStep(step, optionId, note);
      return;
    }
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    const allow = optionId === 'allow' || optionId === 'allow_once' || optionId === 'allow_always';
    const noteText = note?.trim();
    pending.resolve(
      allow
        ? { behavior: 'allow', updatedInput: pending.input }
        : {
            behavior: 'deny',
            message:
              noteText ||
              (optionId === undefined ? L('用户取消', 'User cancelled') : L('用户拒绝', 'User rejected')),
          },
    );
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId, note: noteText });
    this.emitStatusAfterAnswer();
  }

  /** 用户应答权限/提问后回落会话状态：回合在跑（含注入回合）回 running，否则 idle。 */
  emitStatusAfterAnswer(): void {
    if (this.host.isPromptActive() || this.host.isInjectedTurnActive()) {
      this.host.kernel.setStatus('running');
    } else if (!this.host.isDisposed()) {
      this.host.kernel.setStatus('idle');
    }
  }

  /** 处理 CLI 下发的 control_request（can_use_tool / request_user_dialog）。 */
  handleControlRequest(ev: ClaudeDecodedControlRequest): void {
    const requestId = ev.requestId;
    if (ev.malformed) return;
    if (ev.subtype === 'request_user_dialog') {
      this.handleUserDialog(requestId, ev.userDialog);
      return;
    }
    if (ev.subtype !== 'can_use_tool' || !ev.canUseTool) return;
    const { toolName, rawInput, isExitPlan, isSkillProposal, isGoalProposal, goalCondition, planText, proposalSummary, questions } =
      ev.canUseTool;
    if (isSkillProposal) {
      compatAudit.record('claude', 'protocol-mismatch', 'can_use_tool:propose_skills', proposalSummary ?? {});
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: rawInput });
      return;
    }
    if (toolName === 'AskUserQuestion') {
      if (this.host.isUnattended()) {
        this.respondPermission(requestId, { behavior: 'allow', updatedInput: rawInput });
        return;
      }
      this.surfaceQuestionFlow(requestId, rawInput, questions ?? []);
      return;
    }
    if (isGoalProposal) {
      if (this.host.isUnattended()) {
        this.respondPermission(requestId, {
          behavior: 'deny',
          message: L('无人值守会话不允许设定目标', 'Goal proposals are not allowed in unattended sessions'),
        });
        return;
      }
      this.surfacePermission(
        requestId,
        toolName,
        rawInput,
        L('模型提议设定目标', 'Model proposed a goal'),
        goalCondition ? { body: goalCondition } : undefined,
      );
      return;
    }
    if (this.host.isUnattended()) {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: rawInput });
      return;
    }
    if (isExitPlan) {
      this.surfacePermission(requestId, toolName, rawInput, L('批准计划并开始执行？', 'Approve the plan and start executing?'), {
        body: planText,
        planReview: true,
      });
      return;
    }
    if (this.host.getMode() !== 'default') {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: rawInput });
      return;
    }
    this.surfacePermission(requestId, toolName, rawInput, L(`请求使用工具：${toolName}`, `Requesting tool: ${toolName}`));
  }

  private handleUserDialog(
    requestId: string,
    dialog: ClaudeDecodedControlRequest['userDialog'],
  ): void {
    if (!dialog || !dialog.handled) {
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    const condition = dialog.condition;
    if (!condition) {
      compatAudit.record('claude', 'parse-error', 'request_user_dialog:goal_proposal:missing-condition', dialog.auditRaw ?? {});
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    if (this.host.isUnattended()) {
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    const uiId = randomUUID();
    this.pendingPermissions.set(uiId, {
      cliRequestId: requestId,
      resolve: (decision) => {
        const approved = decision.behavior === 'allow';
        if (approved) this.host.onGoalProposalApproved();
        this.respondUserDialog(requestId, approved ? { approved: true } : { approved: false, explicit: true });
      },
      toolName: 'ProposeGoal',
      input: dialog.auditRaw,
    });
    this.emitApprovalCard(uiId, L('模型提议设定目标', 'Model proposed a goal'), condition);
  }

  private respondUserDialog(requestId: string, response: Record<string, unknown>): void {
    this.host.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  private surfacePermission(
    requestId: string,
    toolName: string,
    input: unknown,
    title: string,
    enrich?: { body?: string; planReview?: boolean },
  ): void {
    const uiId = randomUUID();
    this.pendingPermissions.set(uiId, {
      cliRequestId: requestId,
      resolve: (decision) => this.respondPermission(requestId, decision),
      toolName,
      input,
    });
    this.emitApprovalCard(uiId, title, enrich?.body, enrich?.planReview === true);
  }

  private emitApprovalCard(uiId: string, title: string, body?: string, planReview = false): void {
    const options: PermissionOptionView[] = [
      { optionId: 'allow_once', name: L('允许', 'Allow'), kind: 'allow_once' },
      { optionId: 'reject_once', name: L('拒绝', 'Reject'), kind: 'reject_once' },
    ];
    this.host.onVisibleOutput?.();
    this.host.kernel.applyIntent({
      kind: 'permission.request',
      turnId: this.host.getTurnId(),
      requestId: uiId,
      isQuestion: false,
      title,
      body,
      planReview,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseTurnWatchdog();
  }

  private respondPermission(
    requestId: string,
    decision: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown },
  ): void {
    this.host.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: decision },
    });
  }

  // ------------------------------------------------------ AskUserQuestion

  private surfaceQuestionFlow(
    cliRequestId: string,
    input: unknown,
    decodedQuestions: readonly ClaudeDecodedQuestionItem[],
  ): void {
    const questions: PendingQuestionFlow['questions'] = decodedQuestions.map((q) => ({
      question: q.question,
      header: q.header,
      multiSelect: q.multiSelect,
      options: q.options.map((o) => ({ label: o.label, description: o.description })),
    }));
    if (questions.length === 0) {
      this.surfacePermission(cliRequestId, 'AskUserQuestion', input, L('模型提问', 'Model question'));
      return;
    }
    const flow: PendingQuestionFlow = {
      cliRequestId,
      input,
      questions,
      answers: {},
      uiId: randomUUID(),
      turnId: this.host.getTurnId(),
    };
    this.questions.beginFlow(flow.uiId, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  surfaceQuestionStep(flow: PendingQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const turnId = this.host.getTurnId();
    const options: PermissionOptionView[] = q.options.map((o) => ({ optionId: o.label, name: o.label, kind: 'allow_once' }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    const opened = this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      multi: q.multiSelect,
      ...(q.header === undefined ? {} : { header: q.header }),
      turnId,
    });
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡，
    // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
    if (opened.status !== 'pending') return;
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.host.onVisibleOutput?.();
    this.host.emitQuestionCard({
      turnId,
      requestId,
      multiSelect: q.multiSelect,
      canBack: idx > 0,
      allowFreeText: true,
      // 合法「返回上一题」= true（折叠层复位旧卡）；普通 requested 省略该键，
      // 保持既有卡帧逐字段不变。
      ...(opened.reopened === true ? { reopen: true } : {}),
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseTurnWatchdog();
  }

  /**
   * 回合终态：开放提问统一交给 `pipeline.settleQuestionsOnTurnEnd` / K6 结清。
   * 正常 end_turn/background 只收口回合级前台卡；取消 / 错误一律全清（stopReason 决定口径）。
   * K6 自己把 `permission.resolved` 推进 turnKernel，本方法只按结果同步本地 flow/step 镜像。
   */
  settleQuestionsForTurn(stopReason: string): void {
    const settled = this.host.settleQuestionsOnTurnEnd({
      stopReason,
      turnId: this.host.getTurnId(),
      ...(stopReason === 'interrupted' ? { userStopped: true } : {}),
    }).settled;
    if (settled.length === 0) return;
    const flowIds = new Set<string>();
    for (const record of settled) {
      this.questions.dropStep(record.requestId);
      if (record.flowId !== undefined) flowIds.add(record.flowId);
    }
    for (const flowId of flowIds) {
      if (this.questions.getStepIdsForFlow(flowId).length === 0) this.questions.deleteFlow(flowId);
    }
    log.debug('engine.claude', 'settled open questions via pipeline', {
      stopReason,
      count: settled.length,
      answered: settled.filter((record) => record.outcome === 'answered').length,
    });
  }

  /** 取消出口：结清提问卡、逐张回带 resolved，并给引擎回 deny 解除 control_request。 */
  cancelOpenQuestions(): void {
    if (this.questions.pendingCount() === 0) return;
    const settled = this.questions.settleOpen('cancel', {
      clearFlows: false,
      emitResolved: true,
    });
    for (const flow of this.questions.flowValues()) {
      this.rememberCancelledCliRequestId(flow.cliRequestId);
      this.respondPermission(flow.cliRequestId, {
        behavior: 'deny',
        message: L('用户取消', 'User cancelled'),
      });
    }
    for (const uiId of [...this.questions.flowKeys()]) {
      this.questions.deleteFlow(uiId);
    }
    log.debug('engine.claude', 'cancelled open questions', { count: settled.length });
    if (this.pendingPermissions.size === 0) {
      this.host.resumeTurnWatchdog();
      this.emitStatusAfterAnswer();
    }
  }

  /** 取消出口：拒绝并收口仍在挂起的普通权限/目标审批卡，解除 CLI control_request 阻塞。 */
  cancelOpenPermissions(): void {
    const count = this.closeOpenPermissions({ denyReason: L('用户取消', 'User cancelled') });
    if (count === 0) return;
    log.debug('engine.claude', 'cancelled open permissions', { count });
    if (this.questions.flowCount === 0) {
      this.host.resumeTurnWatchdog();
      this.emitStatusAfterAnswer();
    }
  }

  /** 回合终态：收口仍挂起的普通权限/目标审批卡（发裸 resolved，不向 CLI 伪造应答）。 */
  settlePermissionsForTurn(stopReason: string): void {
    const count = this.closeOpenPermissions({});
    if (count === 0) return;
    log.debug('engine.claude', 'settled open permissions on turn end', { stopReason, count });
    if (this.questions.flowCount === 0) this.host.resumeTurnWatchdog();
  }

  /** 进程退出/换代终结：逐张补发裸 resolved 并清空挂起权限账本。 */
  abandonOpenPermissions(): void {
    const count = this.closeOpenPermissions({});
    if (count > 0) log.debug('engine.claude', 'abandoned open permissions', { count });
  }

  /** 引擎换代 / 进程代际终结：逐张按答案回带 resolved 后清理流索引。 */
  abandonOpenQuestions(reason: QuestionSettleReason): void {
    if (this.questions.pendingCount() > 0) {
      const settled = this.questions.settleOpen(reason, {
        clearFlows: false,
        emitResolved: true,
      });
      log.debug('engine.claude', 'abandoned open questions', { reason, count: settled.length });
    }
    for (const uiId of [...this.questions.flowKeys()]) {
      this.questions.deleteFlow(uiId);
    }
  }

  private answerQuestionStep(step: { flow: PendingQuestionFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    const noteText = note?.trim() || undefined;
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questions.handleBack(requestId, { emitResolved: true });
        this.surfaceQuestionStep(flow, idx - 1);
        return;
      }
      optionId = undefined;
    }
    if (!noteText && (!optionId || optionId === 'skip')) {
      let echo: { optionId?: string | string[]; note?: string } | undefined;
      if (optionId === 'skip') {
        echo = this.questions.recordAnswer(requestId, { selected: [] }, 'skipped', 'skip').echo;
      } else {
        this.questions.settle(requestId, 'cancelled');
      }
      this.questions.clearFlowSteps(flow.uiId);
      this.questions.deleteFlow(flow.uiId);
      this.respondPermission(flow.cliRequestId, {
        behavior: 'deny',
        message: optionId === 'skip' ? L('用户跳过', 'User skipped') : L('用户取消', 'User cancelled'),
      });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
      this.emitStatusAfterAnswer();
      return;
    }
    const selected = typeof optionId === 'string' ? [optionId] : Array.isArray(optionId) ? [...optionId] : [];
    const { echo } = this.questions.recordAnswer(
      requestId,
      {
        selected,
        ...(noteText === undefined ? {} : { custom: noteText }),
      },
      'answered',
      'skip',
    );
    flow.answers[flow.questions[idx]!.question] = noteText ?? (Array.isArray(optionId) ? optionId.join(', ') : String(optionId));
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questions.deleteFlow(flow.uiId);
    const input =
      flow.input && typeof flow.input === 'object' && !Array.isArray(flow.input)
        ? (flow.input as Record<string, unknown>)
        : {};
    this.respondPermission(flow.cliRequestId, { behavior: 'allow', updatedInput: { ...input, answers: flow.answers } });
    this.emitStatusAfterAnswer();
  }

  // ------------------------------------------------ steer / cancelSteer

  private recordCompletedSteerTurn(turnId: number): void {
    if (turnId <= 0) return;
    if (this.completedSteerTurns.has(turnId)) this.completedSteerTurns.delete(turnId);
    this.completedSteerTurns.add(turnId);
    while (this.completedSteerTurns.size > 64) {
      const oldest = this.completedSteerTurns.values().next().value;
      if (oldest === undefined) break;
      this.completedSteerTurns.delete(oldest);
    }
  }

  hasConfirmedTurn(turnId: number): boolean {
    return this.host.steerKernel.hasConfirmedTurn(turnId) || this.completedSteerTurns.has(turnId);
  }

  /** 判断 `init.user_message_uuids` 是否命中本端已登记但尚未归属任何回合的跨回合/待确认 steer uuid。 */
  matchesPendingSteerUuid(uuids: readonly string[] | undefined): boolean {
    if (!uuids?.length) return false;
    return uuids.some(
      (uuid) =>
        this.pendingInterTurnSteerUuids.has(uuid) ||
        this.host.steerKernel.hasPending(uuid) ||
        this.host.steerKernel.confirmedTurnId(uuid) === 0,
    );
  }

  /** `beginInjectedTurn` 消费本批次（或匹配 `user_message_uuids` 的）跨回合已确认/待确认 steer 标记。 */
  consumeInterTurnConfirmedSteer(uuids?: readonly string[]): boolean {
    if (uuids?.length) {
      let matched = false;
      for (const uuid of uuids) {
        if (this.pendingInterTurnSteerUuids.delete(uuid)) matched = true;
      }
      return matched || this.matchesPendingSteerUuid(uuids) || this.host.steerKernel.hasConfirmedTurn(0);
    }
    const hadInterTurn = this.pendingInterTurnSteerUuids.size > 0;
    this.pendingInterTurnSteerUuids.clear();
    return hadInterTurn || this.host.steerKernel.hasConfirmedTurn(0);
  }

  /** 为跨回合先行 completed 后才开号的新注入回合记入已确认 steer 回合号。 */
  markConfirmedSteerTurn(turnId: number): void {
    this.recordCompletedSteerTurn(turnId);
  }

  /** `command_lifecycle` 命运帧：确认/撤销本端投递的 steer（在途账归 K8）。 */
  handleCommandLifecycle(ev: ClaudeDecodedCommandLifecycle): void {
    if (this.host.captureSession(ev.sessionId) === false) return;
    const uuid = ev.commandUuid;
    const state = ev.state;
    if (!uuid || !state) return;
    const messageId = this.host.steerKernel.pendingViews().find((view) => view.externalKey === uuid)?.messageId;
    if (!messageId && !this.host.steerKernel.wasConfirmed(uuid) && state !== 'started') return;
    switch (state) {
      case 'started': {
        const outcome = this.host.steerKernel.confirm(
          uuid,
          this.host.isPromptActive() || this.host.isInjectedTurnActive() ? this.host.getTurnId() : undefined,
        );
        if (outcome.status === 'confirmed' || outcome.status === 'late-confirmed') {
          this.clearPendingSteerCancel(uuid);
          log.info('engine.claude', 'steer consumed by the running turn', {
            messageId: outcome.messageId,
            uuid,
            turnId: outcome.turnId,
          });
        }
        return;
      }
      case 'cancelled':
      case 'discarded':
      case 'refused': {
        const confirmedEarlier = this.host.steerKernel.wasConfirmed(uuid);
        const cancelPending = this.host.steerKernel.hasPendingCancel(uuid);
        compatAudit.record('claude', 'rejected-method', 'steer:command_lifecycle', `state=${state}`);
        if (confirmedEarlier) {
          log.warn('engine.claude', 'steer confirmed earlier was revoked by engine', {
            messageId,
            uuid,
            state,
          });
          this.host.kernel.applyIntent({
            kind: 'system.notice',
            turnId: -1,
            text: L(
              '已注入的引导随后被引擎撤销（回合被中止或命令被取消），模型可能没有看到这条输入',
              'A steer that was already injected was later revoked by the engine (turn aborted or command cancelled) — the model may not have seen it',
            ),
          });
          this.clearPendingSteerCancel(uuid);
          this.host.steerKernel.forget(uuid);
          return;
        }
        log.warn('engine.claude', 'steer never reached the model', { messageId, uuid, state });
        if (cancelPending) {
          log.info('engine.claude', 'steer cancellation confirmed by command_lifecycle', {
            messageId,
            uuid,
            state,
          });
        } else {
          this.host.kernel.applyIntent({
            kind: 'system.notice',
            turnId: -1,
            text: L(
              '这条引导未送达引擎（命令被取消或被拒），模型没有看到它，请重新发送',
              'This steer was not delivered (the command was cancelled or refused) — the model never saw it; please send it again',
            ),
          });
        }
        // K8 归一：reason 由在途撤回决定（用户撤回 = user，引擎丢弃 = engine）。
        this.host.steerKernel.cancelByEngine(uuid);
        this.clearPendingSteerCancel(uuid);
        return;
      }
      case 'completed': {
        const confirmedTurnId = this.host.steerKernel.confirmedTurnId(uuid);
        if (confirmedTurnId !== undefined) {
          if (confirmedTurnId > 0) {
            this.recordCompletedSteerTurn(confirmedTurnId);
          } else {
            this.pendingInterTurnSteerUuids.add(uuid);
          }
        }
        this.host.steerKernel.forget(uuid, { resolveCancel: 'consumed' });
        this.clearPendingSteerCancel(uuid);
        if (confirmedTurnId !== undefined) {
          log.info('engine.claude', 'steer turn completed', { messageId, uuid, turnId: confirmedTurnId });
        } else if (messageId) {
          log.warn('engine.claude', 'steer completed without a started frame — not confirming (content may be unanswered)', {
            messageId,
            uuid,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  /** 用户中止回合：在唯一 `turn.ended` 前结算未消费 steer。 */
  cancelUnconsumedSteers(): void {
    for (const view of this.host.steerKernel.pendingViews()) {
      this.clearPendingSteerCancel(view.externalKey ?? view.messageId);
      // 中止竞态：真实迟到确认允许透传一次（正常结束走 hybrid 保留，不在此列）。
      this.host.steerKernel.settleCancel(view.messageId, 'cancelled', {
        origin: 'engine',
        allowLateConfirm: true,
      });
      log.info('engine.claude', 'steer cancelled by aborted turn', {
        messageId: view.messageId,
        uuid: view.externalKey,
      });
    }
  }

  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (!this.host.hasChild()) return false;
    if (!this.host.isPromptActive() && !this.host.isInjectedTurnActive()) return false;
    if (!this.host.hasCapability('msg_lifecycle_v1')) return false;
    const uuid = randomUUID();
    if (messageId) {
      this.host.steerKernel.registerPending({
        messageId,
        turnId: this.host.getTurnId(),
        externalKey: uuid,
      });
    }
    const written = this.host.send({
      type: 'user',
      message: { role: 'user', content: this.host.buildUserContent(text, attachments) },
      uuid,
    });
    if (!written) {
      if (messageId) this.host.steerKernel.forget(messageId);
      log.warn('engine.claude', 'steer write failed — engine stdin unavailable', { messageId, uuid });
      return false;
    }
    log.info('engine.claude', 'steer injected into the in-flight turn', {
      messageId,
      uuid,
      turnId: this.host.getTurnId(),
      injectedTurn: this.host.isInjectedTurnActive(),
    });
    return true;
  }

  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    if (this.host.isDisposed()) return 'unknown';
    const begun = this.host.steerKernel.beginCancel(messageId);
    if (begun.status !== 'pending') {
      if (begun.status === 'unsupported') return 'unsupported';
      if (begun.status === 'unknown') return 'unknown';
      log.warn('engine.claude', 'cancelSteer: no pending steer registered for messageId', { messageId });
      return 'consumed';
    }
    if (begun.ticket.joined) return begun.ticket.promise;
    const uuid = begun.ticket.externalKey;
    if (!uuid) {
      this.host.steerKernel.settleCancel(messageId, 'unknown');
      return begun.ticket.promise;
    }
    if (!this.host.hasChild()) {
      log.warn('engine.claude', 'cancelSteer: engine stdin unavailable', { messageId, uuid });
      this.host.steerKernel.settleCancel(messageId, 'unknown');
      return begun.ticket.promise;
    }
    const requestId = `csc-${randomUUID().slice(0, 8)}`;
    const rec: PendingClaudeSteerCancel = { requestId, phase: 'response', timer: undefined };
    this.pendingSteerCancels.set(uuid, rec);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no control_response — result unknown', {
        messageId,
        uuid,
        requestId,
      });
      this.host.steerKernel.settleCancel(messageId, 'unknown');
      this.clearPendingSteerCancel(uuid);
    }, STEER_CANCEL_RESPONSE_TIMEOUT_MS);
    const written = this.host.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'cancel_async_message', message_uuid: uuid },
    });
    if (!written) {
      log.warn('engine.claude', 'cancelSteer: write failed — engine stdin unavailable', { messageId, uuid });
      this.host.steerKernel.settleCancel(messageId, 'unknown');
      this.clearPendingSteerCancel(uuid);
    }
    return begun.ticket.promise;
  }

  /** `control_response`（csc-*）：`{cancelled:boolean}` 判定撤回结果。 */
  handleSteerCancelResponse(requestId: string, cancelled?: boolean, auditRaw?: unknown): void {
    const rec = [...this.pendingSteerCancels.values()].find((r) => r.requestId === requestId);
    if (!rec) return;
    const uuid = [...this.pendingSteerCancels.entries()].find(([, r]) => r === rec)?.[0];
    if (!uuid) return;
    if (cancelled === undefined) {
      compatAudit.record('claude', 'protocol-mismatch', 'cancel_async_message', auditRaw ?? {});
      log.warn('engine.claude', 'cancelSteer: response carries no cancelled flag', { uuid, requestId });
      this.host.steerKernel.settleCancel(uuid, 'unknown');
      this.clearPendingSteerCancel(uuid);
      return;
    }
    if (cancelled) {
      this.host.steerKernel.settleCancel(uuid, 'cancelled');
      this.clearPendingSteerCancel(uuid);
      log.info('engine.claude', 'steer cancelled by user', { uuid });
      return;
    }
    if (!this.host.steerKernel.hasPending(uuid) || this.host.steerKernel.wasConfirmed(uuid)) {
      log.info('engine.claude', 'cancelSteer: command already left the queue', { uuid });
      this.host.steerKernel.settleCancel(uuid, 'consumed');
      this.clearPendingSteerCancel(uuid);
      return;
    }
    rec.phase = 'lifecycle';
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no command_lifecycle verdict — result unknown', { uuid });
      this.host.steerKernel.settleCancel(uuid, 'unknown');
      this.clearPendingSteerCancel(uuid);
    }, STEER_CANCEL_LIFECYCLE_TIMEOUT_MS);
  }

  private clearPendingSteerCancel(uuid: string): void {
    const rec = this.pendingSteerCancels.get(uuid);
    if (!rec) return;
    this.pendingSteerCancels.delete(uuid);
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = undefined;
  }

  private clearPendingSteerCancels(): void {
    for (const uuid of [...this.pendingSteerCancels.keys()]) {
      this.host.steerKernel.settleCancel(uuid, 'unknown');
      this.clearPendingSteerCancel(uuid);
    }
  }
}
