/**
 * claudeControlPlane — Claude Code 控制平面：
 *  - `control_request`（`can_use_tool` / `request_user_dialog`）与 `control_cancel_request`
 *  - `AskUserQuestion` 多步提问流（委托共享 `QuestionFlowController`）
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
  classifyInboundFrame,
  reportProtocolIssue,
  reportProtocolIssues,
  type TurnLifecycleKernel,
} from '../ir';
import { QuestionFlowController, type QuestionSettleReason } from '../lifecycle/questionFlowController';
import { CLAUDE_CONTROL_REQUEST_CATALOG, CLAUDE_USER_DIALOG_CATALOG } from './dialect';
import {
  isGoalProposalTool,
  isSkillProposalTool,
  MAX_PENDING_STEER_UUIDS,
  type PendingPermission,
  type PendingQuestionFlow,
  type PendingSteerCancel,
  STEER_CANCEL_LIFECYCLE_TIMEOUT_MS,
  STEER_CANCEL_RESPONSE_TIMEOUT_MS,
  str,
  summarizeProposalInput,
} from './claudeWire';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export interface ClaudeControlPlaneHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'ingest' | 'setStatus'>;
  emitSteerConfirmed: (turnId: number, messageId: string) => void;
  emitQuestionCard: (payload: {
    turnId: number;
    requestId: string;
    multiSelect: boolean;
    canBack: boolean;
    title: string;
    body?: string;
    options: PermissionOptionView[];
  }) => void;
  hasChild: () => boolean;
  send: (obj: Record<string, unknown>) => boolean;
  hasCapability: (capability: string) => boolean;
  captureSession: (rawId: unknown) => void;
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
}

export class ClaudeControlPlane {
  readonly pendingPermissions = new Map<string, PendingPermission>();
  readonly questions: QuestionFlowController<PendingQuestionFlow>;
  readonly pendingSteerUuids = new Map<string, { messageId: string; confirmed: boolean; cancelPending?: boolean }>();
  readonly pendingSteerCancels = new Map<string, PendingSteerCancel>();

  constructor(private readonly host: ClaudeControlPlaneHost) {
    this.questions = new QuestionFlowController<PendingQuestionFlow>({
      emit: (event) => {
        if (event.type !== 'permission.resolved') return;
        this.host.kernel.ingest({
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
    return this.pendingSteerUuids.size;
  }

  /** 进程重开或会话重置时作废在途撤回与 steer 台账（旧进程不会再发回执/命运帧）。 */
  resetGenerationSteers(): void {
    this.clearPendingSteerCancels();
    this.pendingSteerUuids.clear();
  }

  /** `conversation_reset`：关闭仍挂起的权限卡并作废整代提问卡。 */
  clearPromptsOnReset(): void {
    for (const uiId of this.pendingPermissions.keys()) {
      this.host.kernel.ingest({ kind: 'permission.resolved', requestId: uiId });
    }
    this.pendingPermissions.clear();
    this.abandonOpenQuestions('cancel');
  }

  /** 会话销毁：拒绝所有未结权限/提问流、作废 steer 账本与撤回等待器。 */
  dispose(): void {
    for (const [id, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: 'deny', message: 'session disposed' });
      this.pendingPermissions.delete(id);
    }
    for (const flow of this.questions.flowValues()) {
      this.respondPermission(flow.cliRequestId, { behavior: 'deny', message: 'session disposed' });
    }
    this.questions.settleOpen('dispose');
    this.questions.clear();
    this.clearPendingSteerCancels();
    this.pendingSteerUuids.clear();
  }

  // ------------------------------------------------ control_request / cancel

  /** 引擎撤回在途 control_request（权限/提问卡）。 */
  handleControlCancelRequest(ev: Record<string, unknown>): void {
    const requestId = String(ev.request_id ?? ev.requestId ?? '');
    if (!requestId) {
      compatAudit.record('claude', 'parse-error', 'control_cancel_request:missing-request_id', ev);
      return;
    }
    let closed = false;
    for (const [uiId, pending] of [...this.pendingPermissions]) {
      if (pending.cliRequestId !== requestId) continue;
      this.pendingPermissions.delete(uiId);
      this.host.kernel.ingest({ kind: 'permission.resolved', requestId: uiId });
      closed = true;
    }
    for (const [uiId, flow] of [...this.questions.flowsIterable()]) {
      if (flow.cliRequestId !== requestId) continue;
      this.questions.finishFlow(uiId, {
        settleOutcome: 'cancelled',
        emitResolved: (settled, echo) => {
          this.host.kernel.ingest({
            kind: 'permission.resolved',
            requestId: settled.requestId,
            ...(echo ?? {}),
          });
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
    } else {
      reportProtocolIssue({
        kind: 'unknown',
        engine: 'claude',
        detail: 'control_cancel_request:untracked',
        raw: { requestId, frame: ev },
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
    this.host.kernel.ingest({ kind: 'permission.resolved', requestId, optionId, note: noteText });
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
  handleControlRequest(ev: Record<string, unknown>): void {
    const request = asRecord(ev.request);
    const requestId = String(ev.request_id ?? '');
    if (!request) {
      reportProtocolIssue({ kind: 'unknown', engine: 'claude', detail: 'control_request:?', raw: ev });
      return;
    }
    const subtype = String(request.subtype ?? '');
    const subtypeClass = classifyInboundFrame(CLAUDE_CONTROL_REQUEST_CATALOG, subtype, ev, {
      issueDetail: `control_request:${subtype || '?'}`,
    });
    if (subtypeClass.result.issues.length > 0) {
      reportProtocolIssues(subtypeClass.result.issues);
      return;
    }
    if (subtype === 'request_user_dialog') {
      this.handleUserDialog(requestId, request);
      return;
    }
    if (subtype !== 'can_use_tool') return;
    const toolName = String(request.tool_name ?? '');
    const input = request.input;
    const isExitPlan = /^exit_?plan_?mode$/i.test(toolName);
    if (isSkillProposalTool(toolName)) {
      compatAudit.record('claude', 'protocol-mismatch', 'can_use_tool:propose_skills', summarizeProposalInput(input));
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    if (toolName === 'AskUserQuestion') {
      if (this.host.isUnattended()) {
        this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
        return;
      }
      this.surfaceQuestionFlow(requestId, input);
      return;
    }
    if (isGoalProposalTool(toolName)) {
      const inputRec = asRecord(input);
      const condition = inputRec ? str(inputRec.condition)?.trim() : undefined;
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
        input,
        L('模型提议设定目标', 'Model proposed a goal'),
        condition ? { body: condition } : undefined,
      );
      return;
    }
    if (this.host.isUnattended()) {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    if (isExitPlan) {
      const inputRec = asRecord(input);
      const plan = inputRec ? (str(inputRec.plan) ?? str(inputRec.planText)) : undefined;
      this.surfacePermission(requestId, toolName, input, L('批准计划并开始执行？', 'Approve the plan and start executing?'), {
        body: plan,
        planReview: true,
      });
      return;
    }
    if (this.host.getMode() !== 'default') {
      this.respondPermission(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    this.surfacePermission(requestId, toolName, input, L(`请求使用工具：${toolName}`, `Requesting tool: ${toolName}`));
  }

  private handleUserDialog(requestId: string, request: Record<string, unknown>): void {
    const kind = String(request.dialog_kind ?? '');
    const payload = asRecord(request.payload);
    const dialogClass = classifyInboundFrame(CLAUDE_USER_DIALOG_CATALOG, kind, request, {
      issueDetail: `control_request:dialog:${kind || '?'}`,
    });
    if (dialogClass.status !== 'handled') {
      reportProtocolIssue({
        kind: 'unknown',
        engine: 'claude',
        detail: `control_request:dialog:${kind || '?'}`,
        raw: payload && Array.isArray(payload.proposals) ? summarizeProposalInput(payload) : { dialogKind: kind },
      });
      this.respondUserDialog(requestId, { approved: false, explicit: true });
      return;
    }
    const condition = str(payload?.condition)?.trim();
    if (!condition) {
      compatAudit.record('claude', 'parse-error', 'request_user_dialog:goal_proposal:missing-condition', request);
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
      input: payload,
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
    this.host.kernel.ingest({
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

  private surfaceQuestionFlow(cliRequestId: string, input: unknown): void {
    const inputRec = asRecord(input);
    const raw = inputRec?.questions;
    const questions: PendingQuestionFlow['questions'] = [];
    for (const item of (Array.isArray(raw) ? raw : []).slice(0, 4)) {
      const q = asRecord(item);
      if (!q) continue;
      const options = (Array.isArray(q.options) ? q.options : [])
        .slice(0, 4)
        .map((o) => {
          const opt = asRecord(o);
          return {
            label: String(opt?.label ?? ''),
            description: opt?.description == null ? undefined : String(opt.description),
          };
        })
        .filter((o) => !!o.label);
      const question = String(q.question ?? '');
      if (!question || options.length < 2) continue;
      questions.push({
        question,
        header: q.header == null ? undefined : String(q.header),
        multiSelect: q.multiSelect === true,
        options,
      });
    }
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

  private surfaceQuestionStep(flow: PendingQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const turnId = this.host.getTurnId();
    const options: PermissionOptionView[] = q.options.map((o) => ({ optionId: o.label, name: o.label, kind: 'allow_once' }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      multi: q.multiSelect,
      ...(q.header === undefined ? {} : { header: q.header }),
      turnId,
    });
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.host.emitQuestionCard({
      turnId,
      requestId,
      multiSelect: q.multiSelect,
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseTurnWatchdog();
  }

  /** 回合终态 / 取消 / dispose / 换代：仍 pending 的问题显式结清。 */
  settleOpenQuestions(reason: QuestionSettleReason): void {
    const settled = this.questions.settleOpen(reason);
    if (settled.length === 0) return;
    log.debug('engine.claude', 'settled open questions', {
      reason,
      count: settled.length,
      answered: settled.filter((state) => state.outcome === 'answered').length,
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
      this.respondPermission(flow.cliRequestId, {
        behavior: 'deny',
        message: L('用户取消', 'User cancelled'),
      });
    }
    for (const uiId of [...this.questions.flowKeys()]) {
      this.questions.deleteFlow(uiId);
    }
    log.debug('engine.claude', 'cancelled open questions', { count: settled.length });
    if (this.pendingPermissions.size === 0) this.host.resumeTurnWatchdog();
    this.emitStatusAfterAnswer();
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
      this.host.kernel.ingest({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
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
    this.host.kernel.ingest({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questions.deleteFlow(flow.uiId);
    const input = asRecord(flow.input) ?? {};
    this.respondPermission(flow.cliRequestId, { behavior: 'allow', updatedInput: { ...input, answers: flow.answers } });
    this.emitStatusAfterAnswer();
  }

  // ------------------------------------------------ steer / cancelSteer

  /** `command_lifecycle` 命运帧：确认/撤销本端投递的 steer。 */
  handleCommandLifecycle(ev: Record<string, unknown>): void {
    this.host.captureSession(ev.session_id);
    const uuid = str(ev.command_uuid);
    const state = String(ev.state ?? '');
    if (!uuid || !state) return;
    const entry = this.pendingSteerUuids.get(uuid);
    if (!entry) return;
    const { messageId } = entry;
    switch (state) {
      case 'started': {
        if (entry.confirmed) return;
        entry.confirmed = true;
        if (entry.cancelPending) this.settleSteerCancel(uuid, 'consumed');
        const turnId = this.host.isPromptActive() ? this.host.getTurnId() : 0;
        this.host.emitSteerConfirmed(turnId, messageId);
        log.info('engine.claude', 'steer consumed by the running turn', { messageId, uuid, turnId });
        return;
      }
      case 'cancelled':
      case 'discarded':
      case 'refused':
        this.pendingSteerUuids.delete(uuid);
        compatAudit.record('claude', 'rejected-method', 'steer:command_lifecycle', `state=${state}`);
        if (entry.confirmed) {
          log.warn('engine.claude', 'steer confirmed earlier was revoked by engine', { messageId, uuid, state });
          this.host.kernel.ingest({
            kind: 'system.notice',
            turnId: -1,
            text: L(
              '已注入的引导随后被引擎撤销（回合被中止或命令被取消），模型可能没有看到这条输入',
              'A steer that was already injected was later revoked by the engine (turn aborted or command cancelled) — the model may not have seen it',
            ),
          });
        } else {
          log.warn('engine.claude', 'steer never reached the model', { messageId, uuid, state });
          if (entry.cancelPending) {
            log.info('engine.claude', 'steer cancellation confirmed by command_lifecycle', {
              messageId,
              uuid,
              state,
            });
          } else {
            this.host.kernel.ingest({
              kind: 'system.notice',
              turnId: -1,
              text: L(
                '这条引导未送达引擎（命令被取消或被拒），模型没有看到它，请重新发送',
                'This steer was not delivered (the command was cancelled or refused) — the model never saw it; please send it again',
              ),
            });
          }
          this.host.kernel.ingest({ kind: 'steer.cancelled', messageId, reason: entry.cancelPending ? 'user' : 'engine' });
          if (entry.cancelPending) this.settleSteerCancel(uuid, 'cancelled');
        }
        return;
      case 'completed':
        this.pendingSteerUuids.delete(uuid);
        if (entry.cancelPending) this.settleSteerCancel(uuid, 'consumed');
        if (entry.confirmed) {
          log.info('engine.claude', 'steer turn completed', { messageId, uuid });
        } else {
          log.warn('engine.claude', 'steer completed without a started frame — not confirming (content may be unanswered)', {
            messageId,
            uuid,
          });
        }
        return;
      default:
        return;
    }
  }

  /** 用户中止回合：在唯一 `turn.ended` 前结算未消费 steer。 */
  cancelUnconsumedSteers(): void {
    for (const [uuid, entry] of [...this.pendingSteerUuids]) {
      if (entry.confirmed) continue;
      this.pendingSteerUuids.delete(uuid);
      if (entry.cancelPending) this.settleSteerCancel(uuid, 'cancelled');
      this.host.kernel.ingest({ kind: 'steer.cancelled', messageId: entry.messageId, reason: 'engine' });
      log.info('engine.claude', 'steer cancelled by aborted turn', { messageId: entry.messageId, uuid });
    }
  }

  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (!this.host.hasChild()) return false;
    if (!this.host.isPromptActive() && !this.host.isInjectedTurnActive()) return false;
    if (!this.host.hasCapability('msg_lifecycle_v1')) return false;
    const uuid = randomUUID();
    if (messageId) {
      this.pendingSteerUuids.set(uuid, { messageId, confirmed: false });
      while (this.pendingSteerUuids.size > MAX_PENDING_STEER_UUIDS) {
        const oldest = this.pendingSteerUuids.keys().next().value;
        if (oldest === undefined) break;
        this.pendingSteerUuids.delete(oldest);
      }
    }
    const written = this.host.send({
      type: 'user',
      message: { role: 'user', content: this.host.buildUserContent(text, attachments) },
      uuid,
    });
    if (!written) {
      if (messageId) this.pendingSteerUuids.delete(uuid);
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
    let uuid: string | undefined;
    let entry: { messageId: string; confirmed: boolean; cancelPending?: boolean } | undefined;
    for (const [u, e] of this.pendingSteerUuids) {
      if (e.messageId === messageId) {
        uuid = u;
        entry = e;
        break;
      }
    }
    if (!uuid || !entry) {
      log.warn('engine.claude', 'cancelSteer: no pending steer registered for messageId', { messageId });
      return 'consumed';
    }
    const steerUuid = uuid;
    if (entry.confirmed) {
      log.info('engine.claude', 'cancelSteer: steer already consumed by the running turn', { messageId, uuid: steerUuid });
      return 'consumed';
    }
    const inFlight = this.pendingSteerCancels.get(steerUuid);
    if (inFlight) return inFlight.promise;
    if (!this.host.hasChild()) {
      log.warn('engine.claude', 'cancelSteer: engine stdin unavailable', { messageId, uuid: steerUuid });
      return 'unknown';
    }
    const requestId = `csc-${randomUUID().slice(0, 8)}`;
    let resolveFn!: (result: SteerCancelResult) => void;
    const promise = new Promise<SteerCancelResult>((resolve) => {
      resolveFn = resolve;
    });
    const rec: PendingSteerCancel = {
      messageId,
      uuid: steerUuid,
      requestId,
      resolve: resolveFn,
      promise,
      phase: 'response',
      timer: undefined,
    };
    entry.cancelPending = true;
    this.pendingSteerCancels.set(steerUuid, rec);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no control_response — result unknown', {
        messageId,
        uuid: steerUuid,
        requestId,
      });
      this.settleSteerCancel(steerUuid, 'unknown');
    }, STEER_CANCEL_RESPONSE_TIMEOUT_MS);
    const written = this.host.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'cancel_async_message', message_uuid: steerUuid },
    });
    if (!written) {
      log.warn('engine.claude', 'cancelSteer: write failed — engine stdin unavailable', { messageId, uuid: steerUuid });
      this.settleSteerCancel(steerUuid, 'unknown');
    }
    return promise;
  }

  private settleSteerCancel(uuid: string, result: SteerCancelResult): void {
    const rec = this.pendingSteerCancels.get(uuid);
    if (!rec) return;
    this.pendingSteerCancels.delete(uuid);
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = undefined;
    const entry = this.pendingSteerUuids.get(uuid);
    if (entry) entry.cancelPending = false;
    rec.resolve(result);
  }

  /** `control_response`（csc-*）：`{cancelled:boolean}` 判定撤回结果。 */
  handleSteerCancelResponse(requestId: string, response: Record<string, unknown> | undefined): void {
    const rec = [...this.pendingSteerCancels.values()].find((r) => r.requestId === requestId);
    if (!rec) return;
    const uuid = rec.uuid;
    const payload = asRecord(response?.response) ?? {};
    const rawCancelled = payload.cancelled ?? response?.cancelled;
    const cancelled = typeof rawCancelled === 'boolean' ? rawCancelled : undefined;
    if (cancelled === undefined) {
      compatAudit.record('claude', 'protocol-mismatch', 'cancel_async_message', response ?? {});
      log.warn('engine.claude', 'cancelSteer: response carries no cancelled flag', { messageId: rec.messageId, requestId });
      this.settleSteerCancel(uuid, 'unknown');
      return;
    }
    if (cancelled) {
      this.pendingSteerUuids.delete(uuid);
      this.host.kernel.ingest({ kind: 'steer.cancelled', messageId: rec.messageId, reason: 'user' });
      log.info('engine.claude', 'steer cancelled by user', { messageId: rec.messageId, uuid });
      this.settleSteerCancel(uuid, 'cancelled');
      return;
    }
    const entry = this.pendingSteerUuids.get(uuid);
    if (!entry || entry.confirmed) {
      log.info('engine.claude', 'cancelSteer: command already left the queue', {
        messageId: rec.messageId,
        uuid,
        confirmed: !!entry?.confirmed,
      });
      this.settleSteerCancel(uuid, 'consumed');
      return;
    }
    rec.phase = 'lifecycle';
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => {
      log.warn('engine.claude', 'cancelSteer: no command_lifecycle verdict — result unknown', {
        messageId: rec.messageId,
        uuid,
      });
      this.settleSteerCancel(uuid, 'unknown');
    }, STEER_CANCEL_LIFECYCLE_TIMEOUT_MS);
  }

  private clearPendingSteerCancels(): void {
    for (const uuid of [...this.pendingSteerCancels.keys()]) this.settleSteerCancel(uuid, 'unknown');
  }
}
