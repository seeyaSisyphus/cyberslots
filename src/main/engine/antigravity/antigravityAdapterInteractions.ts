/**
 * antigravityAdapterInteractions —— Antigravity ACP 权限审批与 Elicitation 多问流控制器。
 * 从 AntigravityAdapter.ts 抽出。
 */
import { randomUUID } from 'node:crypto';
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
} from '@agentclientprotocol/sdk';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { AcpSessionCore } from '../acp/acpSessionCore';
import { acpPermissionOptions } from '../acp/acpWire';
import { planAcpPermission } from '../acp/acpPermission';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import { compatAudit } from '../compatAudit';
import type {
  DialectCensusTracker,
  QuestionKernelStepResult,
  SettleQuestionsOnTurnEndOptions,
  TurnLifecycleKernel,
  WireDecodeResult,
} from '../ir';
import type { QuestionFlowController } from '../lifecycle/questionFlowController';
import type { QuestionSettleReason } from '../lifecycle/questionRegistry';
import type { TurnWatchdog } from '../turnWatchdog';
import {
  buildElicitationStep,
  elicitationFieldAllowsFreeText,
  parseElicitationForm,
  type ElicitationForm,
} from './antigravityElicitation';
import { str } from './antigravityProtocol';
import { elicitationAnswersOf } from './antigravityToolViews';
import { decodeAntigravityPermissionRequestFrame } from './antigravityWireDecoder';
import { classifyAntigravityAcpMethod } from './dialect';
import { extractAcpPermissionBody } from './dialect/wireParse';

export interface PendingPermission {
  requestId: string;
  resolve: (response: RequestPermissionResponse) => void;
}

export interface PendingElicitation {
  id: string;
  form: ElicitationForm;
  index: number;
  resolve: (response: CreateElicitationResponse) => void;
}

export interface AntigravityInteractionHost {
  readonly core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  readonly kernel: TurnLifecycleKernel;
  /** 统一解码入口（= `pipeline.applyDecodeResult`）。 */
  applyDecodeResult(result: WireDecodeResult): void;
  readonly questions: QuestionFlowController<PendingElicitation>;
  readonly turnWatchdog: TurnWatchdog;
  readonly dialectCensus: DialectCensusTracker;
  getTurnId(): number;
  isTurnActive(): boolean;
  isUnattended(): boolean;
  isYolo(): boolean;
  adoptSelfResumedTurn(reason: string): void;
  markTurnVisibleOutput(): void;
  nextElicitationId(): string;
  /** 回合终态 / 取消 / dispose 统一走 pipeline/K6 结清；本模块只按结果清本地视图。 */
  settleQuestionsOnTurnEnd(opts: SettleQuestionsOnTurnEndOptions): QuestionKernelStepResult;
}

export class AntigravityInteractionCoordinator {
  constructor(private readonly host: AntigravityInteractionHost) {}

  private get questions(): QuestionFlowController<PendingElicitation> {
    return this.host.questions;
  }

