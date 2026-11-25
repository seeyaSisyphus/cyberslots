/**
 * Codex server requests (command/file/permissions approval, request_user_input question
 * flow), resolved notification reconciliation, and session-deduplicated engine warnings.
 */

import { randomUUID } from 'node:crypto';

import type { PermissionOptionView } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type {
  QuestionKernelController,
  QuestionKernelStepResult,
  SettleQuestionsOnTurnEndOptions,
  TurnLifecycleKernel,
} from '../ir';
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
  type PendingApproval,
  type PendingQuestionFlow,
} from './codexWire';
import type { CodexDecodedQuestionItem, CodexDecodedServerRequest } from './dialect';

export interface CodexInteractionsHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus'>;
  /** 统一管线 K6 提问内核（唯一权威账；本模块禁止再 private new 第二个）。 */
  readonly questionKernel: QuestionKernelController;
  getTurnId(): number;
  isTurnRunning(): boolean;
  isDisposed(): boolean;
  isUnattended(): boolean;
  feedWatchdog(): void;
  pauseWatchdog(): void;
  resumeWatchdog(): void;
  subagentTagForThread(threadId: string): string;
  busyAdd(key: string): void;
  busyRemove(key: string): void;
  /** 回合终态 / 取消 / dispose 统一走 pipeline/K6 结清；本模块只按结果清本地视图。 */
  settleQuestionsOnTurnEnd(opts: SettleQuestionsOnTurnEndOptions): QuestionKernelStepResult;
}

export class CodexInteractions {
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly rpcRequestIds = new Map<string, string>();
  private readonly surfacedWarnings = new Set<string>();
  private readonly questions: QuestionFlowController<PendingQuestionFlow>;

  constructor(private readonly host: CodexInteractionsHost) {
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
    // K6 已由 `pipeline.dispose` 统一结清（含裸 resolved）；这里只清本地 flow/step
    // 视图，顺序必须在 pipeline.dispose 之后 —— 先 clear 会 reset K6 账本，让
    // dispose 结算变成空操作。
    for (const flow of this.questions.flowValues()) flow.resolve({ answers: {} });
    this.questions.clear();
  }

