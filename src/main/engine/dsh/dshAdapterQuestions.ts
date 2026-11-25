/**
 * dshAdapterQuestions — DSH 审批与 ask_user 多问流（$events waterfall）协调器。
 *
 * 从 `DshAdapter.ts` 抽出，保持状态所有权仍在 `DshAdapter`（`pendingApprovals` /
 * `questions`）而将问答流分发、计划评审呈现与收卡结算逻辑集中到本模块。
 */

import { randomUUID } from 'node:crypto';

import type { PermissionMode, PermissionOptionView } from '@shared/types';
import { L } from '../../i18n';
import { compatAudit } from '../compatAudit';
import type { CanonicalFrame } from '../ir';
import {
  questionAnswerInputFrom,
  type QuestionFlowController,
  type QuestionFlowStep,
} from '../lifecycle/questionFlowController';
import {
  decodeDshDefaultPermissionOptions,
  decodeDshPermissionRequestFrame,
  decodeDshPermissionResolvedFrame,
  decodeDshSessionStatusFrame,
} from './dshWireDecoder';
import {
  approvalOutcome,
  questionCancelOutcome,
  questionOutcome,
  type DshQuestion,
} from './protocol';

export interface DshQuestionFlow {
  /** $events 瀑布的 eventId（应答时回显）。 */
  eventId: string;
  questions: DshQuestion[];
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
  uiId: string;
}

export interface DshQuestionHost {
  readonly pendingApprovals: Set<string>;
  readonly questions: QuestionFlowController<DshQuestionFlow>;
  getTurnId(): number;
  isTurnActive(): boolean;
  getMode(): PermissionMode;
  isUnattended(): boolean;
  respondEvent(eventId: string, payload: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }>;
  applyIntent(frame: CanonicalFrame): void;
  pauseWatchdog(): void;
  resumeWatchdog(): void;
}

/** 应答挂起提问或审批卡；用户应答即恢复回合看门狗。 */
export function answerDshPermission(
  host: DshQuestionHost,
  requestId: string,
  optionId?: string | string[],
  note?: string,
): void {
  // 用户应答 = 离开等待态：恢复看门狗计时（opencode 同规）。
  host.resumeWatchdog();

  // ask_user 提问流。
  const step = host.questions.pendingStep(requestId);
  if (step) {
    answerDshQuestionStep(host, step, optionId, note);
    return;
  }
  // 审批应答：optionId 'once' → allowed-once，其余（含缺省）→ rejected。
  if (!host.pendingApprovals.has(requestId)) return;
  host.pendingApprovals.delete(requestId);
  const outcome = optionId === 'once' ? ('allowed-once' as const) : ('rejected' as const);
  void host
    .respondEvent(requestId, approvalOutcome(outcome))
    .then((r) => {
      if (!r.ok) compatAudit.record('dsh', 'rejected-method', 'respond(approval)', r.reason ?? 'unknown');
    })
    // 传输层抛错此前**完全不可见**（协议拒绝已留痕、链路失败没有）——
    // 厂商断连/进程更替时应答静默丢失，引擎永久停在等授权。
    .catch((err) =>
      compatAudit.record('dsh', 'rejected-method', 'respond(approval)', err instanceof Error ? err.message : String(err)),
    );
  host.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId, note?.trim()));
  if (host.isTurnActive()) host.applyIntent(decodeDshSessionStatusFrame('running'));
}

/** 审批瀑布到达：auto/yolo/无人值守自动 allowed-once，否则出卡并暂停看门狗。 */
export function surfaceDshApproval(
  host: DshQuestionHost,
  evt: { eventId: string; toolName: string; callId?: string; reason?: string },
): void {
  if (!evt.eventId) return;
  host.pendingApprovals.add(evt.eventId);
  const mode = host.getMode();
  // auto/yolo/无人值守：自动 allowed-once（minimal 只用于 Builder，
  // 写盘本就合法）。
  if (mode === 'auto' || mode === 'yolo' || host.isUnattended()) {
    answerDshPermission(host, evt.eventId, 'once');
    return;
  }
  host.applyIntent(
    decodeDshPermissionRequestFrame({
      turnId: host.getTurnId(),
      requestId: evt.eventId,
      isQuestion: false,
      title: evt.reason ? `${evt.toolName} — ${evt.reason}` : evt.toolName,
      toolCallId: evt.callId,
      options: decodeDshDefaultPermissionOptions(L),
    }),
  );
  host.applyIntent(decodeDshSessionStatusFrame('awaiting'));
  host.pauseWatchdog();
}

