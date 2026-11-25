/**
 * KAP interaction 帧 → 卡片形状 / 应答体 / 错误码分类（纯函数）。
 *
 * 协议事实（KAP 1.0；形状与 2.5 期的 `probe-2 §4.7` / `probe-1 §5` 记录一致）：
 * - 帧是**扁平**的：没有 `seq`/`epoch`/`payload` 包装；
 * - approval 的可展示字段都在 `request`，`tool_call_id` 只在帧顶层；
 * - question 的 `question.id`（`q_0`）是提交 `answers` 的唯一 key，不能被
 *   interaction id / flow id 取代（契约 333）；
 * - `skip`（已回答、空答案）与 `dismissed`（用户关闭整张提问卡）是两种语义，
 *   不能互相冒充。
 *
 * 本叶子不读写任何 adapter 状态，也不依赖 electron。
 */
import { ASK_BACK_OPTION_ID } from '@shared/types';

import { displayBody, planReviewChoices, recommendedPlanLabel } from './kapApprovalDisplay';
import { errorMessage } from './kapCommon';
import { kapRecord } from './dialect/wireParse';

type Json = Record<string, unknown>;

export type KapInteractionKind = 'approval' | 'question';

export interface KapInteractionFrame {
  type: 'interaction';
  session_id: string;
  agent_id: string;
  event_created_at: string;
  interaction_id: string;
  status: 'pending' | 'ended';
  outcome?: 'approved' | 'rejected' | 'cancelled' | 'answered' | 'dismissed';
  ended_at?: string;
  tool_call_id?: string;
  kind: KapInteractionKind;
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
}

export interface KapApprovalItem {
  approval_id: string;
  tool_name: string;
  action?: string;
  tool_input_display?: Record<string, unknown>;
  tool_call_id?: string;
  expires_at?: string;
  agentId?: string;
}

export interface KapQuestionItem {
  question_id: string;
  questions: Record<string, unknown>[];
  agent_id?: string;
  turn_id?: number;
  tool_call_id?: string;
}

export type KapQuestionAnswer =
  | { kind: 'single'; option_id: string }
  | { kind: 'multi'; option_ids: string[] }
  | { kind: 'other'; text: string }
  | { kind: 'multi_with_other'; option_ids: string[]; other_text: string }
  | { kind: 'skipped' };

/** 与上游 `error-codes.ts:35` 全等；分类只许按数字 code，不许按 message 子串。 */
export const KAP_INTERACTION_CODES = {
  VALIDATION_FAILED: 40001,
  INTERACTION_NOT_FOUND: 40404,
  INTERACTION_ENDED: 40902,
  APPROVAL_EXPIRED: 41001,
  QUESTION_EXPIRED: 41002,
} as const;

export type KapInteractionErrorAction =
  | 'keep'
  | 'resolve'
  | 'resolve-notice'
  | 'validation'
  | 'unknown';

export interface KapInteractionErrorClass {
  code?: number;
  action: KapInteractionErrorAction;
  message: string;
}

