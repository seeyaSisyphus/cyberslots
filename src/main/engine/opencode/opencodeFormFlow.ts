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
import type { PermissionAnswerOutcome } from '../EngineAdapter';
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
import { parseSafeHttpUrl } from './dialect/wireParse';
import { parseOpencodeFormInfo, type OpencodeFormFieldCondition, type OpencodeFormFieldType } from './dialectInbound';
import type { OpencodeDecodedFormEvent, OpencodeDecodedFormField } from './opencodeWireDecoder';

type Json = Record<string, unknown>;
type FormAnswerValue = string | string[] | boolean | number;
/** 表单跳过项的保留 optionId（与 Codex/Omp 同值 `'skip'`；`reject_once` 为渲染层分流判据）。 */
export const FORM_SKIP_OPTION_ID = 'skip';
/** 外部链接授权确认项 optionId（reply 时折算为 `answer[key] = true`）。 */
export const FORM_EXTERNAL_CONFIRM_OPTION_ID = '__external_ack__';

/** 仅保留 http/https 外部链接，拦截 javascript:/data:/file: 等非网页协议（复用 wireParse 单一实现）。 */
export function safeExternalHttpUrl(raw?: string): string | undefined {
  return parseSafeHttpUrl(raw);
}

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
  fieldType?: OpencodeFormFieldType;
  url?: string;
  title?: string;
  description?: string;
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  required: boolean;
  custom?: boolean;
  hidden?: boolean;
  defaultValue?: FormAnswerValue;
  when?: OpencodeFormFieldCondition[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export function opencodeFieldAllowsFreeText(
  field: Pick<FormFieldView, 'custom'> & Partial<Pick<FormFieldView, 'fieldType' | 'options'>>,
): boolean {
  if (field.fieldType === 'external' || field.fieldType === 'boolean') return false;
  if (field.fieldType === 'number' || field.fieldType === 'integer') return true;
  if (field.fieldType === 'multiselect') return field.custom === true;
  if (field.fieldType === 'string') {
    return (field.options?.length ?? 0) > 0 ? field.custom === true : true;
  }
  return field.custom !== false;
}

function isWhenMatched(when: OpencodeFormFieldCondition, value: FormAnswerValue | undefined): boolean {
  if (value === undefined) return false;
  const hit = Array.isArray(value) ? value.some((item) => item === when.value) : value === when.value;
  return when.op === 'eq' ? hit : !hit;
}

function isFormFieldActive(field: FormFieldView, answer: Readonly<Record<string, FormAnswerValue>>): boolean {
  if (!field.when || field.when.length === 0) return true;
  return field.when.every((w) => isWhenMatched(w, answer[w.key]));
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateFormFieldInput(
  q: FormFieldView,
  optionId?: string | string[],
  noteText?: string,
): string | undefined {
  if (q.fieldType === 'number' || q.fieldType === 'integer') {
    const raw = noteText ?? (typeof optionId === 'string' ? optionId : optionId?.[0]);
    const trimmed = raw?.trim() ?? '';
    if (!trimmed) {
      return L(`字段「${q.key}」需要有效数字`, `Expected a number for "${q.key}"`);
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      return L(`字段「${q.key}」请输入有效数字`, `Expected a number for "${q.key}"`);
    }
    if (q.fieldType === 'integer' && !Number.isInteger(n)) {
      return L(`字段「${q.key}」请输入整数`, `Expected an integer for "${q.key}"`);
    }
    if (q.minimum !== undefined && n < q.minimum) {
      return L(`字段「${q.key}」不能小于 ${q.minimum}`, `"${q.key}" must be at least ${q.minimum}`);
    }
    if (q.maximum !== undefined && n > q.maximum) {
      return L(`字段「${q.key}」不能大于 ${q.maximum}`, `"${q.key}" must be at most ${q.maximum}`);
    }
    return undefined;
  }
  if (q.fieldType === 'multiselect') {
    const vals = noteText
      ? [noteText]
      : Array.isArray(optionId)
        ? optionId
        : optionId !== undefined
          ? [optionId]
          : [];
    if (q.required && vals.length === 0) {
      return L(`字段「${q.key}」至少选择一项`, `Please select at least one option for "${q.key}"`);
    }
    if (q.minItems !== undefined && vals.length < q.minItems) {
      return L(`字段「${q.key}」至少选择 ${q.minItems} 项`, `Select at least ${q.minItems} items for "${q.key}"`);
    }
    if (q.maxItems !== undefined && vals.length > q.maxItems) {
      return L(`字段「${q.key}」最多选择 ${q.maxItems} 项`, `Select at most ${q.maxItems} items for "${q.key}"`);
    }
    if (q.custom !== true && vals.some((v) => !q.options.some((o) => o.value === v))) {
      return L(`字段「${q.key}」包含无效选项`, `Invalid option selected for "${q.key}"`);
    }
    return undefined;
  }
  if (q.fieldType === 'string') {
    const v = noteText ?? (typeof optionId === 'string' ? optionId : optionId?.[0]);
    if (v === undefined) return undefined;
    if (q.required && v.length === 0) {
      return L(`字段「${q.key}」不能为空`, `"${q.key}" cannot be empty`);
    }
    if (q.minLength !== undefined && v.length < q.minLength) {
      return L(`字段「${q.key}」至少需要 ${q.minLength} 个字符`, `"${q.key}" must be at least ${q.minLength} characters`);
    }
    if (q.maxLength !== undefined && v.length > q.maxLength) {
      return L(`字段「${q.key}」不能超过 ${q.maxLength} 个字符`, `"${q.key}" must be at most ${q.maxLength} characters`);
    }
    if (q.pattern !== undefined) {
      try {
        if (!new RegExp(q.pattern).test(v)) {
          return L(`字段「${q.key}」格式不匹配`, `"${q.key}" does not match the required pattern`);
        }
      } catch {
        return L(`字段「${q.key}」正则校验失败`, `"${q.key}" has an invalid pattern`);
      }
    }
    if (q.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
      return L(`字段「${q.key}」需要有效邮箱地址`, `Expected an email address for "${q.key}"`);
    }
    if (q.format === 'uri' && !URL.canParse(v)) {
      return L(`字段「${q.key}」需要有效 URI`, `Expected a valid URI for "${q.key}"`);
    }
    if (q.format === 'date' && !isIsoDate(v)) {
      return L(`字段「${q.key}」需要 YYYY-MM-DD 日期`, `Expected a YYYY-MM-DD date for "${q.key}"`);
    }
    if (q.format === 'date-time' && Number.isNaN(new Date(v).getTime())) {
      return L(`字段「${q.key}」需要有效日期时间`, `Expected a valid date-time for "${q.key}"`);
    }
    if (q.options.length > 0 && q.custom !== true && !q.options.some((o) => o.value === v)) {
      return L(`字段「${q.key}」选项无效`, `Invalid option for "${q.key}"`);
    }
  }
  return undefined;
}

/** 一条 v2 Form 提问流（逐问出卡、收齐后一次性 reply）。 */
export interface PendingFormFlow {
  formId: string;
  sessionId: string;
  formTitle?: string;
  formMessage?: string;
  allFields: FormFieldView[];
  questions: FormFieldView[];
  prevShownIdx: Map<number, number>;
  firstVisibleStepIdx?: number;
  submitting: boolean;
  engineSettled: boolean;
}

export interface QuestionRequestPayload {
  turnId: number;
  requestId: string;
  multiSelect?: boolean;
  canBack: boolean;
  allowFreeText?: boolean;
  prefill?: string;
  defaultSelected?: string[];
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
        const flow = this.adoptDecodedForm(id, event.questions, explicitSid, event.rawForAudit, {
          formTitle: event.formTitle,
          formMessage: event.formMessage,
        });
        if (!flow) return;
        this.host.questions.beginFlow(id, flow);
        const firstIdx = this.findNextActiveVisibleIdx(flow, 0);
        if (firstIdx !== undefined) this.surfaceFormStep(flow, firstIdx);
        else void this.submitForm(flow, { requestId: '' });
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
    meta?: { formTitle?: string; formMessage?: string },
  ): PendingFormFlow | undefined {
    if (!questions.length) {
      compatAudit.record('opencode', 'parse-error', 'form:fields-missing', rawForAudit);
      log.warn('engine.opencode', 'form.created without usable fields — ignored', {
        sessionId: this.host.getSessionId(),
        formId,
      });
      return undefined;
    }
    const visibleQuestions = questions.filter((q) => !q.hidden);
    return {
      formId,
      sessionId,
      ...(meta?.formTitle ? { formTitle: meta.formTitle } : {}),
      ...(meta?.formMessage ? { formMessage: meta.formMessage } : {}),
      allFields: questions,
      questions: visibleQuestions,
      prevShownIdx: new Map(),
      submitting: false,
      engineSettled: false,
    };
  }
  /** 由服务端 `Form.Info` 解析出提问流（`/api/form/:id` HTTP 回查兜底用）。 */
  adoptForm(
    formId: string,
    form: Json,
    sessionId: string = this.host.getSessionId(),
  ): PendingFormFlow | undefined {
    const info = parseOpencodeFormInfo(form);
    return this.adoptDecodedForm(formId, info.questions, sessionId, form, {
      formTitle: info.formTitle,
      formMessage: info.formMessage,
    });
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
    if (flow.firstVisibleStepIdx === undefined) flow.firstVisibleStepIdx = idx;
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const header = q.title && q.title !== q.description ? q.title : '';
    const safeUrl = q.fieldType === 'external' ? safeExternalHttpUrl(q.url) : undefined;
    if (q.fieldType === 'external' && q.url && !safeUrl) {
      let scheme = 'invalid';
      try {
        scheme = new URL(q.url.trim()).protocol;
      } catch {
        /* malformed URL */
      }
      log.warn('engine.opencode', 'external form URL rejected (unsafe scheme)', {
        formId: flow.formId,
        key: q.key,
        scheme,
      });
    }
    const formMsg =
      idx === flow.firstVisibleStepIdx && flow.formMessage && flow.formMessage !== q.description
        ? flow.formMessage
        : '';
    const detail = [
      formMsg,
      header,
      safeUrl,
      ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`),
    ]
      .filter(Boolean)
      .join('\n');
    const allowFreeText = opencodeFieldAllowsFreeText(q);
    const optionValues = new Set(q.options.map((o) => o.value));
    let defaultSelected: string[] | undefined;
    let prefill: string | undefined;
    if (q.fieldType === 'boolean') {
      if (typeof q.defaultValue === 'boolean') defaultSelected = [String(q.defaultValue)];
    } else if (q.fieldType === 'multiselect') {
      if (Array.isArray(q.defaultValue)) {
        const matched = [...new Set(q.defaultValue.filter((v): v is string => typeof v === 'string' && optionValues.has(v)))];
        if (matched.length > 0) defaultSelected = matched;
        if (allowFreeText) {
          const customDefault = q.defaultValue.find((v): v is string => typeof v === 'string' && !optionValues.has(v));
          if (customDefault !== undefined) prefill = customDefault;
        }
      }
    } else if (typeof q.defaultValue === 'string') {
      if (optionValues.has(q.defaultValue)) {
        defaultSelected = [q.defaultValue];
      } else if (allowFreeText) {
        prefill = q.defaultValue;
      }
    } else if (typeof q.defaultValue === 'number' && allowFreeText) {
      prefill = String(q.defaultValue);
    }
    this.host.emitQuestionRequest({
      turnId: this.host.getTurnId(),
      requestId,
      multiSelect: q.multiSelect || undefined,
      canBack: flow.prevShownIdx.has(idx),
      allowFreeText,
      ...(prefill !== undefined ? { prefill } : {}),
      ...(defaultSelected ? { defaultSelected } : {}),
      // 普通 requested / 服务端重放省略；只有合法「返回上一题」才带 true。
      ...(opened.reopened === true ? { reopen: true } : {}),
      title: `${prefix}${q.description ?? q.title ?? flow.formTitle ?? q.key}`,
      body: detail || undefined,
      options,
    });
    this.host.kernel.setStatus('awaiting');
    this.host.pauseWatchdog();
  }

  /** 单问作答：处理 `__back__` / 取消 / 自由文本 / skip / 单多选，收齐后一次性提交。 */
  answerStep(
    step: QuestionFlowStep<PendingFormFlow>,
    optionId?: string | string[],
    note?: string,
  ): boolean | PermissionAnswerOutcome | Promise<PermissionAnswerOutcome> {
    const { flow, idx } = step;
    const requestId = formStepId(flow.formId, idx);
    const noteText = note?.trim();
    if (flow.submitting) {
      log.debug('engine.opencode', 'form step answer ignored (submit in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
        requestId,
      });
      return { ok: false, ignored: true };
    }
    if (this.host.questions.isBack(optionId, note)) {
      const prevIdx = flow.prevShownIdx.get(idx);
      const back =
        prevIdx !== undefined ? this.host.questions.handleBack(requestId, { targetIdx: prevIdx }) : undefined;
      if (back !== undefined) {
        this.surfaceFormStep(flow, back.prevIdx);
        return true;
      }
      optionId = undefined;
    }
    const q = flow.questions[idx];
    if (!q) {
      this.host.questions.dropStep(requestId);
      return false;
    }
    if (!noteText && optionId === undefined) {
      return this.cancelFormFlow(
        flow,
        requestId,
        L('用户关闭了提问，未作答', 'User dismissed the question without answering'),
      );
    }
    if (q.fieldType === 'external' && optionId === FORM_SKIP_OPTION_ID) {
      return this.cancelFormFlow(flow, requestId, L('用户取消了外部授权', 'User cancelled external authorization'));
    }
    if (noteText && !opencodeFieldAllowsFreeText(q)) {
      compatAudit.record('opencode', 'protocol-mismatch', 'form-note-rejected', {
        formId: flow.formId,
        requestId,
        key: q.key,
      });
      throw new AskFreeTextUnsupportedError();
    }
    if (optionId !== FORM_SKIP_OPTION_ID) {
      const validationErr = validateFormFieldInput(q, optionId, noteText);
      if (validationErr) throw new Error(validationErr);
    }
    if (noteText) {
      this.host.questions.answerPending(requestId, { selected: [], custom: noteText });
    } else if (optionId === FORM_SKIP_OPTION_ID) {
      this.host.questions.answerPending(requestId, { selected: [] });
    } else {
      const normalized = questionAnswerInputFrom(optionId, note, { skipOptionId: FORM_SKIP_OPTION_ID });
      this.host.questions.answerPending(requestId, normalized.input);
    }
    for (const k of [...flow.prevShownIdx.keys()]) {
      if (k > idx) flow.prevShownIdx.delete(k);
    }
    const nextIdx = this.findNextActiveVisibleIdx(flow, idx + 1);
    if (nextIdx !== undefined) {
      flow.prevShownIdx.set(nextIdx, idx);
      this.host.questions.settle(requestId, 'answered');
      this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId, note: noteText });
      this.surfaceFormStep(flow, nextIdx);
      return true;
    }
    return this.submitForm(flow, { requestId, optionId, note: noteText });
  }

  /** 台账无此表单卡时的兜底（会话恢复/重启后持久化卡片）：反查归属会话 + 拉详情再作答或取消。 */
  async answerWithoutLedger(
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): Promise<PermissionAnswerOutcome> {
    try {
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
        if (!settled) {
          this.host.pauseWatchdog();
          return { ok: false, error: new Error(L('关闭提问未能送达引擎', 'Failed to dismiss form on engine')) };
        }
        this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
        this.emitFormSettled();
        return { ok: true };
      }
      let res: { ok: boolean; status: number; json: unknown };
      try {
        res = await this.host.api(ocV2SessionRoute(sessionId, `form/${encodeURIComponent(formId)}`));
      } catch (err) {
        const message = errMsg(err);
        this.reportFormFailure('GET', formId, { message });
        this.host.pauseWatchdog();
        return { ok: false, error: err instanceof Error ? err : new Error(message) };
      }
      if (!res.ok) {
        const message = formErrorText(res);
        this.reportFormFailure('GET', formId, { status: res.status, raw: rawOf(res), message });
        this.host.pauseWatchdog();
        return { ok: false, error: new Error(message) };
      }
      const form = ((res.json as Json | undefined)?.data ?? res.json) as Json | undefined;
      if (!form || typeof form !== 'object') {
        const message = L('表单详情形状不可识别', 'Unrecognized form payload');
        this.reportFormFailure('GET', formId, { status: res.status, message });
        this.host.pauseWatchdog();
        return { ok: false, error: new Error(message) };
      }
      if (String(((form.state ?? {}) as Json).status ?? '') !== 'pending') {
        this.host.kernel.applyIntent({ kind: 'permission.resolved', requestId });
        this.emitFormSettled();
        return { ok: true };
      }
      const flow = this.host.questions.getFlow(formId) ?? this.adoptForm(formId, form, sessionId);
      if (!flow) {
        this.host.pauseWatchdog();
        return { ok: false, error: new Error(L('表单缺少可用字段', 'Form payload has no usable fields')) };
      }
      if (!this.host.questions.hasFlow(formId)) this.host.questions.beginFlow(formId, flow);
      if (!flow.questions[idx]) {
        const message = L(`表单没有第 ${idx + 1} 问`, `Form has no question #${idx + 1}`);
        this.reportFormFailure('answer', formId, { message });
        this.host.pauseWatchdog();
        return { ok: false, error: new Error(message) };
      }
      const openedStep = this.openFormStep(flow, idx);
      if (!openedStep || openedStep.opened.status !== 'pending') return { ok: false, ignored: true };
      const step = this.host.questions.getStep(requestId);
      if (!step) return { ok: false, ignored: true };
      const outcome = await this.answerStep(step, optionId, note);
      if (typeof outcome === 'boolean') {
        return outcome ? { ok: true } : { ok: false, ignored: true };
      }
      if (!outcome.ok && !outcome.ignored) this.host.pauseWatchdog();
      return outcome;
    } catch (err) {
      // 同步校验（如 AskFreeTextUnsupportedError / 非法数字）拒收时卡片仍在等待用户修正，
      // 必须恢复看门狗挂起并返回失败回执，绝不产生未捕获 rejection。
      this.host.pauseWatchdog();
      return { ok: false, error: err };
    }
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
    const options: PermissionOptionView[] =
      q.fieldType === 'external'
        ? [
            { optionId: FORM_EXTERNAL_CONFIRM_OPTION_ID, name: L('我已完成授权，继续', 'Done — continue'), kind: 'allow_once' },
            { optionId: FORM_SKIP_OPTION_ID, name: L('取消', 'Cancel'), kind: 'reject_once' },
          ]
        : [
            ...q.options.map((o) => ({
              optionId: o.value,
              name: o.label,
              kind: 'allow_once' as const,
            })),
            { optionId: FORM_SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' as const },
          ];
    const opened = this.host.questions.openStep(requestId, flow.formId, flow, idx, {
      options,
      multi: q.multiSelect,
      turnId: this.host.getTurnId(),
    });
    return { requestId, options, opened };
  }

  private findNextActiveVisibleIdx(flow: PendingFormFlow, minVisibleIdx: number): number | undefined {
    const answer: Record<string, FormAnswerValue> = {};
    let visIdx = -1;
    for (const f of flow.allFields) {
      if (!f.hidden) visIdx += 1;
      if (!isFormFieldActive(f, answer)) continue;
      if (!f.hidden && visIdx >= minVisibleIdx) return visIdx;
      if (f.hidden) {
        if (f.defaultValue !== undefined) answer[f.key] = f.defaultValue;
        continue;
      }
      this.applyPickedAnswer(flow, f, visIdx, answer);
    }
    return undefined;
  }

  private applyPickedAnswer(
    flow: PendingFormFlow,
    q: FormFieldView,
    visIdx: number,
    answer: Record<string, FormAnswerValue>,
  ): void {
    const picked = this.host.questions.getQuestion(formStepId(flow.formId, visIdx))?.answer;
    if (picked === undefined) return;
    if (q.fieldType === 'external') {
      if (picked.selected.includes(FORM_EXTERNAL_CONFIRM_OPTION_ID)) answer[q.key] = true;
      return;
    }
    if (q.fieldType === 'boolean') {
      const chosen = picked.selected[0];
      if (chosen === 'true') answer[q.key] = true;
      else if (chosen === 'false') answer[q.key] = false;
      return;
    }
    if (q.fieldType === 'number' || q.fieldType === 'integer') {
      const raw = picked.custom ?? picked.selected[0];
      if (raw === undefined) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const n = Number(trimmed);
      if (Number.isFinite(n) && (q.fieldType !== 'integer' || Number.isInteger(n))) answer[q.key] = n;
      return;
    }
    if (picked.custom !== undefined) {
      answer[q.key] = q.multiSelect ? [picked.custom] : picked.custom;
      return;
    }
    if (picked.selected.length === 0) return;
    answer[q.key] = q.multiSelect ? [...picked.selected] : picked.selected[0]!;
  }

  private buildFormAnswer(flow: PendingFormFlow): Record<string, FormAnswerValue> {
    const answer: Record<string, FormAnswerValue> = {};
    let visIdx = -1;
    for (const f of flow.allFields) {
      if (!f.hidden) visIdx += 1;
      if (!isFormFieldActive(f, answer)) continue;
      if (f.hidden) {
        if (f.defaultValue !== undefined) answer[f.key] = f.defaultValue;
        continue;
      }
      this.applyPickedAnswer(flow, f, visIdx, answer);
    }
    return answer;
  }

  private missingRequiredOrExternalFields(
    flow: PendingFormFlow,
    answer: Readonly<Record<string, FormAnswerValue>>,
  ): string[] {
    const missing: string[] = [];
    for (const f of flow.allFields) {
      if (!isFormFieldActive(f, answer)) continue;
      const v = answer[f.key];
      if (f.fieldType === 'external' && v !== true) {
        missing.push(f.key);
        continue;
      }
      if (!f.required) continue;
      if (v === undefined || (f.fieldType === 'string' && v === '') || (f.fieldType === 'multiselect' && Array.isArray(v) && v.length === 0)) {
        missing.push(f.key);
      }
    }
    return missing;
  }

  private async submitForm(
    flow: PendingFormFlow,
    settled: { requestId: string; optionId?: string | string[]; note?: string },
  ): Promise<PermissionAnswerOutcome> {
    if (flow.submitting) {
      log.debug('engine.opencode', 'form submit ignored (another request in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
      });
      return { ok: false, ignored: true };
    }
    const answer = this.buildFormAnswer(flow);
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return { ok: true };
    }
    const missingRequired = this.missingRequiredOrExternalFields(flow, answer);
    if (missingRequired.length > 0) {
      log.info('engine.opencode', 'form skip degraded to cancel (required or external fields unanswered)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
        required: missingRequired,
      });
      return this.cancelFormFlow(flow, settled.requestId || undefined, L('用户跳过了这次提问', 'User skipped the question'));
    }
    const hasVisibleSteps =
      flow.firstVisibleStepIdx !== undefined || this.host.questions.getStepIdsForFlow(flow.formId).length > 0;
    flow.submitting = true;
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.host.api(ocV2SessionRoute(flow.sessionId, `form/${encodeURIComponent(flow.formId)}/reply`), {
        method: 'POST',
        body: JSON.stringify({ answer }),
      });
    } catch (err) {
      return this.handleSubmitFailure(flow, settled, hasVisibleSteps, { message: errMsg(err) });
    }
    if (res.ok || res.status === 409) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return { ok: true };
    }
    return this.handleSubmitFailure(flow, settled, hasVisibleSteps, {
      status: res.status,
      raw: rawOf(res),
      message: formErrorText(res),
    });
  }

  private handleSubmitFailure(
    flow: PendingFormFlow,
    settled: { requestId: string; optionId?: string | string[]; note?: string },
    hasVisibleSteps: boolean,
    detail: { status?: number; raw?: string; message: string },
  ): PermissionAnswerOutcome {
    flow.submitting = false;
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return { ok: true };
    }
    this.reportFormFailure('POST reply', flow.formId, detail);
    if (!hasVisibleSteps) {
      // 全隐藏表单没有可见卡片保留给用户重试：直接结算本地流并恢复运行/看门狗，
      // 再尽力 DELETE 清理服务端残留表单，防止会话永久卡死在等待态。
      if (this.host.questions.getFlow(flow.formId) === flow) {
        this.host.questions.finishFlow(flow.formId);
      }
      this.emitFormSettled();
      void this.deleteForm(
        flow.formId,
        L('全隐藏表单提交失败', 'Hidden form submission failed'),
        true,
        flow.sessionId,
      ).catch(() => undefined);
    } else {
      this.host.pauseWatchdog();
    }
    return { ok: false, error: new Error(detail.message) };
  }

  private async cancelFormFlow(
    flow: PendingFormFlow,
    requestId: string | undefined,
    message: string,
  ): Promise<PermissionAnswerOutcome> {
    if (flow.submitting) {
      log.debug('engine.opencode', 'form cancel ignored (another request in flight)', {
        sessionId: this.host.getSessionId(),
        formId: flow.formId,
      });
      return { ok: false, ignored: true };
    }
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
      this.emitFormSettled();
      return { ok: true };
    }
    flow.submitting = true;
    const settled = await this.deleteForm(flow.formId, message, false, flow.sessionId);
    if (!settled && !flow.engineSettled) {
      flow.submitting = false;
      this.host.pauseWatchdog();
      return { ok: false, error: new Error(L('取消提问未能送达引擎', 'Failed to cancel question on engine')) };
    }
    this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
    this.emitFormSettled();
    return { ok: true };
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
      const q = flow.questions[s.idx];
      const v = answer?.[q?.key ?? ''];
      let optionId: string | string[] | undefined;
      let note: string | undefined;
      if (q?.fieldType === 'external') {
        optionId = v === true ? FORM_EXTERNAL_CONFIRM_OPTION_ID : undefined;
      } else if (typeof v === 'string') {
        if (!q || q.options.some((o) => o.value === v)) optionId = v;
        else note = v;
      } else if (typeof v === 'boolean') {
        optionId = String(v);
      } else if (typeof v === 'number') {
        note = String(v);
      } else if (Array.isArray(v)) {
        optionId = v.filter((x): x is string => typeof x === 'string');
      }
      if (optionId !== undefined || note !== undefined) {
        this.host.questions.answerPending(id, {
          selected: optionId === undefined ? [] : Array.isArray(optionId) ? optionId : [optionId],
          ...(note !== undefined ? { custom: note } : {}),
        });
      }
      this.host.questions.settle(id, optionId !== undefined || note !== undefined ? 'answered' : 'cancelled');
      this.host.kernel.applyIntent({
        kind: 'permission.resolved',
        requestId: id,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(note !== undefined ? { note } : {}),
      });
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
      return sid || undefined;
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