  emitRunningWhenSettled(): void {
    if (!this.host.isTurnActive() || this.host.core.pendingPermissions.size > 0 || this.questions.pendingCount() > 0) {
      return;
    }
    this.host.turnWatchdog.resume();
    this.host.kernel.setStatus('running');
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const permission = this.host.core.pendingPermissions.get(requestId);
    if (permission) {
      this.host.core.pendingPermissions.delete(requestId);
      const selected = Array.isArray(optionId) ? optionId[0] : optionId;
      permission.resolve({
        outcome: selected !== undefined ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' },
      });
      this.host.kernel.applyIntent({
        kind: 'permission.resolved',
        requestId,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(note !== undefined ? { note } : {}),
      });
      this.emitRunningWhenSettled();
      return;
    }
    const [elicitationId = ''] = requestId.split(':');
    const elicitation = this.questions.getFlow(elicitationId);
    if (!elicitation) return;
    if (requestId !== `${elicitation.id}:${elicitation.index}`) return;
    if (this.questions.isBack(optionId, note)) {
      if (elicitation.index > 0) {
        this.questions.handleBack(requestId, { emitResolved: false });
        elicitation.index -= 1;
        this.presentElicitationField(elicitation);
        return;
      }
      optionId = undefined;
      note = undefined;
    }
    const field = elicitation.form.fields[elicitation.index];
    if (!field) {
      this.questions.finishFlow(elicitationId, { settleOutcome: 'cancelled', emitResolved: true });
      elicitation.resolve({ action: 'cancel' });
      this.emitRunningWhenSettled();
      return;
    }
    if (optionId === undefined && note === undefined) {
      this.questions.finishFlow(elicitationId, { settleOutcome: 'cancelled', emitResolved: true });
      elicitation.resolve({ action: 'cancel' });
      this.emitRunningWhenSettled();
      return;
    }
    if (note !== undefined && note.trim().length > 0 && !elicitationFieldAllowsFreeText(field)) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'elicitation-note-rejected', {
        requestId,
        key: field.key,
      });
      throw new AskFreeTextUnsupportedError();
    }
    this.questions.recordAnswer(
      requestId,
      {
        selected: Array.isArray(optionId) ? optionId : optionId !== undefined ? [optionId] : [],
        ...(note !== undefined ? { custom: note } : {}),
      },
      'answered',
    );
    this.host.kernel.applyIntent({
      kind: 'permission.resolved',
      requestId,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    elicitation.index += 1;
    if (elicitation.index >= elicitation.form.fields.length) {
      elicitation.resolve({
        action: 'accept',
        content: elicitationAnswersOf(
          elicitation,
          (reqId, idx) => this.questions.getQuestion(`${reqId}:${idx}`)?.answer,
        ),
      });
      this.questions.deleteFlow(elicitationId);
      this.emitRunningWhenSettled();
      return;
    }
    this.presentElicitationField(elicitation);
  }

  presentElicitationField(pending: PendingElicitation): void {
    const turnId = this.host.getTurnId();
    const step = buildElicitationStep({
      flowId: pending.id,
      form: pending.form,
      index: pending.index,
      turnId,
    });
    if (step.kind === 'exhausted') {
      pending.resolve({ action: 'cancel' });
      this.questions.deleteFlow(pending.id);
      this.emitRunningWhenSettled();
      return;
    }
    const opened = this.questions.openStep(step.requestId, pending.id, pending, pending.index, {
      options: step.options,
      multi: step.multi,
      turnId,
      header: pending.form.title,
    });
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡、
    // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
    if (opened.status !== 'pending') return;
    this.host.markTurnVisibleOutput();
    // true = 合法「返回上一题」重开（折叠层复位旧卡）；普通 requested 省略该键，
    // 保持既有卡帧/快照逐字段不变。
    this.host.kernel.applyIntent(opened.reopened === true ? { ...step.frame, reopen: true } : step.frame);
    this.host.kernel.setStatus('awaiting');
  }

  async onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    this.host.applyDecodeResult(
      classifyAntigravityAcpMethod('session/request_permission', params, this.host.dialectCensus),
    );
    const options = acpPermissionOptions(params.options);
    const requestId = str(params.toolCall.toolCallId) ?? `permission-${randomUUID()}`;
    const title = str(params.toolCall.title) ?? L('需要授权', 'Permission required');
    const body = extractAcpPermissionBody(params.toolCall.rawInput, params.toolCall.content);
    const planText = this.host.core.planTextByTool.get(requestId);
    if (!this.host.isTurnActive()) this.host.adoptSelfResumedTurn('permission');
    const decision = planAcpPermission({
      requestId,
      options,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(planText !== undefined ? { planText } : {}),
      toolCallId: requestId,
      turnActive: this.host.isTurnActive(),
      autoApprove: this.host.isUnattended() || this.host.isYolo(),
    });
    if (decision.action === 'cancel') {
      if (decision.reason === 'outside-turn') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request outside turn', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      if (decision.reason === 'auto-no-allow') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without allow option', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without options', title);
      this.host.kernel.applyIntent({
        kind: 'system.notice',
        turnId: this.host.getTurnId(),
        text: L(
          `Antigravity 审批请求没有可选项，已取消：${title}`,
          `Antigravity permission request had no options and was cancelled: ${title}`,
        ),
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.action === 'auto') {
      log.info('engine.antigravity', 'permission auto-approved', {
        title,
        option: decision.optionId,
        unattended: this.host.isUnattended(),
      });
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    }
    const response = new Promise<RequestPermissionResponse>((resolve) => {
      this.host.core.pendingPermissions.set(requestId, { requestId, resolve });
    });
    this.host.turnWatchdog.pause();
    this.host.markTurnVisibleOutput();
    this.host.kernel.applyIntent(
      decodeAntigravityPermissionRequestFrame({
        turnId: this.host.getTurnId(),
        requestId: decision.requestId,
        title: decision.title,
        ...(decision.body === undefined ? {} : { body: decision.body }),
        ...(decision.planText === undefined ? {} : { planText: decision.planText }),
        toolCallId: decision.toolCallId ?? decision.requestId,
        options: decision.options,
      }),
    );
    this.host.kernel.setStatus('awaiting');
    return response;
  }

  async onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    this.host.applyDecodeResult(
      classifyAntigravityAcpMethod('elicitation/create', params, this.host.dialectCensus),
    );
    const form = parseElicitationForm(params);
    if (!form) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    if (this.host.isUnattended()) return { action: 'cancel' };
    if (!this.host.isTurnActive()) this.host.adoptSelfResumedTurn('elicitation');
    if (!this.host.isTurnActive()) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    const id = this.host.nextElicitationId();
    let pending: PendingElicitation;
    const response = new Promise<CreateElicitationResponse>((resolve) => {
      pending = { id, form, index: 0, resolve };
    });
    this.questions.beginFlow(id, pending!);
    this.host.turnWatchdog.pause();
    this.presentElicitationField(pending!);
    return response;
  }

  /**
   * 回合终态：开放提问统一交给 pipeline/K6 结清（正常 end_turn/background 只收口
   * 回合级前台卡，会话级提问存活；取消/错误全清；dispose 另走 pipeline.dispose）。
   * K6 自会把裸 `permission.resolved` 推进 turnKernel —— 本模块只按结算结果同步
   * 本地 flow/step 并回应引擎侧 Promise，绝不重复发 resolved。
   */
  settleQuestionsForTurn(stopReason: string): void {
    const turnId = this.host.getTurnId();
    this.settleOpenQuestions({
      stopReason,
      ...(turnId > 0 ? { turnId } : {}),
    });
  }

  cancelPendingRequests(reason: QuestionSettleReason = 'cancel'): void {
    this.host.core.cancelPermissions((requestId, pending) => {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
    });
    // 开放 elicitation 一律由 K6 单账结清（裸 resolved 由 K6 发出），本模块不再
    // 手工 applyIntent，也不再用与 stopReason 无关的 `settleOpen('turn-end')` 口径。
    this.settleOpenQuestions({ reason });
  }

  /** K6 结算后同步本地视图：丢掉已结清 step，回包并删除已无待答卡片的 flow。 */
  private settleOpenQuestions(opts: SettleQuestionsOnTurnEndOptions): void {
    const res = this.host.settleQuestionsOnTurnEnd(opts);
    for (const record of res.settled) {
      this.questions.dropStep(record.requestId);
    }
    for (const [id, pending] of [...this.questions.flowsIterable()]) {
      // 同 flow 仍有存活卡（会话级提问）时保留：流与引擎应答通道都还要继续用。
      if (this.questions.getStepIdsForFlow(id).length > 0) continue;
      pending.resolve({ action: 'cancel' });
      this.questions.deleteFlow(id);
    }
  }
}
