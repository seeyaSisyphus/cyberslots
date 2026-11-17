/**
 * Codex server requests (command/file/permissions approval, request_user_input question
 * flow), resolved notification reconciliation, and session-deduplicated engine warnings.
 */

import { randomUUID } from 'node:crypto';

import type { PermissionOptionView } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { classifyInboundFrame, reportProtocolIssues, type TurnLifecycleKernel } from '../ir';
import { CODEX_SERVER_REQUEST_CATALOG } from './dialect';
import {
  QuestionFlowController,
  questionAnswerInputFrom,
  type QuestionAnswerEcho,
  type QuestionFlowStep,
  type QuestionSettleReason,
} from '../lifecycle/questionFlowController';
import {
  SURFACED_WARNING_MAX,
  UNDER_DEV_FEATURES_RE,
  type CodexJson,
  type PendingApproval,
  type PendingQuestion,
  type PendingQuestionFlow,
} from './codexWire';

export interface CodexInteractionsHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'ingest' | 'setStatus'>;
  getTurnId(): number;
  isTurnRunning(): boolean;
  isDisposed(): boolean;
  isUnattended(): boolean;
  feedWatchdog(): void;
  pauseWatchdog(): void;
  resumeWatchdog(): void;
  subagentTagFor(params: CodexJson): string;
  busyAdd(key: string): void;
  busyRemove(key: string): void;
}

export class CodexInteractions {
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly rpcRequestIds = new Map<string, string>();
  private readonly surfacedWarnings = new Set<string>();
  private readonly questions: QuestionFlowController<PendingQuestionFlow>;

  constructor(private readonly host: CodexInteractionsHost) {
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

  pendingCancelIds(): string[] {
    return [...this.pendingApprovals.keys(), ...this.questions.pendingIds()];
  }

  clearQuestionsOnStart(): void {
    this.settleOpenQuestions('cancel', { resolveFlows: false });
    this.questions.clear();
  }

  dispose(): void {
    for (const [id, pending] of this.pendingApprovals) {
      pending.resolve('cancel');
      this.pendingApprovals.delete(id);
    }
    this.rpcRequestIds.clear();
    this.surfacedWarnings.clear();
    for (const flow of this.questions.flowValues()) flow.resolve({ answers: {} });
    this.questions.settleOpen('dispose', { emitResolved: false, clearFlows: true });
    this.questions.clear();
  }

  /** `serverRequest/resolved`：别的路径结算了某个审批/提问，本端按登记表收卡。 */
  settleResolvedServerRequest(params: CodexJson): void {
    const rpcId = params.requestId == null ? '' : String(params.requestId);
    if (!rpcId) return;
    const ownId = this.rpcRequestIds.get(rpcId);
    if (!ownId) return;
    this.rpcRequestIds.delete(rpcId);
    log.info('engine.codex', 'server request resolved elsewhere', { rpcId, card: ownId });
    if (ownId.startsWith('flow:')) {
      const uiId = ownId.slice('flow:'.length);
      const flow = this.questions.getFlow(uiId);
      if (!flow) return;
      const stepId = this.questions.getStepIdsForFlow(uiId)[0] ?? `${flow.uiId}#0`;
      this.cancelQuestionFlow(flow, stepId);
      if (this.pendingApprovals.size === 0 && this.questions.pendingCount() === 0) {
        this.host.resumeWatchdog();
      }
      return;
    }
    this.answerPermission(ownId);
    if (this.pendingApprovals.size === 0 && this.questions.pendingCount() === 0) {
      this.host.resumeWatchdog();
    }
  }

  /** 引擎告警 / 弃用提示 / 自动重试 → 会话内公告（按文案去重，过滤开发中功能自启回执）。 */
  surfaceEngineWarning(method: string, params: CodexJson): void {
    const summary = String(params.summary ?? params.message ?? '').trim();
    if (!summary) {
      compatAudit.record('codex', 'parse-error', `${method}:empty`, params);
      return;
    }
    if (UNDER_DEV_FEATURES_RE.test(summary)) {
      log.debug('engine.codex', 'under-development feature notice suppressed', { method });
      return;
    }
    const key = `${method}:${summary}`;
    if (this.surfacedWarnings.has(key)) return;
    if (this.surfacedWarnings.size >= SURFACED_WARNING_MAX) return;
    this.surfacedWarnings.add(key);
    const details = params.details == null ? '' : String(params.details).trim();
    const path = params.path == null ? '' : String(params.path);
    const body = [summary, details, path].filter(Boolean).join('\n');
    const prefix =
      method === 'configWarning'
        ? L('Codex 配置告警：', 'Codex config warning: ')
        : method === 'deprecationNotice'
          ? L('Codex 弃用提示：', 'Codex deprecation notice: ')
          : method === 'retrying'
            ? L('Codex 自动重试中：', 'Codex is retrying: ')
            : L('Codex 提示：', 'Codex: ');
    log.info('engine.codex', 'engine warning surfaced', { method, chars: body.length });
    this.host.kernel.ingest({ kind: 'system.notice', turnId: -1, text: `${prefix}${body}` });
  }

  onServerRequest(method: string, params: CodexJson, rpcRequestId?: number | string): Promise<unknown> {
    this.host.feedWatchdog();
    const rpcKey = rpcRequestId == null ? '' : String(rpcRequestId);
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const isExec = method.startsWith('item/commandExecution');
      const requestId = randomUUID();
      const agentTag = this.host.subagentTagFor(params);
      const title = isExec
        ? `${agentTag}${L('执行命令', 'Run command')}: ${String(params.command ?? L('(见工具卡片)', '(see tool card)'))}`
        : `${agentTag}${L('写入文件', 'Write file')}${params.reason ? `（${String(params.reason)}）` : ''}`;
      if (this.host.isUnattended()) {
        log.debug('engine.codex', 'unattended auto-approve', { method, title: title.slice(0, 80) });
        return Promise.resolve({ decision: 'accept' });
      }
      return this.enqueueApproval(requestId, rpcKey, title, params.itemId, (resolve) => (decision) => resolve({ decision }));
    }
    if (method === 'item/permissions/requestApproval') {
      const requestId = randomUUID();
      const requested =
        params.permissions && typeof params.permissions === 'object' && !Array.isArray(params.permissions)
          ? (params.permissions as CodexJson)
          : {};
      const reason = params.reason == null ? '' : String(params.reason);
      const title = `${this.host.subagentTagFor(params)}${L('请求额外权限', 'Request additional permissions')}${reason ? `（${reason}）` : ''}`;
      if (this.host.isUnattended()) {
        log.debug('engine.codex', 'unattended permissions request declined', { method });
        return Promise.resolve({ permissions: {}, scope: 'turn' });
      }
      return this.enqueueApproval(
        requestId,
        rpcKey,
        title,
        params.itemId,
        (resolve) => (decision) => {
          const scope = decision === 'accept' ? 'turn' : decision === 'acceptForSession' ? 'session' : undefined;
          resolve(scope ? { permissions: requested, scope } : { permissions: {}, scope: 'turn' });
        },
      );
    }
    if (method === 'item/tool/requestUserInput') {
      return this.surfaceQuestionFlow(params, rpcKey);
    }
    const classification = classifyInboundFrame(CODEX_SERVER_REQUEST_CATALOG, method, params, {
      emitSafeIgnoreIssue: false,
    });
    if (classification.result.issues.length > 0) {
      reportProtocolIssues(classification.result.issues);
    }
    return Promise.reject(new Error(`unsupported server request: ${method}`));
  }