/** 发起一次 ask_user 提问流（交互模式逐问出卡，无人值守整批 cancel）。 */
export function surfaceDshQuestionFlow(
  host: DshQuestionHost,
  eventId: string,
  questions: DshQuestion[],
): void {
  if (!eventId || questions.length === 0) {
    compatAudit.record('dsh', 'parse-error', 'question/requested:empty', questions);
    return;
  }
  if (host.isUnattended()) {
    void host.respondEvent(eventId, questionCancelOutcome()).catch(() => undefined);
    return;
  }
  // uiId 必须是**全局唯一**的：下游（approvalTracker → 手机端 SessionPage 的
  // seenApprovalIdsRef 去重集、messageFold 的同 id 复位分支）都按 requestId
  // 认卡。此前用 `dq-${turnId}-${questionFlows.size}`，而 size 在最后一步作答后
  // 归零（见 answerQuestionStep 的 delete）—— 同回合第二次 ask_user 会算出
  // **同一个** `dq-1-0`，requestId 撞号 `dq-1-0#0`：手机端判定「已弹过」直接
  // return，第二次提问静默不出窗（真机 18:30/18:38 两条通知同 id 为证）。
  // 客户端自造 id 的引擎（claude/codex/omp）一律用 randomUUID，此处对齐；
  // kimi/opencode 的提问 id 取自服务端（question_id / form.id），不在本对照面内。
  const flow: DshQuestionFlow = {
    eventId,
    questions: questions.slice(0, 4),
    answers: [],
    uiId: `dq-${randomUUID()}`,
  };
  host.questions.beginFlow(flow.uiId, flow);
  surfaceDshQuestionStep(host, flow, 0);
}

