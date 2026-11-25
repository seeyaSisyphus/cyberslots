/**
 * opencodeFormFlow — opencode v2 Form 提问流（逐问出卡、台账缺失兜底、reply/DELETE 提交）。
 *
 * 从 `OpencodeAdapter` 抽出的独立提问控制器：承载 v2 `Form.Info` 字段解析、
 * 逐问卡片激活（复用共享 `QuestionFlowController`，账本即 pipeline K6）、`__back__`/`skip`/
 * 自由文本/多选分流、在途互斥与回帧并发裁决（`form.replied`/`form.cancelled`）以及跨重启
 * 无台账兜底反查。
 */

import type { PermissionOptionView } from '@shared/types';
import { normalizeErrorRaw, normalizeErrorStatus } from '@shared/errorDetail';
import type { TurnLifecycleKernel } from '../ir';
import {
  type QuestionFlowController,
  questionAnswerInputFrom,
  questionResolvedEventFromState,
  type QuestionFlowStep,
  type QuestionState,
} from '../lifecycle/questionFlowController';
import { L } from '../../i18n';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { OC_V2_ROUTES, ocV2SessionRoute } from './opencodeProtocol';
import { errMsg, firstString, formErrorText, rawOf } from './opencodeFrames';
import { parseOpencodeFormFields, type OpencodeDecodedFormEvent, type OpencodeDecodedFormField } from './opencodeWireDecoder';

type Json = Record<string, unknown>;
/** 表单跳过项的保留 optionId（与 Codex/Omp 同值 `'skip'`；`reject_once` 为渲染层分流判据）。 */
export const FORM_SKIP_OPTION_ID = 'skip';

/** 子问题卡 requestId：`${formId}#${idx}`。 */
export function formStepId(formId: string, idx: number): string {
  return `${formId}#${idx}`;
}

/** 卡 requestId → 表单 id（`frm_x#0` → `frm_x`；无 `#` 原样返回）。 */
export function formIdOf(requestId: string): string {
  const i = requestId.indexOf('#');
  return i < 0 ? requestId : requestId.slice(0, i);
}