  answerPermission(requestId: string, optionId?: string | string[], noteText?: string): void {
    const step = this.questions.pendingStep(requestId);
    if (step !== undefined) {
      this.answerQuestionStep(step, optionId, noteText);
      return;
    }
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return;
    this.pendingApprovals.delete(requestId);
    this.forgetRpcRequest(requestId);
    pending.resolve(Array.isArray(optionId) ? (optionId[0] ?? 'cancel') : (optionId ?? 'cancel'));
    this.host.kernel.ingest({ kind: 'permission.resolved', requestId, optionId, note: noteText });
    this.emitQuestionSettled();
  }

  settleOpenQuestions(
    reason: QuestionSettleReason,
    opts: { resolveFlows?: boolean; turnId?: number } = {},
  ): readonly string[] {
    const settled = this.questions.settleOpen(reason, {
      filter: opts.turnId === undefined ? undefined : (state) => state.turnId === opts.turnId,
      emitResolved: false,
      clearFlows: true,
      onFlowCleared: (uiId, flow) => {
        this.forgetRpcRequest(`flow:${uiId}`);
        if (opts.resolveFlows !== false) flow.resolve({ answers: {} });
      },
    });
    if (settled.length > 0) {
      log.debug('engine.codex', 'settled open questions', {
        reason,
        count: settled.length,
        answered: settled.filter((state) => state.outcome === 'answered').length,
      });
    }
    return settled.map((state) => state.requestId);
  }