/** 逐问出提问卡（多问时标题带 (n/N) 进度）。 */
export function surfaceDshQuestionStep(
  host: DshQuestionHost,
  flow: DshQuestionFlow,
  idx: number,
): void {
  const q = flow.questions[idx]!;
  const requestId = `${flow.uiId}#${idx}`;
  const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
  // 计划评审（`exit_plan_mode` 的 `intent: {kind:'plan-review', approve}`）：
  // 引擎问的是「批准这份计划吗」，但默认的通用提问卡把它渲染成一张普通选项列表
  // —— 用户看不出这是**计划评审**，而 `detail` 里的整份计划 markdown 会被拼进
  // body（夹在 header 与选项描述之间，既不像方案也不像问题）。
  //
  // 呈现改为：标题用本地化的「计划评审」（与**手机端** planReview 大抽屉的
  // `planReviewTitle` 同词；桌面 planReview 卡的标题是引擎给的问句，不同词），
  // body 只留**纯计划 markdown**（`q.detail`，不再把 header 与选项描述拼进来 ——
  // 那样既不像方案也不像问题），选项按引擎声明的 `approve` 语义着色：批准项
  // allow_once（两端渲染成主按钮）、其余 reject_once（渲染成拒绝项，手机端据此
  // 出「拒绝」按钮、桌面 `isRejectKind` 据此过滤与着色）。
  //
  // **只改呈现**：optionId 仍是引擎的 option label，答案原样回传 —— 引擎按
  // `APPROVE_LABEL` 匹配（见 deepseek-harness 的 plan-mode），协议零改动。
  //
  // 刻意**不**置 `planReview: true`：该标志会让桌面 messageFold 额外生成一条
  // `planDoc` 正文卡（右侧大抽屉），而抽屉的「实施」按钮走的是「手动退 plan +
  // 发实施指令」或 opencode 的 `planExitRequestId` 通道 —— 两条对 dsh 都不成立
  //（审批通过后引擎自行退 plan并续跑，无需另发实施指令；dsh 也无 planExitRequestId），
  // 会造出一个按下去不生效的按钮。
  // 代价是计划正文只在提问卡内以 `max-h-44` 的 `<pre>` 呈现，长计划需滚动查看；
  // 换掉一个假动作按钮，这个代价是划算的。
  const isPlanReview = q.intent?.kind === 'plan-review';
  const approveLabel = isPlanReview ? q.intent?.approve : undefined;
  const options: PermissionOptionView[] = q.options.map((o) => ({
    optionId: o.label,
    name: o.label,
    kind: isPlanReview && approveLabel && o.label !== approveLabel ? 'reject_once' : 'allow_once',
  }));
  // 计划评审卡不追加「跳过」：引擎只给了批准/继续规划两个答案，塞第三个会把
  // 「继续规划」的语义（把反馈带回模型）与「整批取消」混在一起。
  if (!isPlanReview) options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
  const detail = isPlanReview
    ? (q.detail ?? '')
    : [
        q.header ?? '',
        q.detail ?? '',
        ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`),
      ]
        .filter(Boolean)
        .join('\n');
  const turnId = host.getTurnId();
  const opened = host.questions.openStep(requestId, flow.uiId, flow, idx, {
    ...(q.header === undefined ? {} : { header: q.header }),
    ...(q.multiSelect === true ? { multi: true } : {}),
    options,
    turnId,
  });
  // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡、
  // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
  if (opened.status !== 'pending') return;
  host.applyIntent(
    decodeDshPermissionRequestFrame({
      turnId,
      requestId,
      isQuestion: true,
      multiSelect: q.multiSelect,
      allowFreeText: true,
      // 普通 requested / 服务端重放省略；只有合法「返回上一题」才带 true。
      ...(opened.reopened === true ? { reopen: true } : {}),
      title: isPlanReview ? L('计划评审', 'Plan review') : `${prefix}${q.question}`,
      body: detail || undefined,
      // 显式呈现位（勿与 planReview 合并：后者会触发 planDoc 正文卡合成，
      // 而 dsh 没有 planExitRequestId 通道，会造出假实施按钮 —— 见 types.ts 注释）。
      planReviewIntent: isPlanReview || undefined,
      options,
    }),
  );
  host.applyIntent(decodeDshSessionStatusFrame('awaiting'));
  host.pauseWatchdog();
}

/** 单问作答记账；跳过/取消 = 整批 cancel（不造假答案）；收齐整批应答。 */
export function answerDshQuestionStep(
  host: DshQuestionHost,
  step: QuestionFlowStep<DshQuestionFlow>,
  optionId?: string | string[],
  note?: string,
): void {
  const { flow, idx } = step;
  const requestId = `${flow.uiId}#${idx}`;
  // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），**同一 uiId** 重出
  // 前一题的卡；引擎侧不感知，flow 保持挂起等改答。首题收到回切按取消兜底。
  //
  // dsh 当前**不 emit canBack**（`surfaceQuestionStep` 不设该字段），故在售 UI
  // 渲染不出「上一题」按钮、本分支不可达；但 `rpcHandler` 对 `__back__` 是显式
  // 放行的（不走 optionId 白名单），手工构造 RPC 能把它送进来 —— 缺此分支会被
  // 当成字面答案记进 `selected: ['__back__']` 提交给引擎。四家引擎（claude/
  // codex/omp/kimi）同款兜底，此处对齐。
  const noteText = note?.trim();
  if (host.questions.isBack(optionId, noteText)) {
    const back = host.questions.handleBack(requestId, { emitResolved: true });
    if (back) {
      surfaceDshQuestionStep(host, back.flow, back.prevIdx);
      return;
    }
    optionId = undefined; // 首题回切 → 落下方取消支
  }
  const normalized = questionAnswerInputFrom(optionId, noteText, { skipOptionId: 'skip' });
  if (!noteText && (normalized.isExplicitSkip || normalized.selectedRaw.length === 0)) {
    // 取消整批（含未出卡步骤）：rejected 支应答。
    host.questions.finishFlow(flow.uiId, { settleOutcome: 'cancelled', emitResolved: false });
    void host.respondEvent(flow.eventId, questionCancelOutcome()).catch(() => undefined);
    host.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId));
    if (host.isTurnActive()) host.applyIntent(decodeDshSessionStatusFrame('running'));
    return;
  }
  host.questions.recordAnswer(
    requestId,
    noteText ? { selected: [], custom: noteText } : normalized.input,
    'answered',
    null,
  );
  host.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId, noteText));
  if (idx + 1 < flow.questions.length) {
    surfaceDshQuestionStep(host, flow, idx + 1);
    return;
  }
  host.questions.deleteFlow(flow.uiId);
  // 整批回包从 registry 账推导（唯一答案源；跳过/取消已在上面的分支结清）。
  const answers = flow.questions
    .map((q, i) => {
      const state = host.questions.getQuestion(`${flow.uiId}#${i}`);
      const answer = state?.answer;
      if (answer === undefined) return undefined;
      return {
        id: q.id,
        selected: [...answer.selected],
        ...(answer.custom === undefined ? {} : { custom: answer.custom }),
      };
    })
    .filter((a): a is { id: string; selected: string[]; custom?: string } => a !== undefined);
  void host
    .respondEvent(flow.eventId, questionOutcome(answers))
    .then((r) => {
      if (!r.ok) compatAudit.record('dsh', 'rejected-method', 'respond(question)', r.reason ?? 'unknown');
    })
    // 传输层抛错此前**完全不可见**（协议拒绝已留痕、链路失败没有）——
    // 厂商断连/进程更替时应答静默丢失，引擎永久停在等授权。
    .catch((err) =>
      compatAudit.record('dsh', 'rejected-method', 'respond(question)', err instanceof Error ? err.message : String(err)),
    );
  if (host.isTurnActive()) host.applyIntent(decodeDshSessionStatusFrame('running'));
}