/** 卡 requestId → 子问题序号（解析不出按 0）。 */
export function formStepIndexOf(requestId: string): number {
  const i = requestId.indexOf('#');
  const n = i < 0 ? 0 : Number(requestId.slice(i + 1));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** v2 `Form.Info.fields[]` 的归一视图。 */
export interface FormFieldView {
  key: string;
  title?: string;
  description?: string;
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  required: boolean;
  custom?: boolean;
}

export function opencodeFieldAllowsFreeText(field: Pick<FormFieldView, 'custom'>): boolean {
  return field.custom !== false;
}

/** 一条 v2 Form 提问流（逐问出卡、收齐后一次性 reply）。 */
export interface PendingFormFlow {
  formId: string;
  sessionId: string;
  questions: FormFieldView[];
  submitting: boolean;
  engineSettled: boolean;
}

export interface QuestionRequestPayload {
  turnId: number;
  requestId: string;
  multiSelect?: boolean;
  canBack: boolean;
  allowFreeText?: boolean;
  /** 仅合法「返回上一题」置 true；普通 requested / 服务端重放省略。 */
  reopen?: boolean;
  title: string;
  body?: string;
  options: PermissionOptionView[];
}

export interface OpencodeFormFlowHost {
  getSessionId: () => string;
  getTurnId: () => number;
  isTurnRunning: () => boolean;
  isDisposed: () => boolean;
  isUnattended: () => boolean;
  questions: QuestionFlowController<PendingFormFlow>;
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus'>;
  emitQuestionRequest: (req: QuestionRequestPayload) => void;
  pauseWatchdog: () => void;
  resumeWatchdog: () => void;
  api: (path: string, init?: { method?: string; body?: string }) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

export class OpencodeFormFlow {
  constructor(private readonly host: OpencodeFormFlowHost) {}

  /** 提问表单 SSE 事件（父/子会话共用；子会话需显式传归属 `sessionId`）。 */
  handleDecodedSse(sessionId: string, event: OpencodeDecodedFormEvent): void {
    const parentSid = this.host.getSessionId();
    const explicitSid = sessionId === parentSid ? undefined : sessionId;
    switch (event.kind) {
      case 'form.created': {
        const id = event.formId;
        if (!id) return;
        if (this.host.isUnattended()) {
          void this.deleteForm(
            id,
            L('无人值守会话自动跳过提问', 'Unattended session skipped the question'),
            true,
            explicitSid,
          );
          return;
        }
        const flow = this.adoptDecodedForm(id, event.questions, explicitSid, event.rawForAudit);
        if (!flow) return;
        this.host.questions.beginFlow(id, flow);
        this.surfaceFormStep(flow, 0);
        return;
      }
      case 'form.replied': {
        const id = event.formId;
        const flow = id ? this.host.questions.getFlow(id) : undefined;
        if (!flow) {
          if (id) this.settleStepsOfForm(id);
          return;
        }
        flow.engineSettled = true;
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow, event.answer);
        return;
      }
      case 'form.cancelled': {
        const id = event.formId;
        if (!id) return;
        const flow = this.host.questions.getFlow(id);
        if (!flow) {
          this.settleStepsOfForm(id);
          return;
        }
        flow.engineSettled = true;
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow);
        return;
      }
    }
  }

  /** 由已解码的字段构造提问流（不登记、不出卡）。 */
  adoptDecodedForm(
    formId: string,
    questions: OpencodeDecodedFormField[],
    sessionId: string = this.host.getSessionId(),
    rawForAudit?: unknown,
  ): PendingFormFlow | undefined {
    if (!questions.length) {
      compatAudit.record('opencode', 'parse-error', 'form:fields-missing', rawForAudit);
      log.warn('engine.opencode', 'form.created without usable fields — ignored', {
        sessionId: this.host.getSessionId(),
        formId,
      });
      return undefined;
    }
    return { formId, sessionId, questions, submitting: false, engineSettled: false };
  }
  /** 由服务端 `Form.Info` 解析出提问流（`/api/form/:id` HTTP 回查兜底用）。 */
  adoptForm(
    formId: string,
    form: Json,
    sessionId: string = this.host.getSessionId(),
  ): PendingFormFlow | undefined {
    return this.adoptDecodedForm(formId, parseOpencodeFormFields(form.fields), sessionId, form);
  }
  /** 逐问出卡：登记进 `QuestionFlowController` 并发出 ask_user 卡，暂停看门狗。 */
  surfaceFormStep(flow: PendingFormFlow, idx: number): void {
    const q = flow.questions[idx];
    if (!q) return;
    const openedStep = this.openFormStep(flow, idx);
    if (!openedStep) return;
    const { requestId, options, opened } = openedStep;
    // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡，
    // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
    if (opened.status !== 'pending') return;
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const header = q.title && q.title !== q.description ? q.title : '';
    const detail = [header, ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.host.emitQuestionRequest({
      turnId: this.host.getTurnId(),
      requestId,
      multiSelect: q.multiSelect || undefined,
      canBack: idx > 0,
      allowFreeText: opencodeFieldAllowsFreeText(q),
      // 普通 requested / 服务端重放省略；只有合法「返回上一题」才带 true。
      ...(opened.reopened === true ? { reopen: true } : {}),
      title: `${prefix}${q.description ?? q.title ?? q.key}`,
      body: detail || undefined,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseWatchdog();
  }

  /** 单问作答：处理 `__back__` / 取消 / 自由文本 / skip / 单多选，收齐后一次性提交。 */
  answerStep(step: QuestionFlowStep<PendingFormFlow>, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = formStepId(flow.formId, idx);
    const noteText = note?.trim();
    if (flow.submitting) {
      log.debug('engine.opencode', 'form step answer ignored (submit in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
        requestId,
      });
      return;
    }
    if (this.host.questions.isBack(optionId, note)) {
      const back = this.host.questions.handleBack(requestId);
      if (back !== undefined) {
        this.surfaceFormStep(flow, back.prevIdx);
        return;
      }
      optionId = undefined;
    }
    const q = flow.questions[idx];
    if (!q) {
      this.host.questions.dropStep(requestId);
      return;
    }
    if (!noteText && optionId === undefined) {
      void this.cancelFormFlow(flow, requestId, L('用户关闭了提问，未作答', 'User dismissed the question without answering'));
      return;
    }
    if (noteText && !opencodeFieldAllowsFreeText(q)) {
      compatAudit.record('opencode', 'protocol-mismatch', 'form-note-rejected', {
        formId: flow.formId,
        requestId,
        key: q.key,
      });
      throw new AskFreeTextUnsupportedError();
    }
    if (noteText) {
      this.host.questions.answerPending(requestId, { selected: [], custom: noteText });
    } else if (optionId === FORM_SKIP_OPTION_ID) {
      this.host.questions.answerPending(requestId, { selected: [] });
    } else {
      const normalized = questionAnswerInputFrom(optionId, note, { skipOptionId: FORM_SKIP_OPTION_ID });
      this.host.questions.answerPending(requestId, normalized.input);
    }
    if (idx + 1 < flow.questions.length) {
      this.host.questions.settle(requestId, 'answered');
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId, note: noteText });
      this.surfaceFormStep(flow, idx + 1);
      return;
    }
    void this.submitForm(flow, { requestId, optionId, note: noteText });
  }

  /** 台账无此表单卡时的兜底（会话恢复/重启后持久化卡片）：反查归属会话 + 拉详情再作答或取消。 */
  async answerWithoutLedger(requestId: string, optionId?: string | string[], note?: string): Promise<void> {
    const formId = formIdOf(requestId);
    const idx = formStepIndexOf(requestId);
    const sessionId =
      this.host.questions.getFlow(formId)?.sessionId ?? (await this.resolveFormSession(formId)) ?? this.host.getSessionId();
    const noteText = note?.trim();
    if (!noteText && optionId === undefined) {
      const settled = await this.deleteForm(
        formId,
        L('用户关闭了提问，未作答', 'User dismissed the question without answering'),
        false,
        sessionId,
      );
      if (!settled) return;
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
      this.emitFormSettled();
      return;
    }
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(ocV2SessionRoute(sessionId, `form/${encodeURIComponent(formId)}`));
    } catch (err) {
      this.reportFormFailure('GET', formId, { message: errMsg(err) });
      return;
    }
    if (!res.ok) {
      this.reportFormFailure('GET', formId, { status: res.status, raw: rawOf(res), message: formErrorText(res) });
      return;
    }
    const form = ((res.json as Json | undefined)?.data ?? res.json) as Json | undefined;
    if (!form || typeof form !== 'object') {
      this.reportFormFailure('GET', formId, {
        status: res.status,
        message: L('表单详情形状不可识别', 'Unrecognized form payload'),
      });
      return;
    }
    if (String(((form.state ?? {}) as Json).status ?? '') !== 'pending') {
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
      this.emitFormSettled();
      return;
    }
    const flow = this.host.questions.getFlow(formId) ?? this.adoptForm(formId, form, sessionId);
    if (!flow) return;
    if (!this.host.questions.hasFlow(formId)) this.host.questions.beginFlow(formId, flow);
    if (!flow.questions[idx]) {
      this.reportFormFailure('answer', formId, {
        message: L(`表单没有第 ${idx + 1} 问`, `Form has no question #${idx + 1}`),
      });
      return;
    }
    const openedStep = this.openFormStep(flow, idx);
    if (!openedStep || openedStep.opened.status !== 'pending') return;
    const step = this.host.questions.getStep(requestId);
    if (!step) return;
    this.answerStep(step, optionId, note);
  }

  /** 裸取消：`DELETE …/form/{id}?message=…`。返回服务端是否已结算（2xx 或 409）。 */
  async deleteForm(
    formId: string,
    message: string,
    quiet = false,
    sessionId: string = this.host.getSessionId(),
  ): Promise<boolean> {
    const route = ocV2SessionRoute(sessionId, `form/${encodeURIComponent(formId)}`);
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(`${route}?message=${encodeURIComponent(message)}`, { method: 'DELETE' });
    } catch (err) {
      this.reportFormFailure('DELETE', formId, { message: errMsg(err) }, quiet);
      return false;
    }
    if (res.ok || res.status === 409) return true;
    this.reportFormFailure('DELETE', formId, { status: res.status, raw: rawOf(res), message: formErrorText(res) }, quiet);
    return false;
  }

  private openFormStep(
    flow: PendingFormFlow,
    idx: number,
  ): { requestId: string; options: PermissionOptionView[]; opened: QuestionState } | undefined {
    const q = flow.questions[idx];
    if (!q) return undefined;
    const requestId = formStepId(flow.formId, idx);
    const options: PermissionOptionView[] = q.options.map((o) => ({
      optionId: o.value,
      name: o.label,
      kind: 'allow_once',
    }));
    options.push({ optionId: FORM_SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
    const opened = this.host.questions.openStep(requestId, flow.formId, flow, idx, {
      options,
      multi: q.multiSelect,
      turnId: this.host.getTurnId(),
    });
    return { requestId, options, opened };
  }

  private buildFormAnswer(flow: PendingFormFlow): Record<string, string | string[]> {
    const answer: Record<string, string | string[]> = {};
    flow.questions.forEach((q, idx) => {
      const picked = this.host.questions.getQuestion(formStepId(flow.formId, idx))?.answer;
      if (picked === undefined) return;
      if (picked.custom !== undefined) {
        answer[q.key] = q.multiSelect ? [picked.custom] : picked.custom;
        return;
      }
      if (picked.selected.length === 0) return;
      answer[q.key] = q.multiSelect ? [...picked.selected] : picked.selected[0]!;
    });
    return answer;
  }

  private async submitForm(
    flow: PendingFormFlow,
    settled: { requestId: string; optionId?: string | string[]; note?: string },
  ): Promise<void> {
    if (flow.submitting) {
      log.debug('engine.opencode', 'form submit ignored (another request in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
      });
      return;
    }
    const answer = this.buildFormAnswer(flow);
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    if (Object.keys(answer).length === 0 && flow.questions.some((q) => q.required)) {
      log.info('engine.opencode', 'form skip degraded to cancel (required fields present)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
        required: flow.questions.filter((q) => q.required).map((q) => q.key),
      });
      await this.cancelFormFlow(flow, settled.requestId, L('用户跳过了这次提问', 'User skipped the question'));
      return;
    }
    flow.submitting = true;
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(ocV2SessionRoute(flow.sessionId, `form/${encodeURIComponent(flow.formId)}/reply`), {
        method: 'POST',
        body: JSON.stringify({ answer }),
      });
    } catch (err) {
      flow.submitting = false;
      if (flow.engineSettled) {
        this.settleFlowLocally(flow, settled);
        this.emitFormSettled();
      } else {
        this.reportFormFailure('POST reply', flow.formId, { message: errMsg(err) });
        this.host.pauseWatchdog();
      }
      return;
    }
    if (res.ok || res.status === 409) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    flow.submitting = false;
    this.reportFormFailure('POST reply', flow.formId, {
      status: res.status,
      raw: rawOf(res),
      message: formErrorText(res),
    });
    this.host.pauseWatchdog();
  }

  private async cancelFormFlow(flow: PendingFormFlow, requestId: string | undefined, message: string): Promise<void> {
    if (flow.submitting) {
      log.debug('engine.opencode', 'form cancel ignored (another request in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
      });
      return;
    }
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
      this.emitFormSettled();
      return;
    }
    flow.submitting = true;
    const settled = await this.deleteForm(flow.formId, message, false, flow.sessionId);
    if (!settled && !flow.engineSettled) {
      flow.submitting = false;
      this.host.pauseWatchdog();
      return;
    }
    this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
    this.emitFormSettled();
  }

  private settleFlowLocally(
    flow: PendingFormFlow,
    settled?: { requestId: string; optionId?: string | string[]; note?: string },
  ): void {
    const steps = this.host.questions.getStepIdsForFlow(flow.formId);
    for (const id of steps) {
      this.host.questions.settle(id, settled?.requestId === id ? 'answered' : 'cancelled');
    }
    if (this.host.questions.getFlow(flow.formId) === flow) this.host.questions.finishFlow(flow.formId);
    for (const id of steps) {
      this.host.kernel.applyIntent(
        settled?.requestId === id
          ? { kind: 'permission.resolved', requestId: id, optionId: settled.optionId, note: settled.note }
          : { kind: 'permission.resolved', requestId: id },
      );
    }
  }

  private settleFlowFromEngine(flow: PendingFormFlow, answer?: Json): void {
    const steps = this.host.questions
      .getStepIdsForFlow(flow.formId)
      .map((id) => [id, this.host.questions.getStep(id)] as const)
      .filter((entry): entry is readonly [string, QuestionFlowStep<PendingFormFlow>] => entry[1] !== undefined);
    if (this.host.questions.getFlow(flow.formId) === flow) this.host.questions.finishFlow(flow.formId);
    for (const [id, s] of steps) {
      const v = answer?.[flow.questions[s.idx]?.key ?? ''];
      const optionId =
        typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
      if (optionId) this.host.questions.answerPending(id, { selected: Array.isArray(optionId) ? optionId : [optionId] });
      this.host.questions.settle(id, optionId ? 'answered' : 'cancelled');
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId: id, optionId });
    }
    this.emitFormSettled();
  }

  private settleStepsOfForm(formId: string): void {
    this.host.questions.settleOpen('cancel', {
      filter: (state) => formIdOf(state.requestId) === formId,
      emitResolved: (state) => this.host.kernel.applyIntent(questionResolvedEventFromState(state)),
      clearFlows: false,
    });
  }

  private emitFormSettled(): void {
    if (this.host.questions.pendingCount() === 0) this.host.resumeWatchdog();
    if (this.host.isTurnRunning()) this.host.kernel.setStatus('running');
    else if (!this.host.isDisposed()) this.host.kernel.setStatus('idle');
  }

  private async resolveFormSession(formId: string): Promise<string | undefined> {
    try {
      const res = await this.host.api(OC_V2_ROUTES.forms);
      if (!res.ok) return undefined;
      const j =
        typeof res.json === 'object' && res.json !== null && !Array.isArray(res.json) ? (res.json as Json) : undefined;
      const list: unknown = j?.data ?? res.json;
      if (!Array.isArray(list)) return undefined;
      const hit = list.find(
        (f): f is Json => typeof f === 'object' && f !== null && !Array.isArray(f) && String((f as Json).id ?? '') === formId,
      );
      const sid = firstString(hit?.sessionID);
      return sid && sid !== 'global' ? sid : undefined;
    } catch {
      return undefined;
    }
  }

  private reportFormFailure(
    action: string,
    formId: string,
    detail: { status?: number; raw?: string; message: string },
    quiet = false,
  ): void {
    compatAudit.record('opencode', 'rejected-method', `${action} form/${formId}`, detail.raw ?? detail.message);
    log.warn('engine.opencode', 'form channel failed', {
      sessionId: this.host.getSessionId(),
      action,
      formId,
      status: detail.status,
      message: detail.message,
    });
    if (quiet) return;
    const raw = normalizeErrorRaw(detail.raw);
    const status = normalizeErrorStatus(detail.status);
    this.host.kernel.applyIntent({
      kind: 'error',
      turnId: this.host.getTurnId(),
      source: 'engine',
      code: 'form-channel-failed',
      message: L(`提问作答未能送达引擎：${detail.message}`, `Form answer was not delivered: ${detail.message}`),
      ...(status !== undefined ? { status } : {}),
      ...(raw ? { raw } : {}),
    });
  }
}