  private enqueueApproval(
    requestId: string,
    rpcKey: string,
    title: string,
    itemId: unknown,
    wrapResolve: (resolve: (result: unknown) => void) => (decision: string) => void,
  ): Promise<unknown> {
    const options: PermissionOptionView[] = [
      { optionId: 'accept', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
      { optionId: 'acceptForSession', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
      { optionId: 'decline', name: L('拒绝', 'Reject'), kind: 'reject_once' },
    ];
    const busyKey = `approval:${requestId}`;
    this.host.busyAdd(busyKey);
    if (rpcKey) this.rpcRequestIds.set(rpcKey, requestId);
    return new Promise((resolve) => {
      const finish = wrapResolve(resolve);
      this.pendingApprovals.set(requestId, {
        resolve: (decision) => {
          this.host.busyRemove(busyKey);
          finish(decision);
        },
      });
      this.host.kernel.ingest({
        kind: 'permission.request',
        turnId: this.host.getTurnId(),
        requestId,
        isQuestion: false,
        title,
        toolCallId: itemId ? String(itemId) : undefined,
        options,
      });
      this.host.kernel.setStatus('awaiting');
      this.host.pauseWatchdog();
    });
  }

  private forgetRpcRequest(ownId: string): void {
    for (const [rpcId, id] of this.rpcRequestIds) {
      if (id === ownId) this.rpcRequestIds.delete(rpcId);
    }
  }

  private surfaceQuestionFlow(params: CodexJson, rpcKey = ''): Promise<unknown> {
    const raw = Array.isArray(params.questions) ? params.questions : [];
    const questions: PendingQuestion[] = [];
    const isCodexObj = (v: unknown): v is CodexJson =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    for (const item of raw.slice(0, 3)) {
      if (!isCodexObj(item)) continue;
      const question = String(item.question ?? '');
      if (!question) continue;
      const options = (Array.isArray(item.options) ? item.options : [])
        .slice(0, 3)
        .filter(isCodexObj)
        .map((opt) => ({
          label: String(opt.label ?? ''),
          description: opt.description == null ? undefined : String(opt.description),
        }))
        .filter((o) => !!o.label);
      questions.push({
        questionId: String(item.id ?? question),
        question,
        header: item.header == null ? undefined : String(item.header),
        options,
      });
    }
    if (questions.length === 0) {
      compatAudit.record('codex', 'parse-error', 'requestUserInput:no-questions', params);
      return Promise.resolve({ answers: {} });
    }
    if (this.host.isUnattended()) {
      log.debug('engine.codex', 'unattended question unanswered', { count: questions.length });
      return Promise.resolve({ answers: {} });
    }
    const uiId = randomUUID();
    const busyKey = `question:${uiId}`;
    this.host.busyAdd(busyKey);
    return new Promise((resolve) => {
      const flow: PendingQuestionFlow = {
        resolve: (result) => {
          this.host.busyRemove(busyKey);
          resolve(result);
        },
        questions,
        answers: {},
        uiId,
        turnId: this.host.getTurnId(),
      };
      this.questions.beginFlow(uiId, flow);
      if (rpcKey) this.rpcRequestIds.set(rpcKey, `flow:${uiId}`);
      this.surfaceQuestionStep(flow, 0);
    });
  }

  private surfaceQuestionStep(flow: PendingQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const options: PermissionOptionView[] = q.options.map((o) => ({
      optionId: o.label,
      name: o.label,
      kind: 'allow_once',
    }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      ...(q.header === undefined ? {} : { header: q.header }),
      turnId: flow.turnId,
    });
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.host.kernel.ingest({
      kind: 'permission.request',
      turnId: this.host.getTurnId(),
      requestId,
      isQuestion: true,
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseWatchdog();
  }

  private answerQuestionStep(
    step: QuestionFlowStep<PendingQuestionFlow>,
    optionId?: string | string[],
    noteText?: string,
  ): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    if (this.questions.isBack(optionId, noteText)) {
      const back = this.questions.handleBack(requestId);
      if (back !== undefined) {
        this.surfaceQuestionStep(flow, back.prevIdx);
        return;
      }
      optionId = undefined;
    }
    const normalized = questionAnswerInputFrom(optionId, noteText, { skipOptionId: 'skip' });
    if (!normalized.noteText && (normalized.isExplicitSkip || normalized.selectedRaw.length === 0)) {
      let echo: QuestionAnswerEcho | undefined;
      if (normalized.isExplicitSkip) {
        echo = this.questions.recordAnswer(requestId, normalized.input, 'skipped').echo;
      } else {
        this.questions.settle(requestId, 'cancelled');
      }
      this.cancelQuestionFlow(flow, requestId, echo);
      return;
    }
    const { echo } = this.questions.recordAnswer(requestId, normalized.input, 'answered');
    flow.answers[flow.questions[idx]!.questionId] = {
      answers: normalized.noteText
        ? [normalized.noteText]
        : Array.isArray(optionId)
          ? optionId
          : [String(optionId)],
    };
    this.host.kernel.ingest({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questions.finishFlow(flow.uiId);
    this.forgetRpcRequest(`flow:${flow.uiId}`);
    flow.resolve({ answers: flow.answers });
    this.emitQuestionSettled();
  }

  private cancelQuestionFlow(flow: PendingQuestionFlow, requestId: string, echo?: QuestionAnswerEcho): void {
    this.questions.finishFlow(flow.uiId, { settleOutcome: 'cancelled', emitResolved: false });
    this.forgetRpcRequest(`flow:${flow.uiId}`);
    this.host.kernel.ingest({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
    flow.resolve({ answers: {} });
    this.emitQuestionSettled();
  }

  private emitQuestionSettled(): void {
    if (this.host.isTurnRunning()) {
      this.host.kernel.setStatus('running');
    } else if (!this.host.isDisposed()) {
      this.host.kernel.setStatus('idle');
    }
  }
}