export interface KapUnattendedApproval {
  body: Record<string, unknown>;
  selectedLabel?: string;
  planText?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringIds(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

function errorMessageOf(err: unknown): string {
  const rec = kapRecord(err);
  const msg =
    typeof rec?.msg === 'string'
      ? rec.msg
      : typeof rec?.message === 'string'
        ? rec.message
        : err instanceof Error
          ? errorMessage(err)
          : typeof err === 'string'
            ? err
            : '';
  const method = nonEmptyString(rec?.method);
  const path = nonEmptyString(rec?.path);
  if (path && !msg.includes(path)) {
    return [method, path].filter(Boolean).join(' ') + ' → ' + (msg || 'interaction request failed');
  }
  return msg || 'interaction request failed';
}

/**
 * 帧 → 审批卡数据（只映射字段）。`request` 缺失时没有可展示的审批内容，视为坏帧。
 * `tool_input_display` 原样保留（plan_review 的 options/label 由既有
 * `kapApprovalDisplay` 消费，label 不 trim）。
 */
export function toApprovalItem(frame: KapInteractionFrame): KapApprovalItem | undefined {
  if (frame.type !== 'interaction' || frame.status !== 'pending' || frame.kind !== 'approval') return undefined;
  const interactionId = nonEmptyString(frame.interaction_id);
  const request = kapRecord(frame.request);
  if (!interactionId || !request) return undefined;
  const item: KapApprovalItem = {
    approval_id: interactionId,
    tool_name: typeof request.tool_name === 'string' ? request.tool_name : '',
  };
  if (request.action != null) item.action = String(request.action);
  const display = kapRecord(request.tool_input_display);
  if (display) item.tool_input_display = display;
  const toolCallId = nonEmptyString(frame.tool_call_id);
  if (toolCallId) item.tool_call_id = toolCallId;
  const expiresAt = nonEmptyString(request.expires_at);
  if (expiresAt) item.expires_at = expiresAt;
  const agentId = nonEmptyString(frame.agent_id);
  if (agentId) item.agentId = agentId;
  return item;
}

/**
 * 帧 → 提问 flow 数据。逐问对象必须**原样**保留（尤其 `question.id=q_0`）；
 * 空提问列表没有可出的卡，返回 undefined 由 ingress 审计丢弃。
 */
export function toQuestionItem(frame: KapInteractionFrame): KapQuestionItem | undefined {
  if (frame.type !== 'interaction' || frame.status !== 'pending' || frame.kind !== 'question') return undefined;
  const interactionId = nonEmptyString(frame.interaction_id);
  const request = kapRecord(frame.request);
  if (!interactionId || !request || !Array.isArray(request.questions)) return undefined;
  const questions = request.questions.map(kapRecord).filter((q): q is Json => q !== undefined);
  if (questions.length === 0) return undefined;
  const item: KapQuestionItem = { question_id: interactionId, questions };
  const agentId = nonEmptyString(frame.agent_id);
  if (agentId) item.agent_id = agentId;
  const turnId = request.turn_id ?? request.turnId;
  if (typeof turnId === 'number' && Number.isFinite(turnId)) item.turn_id = turnId;
  const toolCallId = nonEmptyString(frame.tool_call_id);
  if (toolCallId) item.tool_call_id = toolCallId;
  return item;
}

/**
 * 审批应答体。`selected_label` 必须是引擎下发的原始 label（不 trim、不改写），
 * 引擎按 label 全等匹配 plan_review 选项。
 */
export function buildApprovalBody(input: {
  optionId?: string | string[];
  note?: string;
  selectedLabel?: string;
}): Record<string, unknown> {
  const optionId = Array.isArray(input.optionId) ? input.optionId[0] : input.optionId;
  if (optionId === undefined || optionId === '') {
    return { kind: 'approval', decision: 'cancelled' };
  }
  if (optionId === 'reject') {
    const feedback = input.note?.trim();
    return { kind: 'approval', decision: 'rejected', ...(feedback ? { feedback } : {}) };
  }
  if (optionId === 'approve_session') {
    return { kind: 'approval', decision: 'approved', scope: 'session' };
  }
  if (input.selectedLabel !== undefined) {
    return { kind: 'approval', decision: 'approved', selected_label: input.selectedLabel };
  }
  return { kind: 'approval', decision: 'approved' };
}

/**
 * 提问应答体。`dismissed` 与 `answers` 互斥（上游 refine 强制二选一）；
 * 关闭整卡绝不能写成 `skipped`。
 */
export function buildQuestionBody(input: {
  answers?: Record<string, KapQuestionAnswer>;
  dismissed?: boolean;
  method?: 'click';
}): Record<string, unknown> {
  if (input.dismissed === true) return { kind: 'question', dismissed: true };
  return {
    kind: 'question',
    answers: input.answers ?? {},
    method: input.method ?? 'click',
  };
}

/**
 * 一道子问题 + UI 应答 → KAP answer 对象。
 *
 * - 自定义文本优先于选项（与既有 UI 的「自定义答案」通道一致）；
 * - 多选 + 自定义文本 = `multi_with_other`，不能丢掉已勾选选项；
 * - 无选项/`skip`/空多选 = `skipped`（服务端仍按 answered 结算）。
 */
export function buildQuestionAnswer(
  question: Record<string, unknown>,
  input: { optionId?: string | string[]; note?: string },
): KapQuestionAnswer {
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  const optionIds = stringIds(input.optionId).filter((id) => id !== 'skip');
  if (note) {
    return question.multi_select === true && optionIds.length > 0
      ? { kind: 'multi_with_other', option_ids: optionIds, other_text: note }
      : { kind: 'other', text: note };
  }
  if (optionIds.length === 0) return { kind: 'skipped' };
  return question.multi_select === true
    ? { kind: 'multi', option_ids: optionIds }
    : { kind: 'single', option_id: optionIds[0]! };
}

/**
 * 多问 flow 的最终 `answers`：key 取**服务端下发的 `question.id`**（`q_0`），
 * 不是 flow id / interaction id / `value`（契约 333）。缺 id 的坏问题不伪造 key。
 */
export function buildQuestionAnswers(
  questions: readonly Record<string, unknown>[],
  inputs: readonly ({ optionId?: string | string[]; note?: string } | undefined)[],
): Record<string, KapQuestionAnswer> {
  const answers: Record<string, KapQuestionAnswer> = {};
  questions.forEach((question, index) => {
    const questionId = question.id;
    if (typeof questionId !== 'string' || questionId.length === 0) return;
    answers[questionId] = buildQuestionAnswer(question, inputs[index] ?? {});
  });
  return answers;
}

/** 回切上一题 = 本地行为（不发 POST）；首题回退按 skip 兜底。 */
export function isQuestionBack(optionId?: string | string[]): boolean {
  return !Array.isArray(optionId) && optionId === ASK_BACK_OPTION_ID;
}

export function resolveQuestionBack(stepIndex: number): 'back' | 'skip' {
  return stepIndex > 0 ? 'back' : 'skip';
}

/**
 * 错误分类：按**数字 code 全等**分派（契约 496）。
 * - `keep`：卡片保留（网络/5xx/未知传输错误）；
 * - `validation`：40001，可见错误 + 保留卡可重试；
 * - `resolve`：40404/40902，本地收卡；
 * - `resolve-notice`：41001/41002，收卡 + 过期提示；
 * - `unknown`：带 code 但不在契约枚举内，按「其它」处理（notice + audit + 保留）。
 */
export function classifyInteractionError(err: unknown): KapInteractionErrorClass {
  const rec = kapRecord(err);
  const rawCode = rec?.code;
  const code = typeof rawCode === 'number' && Number.isInteger(rawCode) ? rawCode : undefined;
  const message = errorMessageOf(err);
  switch (code) {
    case KAP_INTERACTION_CODES.VALIDATION_FAILED:
      return { code, action: 'validation', message };
    case KAP_INTERACTION_CODES.INTERACTION_NOT_FOUND:
    case KAP_INTERACTION_CODES.INTERACTION_ENDED:
      return { code, action: 'resolve', message };
    case KAP_INTERACTION_CODES.APPROVAL_EXPIRED:
    case KAP_INTERACTION_CODES.QUESTION_EXPIRED:
      return { code, action: 'resolve-notice', message };
    default:
      // 网络/5xx 与未知传输错误都保留卡片等重试；40931/40932 由 adapter 的
      // 锁冲突通道处理，这里不归入「可收卡」类。
      return {
        code,
        action: code === undefined || (code >= 500 && code < 600) ? 'keep' : 'unknown',
        message,
      };
  }
}

/**
 * 无人值守（赛马角色会话）审批的纯规则：plan_review 先拿全文（调用方先投
 * `plan.document`），再按推荐选项批准。推荐判定复用 `kapApprovalDisplay`
 * 的 `(Recommended)` 优先 / 首项兜底，label 原文回传。
 */
export function buildUnattendedApproval(item: KapApprovalItem): KapUnattendedApproval {
  const display = item.tool_input_display;
  const choices = display && display.kind === 'plan_review' ? planReviewChoices(display) : undefined;
  const selectedLabel = recommendedPlanLabel(choices?.labels);
  const body = buildApprovalBody({ optionId: 'approve', selectedLabel });
  const planText = display && display.kind === 'plan_review' ? displayBody(display) : undefined;
  return {
    body,
    ...(selectedLabel !== undefined ? { selectedLabel } : {}),
    ...(planText !== undefined ? { planText } : {}),
  };
}