  /** `serverRequest/resolved`：别的路径结算了某个审批/提问，本端按登记表收卡。 */
  settleResolvedServerRequest(rpcId: string): void {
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
  surfaceEngineWarning(w: { method: string; summary: string; details?: string; path?: string }): void {
    const summary = w.summary.trim();
    if (!summary) return;
    if (UNDER_DEV_FEATURES_RE.test(summary)) {
      log.debug('engine.codex', 'under-development feature notice suppressed', { method: w.method });
      return;
    }
    const key = `${w.method}:${summary}`;
    if (this.surfacedWarnings.has(key)) return;
    if (this.surfacedWarnings.size >= SURFACED_WARNING_MAX) return;
    this.surfacedWarnings.add(key);
    const details = (w.details ?? '').trim();
    const path = w.path ?? '';
    const body = [summary, details, path].filter(Boolean).join('\n');
    const prefix =
      w.method === 'configWarning'
        ? L('Codex 配置告警：', 'Codex config warning: ')
        : w.method === 'deprecationNotice'
          ? L('Codex 弃用提示：', 'Codex deprecation notice: ')
          : w.method === 'retrying'
            ? L('Codex 自动重试中：', 'Codex is retrying: ')
            : L('Codex 提示：', 'Codex: ');
    log.info('engine.codex', 'engine warning surfaced', { method: w.method, chars: body.length });
    this.host.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text: `${prefix}${body}` });
  }

  handleDecodedServerRequest(req: CodexDecodedServerRequest, rpcRequestId?: number | string): Promise<unknown> {
    this.host.feedWatchdog();
    const rpcKey = rpcRequestId == null ? '' : String(rpcRequestId);
    if (req.kind === 'approval') {
      const requestId = randomUUID();
      const agentTag = this.host.subagentTagForThread(req.threadId);
      const title =
        req.approvalKind === 'commandExecution'
          ? `${agentTag}${L('执行命令', 'Run command')}: ${req.command ?? L('(见工具卡片)', '(see tool card)')}`
          : `${agentTag}${L('写入文件', 'Write file')}${req.reason ? `（${req.reason}）` : ''}`;
      if (this.host.isUnattended()) {
        log.debug('engine.codex', 'unattended auto-approve', { method: req.method, title: title.slice(0, 80) });
        return Promise.resolve({ decision: 'accept' });
      }
      return this.enqueueApproval(requestId, rpcKey, title, req.itemId, (resolve) => (decision) => resolve({ decision }));
    }
    if (req.kind === 'permissions') {
      const requestId = randomUUID();
      const title = `${this.host.subagentTagForThread(req.threadId)}${L('请求额外权限', 'Request additional permissions')}${req.reason ? `（${req.reason}）` : ''}`;
      if (this.host.isUnattended()) {
        log.debug('engine.codex', 'unattended permissions request declined', { method: req.method });
        return Promise.resolve({ permissions: {}, scope: 'turn' });
      }
      return this.enqueueApproval(
        requestId,
        rpcKey,
        title,
        req.itemId,
        (resolve) => (decision) => {
          const scope = decision === 'accept' ? 'turn' : decision === 'acceptForSession' ? 'session' : undefined;
          resolve(scope ? { permissions: req.permissions, scope } : { permissions: {}, scope: 'turn' });
        },
      );
    }
    if (req.kind === 'userInput') {
      return this.surfaceQuestionFlow(req.questions, rpcKey);
    }
    return Promise.reject(new Error(`unsupported server request: ${req.method}`));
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
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId, note: noteText });
    this.emitQuestionSettled();
  }

  /**
   * 回合终态 / 取消 / 进程退出：结清由 pipeline/K6 统一执行（与 stopReason 无关的
   * 手工口径一律废弃）。本地 flow/step 只按 K6 `settled` 结果同步 —— 先结算再清
   * 本地视图，绝不能先 clear 把 K6 账本 reset 掉。
   */
  settleOpenQuestions(
    reason: QuestionSettleReason,
    opts: { resolveFlows?: boolean; turnId?: number } = {},
  ): readonly string[] {
    const res = this.host.settleQuestionsOnTurnEnd({
      reason,
      ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
    });
    const flowIds = new Set<string>();
    for (const record of res.settled) {
      this.questions.dropStep(record.requestId);
      if (record.flowId !== undefined) flowIds.add(record.flowId);
    }
    // 无待答步骤的残留 flow（重复重放 / 已收口）同样按旧 prune 语义清掉。
    for (const flowId of this.questions.flowKeys()) flowIds.add(flowId);
    for (const flowId of flowIds) {
      // 同 flow 仍有存活卡（会话级提问）时保留：流与 rpc 映射都还要继续用。
      if (this.questions.getStepIdsForFlow(flowId).length > 0) continue;
      const flow = this.questions.getFlow(flowId);
      this.forgetRpcRequest(`flow:${flowId}`);
      if (opts.resolveFlows !== false) flow?.resolve({ answers: {} });
      this.questions.deleteFlow(flowId);
    }
    if (res.settled.length > 0) {
      log.debug('engine.codex', 'settled open questions', {
        reason,
        count: res.settled.length,
        answered: res.settled.filter((record) => record.outcome === 'answered').length,
      });
    }
    return res.settled.map((record) => record.requestId);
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
      this.host.kernel.applyIntent({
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

  private surfaceQuestionFlow(questions: CodexDecodedQuestionItem[], rpcKey = ''): Promise<unknown> {
    if (questions.length === 0) {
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
    const opened = this.questions.openStep(requestId, flow.uiId, flow, idx, {
      options,
      ...(q.header === undefined ? {} : { header: q.header }),
      turnId: flow.turnId,
    });
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡，
    // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
    if (opened.status !== 'pending') return;
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.host.kernel.applyIntent({
      kind: 'permission.request',
      turnId: this.host.getTurnId(),
      requestId,
      isQuestion: true,
      canBack: idx > 0,
      allowFreeText: true,
      // 普通 requested / 服务端重放省略；只有合法「返回上一题」才带 true。
      ...(opened.reopened === true ? { reopen: true } : {}),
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
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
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
    this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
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