/** 瀑布撤回（他端已答 / 回合取消）— 本端挂起的同单清账收卡。 */
export function cancelDshWaterfall(host: DshQuestionHost, eventId: string): void {
  if (host.pendingApprovals.delete(eventId)) {
    host.applyIntent(decodeDshPermissionResolvedFrame(eventId));
    if (host.pendingApprovals.size === 0 && host.questions.pendingCount() === 0) {
      host.resumeWatchdog();
    }
    if (host.isTurnActive()) host.applyIntent(decodeDshSessionStatusFrame('running'));
    return;
  }
  let finishedAny = false;
  for (const flow of [...host.questions.flowValues()]) {
    if (flow.eventId !== eventId) continue;
    finishedAny = true;
    host.questions.finishFlow(flow.uiId, {
      settleOutcome: 'cancelled',
      emitResolved: true,
      skipOptionId: null,
    });
  }
  if (finishedAny && host.pendingApprovals.size === 0 && host.questions.pendingCount() === 0) {
    host.resumeWatchdog();
  }
}

/** WS 断连/换代：旧 eventId 全废 —— 挂起卡清账（重连后服务端重投重建）。 */
export function resetDshPendingWaterfall(host: DshQuestionHost): void {
  for (const eventId of [...host.pendingApprovals]) {
    host.pendingApprovals.delete(eventId);
    host.applyIntent(decodeDshPermissionResolvedFrame(eventId));
  }
  for (const flow of [...host.questions.flowValues()]) {
    host.questions.finishFlow(flow.uiId, {
      settleOutcome: 'cancelled',
      emitResolved: true,
      skipOptionId: null,
    });
  }
  host.resumeWatchdog();
}
